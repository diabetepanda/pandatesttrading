"""5 檔全天候雙引擎（美股跨資產防禦）模擬實盤帳本。

規則對應 Phase 13 Round 3：全美股 ETF、零槓桿、單邊 3 bps。
訊號只用已收盤日線；調倉於次一美股開盤執行。
"""

from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import yaml

from src.strategy_desk.indicators import rsi_wilder, simple_return, sma, vol_adjusted_momentum
from src.strategy_desk.settlement import us_close_fields

TAIPEI_TZ = timezone(timedelta(hours=8))
COST_RATE_DEFAULT = 0.0003
IDENTITY_TOL = 1e-6

SYMBOL_ZH = {
    "GLD": "黃金 GLD",
    "DBC": "大宗商品 DBC",
    "SPY": "美股 SPY",
    "EWT": "台灣 EWT",
    "TLT": "長天期美債 TLT",
    "BIL": "超短債 BIL",
    "QQQ": "那斯達克 QQQ",
    "IWM": "小型股 IWM",
    "CASH": "現金",
}


def load_config(path: Path | None = None) -> dict[str, Any]:
    cfg_path = path or Path(__file__).resolve().parents[2] / "config" / "us_allweather.yaml"
    return yaml.safe_load(cfg_path.read_text(encoding="utf-8"))


def _closes(bars: list[dict[str, Any]], field: str = "adj_close") -> list[float]:
    out: list[float] = []
    for b in bars:
        px = b.get(field)
        if px is None:
            px = b.get("close")
        out.append(float(px))
    return out


def _bar_on(bars: list[dict[str, Any]], date: str) -> dict[str, Any] | None:
    for b in bars:
        if b["date"] == date:
            return b
    return None


def _last_bar(bars: list[dict[str, Any]]) -> dict[str, Any]:
    if not bars:
        raise RuntimeError("缺少日線資料")
    return bars[-1]


def _align_calendar(history: dict[str, list[dict[str, Any]]], asof: str | None = None) -> str:
    spy = history.get("SPY") or []
    if not spy:
        raise RuntimeError("缺少 SPY 日線，無法對齊美股交易日")
    if asof:
        dates = [b["date"] for b in spy if b["date"] <= asof]
        if not dates:
            raise RuntimeError(f"找不到 {asof} 以前的美股交易日")
        return dates[-1]
    return spy[-1]["date"]


def _slice_to(bars: list[dict[str, Any]], asof: str) -> list[dict[str, Any]]:
    return [b for b in bars if b["date"] <= asof]


def bil_park_ok(history: dict[str, list[dict[str, Any]]], asof: str, lookback: int, min_ret: float) -> tuple[bool, float | None]:
    bars = _slice_to(history.get("BIL") or [], asof)
    ret = simple_return(_closes(bars), lookback)
    if ret is None:
        return False, None
    return ret > min_ret, ret


def compute_engine_a_signal(history: dict[str, list[dict[str, Any]]], asof: str, cfg: dict[str, Any]) -> dict[str, Any]:
    a = cfg["engine_a"]
    universe = list(a["universe"])
    rows: list[dict[str, Any]] = []
    eligible: list[dict[str, Any]] = []
    for sym in universe:
        bars = _slice_to(history.get(sym) or [], asof)
        closes = _closes(bars)
        last = closes[-1] if closes else None
        ma = sma(closes, int(a["trend_ma"]))
        mom = vol_adjusted_momentum(closes, int(a["momentum_lookback"]))
        raw_ret = simple_return(closes, int(a["momentum_lookback"]))
        ok = bool(last is not None and ma is not None and mom is not None and last > ma and mom > 0)
        row = {
            "symbol": sym,
            "name_zh": SYMBOL_ZH.get(sym, sym),
            "close": round(float(bars[-1]["close"]), 4) if bars else None,
            "ma60": round(ma, 4) if ma is not None else None,
            "ret_20": round(raw_ret, 6) if raw_ret is not None else None,
            "momentum_score": round(mom, 6) if mom is not None else None,
            "eligible": ok,
        }
        rows.append(row)
        if ok:
            eligible.append(row)

    park_ok, bil_ret = bil_park_ok(history, asof, int(a["bil_lookback"]), float(a["bil_min_return"]))
    target: dict[str, float] = {}
    pick = None
    reason = ""
    if eligible:
        eligible.sort(key=lambda r: float(r["momentum_score"]), reverse=True)
        pick = eligible[0]["symbol"]
        target = {pick: 1.0}
        reason = f"合格標的中波動調整動能最強：{SYMBOL_ZH.get(pick, pick)}"
    elif park_ok:
        pick = a["park_symbol"]
        target = {pick: 1.0}
        reason = f"無合格動能標的，BIL 近 60 日報酬 {bil_ret * 100:.2f}% > 0.25%，停泊超短債"
    else:
        pick = "CASH"
        reason = "無合格動能標的，且 BIL 近 60 日報酬未達 0.25%，留現金"

    return {
        "asof_date": asof,
        "candidates": rows,
        "eligible_symbols": [r["symbol"] for r in eligible],
        "pick": pick,
        "target_weights": target,
        "bil_60d_return": round(bil_ret, 6) if bil_ret is not None else None,
        "bil_park_ok": park_ok,
        "reason_zh": reason,
    }


def compute_engine_b_signal(
    history: dict[str, list[dict[str, Any]]],
    asof: str,
    cfg: dict[str, Any],
    open_symbols: list[str],
) -> dict[str, Any]:
    b = cfg["engine_b"]
    universe = list(b["universe"])
    held = [s for s in open_symbols if s in universe]
    rows: list[dict[str, Any]] = []
    exit_symbols: list[str] = []
    entry_pool: list[dict[str, Any]] = []

    for sym in universe:
        bars = _slice_to(history.get(sym) or [], asof)
        closes = _closes(bars)
        last = closes[-1] if closes else None
        ma200 = sma(closes, int(b["trend_ma"]))
        ma5 = sma(closes, int(b["exit_ma"]))
        rsi = rsi_wilder(closes, int(b["rsi_period"]))
        is_held = sym in held
        exit_now = bool(is_held and last is not None and ma5 is not None and last > ma5)
        enter_now = bool(
            (not is_held)
            and last is not None
            and ma200 is not None
            and rsi is not None
            and last > ma200
            and rsi < float(b["rsi_entry"])
        )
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

    park_ok, bil_ret = bil_park_ok(history, asof, int(b["bil_lookback"]), float(b["bil_min_return"]))
    slot_w = float(b["slot_weight"])
    target: dict[str, float] = {s: slot_w for s in next_hold}
    idle = max(0.0, 1.0 - slot_w * len(next_hold))
    park = None
    if idle > 1e-12:
        if park_ok:
            target[b["park_symbol"]] = idle
            park = b["park_symbol"]
        else:
            park = "CASH"

    reason_parts = []
    if exit_symbols:
        reason_parts.append("出場：" + "、".join(SYMBOL_ZH.get(s, s) for s in exit_symbols) + "（收盤站上 5 日均線）")
    if entries:
        reason_parts.append("進場：" + "、".join(SYMBOL_ZH.get(s, s) for s in entries) + "（站上 200 日均線且 RSI(2) < 10）")
    if not exit_symbols and not entries:
        if next_hold:
            reason_parts.append("續抱：" + "、".join(SYMBOL_ZH.get(s, s) for s in next_hold))
        else:
            reason_parts.append("目前無超跌反彈持倉")
    if idle > 1e-12:
        if park == "BIL":
            reason_parts.append(f"空手資金停泊 BIL（60 日報酬 {bil_ret * 100:.2f}%）")
        else:
            reason_parts.append("空手資金留現金（BIL 60 日報酬未達 0.25%）")

    return {
        "asof_date": asof,
        "candidates": rows,
        "exit_symbols": exit_symbols,
        "entry_symbols": entries,
        "next_holdings": next_hold,
        "target_weights": target,
        "park": park,
        "bil_60d_return": round(bil_ret, 6) if bil_ret is not None else None,
        "bil_park_ok": park_ok,
        "reason_zh": "；".join(reason_parts),
    }


def _empty_engine(name_zh: str, cash: float) -> dict[str, Any]:
    return {
        "name_zh": name_zh,
        "cash_usd": float(cash),
        "equity_usd": float(cash),
        "positions": {},
        "weights": {},
        "target_weights": {},
        "last_signal": {},
        "realized_pnl_usd": 0.0,
        "cost_usd": 0.0,
    }


def create_initial_state(cfg: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    cap = float(cfg["initial_capital_usd"])
    half = cap * float(cfg.get("engine_split", 0.5))
    now_iso = now_utc.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "version": "1.0",
        "strategy_id": cfg["strategy_id"],
        "created_at_utc": now_iso,
        "started_date": cfg["start_date"],
        "initial_capital_usd": cap,
        "cash_usd": cap,
        "equity_usd": cap,
        "peak_equity_usd": cap,
        "max_drawdown_pct": 0.0,
        "engine_a": _empty_engine("引擎 A｜5 檔跨資產動能輪動", half),
        "engine_b": _empty_engine("引擎 B｜多指數短期超跌反彈", cap - half),
        "last_bar_date": None,
        "last_month_rebal": None,
        "pending": None,
        "trades": [],
        "dividends": [],
        "equity_points": [],
        "initialized": False,
        "launch_fill_note_zh": "",
    }


def _pos_mv(engine: dict[str, Any], prices: dict[str, float]) -> float:
    mv = 0.0
    for sym, p in engine.get("positions", {}).items():
        px = float(prices.get(sym) or p.get("last_px") or 0.0)
        mv += float(p["qty"]) * px
    return mv


def mark_engine(engine: dict[str, Any], prices: dict[str, float]) -> float:
    mv = 0.0
    weights: dict[str, float] = {}
    for sym, p in engine.get("positions", {}).items():
        px = float(prices.get(sym) or p.get("last_px") or 0.0)
        p["last_px"] = px
        mv += float(p["qty"]) * px
    if abs(float(engine["cash_usd"])) < 1e-9:
        engine["cash_usd"] = 0.0
    eq = float(engine["cash_usd"]) + mv
    engine["equity_usd"] = eq
    if eq > 0:
        for sym, p in engine.get("positions", {}).items():
            weights[sym] = (float(p["qty"]) * float(p["last_px"])) / eq
    engine["weights"] = weights
    return eq


def mark_portfolio(state: dict[str, Any], prices: dict[str, float]) -> float:
    ea = mark_engine(state["engine_a"], prices)
    eb = mark_engine(state["engine_b"], prices)
    total = ea + eb
    state["equity_usd"] = total
    cash = float(state["engine_a"]["cash_usd"]) + float(state["engine_b"]["cash_usd"])
    state["cash_usd"] = 0.0 if abs(cash) < 1e-9 else cash
    peak = max(float(state.get("peak_equity_usd") or total), total)
    state["peak_equity_usd"] = peak
    dd = ((peak - total) / peak * 100.0) if peak > 0 else 0.0
    state["max_drawdown_pct"] = max(float(state.get("max_drawdown_pct") or 0.0), dd)
    return total


def verify_accounting(state: dict[str, Any], prices: dict[str, float] | None = None, tol: float = IDENTITY_TOL) -> float:
    px = prices or {}
    ea = state["engine_a"]
    eb = state["engine_b"]
    eq_a = float(ea["cash_usd"]) + _pos_mv(ea, px)
    eq_b = float(eb["cash_usd"]) + _pos_mv(eb, px)
    total = eq_a + eq_b
    err_a = eq_a - float(ea["equity_usd"])
    err_b = eq_b - float(eb["equity_usd"])
    err_t = total - float(state["equity_usd"])
    cash_err = (float(ea["cash_usd"]) + float(eb["cash_usd"])) - float(state["cash_usd"])
    worst = max(abs(err_a), abs(err_b), abs(err_t), abs(cash_err))
    if worst >= tol:
        raise AssertionError(
            f"帳本恆等式失敗：engineA={err_a:.3e} engineB={err_b:.3e} total={err_t:.3e} cash={cash_err:.3e}"
        )
    if float(ea["cash_usd"]) < -tol or float(eb["cash_usd"]) < -tol:
        raise AssertionError("現金不可為負")
    return worst


def _record_trade(
    state: dict[str, Any],
    *,
    ts_utc: str,
    date: str,
    engine: str,
    symbol: str,
    side: str,
    qty: float,
    px: float,
    cost: float,
    reason_zh: str,
    realized: float = 0.0,
    extra: dict[str, Any] | None = None,
) -> None:
    rec = {
        "ts_utc": ts_utc,
        "date": date,
        "engine": engine,
        "engine_zh": "引擎 A" if engine == "engine_a" else ("引擎 B" if engine == "engine_b" else "跨引擎"),
        "symbol": symbol,
        "name_zh": SYMBOL_ZH.get(symbol, symbol),
        "side": side,
        "side_zh": "買進" if side == "BUY" else "賣出",
        "qty": round(qty, 8),
        "price": round(px, 6),
        "notional_usd": round(qty * px, 4),
        "cost_usd": round(cost, 6),
        "realized_pnl_usd": round(realized, 4),
        "reason_zh": reason_zh,
    }
    if extra:
        rec.update(extra)
    state["trades"].append(rec)


def _sell(
    state: dict[str, Any],
    engine_key: str,
    symbol: str,
    qty: float,
    px: float,
    cost_rate: float,
    ts_utc: str,
    date: str,
    reason_zh: str,
) -> None:
    engine = state[engine_key]
    pos = engine["positions"].get(symbol)
    if not pos or qty <= 0 or px <= 0:
        return
    qty = min(float(qty), float(pos["qty"]))
    if qty <= 1e-12:
        return
    old_q = float(pos["qty"])
    notional = qty * px
    cost = notional * cost_rate
    avg = float(pos["avg_px"])
    pos_entry_cost = float(pos.get("entry_cost_usd") or 0.0)
    alloc_entry_cost = pos_entry_cost * (qty / old_q) if old_q > 1e-15 else 0.0
    realized = qty * (px - avg) - alloc_entry_cost - cost
    engine["cash_usd"] = float(engine["cash_usd"]) + notional - cost
    engine["cost_usd"] = float(engine.get("cost_usd") or 0.0) + cost
    engine["realized_pnl_usd"] = float(engine.get("realized_pnl_usd") or 0.0) + realized
    remain = old_q - qty
    if remain <= 1e-10:
        engine["positions"].pop(symbol, None)
        remain = 0.0
    else:
        pos["qty"] = remain
        pos["entry_cost_usd"] = max(0.0, pos_entry_cost - alloc_entry_cost)
    _record_trade(
        state,
        ts_utc=ts_utc,
        date=date,
        engine=engine_key,
        symbol=symbol,
        side="SELL",
        qty=qty,
        px=px,
        cost=cost,
        reason_zh=reason_zh,
        realized=realized,
        extra=us_close_fields(
            avg_px=avg,
            exit_px=px,
            closed_qty=qty,
            remain_qty=remain,
            cost_usd=cost,
            realized_pnl_usd=realized,
            entry_cost_usd=alloc_entry_cost,
        ),
    )


def _buy(
    state: dict[str, Any],
    engine_key: str,
    symbol: str,
    qty: float,
    px: float,
    cost_rate: float,
    ts_utc: str,
    date: str,
    reason_zh: str,
) -> None:
    engine = state[engine_key]
    if qty <= 1e-12 or px <= 0:
        return
    notional = qty * px
    cost = notional * cost_rate
    need = notional + cost
    cash = float(engine["cash_usd"])
    if need > cash + 1e-9:
        # Scale down to available cash.
        affordable = cash / (px * (1.0 + cost_rate))
        qty = max(0.0, affordable)
        notional = qty * px
        cost = notional * cost_rate
        need = notional + cost
    if qty <= 1e-12:
        return
    engine["cash_usd"] = cash - need
    engine["cost_usd"] = float(engine.get("cost_usd") or 0.0) + cost
    pos = engine["positions"].get(symbol)
    if not pos:
        engine["positions"][symbol] = {
            "symbol": symbol,
            "qty": qty,
            "avg_px": px,
            "last_px": px,
            "entry_cost_usd": cost,
            "entry_date": date,
        }
    else:
        old_q = float(pos["qty"])
        new_q = old_q + qty
        pos["avg_px"] = (old_q * float(pos["avg_px"]) + qty * px) / new_q
        pos["qty"] = new_q
        pos["last_px"] = px
        pos["entry_cost_usd"] = float(pos.get("entry_cost_usd") or 0.0) + cost
    _record_trade(
        state,
        ts_utc=ts_utc,
        date=date,
        engine=engine_key,
        symbol=symbol,
        side="BUY",
        qty=qty,
        px=px,
        cost=cost,
        reason_zh=reason_zh,
    )


def rebalance_engine_to_weights(
    state: dict[str, Any],
    engine_key: str,
    target_weights: dict[str, float],
    prices: dict[str, float],
    cost_rate: float,
    ts_utc: str,
    date: str,
    reason_zh: str,
) -> None:
    engine = state[engine_key]
    mark_engine(engine, prices)
    eq = float(engine["equity_usd"])
    if eq <= 0:
        return
    symbols = set(engine["positions"].keys()) | set(target_weights.keys())
    # Sells first
    for sym in sorted(symbols):
        px = float(prices.get(sym) or 0.0)
        if px <= 0:
            continue
        tgt_w = float(target_weights.get(sym) or 0.0)
        tgt_val = max(0.0, tgt_w) * eq
        cur_qty = float(engine["positions"].get(sym, {}).get("qty") or 0.0)
        cur_val = cur_qty * px
        if cur_val - tgt_val > 1e-8:
            sell_qty = (cur_val - tgt_val) / px
            _sell(state, engine_key, sym, sell_qty, px, cost_rate, ts_utc, date, reason_zh)
    mark_engine(engine, prices)
    eq = float(engine["equity_usd"])
    for sym in sorted(symbols):
        px = float(prices.get(sym) or 0.0)
        if px <= 0:
            continue
        tgt_w = float(target_weights.get(sym) or 0.0)
        tgt_val = max(0.0, tgt_w) * eq
        cur_qty = float(engine["positions"].get(sym, {}).get("qty") or 0.0)
        cur_val = cur_qty * px
        if tgt_val - cur_val > 1e-8:
            buy_qty = (tgt_val - cur_val) / px
            _buy(state, engine_key, sym, buy_qty, px, cost_rate, ts_utc, date, reason_zh)
    engine["target_weights"] = dict(target_weights)
    mark_engine(engine, prices)


def smooth_engine_a_weights(
    current: dict[str, float],
    target: dict[str, float],
    step: float,
    deadband: float,
) -> dict[str, float]:
    keys = set(current) | set(target)
    out: dict[str, float] = {}
    for sym in keys:
        w_old = float(current.get(sym) or 0.0)
        w_tgt = float(target.get(sym) or 0.0)
        w_new = (1.0 - step) * w_old + step * w_tgt
        if abs(w_new - w_old) < deadband:
            w_new = w_old
        if w_new > 1e-12:
            out[sym] = w_new
    return out


def credit_dividends(
    state: dict[str, Any],
    history: dict[str, list[dict[str, Any]]],
    date: str,
    ts_utc: str,
) -> None:
    for engine_key in ("engine_a", "engine_b"):
        engine = state[engine_key]
        for sym, pos in list(engine.get("positions", {}).items()):
            bar = _bar_on(history.get(sym) or [], date)
            if not bar:
                continue
            dv = float(bar.get("dividend") or 0.0)
            qty = float(pos.get("qty") or 0.0)
            if dv > 0 and qty > 0:
                cash_div = qty * dv
                engine["cash_usd"] = float(engine["cash_usd"]) + cash_div
                state["dividends"].append(
                    {
                        "ts_utc": ts_utc,
                        "date": date,
                        "engine": engine_key,
                        "symbol": sym,
                        "dividend_ps": dv,
                        "qty": qty,
                        "cash_usd": round(cash_div, 6),
                    }
                )


def close_prices_on(history: dict[str, list[dict[str, Any]]], date: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for sym, bars in history.items():
        bar = _bar_on(bars, date)
        if bar:
            out[sym] = float(bar["close"])
        elif bars:
            # Use last available close on or before date.
            prev = [b for b in bars if b["date"] <= date]
            if prev:
                out[sym] = float(prev[-1]["close"])
    return out


def open_prices_on(history: dict[str, list[dict[str, Any]]], date: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for sym, bars in history.items():
        bar = _bar_on(bars, date)
        if bar:
            out[sym] = float(bar["open"])
    return out


def _month_key(date: str) -> str:
    return date[:7]


def _is_first_trading_day_of_month(history: dict[str, list[dict[str, Any]]], date: str) -> bool:
    spy_dates = [b["date"] for b in history.get("SPY") or []]
    month_dates = [d for d in spy_dates if d.startswith(date[:7])]
    return bool(month_dates) and month_dates[0] == date


def cross_engine_rebalance(
    state: dict[str, Any],
    prices: dict[str, float],
    cost_rate: float,
    ts_utc: str,
    date: str,
) -> None:
    mark_portfolio(state, prices)
    total = float(state["equity_usd"])
    target = total * 0.5
    # Move each engine toward 50% by scaling holdings + cash proportionally.
    for engine_key in ("engine_a", "engine_b"):
        engine = state[engine_key]
        eq = float(engine["equity_usd"])
        if eq <= 0:
            continue
        if abs(eq - target) / total < 1e-6:
            continue
        scale = target / eq
        # Sell down overweight engine first.
        if scale < 1.0:
            for sym, pos in list(engine["positions"].items()):
                px = float(prices.get(sym) or pos.get("last_px") or 0.0)
                sell_qty = float(pos["qty"]) * (1.0 - scale)
                _sell(state, engine_key, sym, sell_qty, px, cost_rate, ts_utc, date, "每月第一個交易日 50/50 跨引擎再平衡")
            # Transfer excess cash to the other engine after both scaled; handled below.
    mark_portfolio(state, prices)
    # Cash transfer to restore 50/50 after sells.
    ea = state["engine_a"]
    eb = state["engine_b"]
    total = float(ea["equity_usd"]) + float(eb["equity_usd"])
    target = total * 0.5
    # If A too heavy, transfer cash A -> B (cash only; residual invested gap closed next signals).
    if float(ea["equity_usd"]) > target + 1e-8:
        xfer = min(float(ea["cash_usd"]), float(ea["equity_usd"]) - target)
        if xfer > 1e-8:
            ea["cash_usd"] = float(ea["cash_usd"]) - xfer
            eb["cash_usd"] = float(eb["cash_usd"]) + xfer
    elif float(eb["equity_usd"]) > target + 1e-8:
        xfer = min(float(eb["cash_usd"]), float(eb["equity_usd"]) - target)
        if xfer > 1e-8:
            eb["cash_usd"] = float(eb["cash_usd"]) - xfer
            ea["cash_usd"] = float(ea["cash_usd"]) + xfer
    mark_portfolio(state, prices)
    state["last_month_rebal"] = _month_key(date)


def execute_pending(
    state: dict[str, Any],
    history: dict[str, list[dict[str, Any]]],
    date: str,
    cost_rate: float,
    ts_utc: str,
) -> None:
    pending = state.get("pending")
    if not pending:
        return
    opens = open_prices_on(history, date)
    if not opens:
        return
    credit_dividends(state, history, date, ts_utc)
    if pending.get("month_rebalance"):
        cross_engine_rebalance(state, opens, cost_rate, ts_utc, date)
    a_w = pending.get("engine_a_weights") or {}
    b_w = pending.get("engine_b_weights") or {}
    rebalance_engine_to_weights(
        state, "engine_a", a_w, opens, cost_rate, ts_utc, date, pending.get("engine_a_reason_zh") or "引擎 A 次日開盤調倉"
    )
    rebalance_engine_to_weights(
        state, "engine_b", b_w, opens, cost_rate, ts_utc, date, pending.get("engine_b_reason_zh") or "引擎 B 次日開盤調倉"
    )
    state["pending"] = None
    mark_portfolio(state, close_prices_on(history, date) or opens)


def queue_signals(
    state: dict[str, Any],
    history: dict[str, list[dict[str, Any]]],
    asof: str,
    cfg: dict[str, Any],
    *,
    smooth_a: bool,
) -> dict[str, Any]:
    a_sig = compute_engine_a_signal(history, asof, cfg)
    held_b = [s for s in state["engine_b"]["positions"].keys() if s != cfg["engine_b"]["park_symbol"]]
    b_sig = compute_engine_b_signal(history, asof, cfg, held_b)
    a_cfg = cfg["engine_a"]
    if smooth_a:
        a_weights = smooth_engine_a_weights(
            state["engine_a"].get("weights") or {},
            a_sig["target_weights"],
            float(a_cfg["smooth_step"]),
            float(a_cfg["deadband"]),
        )
    else:
        a_weights = dict(a_sig["target_weights"])
    state["engine_a"]["last_signal"] = a_sig
    state["engine_b"]["last_signal"] = b_sig
    state["engine_a"]["target_weights"] = a_sig["target_weights"]
    state["engine_b"]["target_weights"] = b_sig["target_weights"]
    pending = {
        "signal_date": asof,
        "engine_a_weights": a_weights,
        "engine_b_weights": dict(b_sig["target_weights"]),
        "engine_a_reason_zh": a_sig["reason_zh"],
        "engine_b_reason_zh": b_sig["reason_zh"],
        "month_rebalance": False,
    }
    state["pending"] = pending
    return pending


def append_equity_point(state: dict[str, Any], ts_utc: str, date: str) -> None:
    pt = {
        "ts_utc": ts_utc,
        "date": date,
        "equity_usd": round(float(state["equity_usd"]), 6),
        "engine_a_equity_usd": round(float(state["engine_a"]["equity_usd"]), 6),
        "engine_b_equity_usd": round(float(state["engine_b"]["equity_usd"]), 6),
        "cash_usd": round(float(state["cash_usd"]), 6),
    }
    pts = state.setdefault("equity_points", [])
    if pts and pts[-1].get("date") == date:
        pts[-1] = pt
    else:
        pts.append(pt)


def initialize_live_book(
    history: dict[str, list[dict[str, Any]]],
    cfg: dict[str, Any],
    now_utc: datetime,
) -> dict[str, Any]:
    """Launch-day initialization: $50,000 book filled at latest real close using current targets."""
    state = create_initial_state(cfg, now_utc)
    asof = _align_calendar(history)
    closes = close_prices_on(history, asof)
    ts_utc = now_utc.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    cost_rate = float(cfg["cost_bps"]) / 10000.0

    a_sig = compute_engine_a_signal(history, asof, cfg)
    b_sig = compute_engine_b_signal(history, asof, cfg, [])
    rebalance_engine_to_weights(
        state,
        "engine_a",
        a_sig["target_weights"],
        closes,
        cost_rate,
        ts_utc,
        asof,
        "啟動日依最新收盤訊號建立引擎 A 目標配置",
    )
    rebalance_engine_to_weights(
        state,
        "engine_b",
        b_sig["target_weights"],
        closes,
        cost_rate,
        ts_utc,
        asof,
        "啟動日依最新收盤訊號建立引擎 B 目標配置",
    )
    state["engine_a"]["last_signal"] = a_sig
    state["engine_b"]["last_signal"] = b_sig
    state["engine_a"]["target_weights"] = a_sig["target_weights"]
    state["engine_b"]["target_weights"] = b_sig["target_weights"]
    mark_portfolio(state, closes)
    state["last_bar_date"] = asof
    state["last_month_rebal"] = _month_key(asof)
    state["initialized"] = True
    state["pending"] = None
    start_date = str(cfg["start_date"])
    if asof < start_date:
        state["launch_fill_note_zh"] = (
            f"啟動日 {start_date} 美股尚未收盤，改以最近已收盤交易日 {asof} 的真實收盤價寫入起始持倉；"
            "其後每個交易日收盤計算訊號，次日開盤執行。"
        )
    else:
        state["launch_fill_note_zh"] = f"啟動日以 {asof} 真實收盤價寫入起始持倉。"
    append_equity_point(state, ts_utc, asof)
    verify_accounting(state, closes)
    return state


def step_to_latest(
    state: dict[str, Any],
    history: dict[str, list[dict[str, Any]]],
    cfg: dict[str, Any],
    now_utc: datetime,
) -> dict[str, Any]:
    """Advance the paper book across any unprocessed closed sessions (idempotent)."""
    if not state.get("initialized"):
        return initialize_live_book(history, cfg, now_utc)

    spy_dates = [b["date"] for b in history.get("SPY") or []]
    last = state.get("last_bar_date")
    pending_dates = [d for d in spy_dates if last is None or d > last]
    cost_rate = float(cfg["cost_bps"]) / 10000.0
    ts_utc = now_utc.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    for date in pending_dates:
        # 1) Execute yesterday's queued orders at today's open.
        if state.get("pending"):
            # Monthly rebalance flag is decided on the execution morning (first trading day).
            if _is_first_trading_day_of_month(history, date) and state.get("last_month_rebal") != _month_key(date):
                state["pending"]["month_rebalance"] = True
            execute_pending(state, history, date, cost_rate, ts_utc)
        elif _is_first_trading_day_of_month(history, date) and state.get("last_month_rebal") != _month_key(date):
            opens = open_prices_on(history, date)
            credit_dividends(state, history, date, ts_utc)
            cross_engine_rebalance(state, opens, cost_rate, ts_utc, date)

        closes = close_prices_on(history, date)
        mark_portfolio(state, closes)
        queue_signals(state, history, date, cfg, smooth_a=True)
        state["last_bar_date"] = date
        append_equity_point(state, ts_utc, date)
        verify_accounting(state, closes)

    # If no new bar, still refresh marks to last close.
    if not pending_dates and state.get("last_bar_date"):
        closes = close_prices_on(history, state["last_bar_date"])
        mark_portfolio(state, closes)
        verify_accounting(state, closes)
    return state


def unrealized_pnl(engine: dict[str, Any]) -> float:
    total = 0.0
    for p in engine.get("positions", {}).values():
        total += float(p["qty"]) * (float(p["last_px"]) - float(p["avg_px"])) - float(p.get("entry_cost_usd") or 0.0)
    return total
