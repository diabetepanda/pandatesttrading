"""V2 display-only settlement records. Does not alter fills, cash, or equity."""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any


def _f(val: Any, default: float | None = None) -> float | None:
    if val is None or val == "":
        return default
    try:
        n = float(val)
    except (TypeError, ValueError):
        return default
    if n != n:
        return default
    return n


def holding_days(entry_utc: str | None, exit_utc: str | None) -> float | None:
    if not entry_utc or not exit_utc:
        return None
    try:
        t0 = datetime.strptime(str(entry_utc), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        t1 = datetime.strptime(str(exit_utc), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        return max(0.0, round((t1 - t0).total_seconds() / 86400.0, 2))
    except Exception:
        return None


def enrich_closed_record(rec: dict[str, Any], *, close_type: str | None = None) -> dict[str, Any]:
    """Add settlement keys onto an existing closed-position dict without rewriting PnL math."""
    out = dict(rec)
    qty = _f(out.get("closed_qty") if out.get("closed_qty") is not None else out.get("qty"))
    exit_px = _f(out.get("exit_px"))
    entry_px = _f(out.get("entry_px"))
    fee = _f(out.get("fee_usd"))
    slip = _f(out.get("slip_usd"))
    if fee is None and slip is None and _f(out.get("total_cost_usd")) is not None:
        # Keep combined cost visible; do not invent a fee/slip split.
        pass
    if out.get("close_type") not in {"PARTIAL", "FULL"}:
        reason = str(out.get("close_reason") or "")
        if close_type in {"PARTIAL", "FULL"}:
            out["close_type"] = close_type
        elif reason in {"SMOOTH_TRIM", "SPOT_WEIGHT_ADJ", "CARRY_IDLE_SCALE_DOWN"} or "SCALE_DOWN" in reason:
            out["close_type"] = "PARTIAL"
        else:
            out["close_type"] = "FULL"
    if qty is not None:
        out["closed_qty"] = round(abs(qty), 8)
    if exit_px is not None and qty is not None and out.get("closed_notional_usd") is None:
        out["closed_notional_usd"] = round(abs(qty) * exit_px, 4)
    if entry_px is not None and qty is not None and out.get("entry_notional_usd") in (None, 0, 0.0):
        out["entry_notional_usd"] = round(abs(qty) * entry_px, 4)
    return out


def make_partial_e1_record(
    pos: dict[str, Any],
    *,
    closed_qty_signed: float,
    exit_px: float,
    exit_utc: str,
    exit_fee_usd: float,
    exit_slip_usd: float,
    close_reason: str = "SMOOTH_TRIM",
    close_reason_zh: str = "每日 1/7 平滑減碼",
) -> dict[str, Any]:
    old_qty = float(pos["qty"])
    close_frac = abs(closed_qty_signed) / max(1e-15, abs(old_qty))
    entry_px = float(pos["entry_px"])
    price_pnl = float(closed_qty_signed) * (float(exit_px) - entry_px)
    funding_pnl = float(pos.get("acc_funding_usd", 0.0)) * close_frac
    entry_cost = float(pos.get("entry_cost_usd", 0.0)) * close_frac
    total_cost = entry_cost + float(exit_fee_usd) + float(exit_slip_usd)
    net_pnl = price_pnl + funding_pnl - total_cost
    entry_notl = abs(closed_qty_signed) * entry_px
    ret_pct = (net_pnl / entry_notl * 100.0) if entry_notl > 1e-9 else 0.0
    return enrich_closed_record(
        {
            "engine": "engine1",
            "engine_zh": "引擎一（強弱配對）",
            "symbol": str(pos.get("symbol", "")),
            "side": str(pos.get("side", "LONG" if old_qty > 0 else "SHORT")),
            "side_zh": "做多" if old_qty > 0 else "做空",
            "qty": round(closed_qty_signed, 8),
            "entry_utc": pos.get("entry_utc"),
            "entry_px": round(entry_px, 8),
            "exit_utc": exit_utc,
            "exit_px": round(float(exit_px), 8),
            "holding_days": holding_days(pos.get("entry_utc"), exit_utc) or 0.0,
            "close_reason": close_reason,
            "close_reason_zh": close_reason_zh,
            "close_type": "PARTIAL",
            "price_pnl_usd": round(price_pnl, 4),
            "funding_pnl_usd": round(funding_pnl, 4),
            "total_cost_usd": round(total_cost, 4),
            "fee_usd": round(float(exit_fee_usd), 6),
            "slip_usd": round(float(exit_slip_usd), 6),
            "realized_pnl_usd": round(net_pnl, 4),
            "realized_ret_pct": round(ret_pct, 2),
            "entry_notional_usd": round(entry_notl, 2),
            "closed_qty": round(abs(closed_qty_signed), 8),
            "closed_notional_usd": round(abs(closed_qty_signed) * float(exit_px), 4),
        },
        close_type="PARTIAL",
    )


def reconstruct_engine1_settlements(engine1: dict[str, Any]) -> list[dict[str, Any]]:
    """Replay Engine 1 trades + funding to recover historical trim/close settlement.

    Returns rows only when entry_px can be recovered from a complete open→close path.
    """
    trades = list(engine1.get("trades") or [])
    funding = list(engine1.get("funding_events") or [])
    events: list[tuple[str, int, dict[str, Any]]] = []
    for i, ev in enumerate(funding):
        events.append((str(ev.get("ts_utc") or ""), i, {"kind": "funding", **ev}))
    for i, tr in enumerate(trades):
        events.append((str(tr.get("ts_utc") or tr.get("exec_utc") or ""), 10_000 + i, {"kind": "trade", **tr}))
    events.sort(key=lambda x: (x[0], x[1]))

    book: dict[str, dict[str, Any]] = {}
    rows: list[dict[str, Any]] = []

    def _open(sym: str, qty: float, px: float, ts: str, cost: float) -> None:
        book[sym] = {
            "symbol": sym,
            "qty": qty,
            "entry_px": px,
            "entry_utc": ts,
            "entry_cost_usd": cost,
            "acc_funding_usd": 0.0,
            "side": "LONG" if qty > 0 else "SHORT",
        }

    for ts, _ord, ev in events:
        if ev.get("kind") == "funding":
            sym = str(ev.get("symbol") or "")
            pos = book.get(sym)
            if pos is None:
                continue
            pos["acc_funding_usd"] = float(pos.get("acc_funding_usd", 0.0)) + float(ev.get("funding_pnl_usd") or 0.0)
            continue

        act = str(ev.get("action") or "")
        sym = str(ev.get("symbol") or "")
        px = _f(ev.get("exec_px") if ev.get("exec_px") is not None else ev.get("fill_px"))
        fee = float(ev.get("fee_usd") or 0.0)
        slip = float(ev.get("slip_usd") or 0.0)
        cost = fee + slip
        if act == "STOP_LOSS_S35":
            pos = book.pop(sym, None)
            if pos is None or px is None:
                continue
            rec = make_partial_e1_record(
                pos,
                closed_qty_signed=float(pos["qty"]),
                exit_px=px,
                exit_utc=ts,
                exit_fee_usd=fee,
                exit_slip_usd=slip,
                close_reason="STOP_LOSS_S35",
                close_reason_zh="空單 -35% 硬停損",
            )
            rec["close_type"] = "FULL"
            rec["qty"] = round(float(pos["qty"]), 8)
            rows.append(rec)
            continue

        old_q = _f(ev.get("old_qty"))
        new_q = _f(ev.get("new_qty"))
        if px is None or old_q is None or new_q is None:
            continue
        pos = book.get(sym)

        if abs(old_q) <= 1e-15 and abs(new_q) > 1e-15:
            _open(sym, new_q, px, ts, cost)
            continue

        if pos is None:
            # Incomplete path: cannot recover entry_px.
            if abs(new_q) + 1e-12 < abs(old_q) or abs(new_q) <= 1e-15 or old_q * new_q < 0:
                closed_signed = old_q if (abs(new_q) <= 1e-15 or old_q * new_q < 0) else (old_q - new_q)
                rows.append(
                    {
                        "engine": "engine1",
                        "engine_zh": "引擎一（強弱配對）",
                        "symbol": sym,
                        "side": "LONG" if old_q > 0 else "SHORT",
                        "side_zh": "做多" if old_q > 0 else "做空",
                        "qty": closed_signed,
                        "closed_qty": abs(closed_signed),
                        "entry_px": None,
                        "exit_px": px,
                        "exit_utc": ts,
                        "close_reason": act or "SMOOTH_TRIM",
                        "close_type": "FULL" if abs(new_q) <= 1e-15 or old_q * new_q < 0 else "PARTIAL",
                        "fee_usd": fee,
                        "slip_usd": slip,
                        "realized_pnl_usd": None,
                        "realized_ret_pct": None,
                        "closed_notional_usd": abs(closed_signed) * px,
                    }
                )
            continue

        # Side flip: close old fully, then open new.
        if old_q * new_q < 0:
            rec = make_partial_e1_record(
                pos,
                closed_qty_signed=float(pos["qty"]),
                exit_px=px,
                exit_utc=ts,
                exit_fee_usd=fee * (abs(old_q) / max(1e-15, abs(old_q) + abs(new_q))),
                exit_slip_usd=slip * (abs(old_q) / max(1e-15, abs(old_q) + abs(new_q))),
                close_reason="SMOOTH_FLIP",
                close_reason_zh="多空反手平倉",
            )
            rec["close_type"] = "FULL"
            rows.append(rec)
            open_frac = abs(new_q) / max(1e-15, abs(new_q - old_q))
            _open(sym, new_q, px, ts, cost * open_frac)
            continue

        if abs(new_q) <= 1e-15:
            rec = make_partial_e1_record(
                pos,
                closed_qty_signed=float(pos["qty"]),
                exit_px=px,
                exit_utc=ts,
                exit_fee_usd=fee,
                exit_slip_usd=slip,
                close_reason="CLOSE",
                close_reason_zh="跌出榜平滑清倉",
            )
            rec["close_type"] = "FULL"
            rows.append(rec)
            book.pop(sym, None)
            continue

        if abs(new_q) > abs(old_q) + 1e-15:
            add_q = abs(new_q) - abs(old_q)
            pos["entry_px"] = (abs(old_q) * float(pos["entry_px"]) + add_q * px) / abs(new_q)
            pos["entry_cost_usd"] = float(pos.get("entry_cost_usd", 0.0)) + cost
            pos["qty"] = new_q
            continue

        if abs(new_q) + 1e-15 < abs(old_q):
            closed_signed = old_q - new_q
            rec = make_partial_e1_record(
                pos,
                closed_qty_signed=closed_signed,
                exit_px=px,
                exit_utc=ts,
                exit_fee_usd=fee,
                exit_slip_usd=slip,
            )
            rows.append(rec)
            keep = abs(new_q) / max(1e-15, abs(old_q))
            pos["qty"] = new_q
            pos["acc_funding_usd"] = float(pos.get("acc_funding_usd", 0.0)) * keep
            pos["entry_cost_usd"] = float(pos.get("entry_cost_usd", 0.0)) * keep

    return rows


def reconstruct_engine2_partials(engine2: dict[str, Any]) -> list[dict[str, Any]]:
    """Recover Engine 2 spot reductions and carry scale-downs from trade logs."""
    rows: list[dict[str, Any]] = []
    spot_book: dict[str, dict[str, Any]] = {}
    carry_book: dict[str, dict[str, Any]] = {}
    for tr in engine2.get("trades") or []:
        act = str(tr.get("action") or "")
        ts = str(tr.get("ts_utc") or "")
        fee = float(tr.get("fee_usd") or 0.0)
        slip = float(tr.get("slip_usd") or 0.0)
        cost = fee + slip
        if act == "SPOT_MA50_ENTRY":
            sym = str(tr.get("symbol") or "")
            spot_book[sym] = {
                "symbol": str(tr.get("spot_symbol") or sym),
                "qty": float(tr.get("new_qty") or 0.0),
                "entry_px": float(tr.get("exec_px") or 0.0),
                "entry_utc": ts,
                "entry_cost_usd": cost,
            }
        elif act == "SPOT_WEIGHT_ADJ":
            sym = str(tr.get("symbol") or "")
            pos = spot_book.get(sym)
            old_q = float(tr.get("old_qty") or 0.0)
            new_q = float(tr.get("new_qty") or 0.0)
            px = float(tr.get("exec_px") or 0.0)
            if pos is None:
                if new_q + 1e-12 < old_q:
                    rows.append(
                        {
                            "engine": "engine2_spot",
                            "engine_zh": "引擎二（現貨 50MA）",
                            "symbol": str(tr.get("spot_symbol") or sym),
                            "side": "LONG",
                            "side_zh": "現貨買進",
                            "close_type": "PARTIAL",
                            "close_reason": "SPOT_WEIGHT_ADJ",
                            "close_reason_zh": "現貨權重微調減倉",
                            "qty": old_q - new_q,
                            "closed_qty": old_q - new_q,
                            "entry_px": None,
                            "exit_px": px or None,
                            "exit_utc": ts,
                            "fee_usd": fee,
                            "slip_usd": slip,
                            "realized_pnl_usd": None,
                            "realized_ret_pct": None,
                        }
                    )
                continue
            if new_q > old_q and new_q > 1e-15:
                add_q = new_q - old_q
                pos["entry_px"] = (old_q * float(pos["entry_px"]) + add_q * px) / new_q
                pos["entry_cost_usd"] = float(pos["entry_cost_usd"]) + cost
                pos["qty"] = new_q
            elif new_q + 1e-12 < old_q:
                closed = old_q - new_q
                entry_px = float(pos["entry_px"])
                close_frac = closed / max(1e-15, old_q)
                entry_cost = float(pos["entry_cost_usd"]) * close_frac
                price_pnl = closed * (px - entry_px)
                net = price_pnl - entry_cost - cost
                entry_notl = closed * entry_px
                rows.append(
                    enrich_closed_record(
                        {
                            "engine": "engine2_spot",
                            "engine_zh": "引擎二（現貨 50MA）",
                            "symbol": str(pos.get("symbol") or sym),
                            "side": "LONG",
                            "side_zh": "現貨買進",
                            "qty": closed,
                            "closed_qty": closed,
                            "entry_utc": pos.get("entry_utc"),
                            "entry_px": round(entry_px, 8),
                            "exit_utc": ts,
                            "exit_px": round(px, 8),
                            "holding_days": holding_days(pos.get("entry_utc"), ts) or 0.0,
                            "close_reason": "SPOT_WEIGHT_ADJ",
                            "close_reason_zh": "現貨權重微調減倉",
                            "close_type": "PARTIAL",
                            "price_pnl_usd": round(price_pnl, 4),
                            "funding_pnl_usd": 0.0,
                            "fee_usd": round(fee, 6),
                            "slip_usd": round(slip, 6),
                            "total_cost_usd": round(entry_cost + cost, 4),
                            "realized_pnl_usd": round(net, 4),
                            "realized_ret_pct": round((net / entry_notl * 100.0) if entry_notl > 1e-9 else 0.0, 2),
                            "entry_notional_usd": round(entry_notl, 2),
                            "closed_notional_usd": round(closed * px, 4),
                        },
                        close_type="PARTIAL",
                    )
                )
                keep = new_q / max(1e-15, old_q)
                pos["qty"] = new_q
                pos["entry_cost_usd"] = float(pos["entry_cost_usd"]) * keep
        elif act == "SPOT_MA50_EXIT":
            spot_book.pop(str(tr.get("symbol") or ""), None)
        elif act == "CARRY_ENTRY":
            sym = str(tr.get("symbol") or "")
            carry_book[sym] = {
                "qty": float(tr.get("qty") or tr.get("new_qty") or 0.0),
                "entry_px": float(tr.get("spot_px") or 0.0),
                "entry_utc": ts,
            }
        elif act.startswith("CARRY_CLOSE_"):
            carry_book.pop(str(tr.get("symbol") or ""), None)
        elif "SCALE_DOWN" in act or act == "CARRY_REBAL_DRIFT":
            old_q = _f(tr.get("old_qty"))
            new_q = _f(tr.get("new_qty"))
            if old_q is None or new_q is None or new_q + 1e-12 >= old_q:
                continue
            closed = old_q - new_q
            px = _f(tr.get("spot_px"))
            pos = carry_book.get(str(tr.get("symbol") or ""))
            entry_px = float(pos["entry_px"]) if pos and pos.get("entry_px") else None
            rows.append(
                {
                    "engine": "engine2_carry",
                    "engine_zh": "引擎二（期現套利）",
                    "symbol": tr.get("symbol"),
                    "side": "CARRY",
                    "side_zh": "期現套利",
                    "close_type": "PARTIAL",
                    "close_reason": act,
                    "close_reason_zh": "縮減套利部位",
                    "qty": closed,
                    "closed_qty": closed,
                    "entry_px": entry_px,
                    "exit_px": px,
                    "exit_utc": ts,
                    "fee_usd": fee,
                    "slip_usd": slip,
                    "closed_notional_usd": None if px is None else round(closed * px, 4),
                    # Carry scale-down does not book a separate realized ledger line; omit unless recorded.
                    "realized_pnl_usd": _f(tr.get("realized_pnl_usd") if tr.get("realized_pnl_usd") is not None else tr.get("net_pnl_usd")),
                    "realized_ret_pct": _f(tr.get("realized_ret_pct")),
                }
            )
            if pos is not None:
                pos["qty"] = new_q
    return rows
