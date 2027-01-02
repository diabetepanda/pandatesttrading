"""Tests for the independent AI Short-Term Trading desk ledger and UI."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from src.ai_shortterm.ledger import (
    DEFAULT_INITIAL_CAPITAL_USD,
    LEDGER_SCHEMA_VERSION,
    MAX_SHORT_TERM_HOLD_MINUTES,
    SHORT_TERM_TIMEFRAMES,
    close_position,
    create_empty_ledger,
    load_ledger,
    mark_to_market,
    open_position,
    save_ledger,
    validate_ledger,
)

ROOT = Path(__file__).resolve().parent.parent


def test_seed_ledger_is_clean_isolated_and_unfabricated() -> None:
    ledger = load_ledger(ROOT / "data" / "ai_shortterm" / "ledger.json")
    validate_ledger(ledger)
    assert ledger["schema"] == LEDGER_SCHEMA_VERSION
    assert ledger["isolated_from_main_strategies"] is True
    assert ledger["auto_execution"] is False
    assert ledger["short_term_only"] is True
    assert float(ledger["initial_capital_usd"]) == DEFAULT_INITIAL_CAPITAL_USD == 100_000.0
    # 兩條對帳等式必須嚴格成立：逐筆加總＝已實現、初始＋已實現＋未實現＝淨值
    closed_sum = sum(float(t["net_pnl_usd"]) for t in ledger["closed_trades"])
    open_unreal_sum = sum(float(p["unrealized_pnl_usd"]) for p in ledger["open_positions"])
    assert closed_sum == pytest.approx(float(ledger["realized_pnl_usd"]), abs=1e-4)
    assert open_unreal_sum == pytest.approx(float(ledger["unrealized_pnl_usd"]), abs=1e-4)
    assert float(ledger["initial_capital_usd"]) + float(ledger["realized_pnl_usd"]) + float(ledger["unrealized_pnl_usd"]) == pytest.approx(
        float(ledger["equity_usd"]), abs=1e-4
    )
    assert float(ledger["cash_usd"]) + float(ledger["margin_used_usd"]) + float(ledger["unrealized_pnl_usd"]) == pytest.approx(
        float(ledger["equity_usd"]), abs=1e-4
    )
    assert ledger["data_timeframe"]["active_interval"] == "1m"
    assert ledger["data_timeframe"]["shortest_adapter_interval"] == "1m"
    assert ledger["data_timeframe"]["shortest_active_schedule_interval"] == "4h"
    assert ledger["data_timeframe"]["has_tick_or_ms_data"] is False
    assert ledger["data_timeframe"]["supported_intervals"] == list(SHORT_TERM_TIMEFRAMES)


def test_independent_long_and_short_lifecycle_and_cost_accounting(tmp_path: Path) -> None:
    ledger = create_empty_ledger(now_utc="2026-12-28T07:00:00Z")

    # 1. Open LONG BTCUSDT on 15m
    ledger = open_position(
        ledger,
        symbol="BTCUSDT",
        display_name="BTC/USDT",
        direction="LONG",
        timeframe="15m",
        size_qty=0.2,
        entry_price=50_000.0,
        open_reason="15m 突破區間上緣且量能放大",
        planned_stop_loss=49_500.0,
        planned_take_profit=51_000.0,
        planned_hold_minutes=120,
        entry_fee_usd=5.0,
        entry_slippage_usd=2.5,
        opened_at_utc="2026-12-28T07:15:00Z",
    )
    assert len(ledger["open_positions"]) == 1
    pos_long = ledger["open_positions"][0]
    assert pos_long["opened_at_taipei"] == "2026/12/28 15:15:00"
    assert pos_long["planned_exit_horizon_zh"] == "預計 2 小時內出場"
    assert ledger["cash_usd"] == pytest.approx(89_992.5)
    assert ledger["margin_used_usd"] == pytest.approx(10_000.0)
    assert ledger["equity_usd"] == pytest.approx(99_992.5)
    assert ledger["unrealized_pnl_usd"] == pytest.approx(-7.5)

    # 2. Mark-to-market up to 50,800
    ledger = mark_to_market(ledger, {"BTCUSDT": 50_800.0}, now_utc="2026-12-28T07:45:00Z")
    assert ledger["open_positions"][0]["unrealized_pnl_usd"] == pytest.approx(152.5)
    assert ledger["equity_usd"] == pytest.approx(100_152.5)

    # 3. Close LONG at 51,000 (take profit)
    ledger = close_position(
        ledger,
        position_id=pos_long["position_id"],
        exit_price=51_000.0,
        actual_exit_reason="觸及預計停利",
        exit_fee_usd=5.1,
        exit_slippage_usd=2.4,
        closed_at_utc="2026-12-28T08:30:00Z",
    )
    assert ledger["open_positions"] == []
    assert len(ledger["closed_trades"]) == 1
    tr1 = ledger["closed_trades"][0]
    assert tr1["opened_at_taipei"] == "2026/12/28 15:15:00"
    assert tr1["closed_at_taipei"] == "2026/12/28 16:30:00"
    assert tr1["fee_usd"] == pytest.approx(10.1)
    assert tr1["slippage_usd"] == pytest.approx(4.9)
    assert tr1["gross_pnl_usd"] == pytest.approx(200.0)
    assert tr1["net_pnl_usd"] == pytest.approx(185.0)
    assert ledger["equity_usd"] == pytest.approx(100_185.0)
    assert ledger["cash_usd"] == pytest.approx(100_185.0)
    assert ledger["realized_pnl_usd"] == pytest.approx(185.0)

    # 4. Open SHORT ETHUSDT on 1m and close at a loss
    ledger = open_position(
        ledger,
        symbol="ETHUSDT",
        display_name="ETH/USDT",
        direction="SHORT",
        timeframe="1m",
        size_qty=2.0,
        entry_price=3_000.0,
        open_reason="1m 急拉背離跌破均價線",
        planned_stop_loss=3_040.0,
        planned_take_profit=2_940.0,
        planned_hold_minutes=45,
        entry_fee_usd=3.0,
        entry_slippage_usd=1.0,
        opened_at_utc="2026-12-28T09:00:00Z",
    )
    pid_short = ledger["open_positions"][0]["position_id"]
    ledger = close_position(
        ledger,
        position_id=pid_short,
        exit_price=3_040.0,
        actual_exit_reason="觸及預計停損",
        exit_fee_usd=3.04,
        exit_slippage_usd=0.96,
        closed_at_utc="2026-12-28T09:20:00Z",
    )
    tr2 = ledger["closed_trades"][0]
    assert tr2["gross_pnl_usd"] == pytest.approx(-80.0)
    assert tr2["fee_usd"] == pytest.approx(6.04)
    assert tr2["slippage_usd"] == pytest.approx(1.96)
    assert tr2["net_pnl_usd"] == pytest.approx(-88.0)
    assert ledger["realized_pnl_usd"] == pytest.approx(97.0)
    assert ledger["equity_usd"] == pytest.approx(100_097.0)
    assert ledger["total_fees_usd"] == pytest.approx(16.14)
    assert ledger["total_slippage_usd"] == pytest.approx(6.86)

    # Roundtrip persistence
    saved = save_ledger(tmp_path / "ledger.json", ledger)
    reloaded = load_ledger(saved)
    assert reloaded["equity_usd"] == pytest.approx(100_097.0)


@pytest.mark.parametrize("bad_tf", ["tick", "ms", "100ms", "1s", "5s", "1d", "1w", "1M"])
def test_rejects_unrealistic_hft_or_long_term_timeframes(bad_tf: str) -> None:
    ledger = create_empty_ledger(now_utc="2026-12-28T07:00:00Z")
    with pytest.raises(ValueError, match="timeframe"):
        open_position(
            ledger,
            symbol="BTCUSDT",
            direction="LONG",
            timeframe=bad_tf,
            size_qty=0.1,
            entry_price=50_000.0,
            open_reason="測試週期限制",
            planned_stop_loss=49_500.0,
            planned_take_profit=50_800.0,
            planned_hold_minutes=30,
        )


def test_rejects_long_hold_horizon_and_invalid_sl_tp_and_missing_reason() -> None:
    ledger = create_empty_ledger(now_utc="2026-12-28T07:00:00Z")

    # Rejects > 48h hold (no long-term positions)
    with pytest.raises(ValueError, match="planned_hold_minutes"):
        open_position(
            ledger,
            symbol="BTCUSDT",
            direction="LONG",
            timeframe="4h",
            size_qty=0.1,
            entry_price=50_000.0,
            open_reason="測試長線禁止",
            planned_stop_loss=49_000.0,
            planned_take_profit=52_000.0,
            planned_hold_minutes=MAX_SHORT_TERM_HOLD_MINUTES + 1,
        )

    # Rejects wrong-side stop loss on LONG
    with pytest.raises(ValueError, match="planned_stop_loss"):
        open_position(
            ledger,
            symbol="BTCUSDT",
            direction="LONG",
            timeframe="15m",
            size_qty=0.1,
            entry_price=50_000.0,
            open_reason="測試停損方向",
            planned_stop_loss=50_500.0,
            planned_take_profit=51_000.0,
            planned_hold_minutes=60,
        )

    # Rejects missing open_reason
    with pytest.raises(ValueError, match="open_reason"):
        open_position(
            ledger,
            symbol="BTCUSDT",
            direction="SHORT",
            timeframe="15m",
            size_qty=0.1,
            entry_price=50_000.0,
            open_reason="   ",
            planned_stop_loss=50_500.0,
            planned_take_profit=49_000.0,
            planned_hold_minutes=60,
        )

    # Rejects ledger claiming tick/ms data
    tampered = create_empty_ledger(now_utc="2026-12-28T07:00:00Z")
    tampered["data_timeframe"]["has_tick_or_ms_data"] = True
    with pytest.raises(ValueError, match="has_tick_or_ms_data"):
        validate_ledger(tampered)


def test_isolated_from_existing_seven_strategies_and_ui_wiring() -> None:
    reg = json.loads((ROOT / "assets" / "strategies_registry.json").read_text(encoding="utf-8"))
    assert len(reg["strategies"]) == 7
    assert all(s["id"] != "ai-shortterm-desk" for s in reg["strategies"])

    idx_html = (ROOT / "index.html").read_text(encoding="utf-8")
    macro_html = (ROOT / "macro.html").read_text(encoding="utf-8")
    aist_js = (ROOT / "assets" / "ai_shortterm.js").read_text(encoding="utf-8")
    aist_css = (ROOT / "assets" / "ai_shortterm.css").read_text(encoding="utf-8")

    assert 'href="#/ai-shortterm"' in idx_html
    assert "AI 短線交易" in idx_html
    assert 'id="view-ai-shortterm"' in idx_html
    assert 'id="aist-kline-mobile-modal"' in idx_html
    assert "assets/ai_shortterm.js" in idx_html
    assert "assets/ai_shortterm.css" in idx_html

    assert 'href="./index.html#/ai-shortterm"' in macro_html
    assert "AI 短線交易" in macro_html
    assert "assets/ai_shortterm.css" in macro_html

    assert 'parts[0] === "ai-shortterm"' in aist_js

    for required_label in (
        "帳戶淨值",
        "總損益（扣成本）",
        "目前持倉",
        "歷史短線成交",
        "為什麼開這筆",
        "預計停損",
        "預計停利",
        "預計多久內出場",
        "實際出場原因",
        "手續費",
        "滑價",
        "扣成本後的損益",
        "台北時間",
        "無逐筆 / 毫秒級資料・非毫秒級高頻",
        "LightweightCharts",
        "data-api.binance.vision/api/v3/klines",
        "與 Binance 原始資料核對：一致",
        "與 Binance 原始資料核對：不一致",
    ):
        assert required_label in aist_js, f"Missing UI label in ai_shortterm.js: {required_label}"

    assert ".aist-stats-grid" in aist_css
    assert "@media (max-width: 720px)" in aist_css
