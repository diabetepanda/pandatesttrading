"""純美股零槓桿・動態宏觀配置 模擬實盤帳本。"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any

import yaml

from src.strategy_desk.indicators import equal_weight_momentum, inverse_vol_weights, realized_vol, sma
from src.strategy_desk.paper_book import (
    align_calendar,
    append_equity_point,
    assert_weights_sum_to_one,
    average_weight_maps,
    close_prices_on,
    closes_of,
    credit_dividends,
    empty_engine,
    launch_note,
    mark_portfolio,
    normalize_weights,
    now_iso,
    open_prices_on,
    push_rolling_batch,
    rebalance_engine_to_weights,
    slice_to,
    spy_calendar,
    verify_book_accounting,
)
from src.strategy_desk.symbols import SYMBOL_ZH

ENGINE_KEY = "engine_main"


def load_config(path: Path | None = None) -> dict[str, Any]:
    cfg_path = path or Path(__file__).resolve().parents[2] / "config" / "macro_alloc.yaml"
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8"))


def compute_signal(history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> dict[str, Any]:
    lookbacks = list(cfg["momentum_lookbacks"])
    vol_n = int(cfg["vol_lookback"])
    ma_n = int(cfg["trend_ma"])
    top_n = int(cfg["top_n"])
    park = str(cfg["park_symbol"])
    universe = list(cfg["universe"])

    rows: list[dict[str, Any]] = []
    scored: list[dict[str, Any]] = []
    for sym in universe:
        bars = slice_to(history.get(sym) or [], asof)
        closes = closes_of(bars)
        mom = equal_weight_momentum(closes, lookbacks)
        vol = realized_vol(closes, vol_n)
        ma = sma(closes, ma_n)
        last = closes[-1] if closes else None
        row = {
            "symbol": sym,
            "name_zh": SYMBOL_ZH.get(sym, sym),
            "close": round(float(bars[-1]["close"]), 4) if bars else None,
            "momentum_score": round(mom, 6) if mom is not None else None,
            "vol_20": round(vol, 6) if vol is not None else None,
            "ma126": round(ma, 4) if ma is not None else None,
            "above_ma126": bool(last is not None and ma is not None and last >= ma),
            "eligible": mom is not None,
        }
        rows.append(row)
        if mom is not None:
            scored.append(row)

    scored.sort(key=lambda r: float(r["momentum_score"]), reverse=True)
    picks = scored[:top_n]
    target: dict[str, float] = {}
    notes: list[str] = []
    if picks:
        vols = {r["symbol"]: float(r["vol_20"] or 0.0) for r in picks}
        raw = inverse_vol_weights(vols)
        for r in picks:
            w = float(raw.get(r["symbol"]) or 0.0)
            if r["above_ma126"]:
                target[r["symbol"]] = target.get(r["symbol"], 0.0) + w
                notes.append(f"{r['name_zh']} 入選且站上 126 日均線，權重 {w:.1%}")
            else:
                target[park] = target.get(park, 0.0) + w
                notes.append(f"{r['name_zh']} 入選但收盤低於 126 日均線，該份額改放 BIL")
        if len(picks) < top_n:
            target[park] = target.get(park, 0.0) + (1.0 - sum(target.values()))
    else:
        target = {park: 1.0}
        notes.append("宏觀池動能不足，停泊超短債 BIL")

    target = normalize_weights(target, park=park)
    assert_weights_sum_to_one(target)
    return {
        "asof_date": asof,
        "candidates": rows,
        "picks": [r["symbol"] for r in picks],
        "raw_target_weights": target,
        "target_weights": target,
        "reason_zh": "；".join(notes),
    }


def create_initial_state(cfg: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    cap = float(cfg["initial_capital_usd"])
    return {
        "version": "1.0",
        "strategy_id": cfg["strategy_id"],
        "created_at_utc": now_iso(now_utc),
        "started_date": cfg["start_date"],
        "initial_capital_usd": cap,
        "cash_usd": cap,
        "equity_usd": cap,
        "peak_equity_usd": cap,
        "max_drawdown_pct": 0.0,
        ENGINE_KEY: empty_engine(cfg.get("engine_name_zh") or cfg["name_zh"], cap),
        "rolling_batches": [],
        "last_bar_date": None,
        "pending": None,
        "trades": [],
        "dividends": [],
        "equity_points": [],
        "initialized": False,
        "launch_fill_note_zh": "",
    }


def _backfill_batches(history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> list[dict[str, float]]:
    n = int(cfg["rolling_batches"])
    dates = [d for d in spy_calendar(history) if d <= asof][-n:]
    return [dict(compute_signal(history, d, cfg)["raw_target_weights"]) for d in dates]


def initialize_live_book(history: dict[str, list[dict[str, Any]]], cfg: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    state = create_initial_state(cfg, now_utc)
    asof = align_calendar(history)
    ts = now_iso(now_utc)
    cost_rate = float(cfg["cost_bps"]) / 10000.0
    batches = _backfill_batches(history, asof, cfg)
    smoothed = average_weight_maps(batches, park=str(cfg["park_symbol"]))
    sig = compute_signal(history, asof, cfg)
    sig["target_weights"] = smoothed
    prices = close_prices_on(history, asof)
    rebalance_engine_to_weights(state, ENGINE_KEY, smoothed, prices, cost_rate, ts, asof, "啟動日依 21 批滾動平滑目標寫入起始持倉")
    state[ENGINE_KEY]["last_signal"] = sig
    state[ENGINE_KEY]["target_weights"] = smoothed
    state["rolling_batches"] = batches
    mark_portfolio(state, prices)
    state["last_bar_date"] = asof
    state["initialized"] = True
    state["launch_fill_note_zh"] = launch_note(cfg, asof)
    append_equity_point(state, ts, asof)
    verify_book_accounting(state, prices)
    return state


def queue_signals(state: dict[str, Any], history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> None:
    sig = compute_signal(history, asof, cfg)
    batches = push_rolling_batch(state.get("rolling_batches") or [], sig["raw_target_weights"], int(cfg["rolling_batches"]))
    smoothed = average_weight_maps(batches, park=str(cfg["park_symbol"]))
    sig["target_weights"] = smoothed
    state["rolling_batches"] = batches
    state[ENGINE_KEY]["last_signal"] = sig
    state[ENGINE_KEY]["target_weights"] = smoothed
    state["pending"] = {"signal_date": asof, "weights": smoothed, "reason_zh": sig["reason_zh"] + "；21 批每日滾動平滑後次日開盤換倉"}


def execute_pending(state: dict[str, Any], history: dict[str, list[dict[str, Any]]], date: str, cost_rate: float, ts: str) -> None:
    pending = state.get("pending")
    if not pending:
        return
    opens = open_prices_on(history, date)
    credit_dividends(state, history, date, ts)
    rebalance_engine_to_weights(state, ENGINE_KEY, pending.get("weights") or {}, opens, cost_rate, ts, date, pending.get("reason_zh") or "次日開盤調倉")
    state["pending"] = None
    mark_portfolio(state, close_prices_on(history, date) or opens)


def step_to_latest(state: dict[str, Any], history: dict[str, list[dict[str, Any]]], cfg: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    if not state.get("initialized"):
        return initialize_live_book(history, cfg, now_utc)
    dates = spy_calendar(history)
    last = state.get("last_bar_date")
    pending_dates = [d for d in dates if last is None or d > last]
    cost_rate = float(cfg["cost_bps"]) / 10000.0
    ts = now_iso(now_utc)
    for date in pending_dates:
        if state.get("pending"):
            execute_pending(state, history, date, cost_rate, ts)
        closes = close_prices_on(history, date)
        mark_portfolio(state, closes)
        queue_signals(state, history, date, cfg)
        state["last_bar_date"] = date
        append_equity_point(state, ts, date)
        verify_book_accounting(state, closes)
    if not pending_dates and state.get("last_bar_date"):
        closes = close_prices_on(history, state["last_bar_date"])
        mark_portfolio(state, closes)
        verify_book_accounting(state, closes)
    return state
