"""Partial / full close settlement fields must be additive and PnL-accurate."""

from __future__ import annotations

from datetime import datetime, timezone

import pytest

from src.strategy_desk.paper_book import buy, empty_engine, mark_portfolio as mark_book, sell, verify_book_accounting
from src.strategy_desk.settlement import collect_us_closed_positions, derive_us_entry_px
from src.strategy_desk.us_allweather import _buy, _sell, create_initial_state, load_config, mark_portfolio, verify_accounting
from src.v2.engine1_weekly_ls import (
    _execute_rebalance_on_book,
    create_initial_engine1_state,
    step_engine1,
    verify_engine1_accounting,
)
from src.v2.settlement import make_partial_e1_record, reconstruct_engine1_settlements
from src.v2.state_io import _collect_v2_closed_positions
from tests.test_v2_engines_and_pk import _make_snapshot


def test_us_paper_partial_and_full_close_fields() -> None:
    state = {
        "cash_usd": 10000.0,
        "equity_usd": 10000.0,
        "engine_main": empty_engine("測試主帳", 10000.0),
        "trades": [],
    }
    buy(state, "engine_main", "SPY", 10.0, 100.0, 0.0003, "2026-12-21T14:30:00Z", "2026-12-21", "測試開倉")
    sell(state, "engine_main", "SPY", 4.0, 110.0, 0.0003, "2026-12-22T14:30:00Z", "2026-12-22", "測試部分平倉")
    sell(state, "engine_main", "SPY", 6.0, 90.0, 0.0003, "2026-12-23T14:30:00Z", "2026-12-23", "測試全部平倉")
    mark_book(state, {"SPY": 90.0})
    verify_book_accounting(state)

    partial = state["trades"][1]
    full = state["trades"][2]
    assert partial["close_type"] == "PARTIAL"
    assert full["close_type"] == "FULL"
    assert partial["entry_px"] == pytest.approx(100.0)
    assert full["entry_px"] == pytest.approx(100.0)
    assert partial["exit_px"] == pytest.approx(110.0)
    assert full["exit_px"] == pytest.approx(90.0)
    assert partial["closed_qty"] == pytest.approx(4.0)
    assert full["closed_qty"] == pytest.approx(6.0)
    expected_partial = 4.0 * (110.0 - 100.0) - (4.0 * 100.0 * 0.0003) - (4.0 * 110.0 * 0.0003)
    expected_full = 6.0 * (90.0 - 100.0) - (6.0 * 100.0 * 0.0003) - (6.0 * 90.0 * 0.0003)
    assert partial["realized_pnl_usd"] == pytest.approx(expected_partial, abs=1e-4)
    assert full["realized_pnl_usd"] == pytest.approx(expected_full, abs=1e-4)
    assert partial["realized_ret_pct"] == pytest.approx(expected_partial / 400.0 * 100.0, abs=1e-3)
    assert (10000.0 + state["engine_main"]["realized_pnl_usd"]) == pytest.approx(state["equity_usd"], abs=1e-6)

    rows = collect_us_closed_positions(state["trades"])
    assert len(rows) == 2
    assert {r["close_type"] for r in rows} == {"PARTIAL", "FULL"}


def test_us_allweather_sell_records_entry_and_close_type() -> None:
    cfg = load_config()
    now = datetime(2026, 12, 21, 8, 0, tzinfo=timezone.utc)
    state = create_initial_state(cfg, now)
    _buy(state, "engine_a", "SPY", 5.0, 200.0, 0.0003, "2026-12-21T14:30:00Z", "2026-12-21", "測試買進")
    _sell(state, "engine_a", "SPY", 2.0, 210.0, 0.0003, "2026-12-22T14:30:00Z", "2026-12-22", "測試減倉")
    mark_portfolio(state, {"SPY": 210.0})
    verify_accounting(state)
    rec = state["trades"][-1]
    assert rec["close_type"] == "PARTIAL"
    assert rec["entry_px"] == pytest.approx(200.0)
    assert rec["realized_pnl_usd"] == pytest.approx(
        2.0 * 10.0 - 2.0 * 200.0 * 0.0003 - 2.0 * 210.0 * 0.0003,
        abs=1e-4,
    )


def test_derive_us_entry_px_from_existing_realized_identity() -> None:
    trade = {
        "side": "SELL",
        "qty": 4.0,
        "price": 110.0,
        "cost_usd": 0.132,
        "realized_pnl_usd": 39.868,
    }
    assert derive_us_entry_px(trade) == pytest.approx(100.0)
    missing = {"side": "SELL", "qty": 4.0, "price": 110.0}
    assert derive_us_entry_px(missing) is None


def test_engine1_partial_record_matches_trim_formula() -> None:
    pos = {
        "symbol": "BTCUSDT",
        "qty": 2.0,
        "side": "LONG",
        "entry_px": 100.0,
        "entry_utc": "2026-12-21T04:05:00Z",
        "acc_funding_usd": -1.0,
        "entry_cost_usd": 0.2,
    }
    rec = make_partial_e1_record(
        pos,
        closed_qty_signed=0.5,
        exit_px=110.0,
        exit_utc="2026-12-22T04:05:00Z",
        exit_fee_usd=0.02475,
        exit_slip_usd=0.0275,
    )
    # close_frac=0.25; price=0.5*(110-100)=5; funding=-0.25; cost=0.05+0.02475+0.0275
    expected = 5.0 - 0.25 - 0.10225
    assert rec["close_type"] == "PARTIAL"
    assert rec["entry_px"] == pytest.approx(100.0)
    assert rec["closed_qty"] == pytest.approx(0.5)
    assert rec["realized_pnl_usd"] == pytest.approx(expected, abs=1e-4)


def test_engine1_live_trim_writes_partial_settlement() -> None:
    t0 = datetime(2026, 12, 21, 4, 5, 0, tzinfo=timezone.utc)
    snap = _make_snapshot(t0, n_coins=24)
    st = create_initial_engine1_state(51200.0, t0.strftime("%Y-%m-%dT%H:%M:%SZ"))
    step_engine1(st, snap, now_utc=t0, force_initial_rebalance=True)
    long_sym = next(s for s, p in st["positions"].items() if p["side"] == "LONG")
    short_sym = next(s for s, p in st["positions"].items() if p["side"] == "SHORT")
    t1 = datetime(2026, 12, 22, 4, 5, 0, tzinfo=timezone.utc)
    snap1 = _make_snapshot(t1, n_coins=24)
    for s, pos in st["positions"].items():
        if s in snap1["bundles"]:
            snap1["bundles"][s].perp_price = pos["last_mark"]
    # Keep the same names but shrink target notionals so the daily 1/7 step trims.
    long_w = {long_sym: 0.05}
    short_w = {short_sym: 0.05}
    _execute_rebalance_on_book(
        book=st,
        long_weights=long_w,
        short_weights=short_w,
        week_lev=1.0,
        bundles=snap1["bundles"],
        now_ms=int(t1.timestamp() * 1000),
        now_iso=t1.strftime("%Y-%m-%dT%H:%M:%SZ"),
        latest_closed_bar_ts=snap1["latest_closed_bar_ts"],
        record_logs=True,
        trade_log_target=st["trades"],
        closed_log_target=st["closed_positions"],
    )
    assert abs(verify_engine1_accounting(st)) < 1e-6
    settled = [c for c in st["closed_positions"] if c.get("close_type") in {"PARTIAL", "FULL"}]
    trades = [t for t in st["trades"] if t.get("close_type") in {"PARTIAL", "FULL"}]
    assert settled, "expected at least one partial or full close settlement record"
    for rec in settled:
        assert rec["entry_px"] > 0
        assert rec["exit_px"] > 0
        assert rec["closed_qty"] > 0
        assert rec["close_type"] in {"PARTIAL", "FULL"}
        assert rec["realized_pnl_usd"] is not None
    for tr in trades:
        assert tr["entry_px"] > 0
        assert tr["realized_pnl_usd"] is not None
        assert tr["close_type"] in {"PARTIAL", "FULL"}


def test_reconstruct_engine1_trim_from_complete_trade_log() -> None:
    engine1 = {
        "trades": [
            {
                "ts_utc": "2026-12-21T04:05:00Z",
                "symbol": "BTCUSDT",
                "action": "OPEN_LONG",
                "exec_px": 100.0,
                "old_qty": 0.0,
                "new_qty": 2.0,
                "fee_usd": 0.09,
                "slip_usd": 0.10,
            },
            {
                "ts_utc": "2026-12-22T04:05:00Z",
                "symbol": "BTCUSDT",
                "action": "SMOOTH_TRIM",
                "exec_px": 110.0,
                "old_qty": 2.0,
                "new_qty": 1.5,
                "fee_usd": 0.02475,
                "slip_usd": 0.0275,
            },
        ],
        "funding_events": [
            {
                "ts_utc": "2026-12-21T16:00:00Z",
                "symbol": "BTCUSDT",
                "funding_pnl_usd": -1.0,
            }
        ],
    }
    rows = reconstruct_engine1_settlements(engine1)
    assert len(rows) == 1
    rec = rows[0]
    assert rec["close_type"] == "PARTIAL"
    assert rec["entry_px"] == pytest.approx(100.0)
    expected = 0.5 * 10.0 + (-1.0 * 0.25) - (0.19 * 0.25) - 0.02475 - 0.0275
    assert rec["realized_pnl_usd"] == pytest.approx(expected, abs=1e-4)

    dash_rows, summary = _collect_v2_closed_positions(
        {"engine1": {**engine1, "closed_positions": [], "stop_events": []}, "engine2": {"closed_positions": [], "trades": []}}
    )
    assert summary["total_count"] >= 1
    hit = next(r for r in dash_rows if r["symbol"] == "BTCUSDT")
    assert hit["close_type"] == "PARTIAL"
    assert hit["entry_px"] == pytest.approx(100.0)
    assert hit["realized_pnl_usd"] == pytest.approx(expected, abs=0.02)
