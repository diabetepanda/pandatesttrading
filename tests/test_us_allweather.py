"""Unit tests for 5 檔全天候雙引擎：訊號、平滑死區、帳本恆等式與啟動資金。"""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

import pytest

from src.strategy_desk.indicators import rsi_wilder, sma, vol_adjusted_momentum
from src.strategy_desk.ledger import build_crypto_v2_ledger, build_us_allweather_ledger
from src.strategy_desk.runner import run_update
from src.strategy_desk.us_allweather import (
    compute_engine_a_signal,
    compute_engine_b_signal,
    initialize_live_book,
    load_config,
    smooth_engine_a_weights,
    step_to_latest,
    verify_accounting,
)


def _bars_from_closes(closes: list[float], start: str = "2025-01-02") -> list[dict]:
    # Generate weekday-like sequential dates (not real calendar; engine only needs ordered dates).
    y, m, d = [int(x) for x in start.split("-")]
    rows = []
    day = 0
    i = 0
    while i < len(closes):
        dt = datetime(y, m, d) 
        # naive increment
        from datetime import timedelta

        cur = datetime(y, m, d) + timedelta(days=day)
        day += 1
        if cur.weekday() >= 5:
            continue
        px = float(closes[i])
        rows.append(
            {
                "date": cur.strftime("%Y-%m-%d"),
                "open": px,
                "high": px,
                "low": px,
                "close": px,
                "adj_close": px,
                "dividend": 0.0,
            }
        )
        i += 1
    return rows


def _trend(n: int, start: float, step: float) -> list[float]:
    return [start + i * step for i in range(n)]


def _history_base() -> dict[str, list[dict]]:
    n = 260
    return {
        "GLD": _bars_from_closes(_trend(n, 100, 0.4)),
        "DBC": _bars_from_closes(_trend(n, 20, 0.01)),
        "SPY": _bars_from_closes(_trend(n, 400, 0.3)),
        "EWT": _bars_from_closes(_trend(n, 50, 0.02)),
        "TLT": _bars_from_closes(_trend(n, 90, -0.05)),
        "BIL": _bars_from_closes(_trend(n, 91, 0.01)),
        "QQQ": _bars_from_closes(_trend(n, 350, 0.25)),
        "IWM": _bars_from_closes(_trend(n, 180, 0.05)),
    }


def test_sma_and_momentum_and_rsi_basic() -> None:
    xs = [float(i) for i in range(1, 31)]
    assert sma(xs, 5) == pytest.approx(28.0)
    mom = vol_adjusted_momentum(xs, 20)
    assert mom is not None and mom > 0
    rsi = rsi_wilder(xs, 2)
    assert rsi is not None and rsi > 90


def test_engine_a_picks_top_momentum_and_bil_or_cash() -> None:
    cfg = load_config()
    hist = _history_base()
    asof = hist["SPY"][-1]["date"]
    sig = compute_engine_a_signal(hist, asof, cfg)
    assert sig["pick"] in cfg["engine_a"]["universe"]
    assert sig["target_weights"][sig["pick"]] == 1.0

    # Force all names below MA by crashing last prices.
    crashed = _history_base()
    for sym in cfg["engine_a"]["universe"]:
        crashed[sym][-1]["close"] = crashed[sym][-1]["adj_close"] = 1.0
        crashed[sym][-1]["open"] = 1.0
    # BIL still rising -> park BIL
    sig2 = compute_engine_a_signal(crashed, asof, cfg)
    assert sig2["pick"] == "BIL"

    crashed["BIL"] = _bars_from_closes([91.0] * 260)
    sig3 = compute_engine_a_signal(crashed, crashed["SPY"][-1]["date"], cfg)
    assert sig3["pick"] == "CASH"
    assert sig3["target_weights"] == {}


def test_engine_a_smooth_and_deadband() -> None:
    w = smooth_engine_a_weights({"GLD": 1.0}, {"SPY": 1.0}, 0.2, 0.02)
    assert w["GLD"] == pytest.approx(0.8)
    assert w["SPY"] == pytest.approx(0.2)
    # Change of 1% stays inside 2% deadband.
    w2 = smooth_engine_a_weights({"GLD": 0.50}, {"GLD": 0.55}, 0.2, 0.02)
    assert w2["GLD"] == pytest.approx(0.50)


def test_engine_b_entry_exit_and_max_two() -> None:
    cfg = load_config()
    hist = _history_base()
    asof = hist["SPY"][-1]["date"]
    # Make SPY and QQQ oversold: last two days drop hard but stay above 200MA.
    for sym in ("SPY", "QQQ", "IWM"):
        hist[sym][-2]["close"] = hist[sym][-2]["adj_close"] = hist[sym][-3]["close"] * 0.99
        hist[sym][-1]["close"] = hist[sym][-1]["adj_close"] = hist[sym][-2]["close"] * 0.90
        hist[sym][-1]["open"] = hist[sym][-1]["close"]
    sig = compute_engine_b_signal(hist, asof, cfg, [])
    assert len(sig["entry_symbols"]) <= 2
    assert len(sig["next_holdings"]) <= 2
    if sig["entry_symbols"]:
        # Lowest RSI first
        rsi_map = {r["symbol"]: r["rsi2"] for r in sig["candidates"]}
        entries = sig["entry_symbols"]
        if len(entries) == 2:
            assert rsi_map[entries[0]] <= rsi_map[entries[1]]

    # Exit when close > 5MA
    held = sig["next_holdings"][:1] or ["SPY"]
    hist2 = _history_base()
    sig_exit = compute_engine_b_signal(hist2, hist2["SPY"][-1]["date"], cfg, held)
    assert held[0] in sig_exit["exit_symbols"] or held[0] not in sig_exit["next_holdings"]


def test_initialize_keeps_50000_and_identity() -> None:
    cfg = load_config()
    hist = _history_base()
    now = datetime(2026, 12, 21, 8, 0, tzinfo=timezone.utc)
    state = initialize_live_book(hist, cfg, now)
    assert state["initial_capital_usd"] == 50000.0
    assert state["initialized"] is True
    err = verify_accounting(state)
    assert err < 1e-6
    # Costs make equity slightly below 50k, never reset upward by fake pnl.
    assert state["equity_usd"] <= 50000.0 + 1e-6
    assert state["equity_usd"] > 49000.0
    ledger = build_us_allweather_ledger(state, cfg, now)
    assert ledger["name_zh"] == "5 檔全天候雙引擎"
    assert "A_DBC" not in ledger["name_zh"]
    assert ledger["rules"]["backtest_reference"]["is_cagr_pct"] == 5.75
    assert ledger["rules"]["backtest_reference"]["oos_sharpe"] == 1.46


def test_step_does_not_reset_capital(tmp_path: Path) -> None:
    cfg = load_config()
    hist = _history_base()
    now = datetime(2026, 12, 21, 8, 0, tzinfo=timezone.utc)
    out = tmp_path / "data"
    res1 = run_update(out, history=hist, now_utc=now)
    eq1 = res1["equity_usd"]
    # Append one more session with small drift.
    for sym, bars in hist.items():
        last = dict(bars[-1])
        last["date"] = "2026-12-22"
        last["open"] = last["close"]
        last["close"] = last["close"] * 1.001
        last["adj_close"] = last["close"]
        bars.append(last)
    res2 = run_update(out, history=hist, now_utc=datetime(2026, 12, 22, 22, 0, tzinfo=timezone.utc))
    assert res2["action"] == "updated"
    assert res2["state"]["initial_capital_usd"] == 50000.0
    assert res2["equity_usd"] != 0
    # Book continues; does not snap back to 50,000.
    assert abs(res2["state"]["equity_usd"] - 50000.0) > 1e-6 or abs(eq1 - 50000.0) > 1e-6
    verify_accounting(res2["state"])


def test_crypto_adapter_preserves_v2_equity() -> None:
    dash = {
        "updated_at_utc": "2026-12-21T05:15:07Z",
        "updated_at_taipei": "2026/12/21 13:15",
        "summary": {
            "total_equity_usd": 101829.37,
            "v1_initial_capital_usd": 100000.0,
            "v2_start_equity_usd": 102265.69,
            "since_day1_net_pnl_usd": 1829.37,
            "since_day1_return_pct": 1.83,
        },
        "equity_curve": {
            "points": [
                {"ts_utc": "2026-11-16T06:40:07Z", "total_equity_usd": 100000.0},
                {"ts_utc": "2026-12-21T05:15:07Z", "total_equity_usd": 101829.37},
            ]
        },
        "engine1": {"name_zh": "加密強弱配對合約（每日 1/7 平滑）", "equity_usd": 51187.74, "n_long": 8, "n_short": 8, "positions": []},
        "engine2": {"name_zh": "加密現貨 50 日均線＋閒錢套利", "equity_usd": 50641.63, "n_spot": 1, "n_carry": 0, "spot_positions": [], "carry_positions": []},
        "today_summary": {},
        "v1_handoff": {},
    }
    ledger = build_crypto_v2_ledger(dash)
    assert ledger["initial_capital_usd"] == 100000.0
    assert ledger["equity_usd"] == 101829.37
    assert ledger["pnl_usd"] == 1829.37
    assert ledger["preserved_v2_start_equity_usd"] == 102265.69
    assert ledger["n_positions"] == 17
