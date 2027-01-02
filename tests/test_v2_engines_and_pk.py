"""Comprehensive unit tests & accounting identity (<1e-6) checks for Signal Desk V2."""

from __future__ import annotations

import json
import math
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from src.v2.archive_settle_v1 import archive_and_settle_v1
from src.v2.dca_pk import (
    TW_BUY_FEE_RATE,
    compute_xirr,
    create_initial_pk_state,
    step_pk_board,
    verify_pk_accounting,
)
from src.v2.engine1_weekly_ls import (
    FEE_RATE,
    SLIP_RATE,
    STOP_EXTRA_SLIP,
    calc_capped_inv_vol_weights,
    compute_vol_target_leverage,
    create_initial_engine1_state,
    select_engine1_targets,
    should_rebalance_engine1,
    step_engine1,
    verify_engine1_accounting,
)
from src.v2.engine2_spot_carry import (
    calc_carry_cap,
    create_initial_engine2_state,
    step_engine2,
    verify_engine2_accounting,
)
from src.v2.market_data import (
    DAY_MS,
    FOUR_H_MS,
    FundingSeries,
    KlineSeries4h,
    SymbolMarketBundle,
    resolve_spot_symbol,
)
from src.v2.runner import run_v2_cycle
from src.v2.state_io import verify_all_v2_accounting


def _make_synthetic_klines(
    sym: str,
    end_bar_ts: int,
    n_bars: int = 380,
    start_px: float = 100.0,
    drift_per_bar: float = 0.0002,
    vol_amp: float = 0.005,
    price_mult: float = 1.0,
) -> KlineSeries4h:
    ts = [end_bar_ts - (n_bars - 1 - i) * FOUR_H_MS for i in range(n_bars)]
    closes = []
    px = start_px
    for i in range(n_bars):
        wave = vol_amp * math.sin(i * 0.37 + (hash(sym) % 13))
        px = max(0.0001, px * (1.0 + drift_per_bar + wave))
        closes.append(px)
    o = [closes[max(0, i - 1)] for i in range(n_bars)]
    h = [max(o[i], closes[i]) * 1.004 for i in range(n_bars)]
    l = [min(o[i], closes[i]) * 0.996 for i in range(n_bars)]
    return KlineSeries4h(sym, ts, o, h, l, closes, price_mult=price_mult)


def _make_regular_funding(end_ms: int, rate: float = 0.0001, n_events: int = 30, interval_h: int = 8) -> FundingSeries:
    step_ms = interval_h * 3600 * 1000
    base = (end_ms // step_ms) * step_ms
    times = [base - (n_events - 1 - i) * step_ms for i in range(n_events)]
    rates = [rate] * n_events
    return FundingSeries(times, rates)


def _make_snapshot(now: datetime, n_coins: int = 24, spot_uptrend_count: int = 4, high_carry_syms: set[str] | None = None) -> dict[str, Any]:
    now_ms = int(now.timestamp() * 1000)
    latest_bar = ((now_ms // FOUR_H_MS) - 1) * FOUR_H_MS
    high_carry_syms = high_carry_syms or set()

    syms = ["BTCUSDT", "ETHUSDT"] + [f"COIN{i:02d}USDT" for i in range(1, n_coins - 1)]
    bundles: dict[str, SymbolMarketBundle] = {}
    for idx, sym in enumerate(syms):
        # First `spot_uptrend_count` coins trending up, remaining trending down
        if idx < spot_uptrend_count:
            drift = 0.0012 - idx * 0.00003
        elif spot_uptrend_count == 0:
            drift = -0.0012 - idx * 0.00005
        elif idx < n_coins // 2:
            drift = 0.0004 - idx * 0.00002
        else:
            drift = -0.0008 - (idx - n_coins // 2) * 0.00008

        perp_ks = _make_synthetic_klines(sym, latest_bar, n_bars=380, start_px=100.0 + idx * 5.0, drift_per_bar=drift)
        spot_ks = _make_synthetic_klines(sym, latest_bar, n_bars=380, start_px=99.9 + idx * 5.0, drift_per_bar=drift)
        fr = 0.00025 if sym in high_carry_syms else 0.00008
        fund = _make_regular_funding(now_ms, rate=fr, n_events=30, interval_h=8)

        bundles[sym] = SymbolMarketBundle(
            symbol=sym,
            quote_volume_24h=1_000_000_000.0 - idx * 10_000_000.0,
            onboard_ts_ms=now_ms - 365 * DAY_MS,
            perp_klines=perp_ks,
            perp_price=float(perp_ks.c[-1]),
            funding=fund,
            spot_symbol=sym,
            price_mult=1.0,
            spot_klines=spot_ks,
            spot_price_raw=float(spot_ks.c[-1]),
            source="binance",
        )

    return {
        "now_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "now_ms": now_ms,
        "latest_closed_bar_ts": latest_bar,
        "ranked_perp_symbols": syms,
        "pool_top40": syms,
        "bundles": bundles,
    }


def test_engine1_filters_weighting_rebalance_and_short_only_35pct_sl() -> None:
    # Monday 2026-12-21 04:05 UTC -> rebalance allowed
    t0 = datetime(2026, 12, 21, 4, 5, 0, tzinfo=timezone.utc)
    snap = _make_snapshot(t0, n_coins=24)

    # Inject 1h squeeze coin (must be excluded from both legs)
    sq_sym = "COIN01USDT"
    snap["bundles"][sq_sym].funding = _make_regular_funding(snap["now_ms"], rate=0.0002, n_events=24, interval_h=1)
    # Inject extreme funding >= 0.5% coin (must be excluded)
    ext_sym = "COIN02USDT"
    snap["bundles"][ext_sym].funding = _make_regular_funding(snap["now_ms"], rate=0.006, n_events=24, interval_h=8)
    # Inject negative funding < -0.03% on weakest coin (must be excluded from SHORT leg)
    neg_short_sym = "COIN21USDT"
    snap["bundles"][neg_short_sym].funding = _make_regular_funding(snap["now_ms"], rate=-0.0005, n_events=24, interval_h=8)

    lw, sw, meta = select_engine1_targets(snap["latest_closed_bar_ts"], snap["pool_top40"], snap["bundles"])
    assert sq_sym not in lw and sq_sym not in sw
    assert ext_sym not in lw and ext_sym not in sw
    assert neg_short_sym not in sw
    assert len(lw) == 8 and len(sw) == 8
    assert abs(sum(lw.values()) - 1.0) < 1e-9
    assert abs(sum(sw.values()) - 1.0) < 1e-9
    # Single-coin cap <= 30% of leg (= 15% of total gross)
    assert max(lw.values()) <= 0.30 + 1e-9
    assert max(sw.values()) <= 0.30 + 1e-9

    # Run initial daily 1/7 smooth rebalance (04:05 UTC)
    st = create_initial_engine1_state(51200.0, t0.strftime("%Y-%m-%dT%H:%M:%SZ"))
    res = step_engine1(st, snap, now_utc=t0, force_initial_rebalance=True)
    assert res["did_rebalance"] is True
    assert abs(res["accounting_error_usd"]) < 1e-6
    # Long notional == Short notional (equal dollar legs), ~1/7 of target on day 1 from empty
    assert abs(res["long_notional_usd"] - res["short_notional_usd"]) < 1e-6
    assert abs(res["eff_leverage"] - (1.0 / 7.0)) < 0.01

    # Same day later (08:05 UTC): must NOT rebalance twice on the same UTC date
    t0_later = datetime(2026, 12, 21, 8, 5, 0, tzinfo=timezone.utc)
    assert should_rebalance_engine1(st, t0_later, force_initial=False) is False

    # Next day BEFORE 04:00 UTC (00:05 UTC): must NOT rebalance yet
    t_tue_early = datetime(2026, 12, 22, 0, 5, 0, tzinfo=timezone.utc)
    assert should_rebalance_engine1(st, t_tue_early, force_initial=False) is False

    # Next day >= 04:00 UTC (04:05 UTC): MUST trigger daily 1/7 smooth rebalance!
    t_tue_rebal = datetime(2026, 12, 22, 4, 5, 0, tzinfo=timezone.utc)
    assert should_rebalance_engine1(st, t_tue_rebal, force_initial=False) is True

    # Trigger SHORT -35% hard stop-loss on one short at 00:05 UTC (4h patrol before daily rebalance),
    # and -45% drop on one long (LONG must NOT stop out!)
    short_sym = next(s for s, p in st["positions"].items() if p["side"] == "SHORT")
    long_sym = next(s for s, p in st["positions"].items() if p["side"] == "LONG")
    short_entry = st["positions"][short_sym]["entry_px"]
    long_entry = st["positions"][long_sym]["entry_px"]

    snap_patrol = _make_snapshot(t_tue_early, n_coins=24)
    # Copy prices so only test coins move sharply
    for s, pos in st["positions"].items():
        if s in snap_patrol["bundles"]:
            snap_patrol["bundles"][s].perp_price = pos["last_mark"]
    snap_patrol["bundles"][short_sym].perp_price = short_entry * 1.40  # breaches +35% short SL
    snap_patrol["bundles"][long_sym].perp_price = long_entry * 0.55    # -45% on long -> NO hard SL!

    res_patrol = step_engine1(st, snap_patrol, now_utc=t_tue_early, force_initial_rebalance=False)
    assert res_patrol["did_rebalance"] is False
    assert short_sym not in st["positions"]          # Short stopped out at -35%
    assert long_sym in st["positions"]               # Long has NO hard stop-loss
    assert len(st["stop_events"]) == 1
    assert len(st["closed_positions"]) == 1
    assert st["closed_positions"][0]["symbol"] == short_sym
    assert st["closed_positions"][0]["close_reason"] == "STOP_LOSS_S35"
    ev = st["stop_events"][0]
    assert ev["symbol"] == short_sym
    # Verify stop-loss cost includes extra 50 bps slip (total 59.5 bps one-way)
    expected_slip = ev["turnover_usd"] * (SLIP_RATE + STOP_EXTRA_SLIP)
    expected_fee = ev["turnover_usd"] * FEE_RATE
    assert abs(ev["slip_usd"] - expected_slip) < 1e-6
    assert abs(ev["fee_usd"] - expected_fee) < 1e-6
    assert abs(verify_engine1_accounting(st)) < 1e-6

    # Run Day 2 daily 1/7 smooth rebalance at 04:05 UTC -> exposure smoothly steps up toward target
    snap_tue = _make_snapshot(t_tue_rebal, n_coins=24)
    res_tue = step_engine1(st, snap_tue, now_utc=t_tue_rebal, force_initial_rebalance=False)
    assert res_tue["did_rebalance"] is True
    assert res_tue["eff_leverage"] > res["eff_leverage"]
    assert res_tue["eff_leverage"] <= 1.0 + 1e-6
    assert abs(verify_engine1_accounting(st)) < 1e-6


def test_engine1_vol_target_scaling_clamped_03_to_15() -> None:
    # < 28 days warmup -> 1.0x
    short_hist = [{"date": f"2026-12-{i:02d}", "ret": 0.01} for i in range(1, 15)]
    lev, vol = compute_vol_target_leverage(short_hist, before_date="2026-12-20")
    assert lev == 1.0 and vol is None

    # Very high vol -> clamped to 0.3x
    high_vol = [{"date": f"2026-11-{i:02d}", "ret": 0.08 if i % 2 == 0 else -0.08} for i in range(1, 30)]
    lev_hi, _ = compute_vol_target_leverage(high_vol, before_date="2026-12-05")
    assert abs(lev_hi - 0.30) < 1e-9

    # Very low vol -> clamped to 1.5x
    low_vol = [{"date": f"2026-11-{i:02d}", "ret": 0.001 if i % 2 == 0 else -0.001} for i in range(1, 30)]
    lev_lo, _ = compute_vol_target_leverage(low_vol, before_date="2026-12-05")
    assert abs(lev_lo - 1.50) < 1e-9


def test_engine2_spot_priority_carry_scaledown_and_180d_cb() -> None:
    t0 = datetime(2026, 12, 19, 4, 5, 0, tzinfo=timezone.utc)
    # Day 1: 0 coins above MA50 -> idle cash flows into veteran Carry (up to 80% / 5 slots)
    snap0 = _make_snapshot(t0, n_coins=16, spot_uptrend_count=0, high_carry_syms={"BTCUSDT", "ETHUSDT", "COIN01USDT", "COIN02USDT"})
    # Make COIN02USDT only 60 days old -> must be rejected by 180d veteran whitelist!
    snap0["bundles"]["COIN02USDT"].onboard_ts_ms = snap0["now_ms"] - 60 * DAY_MS

    st2 = create_initial_engine2_state(51200.0, t0.strftime("%Y-%m-%dT%H:%M:%SZ"))
    res0 = step_engine2(st2, snap0, now_utc=t0, force_initial=True)
    assert len(st2["spot_positions"]) == 0
    assert "COIN02USDT" not in st2["carry_positions"]  # < 180 days excluded!
    assert set(st2["carry_positions"].keys()) == {"BTCUSDT", "ETHUSDT", "COIN01USDT"}
    assert res0["total_utilization_pct"] <= 100.0
    assert abs(res0["accounting_error_usd"]) < 1e-6

    # Day 2 04:05 UTC: 10 coins surge above MA50 -> Spot demands ~100% equity!
    # Engine 2 MUST release Carry positions FIRST so total utilization NEVER exceeds 100%!
    t1 = datetime(2026, 12, 20, 4, 5, 0, tzinfo=timezone.utc)
    snap1 = _make_snapshot(t1, n_coins=16, spot_uptrend_count=10, high_carry_syms={"BTCUSDT", "ETHUSDT", "COIN01USDT"})
    res1 = step_engine2(st2, snap1, now_utc=t1, force_initial=False)
    assert len(st2["spot_positions"]) >= 5
    # With ~100% spot demand, carry cap is 0 -> Carry MUST be scaled down / closed completely
    assert len(st2["carry_positions"]) == 0
    assert res1["total_utilization_pct"] <= 100.0001
    assert abs(verify_engine2_accounting(st2)) < 1e-6

    # Verify 4h Circuit Breaker on negative funding rate
    t2 = datetime(2026, 12, 21, 4, 5, 0, tzinfo=timezone.utc)
    snap2 = _make_snapshot(t2, n_coins=16, spot_uptrend_count=0, high_carry_syms={"BTCUSDT"})
    step_engine2(st2, snap2, now_utc=t2, force_initial=False)
    assert "BTCUSDT" in st2["carry_positions"]

    t3 = datetime(2026, 12, 21, 8, 5, 0, tzinfo=timezone.utc)
    snap3 = _make_snapshot(t3, n_coins=16, spot_uptrend_count=0, high_carry_syms=set())
    snap3["bundles"]["BTCUSDT"].funding = _make_regular_funding(snap3["now_ms"], rate=-0.0002, n_events=10, interval_h=8)
    step_engine2(st2, snap3, now_utc=t3, force_initial=False)
    assert "BTCUSDT" not in st2["carry_positions"]
    assert any(ev["action"] == "CARRY_CLOSE_CB_NEG_FUND" for ev in st2["cb_events"])
    assert any(c["engine"] == "engine2_carry" and c["close_reason"] == "CARRY_CLOSE_CB_NEG_FUND" for c in st2["closed_positions"])
    assert any(c["engine"] == "engine2_spot" and c["close_reason"] == "SPOT_MA50_EXIT" for c in st2["closed_positions"])
    assert abs(verify_engine2_accounting(st2)) < 1e-6


def test_pk_twd_strict_accounting_xirr_mdd_and_jan_rebalance() -> None:
    pk = create_initial_pk_state("2026-12-19")
    quotes_m1 = {
        "0050.TW": [{"date": "2026-12-18", "close": 200.0, "dividend": 0.0}],
        "00631L.TW": [{"date": "2026-12-18", "close": 250.0, "dividend": 0.0}],
        "TWD=X": [{"date": "2026-12-19", "close": 32.5, "dividend": 0.0}],
    }
    res1 = step_pk_board(pk, engine1_nav=1.0, engine2_nav=1.0, pk_quotes=quotes_m1, now_utc=datetime(2026, 12, 19, 8, 0, tzinfo=timezone.utc))
    assert res1["did_contribute"] is True
    for cid, rec in pk["contestants"].items():
        assert abs(rec["cumulative_invested_twd"] - 10000.0) < 1e-9
    # Pure 0050 fee exactly 8.55 bps
    p3 = pk["contestants"]["p3_0050"]
    expected_mv3 = 10000.0 / (1.0 + TW_BUY_FEE_RATE)
    assert abs(p3["market_value_twd"] - expected_mv3) < 1e-6
    assert abs(p3["net_pnl_twd"] - (expected_mv3 - 10000.0)) < 1e-6

    # Month 2: January 2027 first trading day (2027-01-04) — 00631L doubles to 500, 0050 stays 200
    # Must contribute another NT$10,000 AND trigger annual 70/30 rebalance on p4_7030!
    # Also verify new deposit does NOT fake profit or distort TWR MDD!
    quotes_m2 = {
        "0050.TW": [
            {"date": "2026-12-18", "close": 200.0, "dividend": 0.0},
            {"date": "2027-01-04", "close": 200.0, "dividend": 0.0},
        ],
        "00631L.TW": [
            {"date": "2026-12-18", "close": 250.0, "dividend": 0.0},
            {"date": "2027-01-04", "close": 500.0, "dividend": 0.0},
        ],
        "TWD=X": [
            {"date": "2026-12-19", "close": 32.5, "dividend": 0.0},
            {"date": "2027-01-04", "close": 32.5, "dividend": 0.0},
        ],
    }
    res2 = step_pk_board(pk, engine1_nav=1.0, engine2_nav=1.0, pk_quotes=quotes_m2, now_utc=datetime(2027, 1, 4, 4, 5, tzinfo=timezone.utc))
    assert res2["did_contribute"] is True
    assert res2["months_count"] == 2
    # Contestant 1 had flat NAV (1.0) & flat FX (32.5) -> net PnL MUST be exactly 0.0 despite +NT$10,000 deposit!
    p1 = pk["contestants"]["p1_weekly_ls"]
    assert abs(p1["cumulative_invested_twd"] - 20000.0) < 1e-9
    assert abs(p1["market_value_twd"] - 20000.0) < 1e-6
    assert abs(p1["net_pnl_twd"]) < 1e-6
    assert abs(p1["twr_nav"] - 1.0) < 1e-9

    # Contestant 4 MUST have rebalanced in Jan 2027 back to exactly 70.00% 0050 / 30.00% 00631L
    p4 = pk["contestants"]["p4_7030"]
    assert 2027 in p4["rebalanced_years"]
    assert len(p4["rebalance_events"]) == 1
    v_50 = p4["shares_0050"] * 200.0
    v_631 = p4["shares_00631L"] * 500.0
    assert abs((v_50 / (v_50 + v_631)) - 0.70) < 1e-4

    # XIRR check on known exact 10% annualized cashflow
    xirr_val = compute_xirr([("2026-01-01", -10000.0)], "2027-01-01", 11000.0, min_days=7)
    assert xirr_val is not None and abs(xirr_val - 0.10) < 1e-4

    verify_pk_accounting(pk)


def test_v1_archive_settle_and_full_v2_bootstrap_continuity(tmp_path: Path) -> None:
    # Build minimal realistic V1 data directory with 1 active trade + Day-1 equity snapshot
    from src.config_loader import load_config
    from src.engine.simulator import SimulationEngine, TradeRecord
    from src.signals.models import LifecycleState

    cfg = load_config()
    eng = SimulationEngine(cfg, out_dir=tmp_path)
    eng.ledger.strategy_realized_pnl["L1"] = 2000.0  # Realized profit from prior closed trades
    tr = TradeRecord(
        signal_id="SIG-20261201-0001",
        strategy="L1",
        symbol="BTCUSDT",
        market="crypto",
        correlation_group="crypto_major",
        direction="long",
        state=LifecycleState.ACTIVE,
        entry_price=50000.0,
        initial_stop_loss=45000.0,
        current_stop_loss=45000.0,
        r_plan_usd=200.0,
        planned_notional_usd=5000.0,
        subaccount_capital_usd=20000.0,
        assumed_spread_bps=2.0,
        fee_rate=0.0005,
        slippage_bps=1.0,
        overnight_cost_daily_bps=0.0,
        avg_entry_price=50000.0,
        remaining_qty=0.1,
        initial_filled_qty=0.1,
        entered_at_utc="2026-12-01T00:00:00Z",
        published_at_utc="2026-12-01T00:00:00Z",
    )
    eng.ledger.trades[tr.signal_id] = tr
    eng.latest_marks["BTCUSDT"] = 55000.0
    eng.save_state("2026-12-19T07:00:00Z")

    # Add Day-1 snapshot
    eq_snap_dir = tmp_path / "equity_snapshots"
    (eq_snap_dir / "2026-11.jsonl").write_text(
        json.dumps({"ts_utc": "2026-11-16T06:40:07Z", "total_equity_usd": 100000.0, "short_term_equity_usd": 20000.0, "long_term_equity_usd": 80000.0}) + "\n",
        encoding="utf-8",
    )

    now = datetime(2026, 12, 19, 8, 5, 0, tzinfo=timezone.utc)
    snap = _make_snapshot(now, n_coins=24, spot_uptrend_count=3, high_carry_syms={"BTCUSDT"})
    # Ensure one Top-10 coin is clearly below its 50-day MA so MA50 board tests both hold & cash states
    down_sym = "COIN05USDT"
    down_ks = _make_synthetic_klines(down_sym, snap["latest_closed_bar_ts"], n_bars=380, start_px=120.0, drift_per_bar=-0.0015)
    snap["bundles"][down_sym].spot_klines = down_ks
    snap["bundles"][down_sym].spot_price_raw = float(down_ks.c[-1])
    pk_quotes = {
        "0050.TW": [{"date": "2026-12-18", "close": 195.0, "dividend": 0.0}],
        "00631L.TW": [{"date": "2026-12-18", "close": 240.0, "dividend": 0.0}],
        "TWD=X": [{"date": "2026-12-19", "close": 33.0, "dividend": 0.0}],
    }

    res = run_v2_cycle(
        out_dir=tmp_path,
        now_utc=now,
        force_initial=True,
        snapshot_override=snap,
        pk_quotes_override=pk_quotes,
        settlement_price_overrides={"BTCUSDT": 55000.0},
    )

    # 1. V1 archived strictly under archive/v1/
    assert (tmp_path / "archive" / "v1" / "v1_settlement_report.json").exists()
    assert (tmp_path / "archive" / "v1" / "pre_settlement" / "trades.json").exists()
    report = json.loads((tmp_path / "archive" / "v1" / "v1_settlement_report.json").read_text(encoding="utf-8"))
    assert report["remaining_active_positions"] == 0
    assert report["settled_positions_count"] == 1
    # Settled equity must be ~102,496 (NOT reset to 100,000!)
    assert 102400.0 < report["final_settled_equity_usd"] < 102500.0

    # 2. V2 starts with exact settled equity split 50% / 50%
    v2_state = json.loads((tmp_path / "v2_state.json").read_text(encoding="utf-8"))
    errs = verify_all_v2_accounting(v2_state)
    assert abs(errs["engine1_err_usd"]) < 1e-6
    assert abs(errs["engine2_err_usd"]) < 1e-6
    assert abs(errs["initial_split_err_usd"]) < 1e-6

    # 3. Continuous equity curve starts from Day 1 (2026-11-16) and has V1 -> V2 marker
    dash = res["dashboard"]
    pts = dash["equity_curve"]["points"]
    assert pts[0]["ts_utc"] == "2026-11-16T06:40:07Z"
    assert pts[0]["total_equity_usd"] == 100000.0
    assert dash["equity_curve"]["transition_marker"]["label"] == "V1 → V2 策略改版分界線"

    # 4. New structured V2 dashboard fields for #/wall (including PnL split & closed_positions)
    s_out = dash["summary"]
    assert abs((s_out["v2_realized_pnl_usd"] + s_out["v2_unrealized_pnl_usd"]) - s_out["v2_net_pnl_usd"]) < 1e-6
    assert abs((s_out["since_day1_realized_pnl_usd"] + s_out["since_day1_unrealized_pnl_usd"]) - s_out["since_day1_net_pnl_usd"]) < 1e-6
    assert isinstance(dash["closed_positions"], list)
    assert "total_count" in dash["closed_positions_summary"]

    ts = dash["today_summary"]
    assert ts["date_taipei"] == "2026-12-19"
    assert isinstance(ts["headline_zh"], str) and ts["headline_zh"]
    assert isinstance(ts["engine1_status_zh"], str) and ts["engine1_status_zh"]
    assert isinstance(ts["engine2_status_zh"], str) and ts["engine2_status_zh"]
    assert ts["has_actions_today"] is True
    assert len(ts["actions"]) >= 1

    mom_board = dash["engine1_momentum_board"]
    assert len(mom_board) == 24
    assert [r["rank"] for r in mom_board] == list(range(1, 25))
    long_tags = [r for r in mom_board if r["selection_tag"] == "LONG_TOP8"]
    short_tags = [r for r in mom_board if r["selection_tag"] == "SHORT_BOTTOM8"]
    assert len(long_tags) == 8
    assert len(short_tags) == 8
    # Sorted descending by momentum_z among scored rows
    scored_z = [r["momentum_z"] for r in mom_board if r["momentum_z"] is not None]
    assert scored_z == sorted(scored_z, reverse=True)
    for r in mom_board[:5]:
        assert r["change_24h_pct"] is not None
        assert r["ret_14d_pct"] is not None
        assert r["ret_28d_pct"] is not None
        assert r["ret_60d_pct"] is not None
        assert "squeeze_status" in r

    ma_board = dash["engine2_ma50_board"]
    assert len(ma_board) == 10
    assert [r["rank"] for r in ma_board] == list(range(1, 11))
    assert any(r["status"] == "above_ma50_hold" and r["dist_ma50_pct"] > 0 for r in ma_board)
    assert any(r["status"] == "below_ma50_cash" and r["dist_ma50_pct"] < 0 for r in ma_board)


def test_align_extra_symbols_and_perp_provider_failover() -> None:
    from src.v2.market_data import BinancePublicClient, align_extra_symbols_in_catalog

    # 1. Align 1000-prefixed Binance symbol to Gate.io/OKX 1x base symbol with 1000x price multiplier
    catalog = {
        "BTCUSDT": {"symbol": "BTCUSDT", "baseAsset": "BTC", "provider": "gateio", "provider_symbol": "BTC_USDT", "perp_price_mult": 1.0},
        "PEPEUSDT": {"symbol": "PEPEUSDT", "baseAsset": "PEPE", "provider": "gateio", "provider_symbol": "PEPE_USDT", "perp_price_mult": 1.0},
    }
    align_extra_symbols_in_catalog(catalog, {"1000PEPEUSDT", "BTCUSDT"})
    assert "PEPEUSDT" not in catalog
    assert "1000PEPEUSDT" in catalog
    assert catalog["1000PEPEUSDT"]["provider_symbol"] == "PEPE_USDT"
    assert catalog["1000PEPEUSDT"]["perp_price_mult"] == 1000.0

    # 2. Verify automatic failover when Binance FAPI raises HTTP 451
    client = BinancePublicClient(perp_providers=("binance", "gateio"))
    calls: list[str] = []

    def fake_catalog(prov: str):
        calls.append(prov)
        if prov == "binance":
            raise RuntimeError("HTTP 451 geo/WAF block")
        meta = {
            f"C{i:02d}USDT": {
                "symbol": f"C{i:02d}USDT",
                "baseAsset": f"C{i:02d}",
                "onboardDate": 1_600_000_000_000,
                "provider": "gateio",
                "provider_symbol": f"C{i:02d}_USDT",
                "perp_price_mult": 1.0,
            }
            for i in range(25)
        }
        ticks = {
            f"C{i:02d}_USDT": {"last_price": 10.0 + i, "quote_volume": 1e8 - i * 1e5, "price_change_pct_24h": 1.5}
            for i in range(25)
        }
        return meta, ticks

    now = datetime(2026, 12, 20, 4, 5, 0, tzinfo=timezone.utc)
    now_ms = int(now.timestamp() * 1000)
    latest_bar = ((now_ms // FOUR_H_MS) - 1) * FOUR_H_MS

    client._fetch_provider_catalog = fake_catalog  # type: ignore[method-assign]
    client._fetch_provider_klines_4h = lambda prov, canonical_sym, provider_sym, limit, now_ms, scale_mult=1.0: _make_synthetic_klines(canonical_sym, latest_bar, n_bars=60)  # type: ignore[method-assign]
    client._fetch_provider_funding = lambda prov, provider_sym, start_ms, end_ms: _make_regular_funding(end_ms)  # type: ignore[method-assign]
    client.fetch_spot_exchange_info = lambda: {"C00USDT"}  # type: ignore[method-assign]
    client.fetch_spot_prices = lambda: {"C00USDT": 10.0}  # type: ignore[method-assign]
    client.fetch_klines_4h = lambda symbol, limit=400, is_perp=False, now_ms=None, price_mult=1.0: _make_synthetic_klines(symbol, latest_bar, n_bars=60)  # type: ignore[method-assign]

    snap = client.build_market_snapshot(top_n=20, now_utc=now)
    assert calls == ["binance", "gateio"]
    assert snap["perp_source"] == "gateio"
    assert len(snap["pool_top40"]) == 20
    assert snap["bundles"]["C00USDT"].source == "gateio"
    assert snap["bundles"]["C00USDT"].price_change_pct_24h == 1.5


def test_frontend_v2_traditional_chinese_and_no_internal_codenames() -> None:
    root = Path(__file__).resolve().parent.parent
    index_html = (root / "index.html").read_text(encoding="utf-8")
    v2_js = (root / "assets" / "v2.js").read_text(encoding="utf-8")

    # Plain Traditional Chinese full strategy names required
    for expected in (
        "加密強弱配對合約（每日 1/7 平滑）",
        "加密現貨 50 日均線＋閒錢套利",
        "主動交易 vs 被動理財：每月 NT$10,000 定期定額 PK",
        "V1 → V2 策略改版分界線",
        "歷史已平倉倉位紀錄",
        "查看 V1 封存歷史已平倉紀錄（33 筆結算明細）",
        "./assets/v2.js",
    ):
        assert expected in index_html or expected in v2_js

    # Internal research codenames strictly forbidden in UI files
    for forbidden in ("B3_VT20_B1", "P8_2", "P8_1B", "A_SL_S35", "Daily_A_Smooth"):
        assert forbidden not in index_html
        assert forbidden not in v2_js


def test_resolve_spot_symbol_handles_1000_prefix() -> None:
    active = {"BTCUSDT", "PEPEUSDT", "SHIBUSDT"}
    assert resolve_spot_symbol("BTCUSDT", active) == ("BTCUSDT", 1.0)
    assert resolve_spot_symbol("1000PEPEUSDT", active) == ("PEPEUSDT", 1000.0)
    assert resolve_spot_symbol("1000SHIBUSDT", active) == ("SHIBUSDT", 1000.0)
    assert resolve_spot_symbol("UNKNOWNUSDT", active) == (None, 1.0)


def test_filter_equity_glitches_removes_transient_100k_drop() -> None:
    from src.v2.archive_settle_v1 import filter_equity_glitches

    raw = [
        {"ts_utc": "2026-12-18T22:21:16Z", "total_equity_usd": 102456.84},
        {"ts_utc": "2026-12-18T22:36:12Z", "total_equity_usd": 100089.45},  # corrupted glitch
        {"ts_utc": "2026-12-18T22:38:13Z", "total_equity_usd": 101947.34},
        {"ts_utc": "2026-12-19T07:53:16Z", "total_equity_usd": 102460.35},
    ]
    cleaned = filter_equity_glitches(raw)
    assert len(cleaned) == 3
    assert all(pt["ts_utc"] != "2026-12-18T22:36:12Z" for pt in cleaned)


def test_two_page_separation_wall_vs_pk_account_and_header_clean() -> None:
    root = Path(__file__).resolve().parent.parent
    index_html = (root / "index.html").read_text(encoding="utf-8")
    v2_js = (root / "assets" / "v2.js").read_text(encoding="utf-8")
    app_js = (root / "assets" / "app.js").read_text(encoding="utf-8")

    # 1. Header binds V2 labels, renames #/account nav to 主動 vs 理財 PK, & hides noisy technical pills
    topbar = index_html.split('<header class="topbar">', 1)[1].split("</header>", 1)[0]
    assert "短線池" not in topbar
    assert "長線池" not in topbar
    assert "引擎一｜加密強弱配對合約（每日 1/7 平滑）" in topbar
    assert "引擎二｜加密現貨 50 日均線＋閒錢套利" in topbar
    assert 'href="#/account" class="nav-link" data-route="account">主動 vs 理財 PK</a>' in topbar
    assert 'id="sched-light" class="light light-ok">系統正常</span>' in topbar
    assert 'id="risk-light" class="light light-neutral hidden"' in topbar
    assert 'id="data-light" class="light light-neutral hidden"' in topbar
    assert 'id="live-light" class="light light-neutral hidden"' in topbar

    # 2. #/wall shows all-strategy today orders + per-strategy position/history books (Day 1 perf card moved to #/strategies!)
    wall_html = index_html.split('<section id="view-wall"', 1)[1].split('<!-- 單張報單頁 -->', 1)[0]
    assert "v2-today-summary-card" in wall_html
    assert "v2-upper-main-card" not in wall_html
    assert "v2-pnl-hero" not in wall_html
    assert "wl-other-strategies-root" in wall_html
    assert "v2-engine1-section" in wall_html
    assert "v2-engine2-section" in wall_html
    assert "v2-closed-history-section" in wall_html
    assert "v1-closed-history-fold" in wall_html
    assert "v2-pk-twd-card" not in wall_html
    assert "每月 NT$10,000 四選手定期定額 PK" not in wall_html
    # Strict top-to-bottom order on #/wall
    assert (
        wall_html.index("v2-today-summary-card")
        < wall_html.index("v2-wall-book-section")
        < wall_html.index("v2-closed-history-section")
        < wall_html.index("wl-other-strategies-root")
        < wall_html.index("v2-wall-advanced-fold")
        < wall_html.index("v2-engine1-section")
        < wall_html.index("v2-engine2-section")
    )

    # 2b. #/strategies has moved Day 1 continuous equity card at top, above strategy cards list
    strat_html = index_html.split('<section id="view-strategies"', 1)[1].split('<!-- 策略詳情頁', 1)[0]
    assert "v2-upper-main-card" in strat_html
    assert "v2-pnl-hero" in strat_html
    assert "v2-equity-chart-box" in strat_html
    assert "不是全部策略的總資產" in strat_html
    assert strat_html.index("v2-upper-main-card") < strat_html.index("strategy-cards")

    # 3. #/account overview panel focuses PURELY on Monthly NT$10,000 Active vs Passive PK (NO duplicated $100k main account/holdings!)
    acc_ov = index_html.split('id="account-panel-overview"', 1)[1].split('id="account-panel-stats"', 1)[0]
    for removed_from_account in (
        "acc-v2-overview-card",
        "acc-v2-equity-chart",
        "acc-v2-holdings-card",
        "兩套策略現在持有哪些幣",
        "6 個獨立策略子帳戶",
    ):
        assert removed_from_account not in acc_ov
    for required_in_account in (
        "主動交易 vs 被動理財：每月 NT$10,000 定期定額 PK",
        "v2-pk-chart-box",
        "v2-pk-mode-tabs",
        "v2-pk-table",
        "v2-pk-rules-fold",
        "0050 / 00631L（70/30）年度再平衡",
    ):
        assert required_in_account in acc_ov

    # 4. Cache-busting version bumped for modified assets
    assert "./assets/style.css?v=20270102r1" in index_html
    assert "./assets/app.js?v=20270102r1" in index_html
    assert "./assets/v2.js?v=20270102r1" in index_html
    assert "./assets/strategies.js?v=20270102r1" in index_html
    assert "./assets/pnl_reconcile.js?v=20270102r1" in index_html
    assert "兩數並列" not in v2_js
    assert "損益怎麼加總" not in v2_js
    assert "清帳後" not in v2_js
    assert "（pending）" not in v2_js
    assert "reconcileCryptoAccount" in v2_js
    assert "reconcileStandardAccount" in v2_js
    assert "renderAuditStripHtml" in v2_js
    assert "12/19 起平倉列表" in v2_js
    assert "帳戶自 11/16 起已實現收益" in v2_js

    # 5. JS hooks for today summary, PnL hero, closed positions, V1 archive, momentum board, MA50 board, and PK chart
    assert "window.__SIGNAL_DESK_V2__" in app_js
    assert "renderTodaySummary" in v2_js
    assert "renderPnlHero" in v2_js
    assert "renderV2ClosedPositions" in v2_js
    assert "archive/v1/v1_settlement_report.json" in v2_js
    assert "engine1_momentum_board" in v2_js
    assert "engine2_ma50_board" in v2_js
    assert "renderPkBoard" in v2_js
    assert "filterEquityGlitches" in v2_js


def test_collect_v2_closed_positions_reconstructs_pre_upgrade_spot_exits() -> None:
    from src.v2.state_io import _collect_v2_closed_positions

    state = {
        "engine1": {"closed_positions": [], "stop_events": [], "trades": []},
        "engine2": {
            "closed_positions": [],
            "trades": [
                {
                    "ts_utc": "2026-12-19T08:21:28Z",
                    "module": "SPOT_MA50",
                    "symbol": "LISTAUSDT",
                    "spot_symbol": "LISTAUSDT",
                    "action": "SPOT_MA50_ENTRY",
                    "exec_px": 0.1052,
                    "old_qty": 0.0,
                    "new_qty": 28629.1727,
                    "turnover_usd": 3011.789,
                    "fee_usd": 1.5059,
                    "slip_usd": 1.5059,
                },
                {
                    "ts_utc": "2026-12-20T04:10:36Z",
                    "module": "SPOT_MA50",
                    "symbol": "LISTAUSDT",
                    "spot_symbol": "LISTAUSDT",
                    "action": "SPOT_MA50_EXIT",
                    "exec_px": 0.0964,
                    "old_qty": 28629.1727,
                    "new_qty": 0.0,
                    "turnover_usd": 2759.852,
                    "fee_usd": 1.3799,
                    "slip_usd": 1.3799,
                },
            ],
        },
    }
    rows, summary = _collect_v2_closed_positions(state)
    assert len(rows) == 1
    assert summary["total_count"] == 1
    assert summary["engine2_count"] == 1
    r = rows[0]
    assert r["symbol"] == "LISTAUSDT"
    assert r["close_reason"] == "SPOT_MA50_EXIT"
    assert abs(r["holding_days"] - 0.83) < 0.02
    assert r["realized_pnl_usd"] < -250.0 and r["realized_pnl_usd"] > -265.0
    assert r["realized_ret_pct"] < -8.0 and r["realized_ret_pct"] > -9.0
