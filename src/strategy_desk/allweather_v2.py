"""純美股零槓桿・8 檔全天候 V2（資金複用版）模擬實盤帳本。

與既有「5 檔全天候雙引擎」並列，方便對照。不改寫 V1 帳本。
"""

from __future__ import annotations

from datetime import datetime
from pathlib import Path
from typing import Any

import yaml

from src.strategy_desk.indicators import rsi_wilder, sma, vol_adjusted_momentum
from src.strategy_desk.paper_book import (
    align_calendar,
    append_equity_point,
    assert_weights_sum_to_one,
    close_prices_on,
    closes_of,
    credit_dividends,
    empty_engine,
    launch_note,
    mark_portfolio,
    normalize_weights,
    now_iso,
    open_prices_on,
    rebalance_engine_to_weights,
    slice_to,
    spy_calendar,
    verify_book_accounting,
)
from src.strategy_desk.symbols import SYMBOL_ZH
from src.strategy_desk.us_allweather import smooth_engine_a_weights

TREND_KEY = "engine_trend"
CRASH_KEY = "engine_crash"


def load_config(path: Path | None = None) -> dict[str, Any]:
    cfg_path = path or Path(__file__).resolve().parents[2] / "config" / "us_allweather_v2.yaml"
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8"))


def _park_symbol(history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> str:
    gld = slice_to(history.get("GLD") or [], asof)
    closes = closes_of(gld)
    ma = sma(closes, int(cfg["trend"]["trend_ma"]))
    mom = vol_adjusted_momentum(closes, int(cfg["trend"]["momentum_lookback"]))
    last = closes[-1] if closes else None
    if last is not None and ma is not None and mom is not None and last > ma and mom > 0:
        return "GLD"
    return str(cfg["park_symbol"])


def compute_trend_signal(history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> dict[str, Any]:
    t = cfg["trend"]
    universe = list(t["universe"])
    rows: list[dict[str, Any]] = []
    eligible: list[dict[str, Any]] = []
    for sym in universe:
        bars = slice_to(history.get(sym) or [], asof)
        closes = closes_of(bars)
        last = closes[-1] if closes else None
        ma = sma(closes, int(t["trend_ma"]))
        mom = vol_adjusted_momentum(closes, int(t["momentum_lookback"]))
        ok = bool(last is not None and ma is not None and mom is not None and last > ma and mom > 0)
        row = {
            "symbol": sym,
            "name_zh": SYMBOL_ZH.get(sym, sym),
            "close": round(float(bars[-1]["close"]), 4) if bars else None,
            "ma60": round(ma, 4) if ma is not None else None,
            "momentum_score": round(mom, 6) if mom is not None else None,
            "eligible": ok,
        }
        rows.append(row)
        if ok:
            eligible.append(row)
    eligible.sort(key=lambda r: float(r["momentum_score"]), reverse=True)
    picks = eligible[: int(t["top_n"])]
    park = _park_symbol(history, asof, cfg)
    target: dict[str, float] = {}
    if picks:
        from src.strategy_desk.indicators import inverse_vol_weights, realized_vol

        vols = {}
        for r in picks:
            bars = slice_to(history.get(r["symbol"]) or [], asof)
            vol = realized_vol(closes_of(bars), int(t["vol_lookback"]))
            vols[r["symbol"]] = float(vol or 0.0)
        target = inverse_vol_weights(vols)
        if len(picks) < int(t["top_n"]):
            remain = 1.0 - sum(target.values())
            target[park] = target.get(park, 0.0) + max(0.0, remain)
        reason = "合格標的取波動調整動能前兩名，再做逆波動率平價"
    else:
        target = {park: 1.0}
        reason = f"沒有合格趨勢標的，防禦停泊 {SYMBOL_ZH.get(park, park)}"
    target = normalize_weights(target, park=park)
    assert_weights_sum_to_one(target)
    return {
        "asof_date": asof,
        "candidates": rows,
        "eligible_symbols": [r["symbol"] for r in eligible],
        "picks": [r["symbol"] for r in picks],
        "park": park,
        "target_weights": target,
        "reason_zh": reason,
    }


def compute_crash_signal(
    history: dict[str, list[dict[str, Any]]],
    asof: str,
    cfg: dict[str, Any],
    open_symbols: list[str],
) -> dict[str, Any]:
    b = cfg["crash"]
    universe = list(b["universe"])
    held = [s for s in open_symbols if s in universe]
    rows: list[dict[str, Any]] = []
    exit_symbols: list[str] = []
    entry_pool: list[dict[str, Any]] = []
    for sym in universe:
        bars = slice_to(history.get(sym) or [], asof)
        closes = closes_of(bars)
        last = closes[-1] if closes else None
        ma200 = sma(closes, int(b["trend_ma"]))
        ma5 = sma(closes, int(b["exit_ma"]))
        rsi = rsi_wilder(closes, int(b["rsi_period"]))
        is_held = sym in held
        exit_now = bool(is_held and last is not None and ma5 is not None and last > ma5)
        enter_now = bool((not is_held) and last is not None and ma200 is not None and rsi is not None and last > ma200 and rsi < float(b["rsi_entry"]))
        row = {
            "symbol": sym,
            "name_zh": SYMBOL_ZH.get(sym, sym),
            "close": round(float(bars[-1]["close"]), 4) if bars else None,
            "ma200": round(ma200, 4) if ma200 is not None else None,
            "ma5": round(ma5, 4) if ma5 is not None else None,
            "rsi2": round(rsi, 4) if rsi is not None else None,
            "held": is_held,
            "exit_signal": exit_now,
            "entry_signal": enter_now,
        }
        rows.append(row)
        if exit_now:
            exit_symbols.append(sym)
        if enter_now:
            entry_pool.append(row)
    remain = [s for s in held if s not in exit_symbols]
    slots = int(b["max_positions"]) - len(remain)
    entry_pool.sort(key=lambda r: float(r["rsi2"]))
    entries = [r["symbol"] for r in entry_pool[: max(0, slots)]]
    next_hold = remain + entries
    slot_w = float(b["slot_weight"])
    target: dict[str, float] = {s: slot_w for s in next_hold}
    idle = max(0.0, 1.0 - slot_w * len(next_hold))
    park = _park_symbol(history, asof, cfg)
    if idle > 1e-12:
        target[park] = idle
    target = normalize_weights(target, park=park)
    assert_weights_sum_to_one(target)
    parts = []
    if exit_symbols:
        parts.append("出場：" + "、".join(SYMBOL_ZH.get(s, s) for s in exit_symbols))
    if entries:
        parts.append("進場：" + "、".join(SYMBOL_ZH.get(s, s) for s in entries))
    if not parts:
        parts.append("續抱：" + "、".join(SYMBOL_ZH.get(s, s) for s in next_hold) if next_hold else "目前無急跌抄底持倉")
    if idle > 1e-12:
        parts.append(f"空手資金停泊 {SYMBOL_ZH.get(park, park)}")
    return {
        "asof_date": asof,
        "candidates": rows,
        "exit_symbols": exit_symbols,
        "entry_symbols": entries,
        "next_holdings": next_hold,
        "target_weights": target,
        "park": park,
        "reason_zh": "；".join(parts),
    }


def create_initial_state(cfg: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    cap = float(cfg["initial_capital_usd"])
    trend_cap = cap * float(cfg["trend_split"])
    crash_cap = cap - trend_cap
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
        TREND_KEY: empty_engine("趨勢引擎｜8 檔 Top 2 風險平價", trend_cap),
        CRASH_KEY: empty_engine("急跌抄底引擎｜最多 2 檔", crash_cap),
        "last_bar_date": None,
        "last_month_rebal": None,
        "pending": None,
        "trades": [],
        "dividends": [],
        "equity_points": [],
        "initialized": False,
        "launch_fill_note_zh": "",
    }


def _month_key(date: str) -> str:
    return date[:7]


def _is_first_trading_day_of_month(history: dict[str, list[dict[str, Any]]], date: str) -> bool:
    spy_dates = spy_calendar(history)
    month_dates = [d for d in spy_dates if d.startswith(date[:7])]
    return bool(month_dates) and month_dates[0] == date


def cross_engine_rebalance(state: dict[str, Any], prices: dict[str, float], cost_rate: float, ts: str, date: str, cfg: dict[str, Any]) -> None:
    mark_portfolio(state, prices)
    total = float(state["equity_usd"])
    trend_tgt = total * float(cfg["trend_split"])
    crash_tgt = total - trend_tgt
    targets = {TREND_KEY: trend_tgt, CRASH_KEY: crash_tgt}
    for key, tgt in targets.items():
        engine = state[key]
        eq = float(engine["equity_usd"])
        if eq <= 0 or abs(eq - tgt) / total < 1e-6:
            continue
        scale = tgt / eq
        if scale < 1.0:
            for sym, pos in list(engine["positions"].items()):
                px = float(prices.get(sym) or pos.get("last_px") or 0.0)
                sell_qty = float(pos["qty"]) * (1.0 - scale)
                from src.strategy_desk.paper_book import sell

                sell(state, key, sym, sell_qty, px, cost_rate, ts, date, "每月第一個交易日把資金拉回 70/30")
    mark_portfolio(state, prices)
    trend = state[TREND_KEY]
    crash = state[CRASH_KEY]
    total = float(trend["equity_usd"]) + float(crash["equity_usd"])
    trend_tgt = total * float(cfg["trend_split"])
    if float(trend["equity_usd"]) > trend_tgt + 1e-8:
        xfer = min(float(trend["cash_usd"]), float(trend["equity_usd"]) - trend_tgt)
        if xfer > 1e-8:
            trend["cash_usd"] -= xfer
            crash["cash_usd"] += xfer
    elif float(crash["equity_usd"]) > (total - trend_tgt) + 1e-8:
        xfer = min(float(crash["cash_usd"]), float(crash["equity_usd"]) - (total - trend_tgt))
        if xfer > 1e-8:
            crash["cash_usd"] -= xfer
            trend["cash_usd"] += xfer
    mark_portfolio(state, prices)
    state["last_month_rebal"] = _month_key(date)


def initialize_live_book(history: dict[str, list[dict[str, Any]]], cfg: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    state = create_initial_state(cfg, now_utc)
    asof = align_calendar(history)
    ts = now_iso(now_utc)
    cost_rate = float(cfg["cost_bps"]) / 10000.0
    t_sig = compute_trend_signal(history, asof, cfg)
    c_sig = compute_crash_signal(history, asof, cfg, [])
    prices = close_prices_on(history, asof)
    rebalance_engine_to_weights(state, TREND_KEY, t_sig["target_weights"], prices, cost_rate, ts, asof, "啟動日依最新收盤訊號建立趨勢引擎目標配置")
    rebalance_engine_to_weights(state, CRASH_KEY, c_sig["target_weights"], prices, cost_rate, ts, asof, "啟動日依最新收盤訊號建立抄底引擎目標配置")
    state[TREND_KEY]["last_signal"] = t_sig
    state[CRASH_KEY]["last_signal"] = c_sig
    state[TREND_KEY]["target_weights"] = t_sig["target_weights"]
    state[CRASH_KEY]["target_weights"] = c_sig["target_weights"]
    mark_portfolio(state, prices)
    state["last_bar_date"] = asof
    state["last_month_rebal"] = _month_key(asof)
    state["initialized"] = True
    state["launch_fill_note_zh"] = launch_note(cfg, asof)
    append_equity_point(state, ts, asof)
    verify_book_accounting(state, prices)
    return state


def queue_signals(state: dict[str, Any], history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any], *, smooth: bool) -> None:
    t_sig = compute_trend_signal(history, asof, cfg)
    held = [s for s in state[CRASH_KEY]["positions"].keys() if s in cfg["crash"]["universe"]]
    c_sig = compute_crash_signal(history, asof, cfg, held)
    if smooth:
        t_w = smooth_engine_a_weights(
            state[TREND_KEY].get("weights") or {},
            t_sig["target_weights"],
            float(cfg["trend"]["smooth_step"]),
            float(cfg["trend"]["deadband"]),
        )
        t_w = normalize_weights(t_w, park=str(t_sig.get("park") or cfg["park_symbol"]))
    else:
        t_w = dict(t_sig["target_weights"])
    state[TREND_KEY]["last_signal"] = t_sig
    state[CRASH_KEY]["last_signal"] = c_sig
    state[TREND_KEY]["target_weights"] = t_sig["target_weights"]
    state[CRASH_KEY]["target_weights"] = c_sig["target_weights"]
    state["pending"] = {
        "signal_date": asof,
        "trend_weights": t_w,
        "crash_weights": dict(c_sig["target_weights"]),
        "trend_reason_zh": t_sig["reason_zh"],
        "crash_reason_zh": c_sig["reason_zh"],
        "month_rebalance": False,
    }


def execute_pending(state: dict[str, Any], history: dict[str, list[dict[str, Any]]], date: str, cost_rate: float, ts: str, cfg: dict[str, Any]) -> None:
    pending = state.get("pending")
    if not pending:
        return
    opens = open_prices_on(history, date)
    credit_dividends(state, history, date, ts)
    if pending.get("month_rebalance"):
        cross_engine_rebalance(state, opens, cost_rate, ts, date, cfg)
    rebalance_engine_to_weights(state, TREND_KEY, pending.get("trend_weights") or {}, opens, cost_rate, ts, date, pending.get("trend_reason_zh") or "趨勢引擎次日開盤調倉")
    rebalance_engine_to_weights(state, CRASH_KEY, pending.get("crash_weights") or {}, opens, cost_rate, ts, date, pending.get("crash_reason_zh") or "抄底引擎次日開盤調倉")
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
            if _is_first_trading_day_of_month(history, date) and state.get("last_month_rebal") != _month_key(date):
                state["pending"]["month_rebalance"] = True
            execute_pending(state, history, date, cost_rate, ts, cfg)
        elif _is_first_trading_day_of_month(history, date) and state.get("last_month_rebal") != _month_key(date):
            opens = open_prices_on(history, date)
            credit_dividends(state, history, date, ts)
            cross_engine_rebalance(state, opens, cost_rate, ts, date, cfg)
        closes = close_prices_on(history, date)
        mark_portfolio(state, closes)
        queue_signals(state, history, date, cfg, smooth=True)
        state["last_bar_date"] = date
        append_equity_point(state, ts, date)
        verify_book_accounting(state, closes)
    if not pending_dates and state.get("last_bar_date"):
        closes = close_prices_on(history, state["last_bar_date"])
        mark_portfolio(state, closes)
        verify_book_accounting(state, closes)
    return state
