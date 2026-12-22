"""純美股零槓桿・抗通膨閘門低相關三檔 模擬實盤帳本。"""

from __future__ import annotations

from datetime import datetime
from itertools import combinations
from pathlib import Path
from typing import Any

import yaml

from src.strategy_desk.indicators import (
    daily_simple_returns,
    equal_weight_momentum,
    inverse_vol_weights,
    pairwise_avg_corr,
    realized_vol,
)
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
    cfg_path = path or Path(__file__).resolve().parents[2] / "config" / "inflation_gate_lowcorr.yaml"
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8"))


def _closes(history: dict[str, list[dict[str, Any]]], symbol: str, asof: str) -> list[float]:
    return closes_of(slice_to(history.get(symbol) or [], asof))


def _aligned_returns(
    history: dict[str, list[dict[str, Any]]],
    symbols: list[str],
    asof: str,
    n: int,
) -> dict[str, list[float]] | None:
    dates = [d for d in spy_calendar(history) if d <= asof]
    if len(dates) < n + 1:
        return None
    window = dates[-(n + 1) :]
    out: dict[str, list[float]] = {}
    for sym in symbols:
        by_date = {str(b["date"]): b for b in slice_to(history.get(sym) or [], asof)}
        closes: list[float] = []
        last_px: float | None = None
        for d in window:
            bar = by_date.get(d)
            if bar is not None:
                px = bar.get("adj_close")
                if px is None:
                    px = bar.get("close")
                last_px = float(px)
            if last_px is None or last_px <= 0:
                return None
            closes.append(last_px)
        rets = daily_simple_returns(closes, n)
        if rets is None:
            return None
        out[sym] = rets
    return out


def _lowest_corr_trio(
    history: dict[str, list[dict[str, Any]]],
    candidates: list[dict[str, Any]],
    asof: str,
    corr_n: int,
) -> tuple[list[str], float | None]:
    symbols = [str(r["symbol"]) for r in candidates]
    mom = {str(r["symbol"]): float(r["momentum_score"]) for r in candidates}
    best: tuple[float, float, tuple[str, ...]] | None = None
    best_corr: float | None = None
    for combo in combinations(symbols, 3):
        series = _aligned_returns(history, list(combo), asof, corr_n)
        if series is None:
            continue
        avg_corr = pairwise_avg_corr(series)
        if avg_corr is None:
            continue
        mom_sum = sum(mom[s] for s in combo)
        key = (avg_corr, -mom_sum, tuple(sorted(combo)))
        if best is None or key < best:
            best = key
            best_corr = avg_corr
    if best is None:
        # Fallback: keep the first three by momentum if correlation cannot be computed.
        return symbols[:3], None
    chosen = list(best[2])
    # Restore momentum order for display, while membership is the lowest-corr trio.
    chosen.sort(key=lambda s: mom.get(s, -999.0), reverse=True)
    return chosen, best_corr


def compute_signal(history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> dict[str, Any]:
    lookbacks = list(cfg["momentum_lookbacks"])
    vol_n = int(cfg["vol_lookback"])
    corr_n = int(cfg["corr_lookback"])
    top_n = int(cfg["top_n"])
    hold_n = int(cfg["hold_n"])
    park = str(cfg["park_symbol"])
    gate = str(cfg["gate_symbol"])
    hedge = list(cfg["hedge_symbols"])
    universe = list(cfg["universe"])

    watch = []
    for sym in [gate] + hedge + universe:
        if sym not in watch:
            watch.append(sym)

    rows: list[dict[str, Any]] = []
    mom_map: dict[str, float | None] = {}
    vol_map: dict[str, float | None] = {}
    for sym in watch:
        bars = slice_to(history.get(sym) or [], asof)
        closes = closes_of(bars)
        mom = equal_weight_momentum(closes, lookbacks)
        vol = realized_vol(closes, vol_n)
        mom_map[sym] = mom
        vol_map[sym] = vol
        rows.append(
            {
                "symbol": sym,
                "name_zh": SYMBOL_ZH.get(sym, sym),
                "close": round(float(bars[-1]["close"]), 4) if bars else None,
                "momentum_score": round(mom, 6) if mom is not None else None,
                "vol_60": round(vol, 6) if vol is not None else None,
                "eligible": False,
            }
        )

    tip_mom = mom_map.get(gate)
    bil_mom = mom_map.get(park)
    notes: list[str] = []
    target: dict[str, float] = {}
    picks: list[str] = []
    gate_open = bool(tip_mom is not None and tip_mom > 0)
    selected_corr: float | None = None
    eligible_rows: list[dict[str, Any]] = []

    if not gate_open:
        scored_hedge = []
        for sym in hedge:
            mom = mom_map.get(sym)
            if mom is not None:
                scored_hedge.append((float(mom), 1 if sym == park else 0, sym))
        if scored_hedge:
            scored_hedge.sort(reverse=True)
            winner = scored_hedge[0][2]
            target = {winner: 1.0}
            picks = [winner]
            tip_txt = f"{float(tip_mom):.3%}" if tip_mom is not None else "不足"
            notes.append(
                f"抗通膨債 TIP 動能 {tip_txt}"
                f"{' ≤ 0' if tip_mom is not None else ''}，閘門關閉，"
                f"100% 轉入 {SYMBOL_ZH.get(winner, winner)}"
            )
        else:
            target = {park: 1.0}
            picks = [park]
            notes.append("抗通膨閘門關閉且避險池動能不足，停泊超短債 BIL")
    else:
        notes.append(f"抗通膨債 TIP 動能 {float(tip_mom):.3%} > 0，閘門開啟")
        for row in rows:
            if row["symbol"] not in universe:
                continue
            mom = row["momentum_score"]
            ok = bool(mom is not None and bil_mom is not None and float(mom) > float(bil_mom))
            row["eligible"] = ok
            if ok:
                eligible_rows.append(row)
        eligible_rows.sort(key=lambda r: float(r["momentum_score"]), reverse=True)
        top = eligible_rows[:top_n]
        if len(top) >= hold_n:
            picks, selected_corr = _lowest_corr_trio(history, top, asof, corr_n)
            notes.append(
                f"合格 {len(eligible_rows)} 檔，動能前 {len(top)} 名中選出過去 {corr_n} 日平均相關最低的 {hold_n} 檔："
                + "、".join(SYMBOL_ZH.get(s, s) for s in picks)
            )
            if selected_corr is not None:
                notes.append(f"入選三檔平均相關係數 {selected_corr:.3f}")
            vols = {s: float(vol_map.get(s) or 0.0) for s in picks}
            raw = inverse_vol_weights(vols)
            for s in picks:
                target[s] = float(raw.get(s) or 0.0)
            notes.append("入選標的依 60 日逆波動率平價配重")
        else:
            picks = [str(r["symbol"]) for r in top]
            slot = 1.0 / float(hold_n)
            bil_share = slot * float(hold_n - len(picks))
            risk_share = slot * float(len(picks))
            if picks:
                vols = {s: float(vol_map.get(s) or 0.0) for s in picks}
                raw = inverse_vol_weights(vols)
                for s in picks:
                    target[s] = risk_share * float(raw.get(s) or 0.0)
                notes.append(
                    f"合格僅 {len(picks)} 檔，未滿 {hold_n} 檔的份額改放 BIL；"
                    f"其餘 {risk_share:.1%} 依 60 日逆波動率配重"
                )
            else:
                notes.append("主池無標的動能勝過 BIL，全部停泊超短債 BIL")
            if bil_share > 0:
                target[park] = target.get(park, 0.0) + bil_share

    target = normalize_weights(target, park=park)
    assert_weights_sum_to_one(target)
    return {
        "asof_date": asof,
        "gate_open": gate_open,
        "tip_momentum": round(float(tip_mom), 6) if tip_mom is not None else None,
        "bil_momentum": round(float(bil_mom), 6) if bil_mom is not None else None,
        "candidates": rows,
        "eligible": [r["symbol"] for r in eligible_rows],
        "picks": picks,
        "selected_avg_corr": round(selected_corr, 6) if selected_corr is not None else None,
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
