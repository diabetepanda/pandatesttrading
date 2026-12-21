"""美股防禦優先＋2x 科技／低 Beta 備援 模擬實盤帳本。"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any

import yaml

from src.strategy_desk.indicators import equal_weight_momentum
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
    cfg_path = path or Path(__file__).resolve().parents[2] / "config" / "defense_first.yaml"
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8"))


def compute_signal(history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> dict[str, Any]:
    lookbacks = list(cfg["momentum_lookbacks"])
    park = str(cfg["park_symbol"])
    rank_weights = [float(x) for x in cfg["rank_weights"]]
    defensive = list(cfg["defensive_universe"])
    bil_bars = slice_to(history.get(park) or [], asof)
    bil_mom = equal_weight_momentum(closes_of(bil_bars), lookbacks)

    rows: list[dict[str, Any]] = []
    scored: list[dict[str, Any]] = []
    for sym in defensive + ["QLD", "BTAL", park]:
        bars = slice_to(history.get(sym) or [], asof)
        mom = equal_weight_momentum(closes_of(bars), lookbacks)
        row = {
            "symbol": sym,
            "name_zh": SYMBOL_ZH.get(sym, sym),
            "close": round(float(bars[-1]["close"]), 4) if bars else None,
            "momentum_score": round(mom, 6) if mom is not None else None,
            "eligible": bool(mom is not None and bil_mom is not None and mom >= bil_mom),
        }
        rows.append(row)
        if sym in defensive:
            scored.append(row)

    scored.sort(key=lambda r: float(r["momentum_score"] if r["momentum_score"] is not None else -999), reverse=True)
    qld_mom = next((r["momentum_score"] for r in rows if r["symbol"] == "QLD"), None)
    btal_mom = next((r["momentum_score"] for r in rows if r["symbol"] == "BTAL"), None)
    btal_ok = bool(btal_mom is not None and bil_mom is not None and float(btal_mom) > float(bil_mom))

    target: dict[str, float] = {}
    notes: list[str] = []
    for i, row in enumerate(scored):
        slot = rank_weights[i]
        mom = row["momentum_score"]
        beat_bil = bool(mom is not None and bil_mom is not None and float(mom) >= float(bil_mom))
        if beat_bil:
            target[row["symbol"]] = target.get(row["symbol"], 0.0) + slot
            notes.append(f"第 {i+1} 強 {row['name_zh']} 配 {slot:.0%}")
        else:
            half = slot / 2.0
            target["QLD"] = target.get("QLD", 0.0) + half
            if btal_ok:
                target["BTAL"] = target.get("BTAL", 0.0) + half
                notes.append(f"{row['name_zh']} 動能低於 BIL，一半改 QLD、一半改 BTAL")
            else:
                target["QLD"] = target.get("QLD", 0.0) + half
                notes.append(f"{row['name_zh']} 動能低於 BIL，且 BTAL 未贏 BIL，該份額全部改放 QLD")

    target = normalize_weights(target, park=park)
    assert_weights_sum_to_one(target)
    return {
        "asof_date": asof,
        "candidates": rows,
        "rank_order": [r["symbol"] for r in scored],
        "bil_momentum": round(bil_mom, 6) if bil_mom is not None else None,
        "qld_momentum": qld_mom,
        "btal_momentum": btal_mom,
        "btal_beats_bil": btal_ok,
        "raw_target_weights": target,
        "target_weights": target,
        "reason_zh": "；".join(notes) if notes else "防禦池動能不足，轉入股票備援",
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
