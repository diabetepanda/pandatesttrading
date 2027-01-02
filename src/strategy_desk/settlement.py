"""Display-only close settlement helpers. Never changes cash, qty, or equity."""

from __future__ import annotations

from typing import Any


CLOSE_ACTIONS = {
    "PARTIAL_CLOSE",
    "CLOSE",
    "REDUCE",
    "EXIT",
    "STOP_LOSS",
    "STOP_LOSS_S35",
    "SELL",
    "SMOOTH_TRIM",
    "SMOOTH_FLIP",
    "SPOT_MA50_EXIT",
    "SPOT_WEIGHT_ADJ",
    "CARRY_IDLE_SCALE_DOWN",
    "CARRY_REBAL_DRIFT+SCALE_DOWN",
}


def _finite(val: Any) -> float | None:
    if val is None or val == "":
        return None
    try:
        n = float(val)
    except (TypeError, ValueError):
        return None
    if n != n:  # NaN
        return None
    return n


def realized_ret_pct(realized_pnl_usd: float | None, entry_notional_usd: float | None) -> float | None:
    pnl = _finite(realized_pnl_usd)
    notional = _finite(entry_notional_usd)
    if pnl is None or notional is None or abs(notional) <= 1e-12:
        return None
    return round((pnl / abs(notional)) * 100.0, 4)


def us_close_fields(
    *,
    avg_px: float,
    exit_px: float,
    closed_qty: float,
    remain_qty: float,
    cost_usd: float,
    realized_pnl_usd: float,
    entry_cost_usd: float = 0.0,
) -> dict[str, Any]:
    """Settlement fields for a US/cross-market sell, including allocated entry cost."""
    entry_notional = abs(closed_qty) * float(avg_px)
    close_type = "FULL" if remain_qty <= 1e-10 else "PARTIAL"
    total_cost = float(entry_cost_usd) + float(cost_usd)
    return {
        "close_type": close_type,
        "entry_px": round(float(avg_px), 8),
        "exit_px": round(float(exit_px), 8),
        "closed_qty": round(float(closed_qty), 8),
        "closed_notional_usd": round(abs(closed_qty) * float(exit_px), 4),
        "entry_cost_usd": round(float(entry_cost_usd), 6),
        "fee_usd": round(float(cost_usd), 6),
        "total_cost_usd": round(total_cost, 6),
        "slip_usd": None,
        "realized_pnl_usd": round(float(realized_pnl_usd), 4),
        "realized_ret_pct": realized_ret_pct(realized_pnl_usd, entry_notional),
        "entry_notional_usd": round(entry_notional, 4),
    }


def derive_us_entry_px(trade: dict[str, Any]) -> float | None:
    """Recover sell-time average cost from existing realized PnL identity. None if not exact."""
    existing = _finite(trade.get("entry_px") if trade.get("entry_px") is not None else trade.get("avg_px"))
    if existing is not None and existing > 0:
        return existing
    side = str(trade.get("side") or trade.get("action") or "").upper()
    if side not in {"SELL", "CLOSE", "REDUCE", "EXIT", "STOP_LOSS"}:
        return None
    qty = _finite(trade.get("qty") if trade.get("qty") is not None else trade.get("closed_qty"))
    px = _finite(trade.get("exit_px") if trade.get("exit_px") is not None else trade.get("price"))
    realized = _finite(trade.get("realized_pnl_usd"))
    cost = _finite(trade.get("cost_usd") if trade.get("cost_usd") is not None else trade.get("fee_usd"))
    entry_cost = _finite(trade.get("entry_cost_usd")) or 0.0
    if qty is None or px is None or realized is None or cost is None or abs(qty) <= 1e-12:
        return None
    # realized = qty * (px - avg) - entry_cost - cost  => avg = px - (realized + entry_cost + cost) / qty
    avg = px - ((realized + entry_cost + cost) / qty)
    if avg <= 0:
        return None
    return avg


def is_close_event(trade: dict[str, Any]) -> bool:
    action = str(trade.get("action") or "").upper()
    side = str(trade.get("side") or "").upper()
    reason = str(trade.get("close_reason") or "").upper()
    if trade.get("close_type") in {"PARTIAL", "FULL"}:
        return True
    if side == "SELL":
        return True
    if action in CLOSE_ACTIONS or reason in CLOSE_ACTIONS:
        return True
    if action.startswith("CARRY_CLOSE_"):
        return True
    if action == "SPOT_WEIGHT_ADJ":
        old_q = _finite(trade.get("old_qty"))
        new_q = _finite(trade.get("new_qty"))
        return old_q is not None and new_q is not None and abs(new_q) + 1e-12 < abs(old_q)
    return False


def collect_us_closed_positions(trades: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Build settled rows from US/cross-market ledgers. Replay remaining qty to tag PARTIAL/FULL."""
    chrono = list(reversed(trades or []))
    # If caller already passed chronological trades, detect by timestamps.
    ts = [str(t.get("ts_utc") or t.get("date") or "") for t in (trades or [])]
    if ts == sorted(ts):
        chrono = list(trades or [])
    remaining: dict[tuple[str, str], float] = {}
    avg_px: dict[tuple[str, str], float] = {}
    rows: list[dict[str, Any]] = []
    for t in chrono:
        key = (str(t.get("engine") or ""), str(t.get("symbol") or ""))
        side = str(t.get("side") or "").upper()
        qty = float(t.get("qty") or 0.0)
        px = float(t.get("price") or t.get("exit_px") or 0.0)
        if side == "BUY" and qty > 0 and px > 0:
            old_q = remaining.get(key, 0.0)
            old_avg = avg_px.get(key, px)
            new_q = old_q + qty
            avg_px[key] = ((old_q * old_avg) + (qty * px)) / new_q if new_q > 0 else px
            remaining[key] = new_q
            continue
        if side != "SELL" or qty <= 0:
            continue
        old_q = remaining.get(key, 0.0)
        sold = min(qty, old_q) if old_q > 0 else qty
        remain = max(0.0, old_q - sold)
        remaining[key] = remain
        entry = derive_us_entry_px(t)
        if entry is None:
            entry = avg_px.get(key)
        realized = _finite(t.get("realized_pnl_usd"))
        cost = _finite(t.get("fee_usd") if t.get("fee_usd") is not None else t.get("cost_usd"))
        close_type = t.get("close_type") or ("FULL" if remain <= 1e-10 else "PARTIAL")
        entry_notional = (abs(sold) * entry) if entry is not None else None
        ret = t.get("realized_ret_pct")
        if ret is None:
            ret = realized_ret_pct(realized, entry_notional)
        rows.append(
            {
                "engine": t.get("engine"),
                "engine_zh": t.get("engine_zh"),
                "symbol": t.get("symbol"),
                "name_zh": t.get("name_zh") or t.get("symbol"),
                "side": "LONG",
                "side_zh": "做多",
                "close_type": close_type,
                "close_reason": t.get("reason_zh") or "SELL",
                "close_reason_zh": t.get("reason_zh") or "賣出",
                "qty": sold,
                "closed_qty": t.get("closed_qty") if t.get("closed_qty") is not None else sold,
                "entry_px": None if entry is None else round(float(entry), 8),
                "exit_px": t.get("exit_px") if t.get("exit_px") is not None else (round(px, 8) if px else None),
                "exit_utc": t.get("ts_utc"),
                "exit_taipei": t.get("date"),
                "closed_notional_usd": t.get("closed_notional_usd")
                if t.get("closed_notional_usd") is not None
                else (round(abs(sold) * px, 4) if px else None),
                "entry_cost_usd": _finite(t.get("entry_cost_usd")),
                "fee_usd": cost,
                "total_cost_usd": _finite(t.get("total_cost_usd"))
                if t.get("total_cost_usd") is not None
                else (round((_finite(t.get("entry_cost_usd")) or 0.0) + (cost or 0.0), 6) if cost is not None else None),
                "slip_usd": t.get("slip_usd"),
                "realized_pnl_usd": realized,
                "realized_ret_pct": ret,
                "entry_notional_usd": None if entry_notional is None else round(entry_notional, 4),
            }
        )
        if remain <= 1e-10:
            avg_px.pop(key, None)
    rows.sort(key=lambda r: str(r.get("exit_utc") or ""), reverse=True)
    return rows
