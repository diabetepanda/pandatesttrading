"""Shared paper-book accounting for Strategy Zone US-close systems."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

from src.strategy_desk.settlement import us_close_fields
from src.strategy_desk.symbols import SYMBOL_ZH

IDENTITY_TOL = 1e-6
WEIGHT_TOL = 1e-9


def closes_of(bars: list[dict[str, Any]], field: str = "adj_close") -> list[float]:
    out: list[float] = []
    for b in bars:
        px = b.get(field)
        if px is None:
            px = b.get("close")
        out.append(float(px))
    return out


def slice_to(bars: list[dict[str, Any]], asof: str) -> list[dict[str, Any]]:
    return [b for b in bars if str(b["date"]) <= asof]


def slice_before(bars: list[dict[str, Any]], asof: str) -> list[dict[str, Any]]:
    return [b for b in bars if str(b["date"]) < asof]


def bar_on(bars: list[dict[str, Any]], date: str) -> dict[str, Any] | None:
    for b in bars:
        if b["date"] == date:
            return b
    return None


def last_on_or_before(bars: list[dict[str, Any]], date: str) -> dict[str, Any] | None:
    prev = [b for b in bars if str(b["date"]) <= date]
    return prev[-1] if prev else None


def spy_calendar(history: dict[str, list[dict[str, Any]]]) -> list[str]:
    spy = history.get("SPY") or []
    if not spy:
        raise RuntimeError("缺少 SPY 日線，無法對齊美股交易日")
    return [str(b["date"]) for b in spy]


def align_calendar(history: dict[str, list[dict[str, Any]]], asof: str | None = None) -> str:
    dates = spy_calendar(history)
    if asof:
        prev = [d for d in dates if d <= asof]
        if not prev:
            raise RuntimeError(f"找不到 {asof} 以前的美股交易日")
        return prev[-1]
    return dates[-1]


def normalize_weights(weights: dict[str, float], park: str = "BIL") -> dict[str, float]:
    cleaned = {k: float(v) for k, v in weights.items() if float(v) > WEIGHT_TOL and k != "CASH"}
    total = sum(cleaned.values())
    if total <= WEIGHT_TOL:
        return {park: 1.0}
    if abs(total - 1.0) > 1e-8:
        cleaned = {k: v / total for k, v in cleaned.items()}
    # Recompute residual into park so the published target always sums to 1.
    total = sum(cleaned.values())
    if abs(total - 1.0) > 1e-10:
        cleaned[park] = cleaned.get(park, 0.0) + (1.0 - total)
    cleaned = {k: v for k, v in cleaned.items() if v > WEIGHT_TOL}
    drift = 1.0 - sum(cleaned.values())
    if abs(drift) > 1e-12:
        cleaned[park] = cleaned.get(park, 0.0) + drift
    return cleaned


def assert_weights_sum_to_one(weights: dict[str, float], tol: float = 1e-8) -> float:
    total = sum(float(v) for v in weights.values())
    if abs(total - 1.0) > tol:
        raise AssertionError(f"目標權重總和必須為 1.0，目前為 {total:.12f}")
    return total


def average_weight_maps(maps: list[dict[str, float]], park: str = "BIL") -> dict[str, float]:
    if not maps:
        return {park: 1.0}
    keys: set[str] = set()
    for m in maps:
        keys.update(m)
    n = float(len(maps))
    avg = {k: sum(float(m.get(k) or 0.0) for m in maps) / n for k in keys}
    return normalize_weights(avg, park=park)


def push_rolling_batch(batches: list[dict[str, float]], weights: dict[str, float], n: int) -> list[dict[str, float]]:
    out = list(batches) + [dict(weights)]
    if len(out) > n:
        out = out[-n:]
    return out


def empty_engine(name_zh: str, cash: float) -> dict[str, Any]:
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


def pos_mv(engine: dict[str, Any], prices: dict[str, float]) -> float:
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


def engine_keys(state: dict[str, Any]) -> list[str]:
    return [k for k in state.keys() if k.startswith("engine_") and isinstance(state.get(k), dict)]


def mark_portfolio(state: dict[str, Any], prices: dict[str, float]) -> float:
    total = 0.0
    cash = 0.0
    for key in engine_keys(state):
        total += mark_engine(state[key], prices)
        cash += float(state[key]["cash_usd"])
    state["equity_usd"] = total
    state["cash_usd"] = 0.0 if abs(cash) < 1e-9 else cash
    peak = max(float(state.get("peak_equity_usd") or total), total)
    state["peak_equity_usd"] = peak
    dd = ((peak - total) / peak * 100.0) if peak > 0 else 0.0
    state["max_drawdown_pct"] = max(float(state.get("max_drawdown_pct") or 0.0), dd)
    return total


def verify_book_accounting(state: dict[str, Any], prices: dict[str, float] | None = None, tol: float = IDENTITY_TOL) -> float:
    px = prices or {}
    worst = 0.0
    total = 0.0
    cash = 0.0
    for key in engine_keys(state):
        engine = state[key]
        eq = float(engine["cash_usd"]) + pos_mv(engine, px)
        err = eq - float(engine["equity_usd"])
        worst = max(worst, abs(err))
        total += eq
        cash += float(engine["cash_usd"])
        if float(engine["cash_usd"]) < -tol:
            raise AssertionError("現金不可為負")
    worst = max(worst, abs(total - float(state["equity_usd"])), abs(cash - float(state["cash_usd"])))
    if worst >= tol:
        raise AssertionError(f"帳本恆等式失敗：worst={worst:.3e}")
    return worst


def record_trade(
    state: dict[str, Any],
    *,
    ts_utc: str,
    date: str,
    engine: str,
    engine_zh: str,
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
        "engine_zh": engine_zh,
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


def sell(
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
    record_trade(
        state,
        ts_utc=ts_utc,
        date=date,
        engine=engine_key,
        engine_zh=str(engine.get("name_zh") or engine_key),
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


def buy(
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
    record_trade(
        state,
        ts_utc=ts_utc,
        date=date,
        engine=engine_key,
        engine_zh=str(engine.get("name_zh") or engine_key),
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
    tradable = {k: float(v) for k, v in target_weights.items() if k != "CASH" and float(v) > 0}
    symbols = set(engine["positions"].keys()) | set(tradable.keys())
    for sym in sorted(symbols):
        px = float(prices.get(sym) or 0.0)
        if px <= 0:
            continue
        tgt_val = max(0.0, float(tradable.get(sym) or 0.0)) * eq
        cur_qty = float(engine["positions"].get(sym, {}).get("qty") or 0.0)
        cur_val = cur_qty * px
        if cur_val - tgt_val > 1e-8:
            sell(state, engine_key, sym, (cur_val - tgt_val) / px, px, cost_rate, ts_utc, date, reason_zh)
    mark_engine(engine, prices)
    eq = float(engine["equity_usd"])
    for sym in sorted(symbols):
        px = float(prices.get(sym) or 0.0)
        if px <= 0:
            continue
        tgt_val = max(0.0, float(tradable.get(sym) or 0.0)) * eq
        cur_qty = float(engine["positions"].get(sym, {}).get("qty") or 0.0)
        cur_val = cur_qty * px
        if tgt_val - cur_val > 1e-8:
            buy(state, engine_key, sym, (tgt_val - cur_val) / px, px, cost_rate, ts_utc, date, reason_zh)
    engine["target_weights"] = dict(target_weights)
    mark_engine(engine, prices)


def credit_dividends(
    state: dict[str, Any],
    history: dict[str, list[dict[str, Any]]],
    date: str,
    ts_utc: str,
) -> None:
    for engine_key in engine_keys(state):
        engine = state[engine_key]
        for sym, pos in list(engine.get("positions", {}).items()):
            bar = bar_on(history.get(sym) or [], date)
            if not bar:
                continue
            dv = float(bar.get("dividend") or 0.0)
            qty = float(pos.get("qty") or 0.0)
            if dv > 0 and qty > 0:
                cash_div = qty * dv
                engine["cash_usd"] = float(engine["cash_usd"]) + cash_div
                state.setdefault("dividends", []).append(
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
        bar = last_on_or_before(bars, date)
        if bar:
            out[sym] = float(bar["close"])
    return out


def open_prices_on(history: dict[str, list[dict[str, Any]]], date: str) -> dict[str, float]:
    out: dict[str, float] = {}
    for sym, bars in history.items():
        bar = bar_on(bars, date)
        if bar:
            out[sym] = float(bar["open"])
        else:
            prev = last_on_or_before(bars, date)
            if prev:
                out[sym] = float(prev["close"])
    return out


def append_equity_point(state: dict[str, Any], ts_utc: str, date: str) -> None:
    pt: dict[str, Any] = {
        "ts_utc": ts_utc,
        "date": date,
        "equity_usd": round(float(state["equity_usd"]), 6),
        "cash_usd": round(float(state["cash_usd"]), 6),
    }
    for key in engine_keys(state):
        pt[f"{key}_equity_usd"] = round(float(state[key]["equity_usd"]), 6)
    pts = state.setdefault("equity_points", [])
    if pts and pts[-1].get("date") == date:
        pts[-1] = pt
    else:
        pts.append(pt)


def launch_note(cfg: dict[str, Any], asof: str) -> str:
    start_date = str(cfg["start_date"])
    if asof < start_date:
        return (
            f"啟動日 {start_date} 美股尚未收盤，改以最近已收盤交易日 {asof} 的真實收盤價寫入起始持倉；"
            "其後每個交易日收盤計算訊號，次日開盤執行。"
        )
    return f"啟動日以 {asof} 真實收盤價寫入起始持倉。"


def now_iso(now_utc: datetime) -> str:
    return now_utc.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def unrealized_pnl(engine: dict[str, Any]) -> float:
    total = 0.0
    for p in engine.get("positions", {}).values():
        total += float(p["qty"]) * (float(p["last_px"]) - float(p["avg_px"])) - float(p.get("entry_cost_usd") or 0.0)
    return total
