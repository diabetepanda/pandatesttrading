"""Independent simulated short-term trading ledger for the Trading Manager.

Strictly isolated from Signal Desk's existing 7 strategies:
- Virtual starting capital: $100,000 USD
- Short-term only (timeframes restricted to real adapter-supported intraday bars: 1m, 15m, 1h, 4h)
- No tick / millisecond HFT claims (shortest adapter interval is 1m closed candles)
- No automatic order placement; purely ledger accounting, validation, and serialization
"""

from __future__ import annotations

import copy
import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

LEDGER_SCHEMA_VERSION = "ai_shortterm_ledger_v1"
ACCOUNT_ID = "ai-shortterm-desk"
DEFAULT_INITIAL_CAPITAL_USD = 100_000.0
SHORT_TERM_TIMEFRAMES: tuple[str, ...] = ("1m", "15m", "1h", "4h")
SHORTEST_ADAPTER_TIMEFRAME = "1m"
SHORTEST_ACTIVE_SCHEDULE_TIMEFRAME = "4h"
MAX_SHORT_TERM_HOLD_MINUTES = 48 * 60  # 48 hours upper bound: short-term only, no long-term positions
VALID_DIRECTIONS = ("LONG", "SHORT")
TAIPEI_TZ = timezone(timedelta(hours=8))


def _utc_now(now_utc: datetime | str | None = None) -> datetime:
    if now_utc is None:
        return datetime.now(timezone.utc)
    if isinstance(now_utc, datetime):
        return now_utc.astimezone(timezone.utc) if now_utc.tzinfo else now_utc.replace(tzinfo=timezone.utc)
    raw = str(now_utc).strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    dt = datetime.fromisoformat(raw)
    return dt.astimezone(timezone.utc) if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def to_iso_utc(now_utc: datetime | str | None = None) -> str:
    return _utc_now(now_utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def format_taipei_time(ts_utc: datetime | str | None) -> str:
    if not ts_utc:
        return "--"
    dt = _utc_now(ts_utc).astimezone(TAIPEI_TZ)
    return dt.strftime("%Y/%m/%d %H:%M:%S")


def format_hold_horizon_zh(minutes: int) -> str:
    mins = int(minutes)
    if mins < 60:
        return f"預計 {mins} 分鐘內出場"
    if mins % 60 == 0:
        return f"預計 {mins // 60} 小時內出場"
    hours, rem = divmod(mins, 60)
    return f"預計 {hours} 小時 {rem} 分鐘內出場"


def _round_usd(val: float) -> float:
    return round(float(val), 6)


def _signed_price_pnl(direction: str, size_qty: float, entry_price: float, exit_or_mark_price: float) -> float:
    delta = float(exit_or_mark_price) - float(entry_price)
    if direction == "SHORT":
        delta = -delta
    return float(size_qty) * delta


def _default_data_timeframe_meta() -> dict[str, Any]:
    return {
        "active_interval": SHORTEST_ADAPTER_TIMEFRAME,
        "shortest_adapter_interval": SHORTEST_ADAPTER_TIMEFRAME,
        "shortest_active_schedule_interval": SHORTEST_ACTIVE_SCHEDULE_TIMEFRAME,
        "supported_intervals": list(SHORT_TERM_TIMEFRAMES),
        "has_tick_or_ms_data": False,
        "label_zh": "1 分鐘收盤 K 線（1m）",
        "schedule_note_zh": "目前全站線上排程最短為 4 小時（4h）；V1 分鐘掃描已停用。",
        "note_zh": (
            "現有資料轉接器（Binance Vision / OKX / Bybit 等加密公開 API）支援的最短週期為 1 分鐘收盤 K 線（1m），"
            "無逐筆（tick）或毫秒級資料，非毫秒級高頻；可選短線週期為 1m / 15m / 1h / 4h。"
            "美股／台股／指數現有資料僅支援日線（1d），不納入本區短線交易。"
        ),
    }


def create_empty_ledger(
    initial_capital_usd: float = DEFAULT_INITIAL_CAPITAL_USD,
    now_utc: datetime | str | None = None,
) -> dict[str, Any]:
    """Create a clean, empty $100,000 independent short-term ledger with zero fabricated trades."""
    cap = float(initial_capital_usd)
    if cap <= 0:
        raise ValueError("initial_capital_usd must be positive")
    ts_iso = to_iso_utc(now_utc)
    return {
        "schema": LEDGER_SCHEMA_VERSION,
        "account_id": ACCOUNT_ID,
        "name_zh": "AI 短線交易",
        "owner_zh": "交易總管獨立模擬帳戶",
        "isolated_from_main_strategies": True,
        "auto_execution": False,
        "short_term_only": True,
        "max_hold_minutes": MAX_SHORT_TERM_HOLD_MINUTES,
        "currency": "USD",
        "timezone_display": "Asia/Taipei",
        "created_at_utc": ts_iso,
        "updated_at_utc": ts_iso,
        "updated_at_taipei": format_taipei_time(ts_iso),
        "data_timeframe": _default_data_timeframe_meta(),
        "initial_capital_usd": _round_usd(cap),
        "cash_usd": _round_usd(cap),
        "margin_used_usd": 0.0,
        "equity_usd": _round_usd(cap),
        "realized_pnl_usd": 0.0,
        "unrealized_pnl_usd": 0.0,
        "net_pnl_usd": 0.0,
        "return_pct": 0.0,
        "total_fees_usd": 0.0,
        "total_slippage_usd": 0.0,
        "max_drawdown_pct": 0.0,
        "open_positions": [],
        "closed_trades": [],
        "equity_curve": [],
    }


def _recalculate_account(ledger: dict[str, Any], now_utc: datetime | str | None = None) -> dict[str, Any]:
    """Recompute account totals from open_positions, closed_trades, and cash_usd."""
    init_cap = float(ledger["initial_capital_usd"])
    margin_used = 0.0
    open_price_pnl = 0.0
    open_unrealized_net = 0.0
    open_fees = 0.0
    open_slippage = 0.0

    for pos in ledger["open_positions"]:
        qty = float(pos["size_qty"])
        entry_px = float(pos["entry_price"])
        mark_px = float(pos["mark_price"]) if pos.get("mark_price") is not None else entry_px
        notional = float(pos["size_notional_usd"])
        entry_fee = float(pos["entry_fee_usd"])
        entry_slip = float(pos["entry_slippage_usd"])
        price_pnl = _signed_price_pnl(str(pos["direction"]), qty, entry_px, mark_px)
        net_upnl = price_pnl - entry_fee - entry_slip
        pos["unrealized_pnl_usd"] = _round_usd(net_upnl)
        pos["unrealized_ret_pct"] = round((net_upnl / notional) * 100.0, 4) if notional > 0 else 0.0
        margin_used += notional
        open_price_pnl += price_pnl
        open_unrealized_net += net_upnl
        open_fees += entry_fee
        open_slippage += entry_slip

    realized_pnl = sum(float(t["net_pnl_usd"]) for t in ledger["closed_trades"])
    closed_fees = sum(float(t["fee_usd"]) for t in ledger["closed_trades"])
    closed_slippage = sum(float(t["slippage_usd"]) for t in ledger["closed_trades"])

    cash = float(ledger["cash_usd"])
    equity = cash + margin_used + open_price_pnl
    net_pnl = equity - init_cap
    ret_pct = (net_pnl / init_cap) * 100.0 if init_cap > 0 else 0.0

    ledger["margin_used_usd"] = _round_usd(margin_used)
    ledger["realized_pnl_usd"] = _round_usd(realized_pnl)
    ledger["unrealized_pnl_usd"] = _round_usd(open_unrealized_net)
    ledger["equity_usd"] = _round_usd(equity)
    ledger["net_pnl_usd"] = _round_usd(net_pnl)
    ledger["return_pct"] = round(ret_pct, 4)
    ledger["total_fees_usd"] = _round_usd(closed_fees + open_fees)
    ledger["total_slippage_usd"] = _round_usd(closed_slippage + open_slippage)

    # Max drawdown over recorded equity curve points (plus current equity if curve exists)
    peak = init_cap
    mdd = 0.0
    for pt in ledger.get("equity_curve", []):
        eq = float(pt.get("equity_usd", init_cap))
        if eq > peak:
            peak = eq
        if peak > 0:
            mdd = max(mdd, (peak - eq) / peak * 100.0)
    if equity > peak:
        peak = equity
    if peak > 0:
        mdd = max(mdd, (peak - equity) / peak * 100.0)
    ledger["max_drawdown_pct"] = round(mdd, 4)

    if now_utc is not None:
        ts_iso = to_iso_utc(now_utc)
        ledger["updated_at_utc"] = ts_iso
        ledger["updated_at_taipei"] = format_taipei_time(ts_iso)
    return ledger


def _validate_short_term_params(
    *,
    symbol: str,
    direction: str,
    timeframe: str,
    entry_price: float,
    size_qty: float,
    open_reason: str,
    planned_stop_loss: float,
    planned_take_profit: float,
    planned_hold_minutes: int,
    fee_usd: float,
    slippage_usd: float,
) -> None:
    if not str(symbol or "").strip():
        raise ValueError("symbol is required")
    if direction not in VALID_DIRECTIONS:
        raise ValueError(f"direction must be one of {VALID_DIRECTIONS}, got {direction!r}")
    if timeframe not in SHORT_TERM_TIMEFRAMES:
        raise ValueError(
            f"timeframe {timeframe!r} is not supported; only real short-term intervals "
            f"{SHORT_TERM_TIMEFRAMES} are allowed (no tick/ms or long-term daily/weekly bars)"
        )
    if entry_price <= 0:
        raise ValueError("entry_price must be > 0")
    if size_qty <= 0:
        raise ValueError("size_qty must be > 0")
    if not str(open_reason or "").strip():
        raise ValueError("open_reason (為什麼開這筆) is required")
    if planned_stop_loss <= 0 or planned_take_profit <= 0:
        raise ValueError("planned_stop_loss and planned_take_profit must be > 0")
    if direction == "LONG":
        if planned_stop_loss >= entry_price:
            raise ValueError("LONG planned_stop_loss must be below entry_price")
        if planned_take_profit <= entry_price:
            raise ValueError("LONG planned_take_profit must be above entry_price")
    else:
        if planned_stop_loss <= entry_price:
            raise ValueError("SHORT planned_stop_loss must be above entry_price")
        if planned_take_profit >= entry_price:
            raise ValueError("SHORT planned_take_profit must be below entry_price")
    if not isinstance(planned_hold_minutes, int) or isinstance(planned_hold_minutes, bool):
        raise ValueError("planned_hold_minutes must be an integer")
    if planned_hold_minutes < 1 or planned_hold_minutes > MAX_SHORT_TERM_HOLD_MINUTES:
        raise ValueError(
            f"planned_hold_minutes must be between 1 and {MAX_SHORT_TERM_HOLD_MINUTES} (short-term only)"
        )
    if fee_usd < 0 or slippage_usd < 0:
        raise ValueError("fee_usd and slippage_usd must be >= 0")


def _next_position_id(ledger: dict[str, Any], opened_at_utc: str) -> str:
    day_tag = opened_at_utc[:10].replace("-", "")
    seq = len(ledger["open_positions"]) + len(ledger["closed_trades"]) + 1
    existing_ids = {p["position_id"] for p in ledger["open_positions"]} | {
        t["trade_id"] for t in ledger["closed_trades"]
    }
    while f"AIST-{day_tag}-{seq:04d}" in existing_ids:
        seq += 1
    return f"AIST-{day_tag}-{seq:04d}"


def open_position(
    ledger: dict[str, Any],
    *,
    symbol: str,
    direction: str,
    timeframe: str,
    size_qty: float,
    entry_price: float,
    open_reason: str,
    planned_stop_loss: float,
    planned_take_profit: float,
    planned_hold_minutes: int,
    entry_fee_usd: float = 0.0,
    entry_slippage_usd: float = 0.0,
    display_name: str | None = None,
    market: str = "crypto",
    quote_kind: str = "perp",
    opened_at_utc: datetime | str | None = None,
    position_id: str | None = None,
) -> dict[str, Any]:
    """Open a simulated short-term position in the isolated ledger (mutates and returns a copy)."""
    direction_u = str(direction).upper()
    sym_u = str(symbol).strip().upper()
    _validate_short_term_params(
        symbol=sym_u,
        direction=direction_u,
        timeframe=timeframe,
        entry_price=float(entry_price),
        size_qty=float(size_qty),
        open_reason=open_reason,
        planned_stop_loss=float(planned_stop_loss),
        planned_take_profit=float(planned_take_profit),
        planned_hold_minutes=planned_hold_minutes,
        fee_usd=float(entry_fee_usd),
        slippage_usd=float(entry_slippage_usd),
    )

    out = copy.deepcopy(ledger)
    notional = float(size_qty) * float(entry_price)
    entry_cost = float(entry_fee_usd) + float(entry_slippage_usd)
    required_cash = notional + entry_cost
    if required_cash > float(out["cash_usd"]) + 1e-9:
        raise ValueError(
            f"Insufficient isolated cash: required ${required_cash:,.2f}, available ${float(out['cash_usd']):,.2f}"
        )

    ts_iso = to_iso_utc(opened_at_utc)
    pid = position_id or _next_position_id(out, ts_iso)
    if any(p["position_id"] == pid for p in out["open_positions"]):
        raise ValueError(f"Duplicate position_id: {pid}")

    pos = {
        "position_id": pid,
        "symbol": sym_u,
        "display_name": display_name or sym_u,
        "market": market,
        "quote_kind": quote_kind,
        "timeframe": timeframe,
        "direction": direction_u,
        "size_qty": float(size_qty),
        "size_notional_usd": _round_usd(notional),
        "opened_at_utc": ts_iso,
        "opened_at_taipei": format_taipei_time(ts_iso),
        "entry_price": float(entry_price),
        "mark_price": float(entry_price),
        "open_reason": str(open_reason).strip(),
        "planned_stop_loss": float(planned_stop_loss),
        "planned_take_profit": float(planned_take_profit),
        "planned_hold_minutes": int(planned_hold_minutes),
        "planned_exit_horizon_zh": format_hold_horizon_zh(planned_hold_minutes),
        "entry_fee_usd": _round_usd(entry_fee_usd),
        "entry_slippage_usd": _round_usd(entry_slippage_usd),
        "unrealized_pnl_usd": _round_usd(-entry_cost),
        "unrealized_ret_pct": round((-entry_cost / notional) * 100.0, 4) if notional > 0 else 0.0,
    }
    out["cash_usd"] = _round_usd(float(out["cash_usd"]) - required_cash)
    out["open_positions"].append(pos)
    _recalculate_account(out, now_utc=ts_iso)
    out["equity_curve"].append({"ts_utc": ts_iso, "equity_usd": out["equity_usd"]})
    _recalculate_account(out, now_utc=ts_iso)
    validate_ledger(out)
    return out


def mark_to_market(
    ledger: dict[str, Any],
    prices_by_symbol: dict[str, float],
    now_utc: datetime | str | None = None,
) -> dict[str, Any]:
    """Update mark prices on open positions without placing any orders."""
    out = copy.deepcopy(ledger)
    ts_iso = to_iso_utc(now_utc)
    for pos in out["open_positions"]:
        sym = str(pos["symbol"]).upper()
        if sym in prices_by_symbol and prices_by_symbol[sym] is not None:
            px = float(prices_by_symbol[sym])
            if px <= 0:
                raise ValueError(f"Mark price for {sym} must be > 0")
            pos["mark_price"] = px
    _recalculate_account(out, now_utc=ts_iso)
    validate_ledger(out)
    return out


def close_position(
    ledger: dict[str, Any],
    *,
    position_id: str,
    exit_price: float,
    actual_exit_reason: str,
    exit_fee_usd: float = 0.0,
    exit_slippage_usd: float = 0.0,
    closed_at_utc: datetime | str | None = None,
) -> dict[str, Any]:
    """Close an open short-term position and record full cost-adjusted PnL in closed_trades."""
    if float(exit_price) <= 0:
        raise ValueError("exit_price must be > 0")
    if not str(actual_exit_reason or "").strip():
        raise ValueError("actual_exit_reason (實際出場原因) is required")
    if float(exit_fee_usd) < 0 or float(exit_slippage_usd) < 0:
        raise ValueError("exit_fee_usd and exit_slippage_usd must be >= 0")

    out = copy.deepcopy(ledger)
    idx = next((i for i, p in enumerate(out["open_positions"]) if p["position_id"] == position_id), None)
    if idx is None:
        raise KeyError(f"Open position not found: {position_id}")

    pos = out["open_positions"].pop(idx)
    ts_iso = to_iso_utc(closed_at_utc)
    notional = float(pos["size_notional_usd"])
    gross_pnl = _signed_price_pnl(
        str(pos["direction"]),
        float(pos["size_qty"]),
        float(pos["entry_price"]),
        float(exit_price),
    )
    total_fee = float(pos["entry_fee_usd"]) + float(exit_fee_usd)
    total_slip = float(pos["entry_slippage_usd"]) + float(exit_slippage_usd)
    net_pnl = gross_pnl - total_fee - total_slip
    net_ret_pct = (net_pnl / notional) * 100.0 if notional > 0 else 0.0

    # Release margin + gross price PnL minus exit costs (entry costs were deducted on open)
    out["cash_usd"] = _round_usd(
        float(out["cash_usd"]) + notional + gross_pnl - float(exit_fee_usd) - float(exit_slippage_usd)
    )

    trade = {
        "trade_id": pos["position_id"],
        "symbol": pos["symbol"],
        "display_name": pos.get("display_name") or pos["symbol"],
        "market": pos.get("market", "crypto"),
        "quote_kind": pos.get("quote_kind", "perp"),
        "timeframe": pos["timeframe"],
        "direction": pos["direction"],
        "size_qty": float(pos["size_qty"]),
        "size_notional_usd": _round_usd(notional),
        "opened_at_utc": pos["opened_at_utc"],
        "opened_at_taipei": pos["opened_at_taipei"],
        "closed_at_utc": ts_iso,
        "closed_at_taipei": format_taipei_time(ts_iso),
        "entry_price": float(pos["entry_price"]),
        "exit_price": float(exit_price),
        "open_reason": pos["open_reason"],
        "planned_stop_loss": float(pos["planned_stop_loss"]),
        "planned_take_profit": float(pos["planned_take_profit"]),
        "planned_hold_minutes": int(pos["planned_hold_minutes"]),
        "planned_exit_horizon_zh": pos["planned_exit_horizon_zh"],
        "actual_exit_reason": str(actual_exit_reason).strip(),
        "fee_usd": _round_usd(total_fee),
        "slippage_usd": _round_usd(total_slip),
        "gross_pnl_usd": _round_usd(gross_pnl),
        "net_pnl_usd": _round_usd(net_pnl),
        "net_ret_pct": round(net_ret_pct, 4),
    }
    out["closed_trades"].insert(0, trade)
    _recalculate_account(out, now_utc=ts_iso)
    out["equity_curve"].append({"ts_utc": ts_iso, "equity_usd": out["equity_usd"]})
    _recalculate_account(out, now_utc=ts_iso)
    validate_ledger(out)
    return out


def validate_ledger(ledger: dict[str, Any]) -> None:
    """Validate schema invariants, short-term constraints, and exact accounting balance."""
    if ledger.get("schema") != LEDGER_SCHEMA_VERSION:
        raise ValueError(f"Invalid ledger schema: {ledger.get('schema')!r}")
    if ledger.get("isolated_from_main_strategies") is not True:
        raise ValueError("Ledger must remain strictly isolated from main strategies")
    if ledger.get("short_term_only") is not True:
        raise ValueError("Ledger must enforce short_term_only=True")

    tf_meta = ledger.get("data_timeframe") or {}
    if tf_meta.get("has_tick_or_ms_data") is not False:
        raise ValueError("has_tick_or_ms_data must be False (no tick or ms data exists)")
    if tf_meta.get("active_interval") not in SHORT_TERM_TIMEFRAMES:
        raise ValueError(f"Unsupported active_interval: {tf_meta.get('active_interval')!r}")

    for pos in ledger.get("open_positions", []):
        _validate_short_term_params(
            symbol=str(pos.get("symbol", "")),
            direction=str(pos.get("direction", "")),
            timeframe=str(pos.get("timeframe", "")),
            entry_price=float(pos.get("entry_price", 0)),
            size_qty=float(pos.get("size_qty", 0)),
            open_reason=str(pos.get("open_reason", "")),
            planned_stop_loss=float(pos.get("planned_stop_loss", 0)),
            planned_take_profit=float(pos.get("planned_take_profit", 0)),
            planned_hold_minutes=int(pos.get("planned_hold_minutes", 0)),
            fee_usd=float(pos.get("entry_fee_usd", 0)),
            slippage_usd=float(pos.get("entry_slippage_usd", 0)),
        )
        if not pos.get("opened_at_taipei"):
            raise ValueError("open position missing opened_at_taipei")

    for t in ledger.get("closed_trades", []):
        _validate_short_term_params(
            symbol=str(t.get("symbol", "")),
            direction=str(t.get("direction", "")),
            timeframe=str(t.get("timeframe", "")),
            entry_price=float(t.get("entry_price", 0)),
            size_qty=float(t.get("size_qty", 0)),
            open_reason=str(t.get("open_reason", "")),
            planned_stop_loss=float(t.get("planned_stop_loss", 0)),
            planned_take_profit=float(t.get("planned_take_profit", 0)),
            planned_hold_minutes=int(t.get("planned_hold_minutes", 0)),
            fee_usd=float(t.get("fee_usd", 0)),
            slippage_usd=float(t.get("slippage_usd", 0)),
        )
        if float(t.get("exit_price", 0)) <= 0:
            raise ValueError("closed trade exit_price must be > 0")
        if not str(t.get("actual_exit_reason", "")).strip():
            raise ValueError("closed trade missing actual_exit_reason")
        if not t.get("opened_at_taipei") or not t.get("closed_at_taipei"):
            raise ValueError("closed trade missing Taipei timestamps")
        expected_net = float(t["gross_pnl_usd"]) - float(t["fee_usd"]) - float(t["slippage_usd"])
        if abs(expected_net - float(t["net_pnl_usd"])) > 1e-4:
            raise ValueError(
                f"closed trade {t.get('trade_id')} net_pnl_usd mismatch: "
                f"{t['net_pnl_usd']} != {expected_net}"
            )

    init_cap = float(ledger["initial_capital_usd"])
    realized = float(ledger["realized_pnl_usd"])
    unrealized = float(ledger["unrealized_pnl_usd"])
    equity = float(ledger["equity_usd"])
    if abs((init_cap + realized + unrealized) - equity) > 1e-3:
        raise ValueError(
            f"Accounting identity violated: initial({init_cap}) + realized({realized}) "
            f"+ unrealized({unrealized}) != equity({equity})"
        )


def save_ledger(path: str | Path, ledger: dict[str, Any]) -> Path:
    validate_ledger(ledger)
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(ledger, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return target


def load_ledger(path: str | Path) -> dict[str, Any]:
    target = Path(path)
    data = json.loads(target.read_text(encoding="utf-8"))
    validate_ledger(data)
    return data
