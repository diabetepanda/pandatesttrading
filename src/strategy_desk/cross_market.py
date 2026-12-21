"""跨市場統一動能（美股＋黃金＋加密現貨）模擬實盤帳本。

內部研究對照僅作小字，畫面主標題使用大白話名稱。
加密訊號只用美股收盤前已完成的 UTC 前一日收盤價。
"""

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
    slice_before,
    slice_to,
    spy_calendar,
    verify_book_accounting,
)
from src.strategy_desk.symbols import CRYPTO_SET, SYMBOL_ZH

ENGINE_KEY = "engine_main"


def load_config(path: Path | None = None) -> dict[str, Any]:
    cfg_path = path or Path(__file__).resolve().parents[2] / "config" / "cross_market_momentum.yaml"
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8"))


def _signal_bars(history: dict[str, list[dict[str, Any]]], sym: str, asof: str) -> list[dict[str, Any]]:
    bars = history.get(sym) or []
    if sym in CRYPTO_SET:
        # US close on date D happens before UTC day D completes; use strictly earlier UTC closes.
        return slice_before(bars, asof)
    return slice_to(bars, asof)


def crypto_mark_prices(history: dict[str, list[dict[str, Any]]], us_date: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for sym in CRYPTO_SET:
        bars = slice_before(history.get(sym) or [], us_date)
        if bars:
            out[sym] = float(bars[-1]["close"])
    return out


def crypto_open_prices(history: dict[str, list[dict[str, Any]]], us_date: str) -> dict[str, float]:
    """Fill crypto at UTC open of the US execution date (00:00 UTC, before the cash open)."""
    out: dict[str, float] = {}
    for sym in CRYPTO_SET:
        bars = history.get(sym) or []
        exact = [b for b in bars if b["date"] == us_date]
        if exact:
            out[sym] = float(exact[0]["open"])
            continue
        prev = slice_before(bars, us_date)
        if prev:
            out[sym] = float(prev[-1]["close"])
    return out


def mixed_close_prices(history: dict[str, list[dict[str, Any]]], us_date: str) -> dict[str, float]:
    px = close_prices_on({k: v for k, v in history.items() if k not in CRYPTO_SET}, us_date)
    px.update(crypto_mark_prices(history, us_date))
    return px


def mixed_open_prices(history: dict[str, list[dict[str, Any]]], us_date: str) -> dict[str, float]:
    px = open_prices_on({k: v for k, v in history.items() if k not in CRYPTO_SET}, us_date)
    px.update(crypto_open_prices(history, us_date))
    return px


def _ratio_return(history: dict[str, list[dict[str, Any]]], num: str, den: str, asof: str, lookback: int) -> float | None:
    nb = slice_to(history.get(num) or [], asof)
    db = slice_to(history.get(den) or [], asof)
    n_map = {b["date"]: float(b["adj_close"]) for b in nb}
    d_map = {b["date"]: float(b["adj_close"]) for b in db}
    dates = [d for d in n_map if d in d_map and d_map[d] > 0]
    dates.sort()
    if len(dates) < lookback + 1:
        return None
    last = n_map[dates[-1]] / d_map[dates[-1]]
    prev = n_map[dates[-lookback - 1]] / d_map[dates[-lookback - 1]]
    if prev <= 0:
        return None
    return last / prev - 1.0


def compute_signal(history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> dict[str, Any]:
    lookbacks = list(cfg["momentum_lookbacks"])
    vol_n = int(cfg["vol_lookback"])
    top_n = int(cfg["top_n"])
    crypto_ma = int(cfg["crypto_ma"])
    credit_lb = int(cfg["credit_lookback"])
    util_lb = int(cfg["utilities_lookback"])
    crypto_cap = float(cfg["crypto_cap"])
    park = str(cfg["park_symbol"])

    credit_ret = _ratio_return(history, "HYG", "IEF", asof, credit_lb)
    util_ret = _ratio_return(history, "XLU", "SPY", asof, util_lb)
    credit_on = bool(credit_ret is not None and credit_ret > 0)
    util_warning = bool(util_ret is not None and util_ret > 0)
    risk_on = credit_on and not util_warning

    universe = list(cfg["universe"])
    defensive = set(cfg["defensive_universe"])
    rows: list[dict[str, Any]] = []
    eligible: list[dict[str, Any]] = []
    for sym in universe:
        bars = _signal_bars(history, sym, asof)
        closes = closes_of(bars)
        mom = equal_weight_momentum(closes, lookbacks)
        vol = realized_vol(closes, vol_n)
        last = closes[-1] if closes else None
        ma50 = sma(closes, crypto_ma) if sym in CRYPTO_SET else None
        crypto_ok = True
        if sym in CRYPTO_SET:
            crypto_ok = bool(last is not None and ma50 is not None and last > ma50)
        pool_ok = True if risk_on else (sym in defensive)
        ok = bool(mom is not None and mom > 0 and vol is not None and crypto_ok and pool_ok)
        row = {
            "symbol": sym,
            "name_zh": SYMBOL_ZH.get(sym, sym),
            "close": round(float(bars[-1]["close"]), 6) if bars else None,
            "momentum_score": round(mom, 6) if mom is not None else None,
            "vol_20": round(vol, 6) if vol is not None else None,
            "ma50": round(ma50, 6) if ma50 is not None else None,
            "eligible": ok,
            "crypto_ma_ok": crypto_ok if sym in CRYPTO_SET else None,
        }
        rows.append(row)
        if ok:
            eligible.append(row)

    eligible.sort(key=lambda r: float(r["momentum_score"]), reverse=True)
    picks = eligible[:top_n]
    target: dict[str, float] = {}
    if picks:
        vols = {r["symbol"]: float(r["vol_20"]) for r in picks}
        target = inverse_vol_weights(vols)
        crypto_w = sum(target.get(s, 0.0) for s in CRYPTO_SET)
        if crypto_w > crypto_cap + 1e-12:
            scale = crypto_cap / crypto_w
            released = 0.0
            for s in list(target):
                if s in CRYPTO_SET:
                    new_w = target[s] * scale
                    released += target[s] - new_w
                    target[s] = new_w
            others = [s for s in target if s not in CRYPTO_SET]
            if others:
                add = released / len(others)
                for s in others:
                    target[s] += add
            else:
                target[park] = target.get(park, 0.0) + released
        target = normalize_weights(target, park=park)
        reason = (
            f"{'風險偏好開啟' if risk_on else '領先開關轉為防禦'}；"
            f"取動能前 {len(picks)} 檔做逆波動率平價"
            + (f"，加密總倉上限 {crypto_cap:.0%}" if any(s in CRYPTO_SET for s in target) else "")
        )
    else:
        target = {park: 1.0}
        reason = "沒有合格動能標的，停泊超短債 BIL"

    assert_weights_sum_to_one(target)
    return {
        "asof_date": asof,
        "risk_on": risk_on,
        "credit_hyg_ief_return": round(credit_ret, 6) if credit_ret is not None else None,
        "utilities_xlu_spy_return": round(util_ret, 6) if util_ret is not None else None,
        "credit_on": credit_on,
        "utilities_warning": util_warning,
        "candidates": rows,
        "eligible_symbols": [r["symbol"] for r in eligible],
        "picks": [r["symbol"] for r in picks],
        "raw_target_weights": target,
        "target_weights": target,
        "reason_zh": reason,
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
    dates = [d for d in spy_calendar(history) if d <= asof]
    use = dates[-n:]
    batches: list[dict[str, float]] = []
    for d in use:
        sig = compute_signal(history, d, cfg)
        batches.append(dict(sig["raw_target_weights"]))
    return batches


def initialize_live_book(history: dict[str, list[dict[str, Any]]], cfg: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    state = create_initial_state(cfg, now_utc)
    asof = align_calendar(history)
    ts = now_iso(now_utc)
    cost_rate = float(cfg["cost_bps"]) / 10000.0
    batches = _backfill_batches(history, asof, cfg)
    smoothed = average_weight_maps(batches, park=str(cfg["park_symbol"]))
    sig = compute_signal(history, asof, cfg)
    sig["target_weights"] = smoothed
    sig["rolling_batches"] = len(batches)
    prices = mixed_close_prices(history, asof)
    rebalance_engine_to_weights(
        state, ENGINE_KEY, smoothed, prices, cost_rate, ts, asof, "啟動日依滾動平滑後目標權重寫入起始持倉"
    )
    state[ENGINE_KEY]["last_signal"] = sig
    state[ENGINE_KEY]["target_weights"] = smoothed
    state["rolling_batches"] = batches
    mark_portfolio(state, prices)
    state["last_bar_date"] = asof
    state["initialized"] = True
    state["pending"] = None
    state["launch_fill_note_zh"] = launch_note(cfg, asof)
    append_equity_point(state, ts, asof)
    verify_book_accounting(state, prices)
    return state


def queue_signals(state: dict[str, Any], history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> None:
    sig = compute_signal(history, asof, cfg)
    batches = push_rolling_batch(state.get("rolling_batches") or [], sig["raw_target_weights"], int(cfg["rolling_batches"]))
    smoothed = average_weight_maps(batches, park=str(cfg["park_symbol"]))
    sig["target_weights"] = smoothed
    sig["rolling_batches"] = len(batches)
    state["rolling_batches"] = batches
    state[ENGINE_KEY]["last_signal"] = sig
    state[ENGINE_KEY]["target_weights"] = smoothed
    state["pending"] = {
        "signal_date": asof,
        "weights": smoothed,
        "reason_zh": sig["reason_zh"] + "；雙週 10 批滾動平滑後次日開盤換倉",
    }


def execute_pending(state: dict[str, Any], history: dict[str, list[dict[str, Any]]], date: str, cost_rate: float, ts: str) -> None:
    pending = state.get("pending")
    if not pending:
        return
    opens = mixed_open_prices(history, date)
    credit_dividends(state, history, date, ts)
    rebalance_engine_to_weights(
        state, ENGINE_KEY, pending.get("weights") or {}, opens, cost_rate, ts, date, pending.get("reason_zh") or "次日開盤調倉"
    )
    state["pending"] = None
    mark_portfolio(state, mixed_close_prices(history, date) or opens)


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
        closes = mixed_close_prices(history, date)
        mark_portfolio(state, closes)
        queue_signals(state, history, date, cfg)
        state["last_bar_date"] = date
        append_equity_point(state, ts, date)
        verify_book_accounting(state, closes)
    if not pending_dates and state.get("last_bar_date"):
        closes = mixed_close_prices(history, state["last_bar_date"])
        mark_portfolio(state, closes)
        verify_book_accounting(state, closes)
    return state
