"""Regression tests for accounting root-cause fixes across V1, V2, data_sync, and US strategy books."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest

from src.config_loader import load_config
from src.engine.simulator import FillRecord, Ledger, SimulationEngine, TradeRecord
from src.jobs.data_sync import _merge_single_ledger, merge_conflicted_content
from src.signals.models import LifecycleState
from src.strategy_desk.ledger import build_generic_strategy_ledger, build_us_allweather_ledger
from src.strategy_desk.paper_book import (
    buy,
    empty_engine,
    mark_portfolio as mark_book,
    sell,
    unrealized_pnl as book_unrealized,
    verify_book_accounting,
)
from src.strategy_desk.settlement import collect_us_closed_positions
from src.strategy_desk.us_allweather import (
    _buy,
    _sell,
    create_initial_state as create_us_aw_state,
    load_config as load_us_aw_cfg,
    mark_portfolio as mark_us_aw,
    unrealized_pnl as us_aw_unrealized,
    verify_accounting as verify_us_aw,
)
from src.v2.archive_settle_v1 import archive_and_settle_v1
from src.v2.engine1_weekly_ls import create_initial_engine1_state, step_engine1, verify_engine1_accounting
from src.v2.engine2_spot_carry import create_initial_engine2_state, step_engine2, verify_engine2_accounting
from src.v2.state_io import _collect_v2_closed_positions, build_v2_dashboard_payload
from tests.test_v2_engines_and_pk import _make_snapshot


def _closed_trade(sig_id: str, strategy: str, pnl: float) -> TradeRecord:
    return TradeRecord(
        signal_id=sig_id,
        strategy=strategy,
        symbol="BTCUSDT",
        market="crypto",
        correlation_group="crypto_major",
        direction="long",
        state=LifecycleState.CLOSED,
        entry_price=50000.0,
        initial_stop_loss=48000.0,
        current_stop_loss=48000.0,
        r_plan_usd=200.0,
        planned_notional_usd=5000.0,
        subaccount_capital_usd=20000.0,
        assumed_spread_bps=2.0,
        fee_rate=0.0005,
        slippage_bps=1.0,
        overnight_cost_daily_bps=0.0,
        avg_entry_price=50000.0,
        remaining_qty=0.0,
        initial_filled_qty=0.1,
        realized_pnl_usd=pnl,
        entered_at_utc="2026-11-20T00:00:00Z",
        published_at_utc="2026-11-20T00:00:00Z",
        closed_at_utc="2026-11-21T00:00:00Z",
        exit_price=51000.0,
        exit_reason="take_profit",
    )


def test_merge_single_ledger_never_zeros_realized_pnl_from_empty_local() -> None:
    """Reproduce exact commit e4f9cf8c4 scenario: empty local ledger merged with populated remote."""
    remote = {
        "strategy_realized_pnl": {"S2": 120.5, "S3": -30.25, "L1": 400.0, "L2": 0.0, "L3": 34.8958, "L4": 0.0},
        "retired_short_term_realized_pnl": -16.2423,
        "peak_equity_usd": 103500.0,
        "trades": {
            "SIG-1": {"signal_id": "SIG-1", "strategy": "S2", "state": "closed", "realized_pnl_usd": 120.5},
            "SIG-2": {"signal_id": "SIG-2", "strategy": "S3", "state": "closed", "realized_pnl_usd": -30.25},
            "SIG-3": {"signal_id": "SIG-3", "strategy": "L1", "state": "closed", "realized_pnl_usd": 400.0},
            "SIG-4": {"signal_id": "SIG-4", "strategy": "L3", "state": "closed", "realized_pnl_usd": 34.8958},
            "SIG-S1": {"signal_id": "SIG-S1", "strategy": "S1", "state": "closed", "realized_pnl_usd": -16.2423},
        },
        "fills": [],
    }
    empty_local = {
        "strategy_realized_pnl": {"S2": 0.0, "S3": 0.0, "L1": 0.0, "L2": 0.0, "L3": 0.0, "L4": 0.0},
        "retired_short_term_realized_pnl": 0.0,
        "peak_equity_usd": 100000.0,
        "trades": {
            "SIG-NEW": {"signal_id": "SIG-NEW", "strategy": "S2", "state": "active", "realized_pnl_usd": 0.0},
        },
        "fills": [],
    }
    merged = _merge_single_ledger(remote, empty_local)
    assert merged["strategy_realized_pnl"]["S2"] == pytest.approx(120.5)
    assert merged["strategy_realized_pnl"]["S3"] == pytest.approx(-30.25)
    assert merged["strategy_realized_pnl"]["L1"] == pytest.approx(400.0)
    assert merged["strategy_realized_pnl"]["L3"] == pytest.approx(34.8958)
    assert merged["retired_short_term_realized_pnl"] == pytest.approx(-16.2423)
    assert merged["peak_equity_usd"] == pytest.approx(103500.0)
    assert "SIG-NEW" in merged["trades"] and "SIG-1" in merged["trades"]


def test_ledger_from_dict_reconciles_zeroed_strategy_realized_pnl() -> None:
    """Loading a corrupted ledgers_state.json with zeroed strategy_realized_pnl must restore exact sums."""
    cfg = load_config()
    t1 = _closed_trade("SIG-20261120-0001", "L1", 312.5)
    t2 = _closed_trade("SIG-20261125-0002", "S1", -16.25)
    corrupted = {
        "strategy_realized_pnl": {"S2": 0.0, "S3": 0.0, "L1": 0.0, "L2": 0.0, "L3": 0.0, "L4": 0.0},
        "retired_short_term_realized_pnl": 0.0,
        "peak_equity_usd": 100000.0,
        "trades": {t1.signal_id: t1.to_dict(), t2.signal_id: t2.to_dict()},
        "fills": [],
    }
    led = Ledger.from_dict(corrupted, cfg)
    assert led.strategy_realized_pnl["L1"] == pytest.approx(312.5)
    assert led.retired_short_term_realized_pnl == pytest.approx(-16.25)
    assert led.compute_equity({}) == pytest.approx(100000.0 + 312.5 - 16.25)


def test_simulation_engine_load_state_refuses_corrupt_ledger_file(tmp_path: Path) -> None:
    """Corrupt ledgers_state.json must raise instead of silently starting an empty ledger."""
    cfg = load_config()
    (tmp_path / "ledgers_state.json").write_text("{corrupt json", encoding="utf-8")
    eng = SimulationEngine(cfg, out_dir=tmp_path)
    with pytest.raises(RuntimeError, match="Refusing to start with empty ledger"):
        eng.load_state()


def test_data_sync_refuses_empty_v2_or_strategy_state_overwrite() -> None:
    """Newer timestamp on a blank/reset state must never overwrite a populated state."""
    remote_v2 = {
        "updated_at_utc": "2027-01-01T04:00:00Z",
        "engine1": {"trades": [{"a": 1}, {"a": 2}], "closed_positions": [{"c": 1}], "last_step_utc": "2027-01-01T04:00:00Z"},
        "engine2": {"trades": [{"b": 1}], "closed_positions": []},
    }
    reset_local_v2 = {
        "updated_at_utc": "2027-01-02T04:00:00Z",
        "engine1": {"trades": [], "closed_positions": [], "last_step_utc": "2027-01-02T04:00:00Z"},
        "engine2": {"trades": [], "closed_positions": []},
    }
    merged_v2 = json.loads(merge_conflicted_content("v2_state.json", json.dumps(remote_v2), json.dumps(reset_local_v2)))
    assert len(merged_v2["engine1"]["trades"]) == 2

    remote_us = {"trades": [{"id": 1}, {"id": 2}], "last_bar_date": "2026-12-31", "updated_at_utc": "2026-12-31T22:00:00Z"}
    reset_us = {"trades": [], "last_bar_date": "2027-01-02", "updated_at_utc": "2027-01-02T22:00:00Z"}
    merged_us = json.loads(
        merge_conflicted_content("strategies/us_allweather_state.json", json.dumps(remote_us), json.dumps(reset_us))
    )
    assert len(merged_us["trades"]) == 2


def test_archive_settle_v1_restores_zeroed_prior_closed_trades(tmp_path: Path) -> None:
    """archive_and_settle_v1 must recover zeroed prior closed trades and satisfy both equations."""
    cfg = load_config()
    eng = SimulationEngine(cfg, out_dir=tmp_path)
    t_prior = _closed_trade("SIG-20261120-0001", "L1", 508.9035)
    t_active = TradeRecord(
        signal_id="SIG-20261218-0001",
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
        entered_at_utc="2026-12-18T00:00:00Z",
        published_at_utc="2026-12-18T00:00:00Z",
    )
    eng.ledger.trades[t_prior.signal_id] = t_prior
    eng.ledger.trades[t_active.signal_id] = t_active
    eng.latest_marks["BTCUSDT"] = 52000.0
    # Simulate e4f9cf8c4 corruption: strategy_realized_pnl zeroed before save
    eng.ledger.strategy_realized_pnl["L1"] = 0.0
    eng.save_state("2026-12-19T07:00:00Z")

    report = archive_and_settle_v1(
        data_dir=tmp_path,
        now_utc=datetime(2026, 12, 19, 8, 0, tzinfo=timezone.utc),
        price_overrides={"BTCUSDT": 52000.0},
    )
    # Must include BOTH prior closed trade (+508.9035) AND newly settled active trade (~+196)
    assert report["v1_total_realized_pnl_usd"] > 690.0
    assert report["final_settled_equity_usd"] == pytest.approx(
        100000.0 + report["v1_total_realized_pnl_usd"], abs=1e-4
    )


def test_v2_dashboard_closed_plus_unrealized_equals_net_pnl_exact() -> None:
    """Both Engine 1 and Engine 2 (including carry scale-down) must reconcile closed + open_unrealized == net_pnl."""
    t0 = datetime(2026, 12, 19, 4, 5, tzinfo=timezone.utc)
    snap0 = _make_snapshot(t0, n_coins=24, spot_uptrend_count=2, high_carry_syms={"BTCUSDT", "ETHUSDT"})
    e1 = create_initial_engine1_state(50000.0, t0.strftime("%Y-%m-%dT%H:%M:%SZ"))
    e2 = create_initial_engine2_state(50000.0, t0.strftime("%Y-%m-%dT%H:%M:%SZ"))

    step_engine1(e1, snap0, now_utc=t0, force_initial_rebalance=True)
    step_engine2(e2, snap0, now_utc=t0, force_initial=True)

    # Next day: shift spot uptrend count upward so carry must scale down (PARTIAL) & E1 trims/adds
    t1 = t0 + timedelta(days=1)
    snap1 = _make_snapshot(t1, n_coins=24, spot_uptrend_count=6, high_carry_syms={"BTCUSDT", "ETHUSDT"})
    step_engine1(e1, snap1, now_utc=t1)
    step_engine2(e2, snap1, now_utc=t1)

    verify_engine1_accounting(e1)
    verify_engine2_accounting(e2)

    v2_state = {
        "version": "2.0",
        "created_at_utc": t0.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "v1_handoff": {
            "v1_start_ts_utc": "2026-11-16T06:40:07Z",
            "v1_settled_at_utc": t0.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "v1_initial_capital_usd": 100000.0,
            "v2_start_equity_usd": 100000.0,
            "settled_positions_count": 0,
        },
        "engine1": e1,
        "engine2": e2,
        "v1_equity_points": [],
        "v2_equity_points": [],
    }
    dash = build_v2_dashboard_payload(v2_state, t1)
    closed = dash["closed_positions"]
    # No closed record may have realized_pnl_usd == None
    assert all(r["realized_pnl_usd"] is not None for r in closed)
    sum_closed = sum(float(r["realized_pnl_usd"]) for r in closed)
    s = dash["summary"]
    assert sum_closed == pytest.approx(s["v2_realized_pnl_usd"], abs=0.02)
    assert (s["v2_start_equity_usd"] + sum_closed + s["v2_unrealized_pnl_usd"]) == pytest.approx(
        s["total_equity_usd"], abs=0.02
    )


def test_us_books_satisfy_both_accounting_equations_with_entry_cost() -> None:
    """Both paper_book and us_allweather must satisfy Σ closed == realized and init + realized + unrealized == equity."""
    now = datetime(2026, 12, 21, 22, 0, tzinfo=timezone.utc)
    # 1. Generic paper book
    st = {
        "initial_capital_usd": 50000.0,
        "cash_usd": 50000.0,
        "equity_usd": 50000.0,
        "started_date": "2026-12-21",
        "last_bar_date": "2026-12-23",
        "engine_main": empty_engine("主帳", 50000.0),
        "trades": [],
        "equity_points": [],
    }
    buy(st, "engine_main", "SPY", 100.0, 400.0, 0.0003, "2026-12-21T21:00:00Z", "2026-12-21", "買進")
    sell(st, "engine_main", "SPY", 40.0, 412.0, 0.0003, "2026-12-22T14:30:00Z", "2026-12-22", "減碼")
    buy(st, "engine_main", "GLD", 50.0, 240.0, 0.0003, "2026-12-22T14:30:00Z", "2026-12-22", "買進黃金")
    mark_book(st, {"SPY": 415.0, "GLD": 238.0})
    verify_book_accounting(st)
    ledger = build_generic_strategy_ledger(
        st,
        {"strategy_id": "test-strat", "name_zh": "測試策略"},
        now,
    )
    sum_closed = sum(float(r["realized_pnl_usd"]) for r in ledger["closed_positions"])
    sum_unreal = sum(
        float(p["unrealized_pnl_usd"]) for p in ledger["positions"] if p["symbol"] != "CASH"
    )
    assert sum_closed == pytest.approx(ledger["realized_pnl_usd"], abs=0.02)
    assert sum_unreal == pytest.approx(ledger["unrealized_pnl_usd"], abs=0.02)
    assert (50000.0 + sum_closed + sum_unreal) == pytest.approx(ledger["equity_usd"], abs=0.02)

    # 2. US All-Weather dual engine
    aw_cfg = load_us_aw_cfg()
    aw = create_us_aw_state(aw_cfg, now)
    _buy(aw, "engine_a", "SPY", 50.0, 400.0, 0.0003, "2026-12-21T21:00:00Z", "2026-12-21", "買進")
    _sell(aw, "engine_a", "SPY", 20.0, 410.0, 0.0003, "2026-12-22T14:30:00Z", "2026-12-22", "減倉")
    _buy(aw, "engine_b", "BIL", 100.0, 91.5, 0.0003, "2026-12-21T21:00:00Z", "2026-12-21", "停泊")
    mark_us_aw(aw, {"SPY": 412.0, "BIL": 91.6})
    verify_us_aw(aw)
    aw_ledger = build_us_allweather_ledger(aw, aw_cfg, now)
    aw_closed = sum(float(r["realized_pnl_usd"]) for r in aw_ledger["closed_positions"])
    aw_unreal = sum(
        float(p["unrealized_pnl_usd"]) for p in aw_ledger["positions"] if p["symbol"] != "CASH"
    )
    assert aw_closed == pytest.approx(aw_ledger["realized_pnl_usd"], abs=0.02)
    assert aw_unreal == pytest.approx(aw_ledger["unrealized_pnl_usd"], abs=0.02)
    assert (50000.0 + aw_closed + aw_unreal) == pytest.approx(aw_ledger["equity_usd"], abs=0.02)
