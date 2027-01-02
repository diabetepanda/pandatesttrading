"""Engine 2: Real-Spot 50d MA Trend + Idle Cash Veteran Carry (Aligned with Phase 8 P8_2/P8_1B + Phase 10)."""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

import numpy as np

from src.v2.market_data import DAY_MS, FOUR_H_MS, WEEK_MS, SymbolMarketBundle
from src.v2.settlement import enrich_closed_record


# Exact Phase 8 / Phase 10 parameters
SPOT_TOP_N = 10
SPOT_MA_DAYS = 50
SPOT_SINGLE_CAP = 0.20          # 20% max weight per coin
SPOT_VOL_TARGET_ANN = 0.20      # 20% annualized target vol (capped at 1.0x, zero leverage)
SPOT_FEE_RATE = 0.00050         # 5.0 bps
SPOT_SLIP_RATE = 0.00050        # 5.0 bps (total spot one-way = 10.0 bps)

PERP_FEE_RATE = 0.00045         # 4.5 bps
PERP_SLIP_RATE = 0.00050        # 5.0 bps (total perp one-way = 9.5 bps)
CB_EXTRA_SLIP_TOTAL = 0.00200   # +20 bps double-leg emergency slip (+10 bps spot +10 bps perp)

BUFFER_PCT = 0.10               # Mandatory 10% free cash liquidity buffer
CARRY_MAX_CAP = 0.80            # Max 80% of equity allocated to Carry
CARRY_MAX_SLOTS = 5             # Max 5 slots => 16% max per slot
CARRY_BASE_SLOT_FRAC = CARRY_MAX_CAP / float(CARRY_MAX_SLOTS)  # 0.16
CARRY_MIN_LISTED_DAYS = 180.0   # 180-day veteran coin whitelist
CARRY_ENTRY_RATE_8H = 0.00015   # 0.015% per 8h (~16.4% APR)
CARRY_EXIT_RATE_8H = 0.00005    # 0.005% per 8h
CARRY_DRIFT_THRESH = 0.20       # +-20% leg/slot drift rebalance trigger
EXTREME_FUNDING_ABS = 0.005     # |rate| >= 0.5%


def _ms_to_iso(ms: int) -> str:
    return datetime.fromtimestamp(int(ms) / 1000.0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def waterfill_capped_weights(raw_map: dict[str, float], cap: float) -> dict[str, float]:
    """Exact Phase 8 / Phase 10 water-filling projection onto capped simplex."""
    n = len(raw_map)
    if n == 0:
        return {}
    eff_cap = min(1.0, max(1.0 / n, cap))
    fixed: dict[str, float] = {}
    free = set(raw_map.keys())
    rem_mass = 1.0
    while free:
        s_raw = sum(raw_map[s] for s in free)
        if s_raw <= 0:
            eq = rem_mass / len(free)
            for s in free:
                fixed[s] = eq
            break
        over = [s for s in free if (raw_map[s] / s_raw) * rem_mass > eff_cap + 1e-12]
        if not over:
            for s in free:
                fixed[s] = (raw_map[s] / s_raw) * rem_mass
            break
        for s in over:
            fixed[s] = eff_cap
            free.remove(s)
            rem_mass -= eff_cap
    tot = sum(fixed.values())
    if tot > 0:
        for s in fixed:
            fixed[s] /= tot
    return fixed


def calc_carry_cap(equity_usd: float, spot_notional_usd: float) -> float:
    """Exact Phase 10 rule: min(0.80 * equity, max(0, equity - spot_notional - 0.10 * equity))."""
    if equity_usd <= 0.0:
        return 0.0
    idle = max(0.0, equity_usd - spot_notional_usd)
    return min(CARRY_MAX_CAP * equity_usd, max(0.0, idle - BUFFER_PCT * equity_usd))


def compute_spot_vt_scale(
    unscaled_spot_1x_daily_returns: list[dict[str, Any]],
    before_date: str,
    vol_target_ann: float = SPOT_VOL_TARGET_ANN,
) -> tuple[float, float | None]:
    """Zero-lookahead 20% annualized vol scaling capped at 1.0x (1.0x during <28d warmup)."""
    valid = [float(r["ret"]) for r in unscaled_spot_1x_daily_returns if str(r.get("date", "")) < before_date]
    if len(valid) < 28:
        return 1.0, None
    win = valid[-28:]
    std_d = float(np.std(win, ddof=1))
    if std_d < 1e-8:
        return 1.0, 0.0
    ann_v = std_d * math.sqrt(365.0)
    return min(1.0, max(0.0, vol_target_ann / ann_v)), ann_v


def select_spot_ma50_targets(
    sig_ts_ms: int,
    ranked_perp_symbols: list[str],
    bundles: dict[str, SymbolMarketBundle],
    vt_scale: float,
) -> tuple[dict[str, float], dict[str, float], dict[str, Any]]:
    """
    Exact Phase 8 P8_2 Spot Trend MA50 Top 10 VT20 selection:
      - Pick Top 10 coins with active Binance Spot (BTC/ETH first, skip-and-backfill).
      - Exclude coins with past-7d 1h settlement or |funding| >= 0.5%.
      - Compute 28d inv-vol weights (water-filled, capped at 20%).
      - Hold ONLY coins where latest closed spot close > 50-day MA.
      - Scale by vt_scale (<= 1.0x); never leverage.
    Returns (vt_target_weights, base_1x_weights, diagnostics).
    """
    raw_pool: list[str] = []
    for sym in ranked_perp_symbols:
        b = bundles.get(sym)
        if b is None or b.spot_klines is None or b.spot_price_raw is None or b.spot_price_raw <= 0:
            continue
        if len(b.spot_klines.ts) == 0:
            continue
        raw_pool.append(sym)
        if len(raw_pool) >= SPOT_TOP_N:
            break

    inv_vol_pool: dict[str, float] = {}
    above_ma: set[str] = set()
    coin_checks: list[dict[str, Any]] = []

    for sym in raw_pool:
        b = bundles[sym]
        assert b.spot_klines is not None
        eval_ts = sig_ts_ms if b.spot_klines.has_bar(sig_ts_ms) else b.spot_klines.last_ts
        is_sq, has_1h, has_ext = b.funding.is_1h_or_extreme_in_window(
            sig_ts_ms - WEEK_MS, sig_ts_ms, EXTREME_FUNDING_ABS
        )
        if is_sq:
            coin_checks.append({"symbol": sym, "spot_symbol": b.spot_symbol, "status": "excluded_extreme_funding", "has_1h": has_1h, "has_extreme": has_ext})
            continue
        c_now, ma50, v28 = b.spot_klines.ma_daily_and_vol28(eval_ts, ma_days=SPOT_MA_DAYS)
        if c_now is None or ma50 is None or v28 is None:
            coin_checks.append({"symbol": sym, "spot_symbol": b.spot_symbol, "status": "insufficient_history"})
            continue
        inv_vol_pool[sym] = 1.0 / v28
        is_above = c_now > ma50
        if is_above:
            above_ma.add(sym)
        coin_checks.append(
            {
                "symbol": sym,
                "spot_symbol": b.spot_symbol,
                "close": round(c_now, 8),
                "ma50": round(ma50, 8),
                "vol_28d": round(v28, 4),
                "above_ma50": is_above,
                "status": "hold" if is_above else "cash",
            }
        )

    base_budget = waterfill_capped_weights(inv_vol_pool, SPOT_SINGLE_CAP) if inv_vol_pool else {}
    base_1x_w = {s: min(SPOT_SINGLE_CAP, base_budget[s]) for s in sorted(above_ma) if s in base_budget}
    tot_b = sum(base_1x_w.values())
    if tot_b > 1.0:
        sc = 1.0 / tot_b
        base_1x_w = {s: w * sc for s, w in base_1x_w.items()}

    target_w = {s: w * min(1.0, max(0.0, vt_scale)) for s, w in base_1x_w.items()}
    meta = {
        "pool_top10": raw_pool,
        "vt_scale": round(vt_scale, 6),
        "n_above_ma50": len(above_ma),
        "target_spot_exposure_pct": round(sum(target_w.values()) * 100.0, 2),
        "coin_checks": coin_checks,
    }
    return target_w, base_1x_w, meta


def build_engine2_ma50_board(
    sig_ts_ms: int,
    ranked_perp_symbols: list[str],
    bundles: dict[str, SymbolMarketBundle],
    spot_positions: dict[str, dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """
    Build Top-10 mainstream Spot vs 50-day MA distance table for frontend #/wall display,
    updated on every 4h cycle with live spot price, 50MA, distance %, and hold/cash status.
    """
    held_map = spot_positions or {}
    raw_pool: list[str] = []
    for sym in ranked_perp_symbols:
        b = bundles.get(sym)
        if b is None or b.spot_klines is None or b.spot_price_raw is None or b.spot_price_raw <= 0:
            continue
        if len(b.spot_klines.ts) == 0:
            continue
        raw_pool.append(sym)
        if len(raw_pool) >= SPOT_TOP_N:
            break

    # Also append any currently held spot symbol if temporarily outside Top 10
    for sym in sorted(held_map.keys()):
        if sym not in raw_pool:
            b = bundles.get(sym)
            if b is not None and b.spot_klines is not None and b.spot_price_raw is not None and b.spot_price_raw > 0:
                raw_pool.append(sym)

    rows: list[dict[str, Any]] = []
    for vol_idx, sym in enumerate(raw_pool, start=1):
        b = bundles[sym]
        assert b.spot_klines is not None and b.spot_price_raw is not None
        eval_ts = sig_ts_ms if b.spot_klines.has_bar(sig_ts_ms) else b.spot_klines.last_ts
        live_px = float(b.spot_price_raw)
        is_sq, has_1h, has_ext = b.funding.is_1h_or_extreme_in_window(
            sig_ts_ms - WEEK_MS, sig_ts_ms, EXTREME_FUNDING_ABS
        )
        r24_bars, _ = b.spot_klines.ret_and_vol(eval_ts, 6) if eval_ts > 0 else (None, None)
        chg_24h = (
            float(b.price_change_pct_24h)
            if b.price_change_pct_24h is not None
            else (r24_bars * 100.0 if r24_bars is not None else None)
        )
        c_now, ma50, _v28 = b.spot_klines.ma_daily_and_vol28(eval_ts, ma_days=SPOT_MA_DAYS)
        dist_pct = ((live_px / ma50) - 1.0) * 100.0 if (ma50 is not None and ma50 > 0) else None
        above = bool(ma50 is not None and live_px > ma50)

        if is_sq:
            status = "excluded"
            status_zh = "風控排除"
        elif ma50 is None:
            status = "insufficient_history"
            status_zh = "歷史不足"
        elif above:
            status = "above_ma50_hold"
            status_zh = "站上持有"
        else:
            status = "below_ma50_cash"
            status_zh = "跌破空手"

        rows.append(
            {
                "vol_rank": vol_idx,
                "symbol": sym,
                "spot_symbol": b.spot_symbol or sym,
                "price": round(live_px, 8),
                "close_4h": round(float(c_now), 8) if c_now is not None else None,
                "ma50": round(float(ma50), 8) if ma50 is not None else None,
                "dist_ma50_pct": round(dist_pct, 2) if dist_pct is not None else None,
                "change_24h_pct": round(chg_24h, 2) if chg_24h is not None else None,
                "above_ma50": above,
                "is_held": sym in held_map,
                "status": status,
                "status_zh": status_zh,
            }
        )

    rows.sort(
        key=lambda r: (
            0 if r["status"] == "above_ma50_hold" else (1 if r["status"] == "below_ma50_cash" else 2),
            -(r["dist_ma50_pct"] if r["dist_ma50_pct"] is not None else -9999.0),
            r["vol_rank"],
        )
    )
    for idx, row in enumerate(rows, start=1):
        row["rank"] = idx
    return rows


def create_initial_engine2_state(initial_equity_usd: float, start_ts_utc: str) -> dict[str, Any]:
    """Initialize Engine 2 standalone account state (Spot MA50 + Idle Cash Veteran Carry)."""
    eq = float(initial_equity_usd)
    return {
        "name_zh": "加密現貨 50 日均線＋閒錢套利",
        "started_at_utc": start_ts_utc,
        "initial_equity_usd": eq,
        "equity_usd": eq,
        "peak_equity_usd": eq,
        "max_drawdown_pct": 0.0,
        "current_vt_scale": 1.0,
        "current_ref_vol_28d": None,
        "cum_spot_trend_pnl_usd": 0.0,
        "cum_carry_spot_pnl_usd": 0.0,
        "cum_carry_perp_pnl_usd": 0.0,
        "cum_carry_funding_pnl_usd": 0.0,
        "cum_fee_usd": 0.0,
        "cum_slip_usd": 0.0,
        "cum_spot_cost_usd": 0.0,
        "cum_carry_cost_usd": 0.0,
        "cum_turnover_usd": 0.0,
        "spot_positions": {},
        "carry_positions": {},
        "next_carry_trade_id": 1,
        "last_spot_daily_date": None,
        "last_spot_rebal_utc": None,
        "last_step_utc": start_ts_utc,
        "last_daily_date": None,
        "last_spot_meta": {},
        "last_carry_meta": {},
        "trades": [],
        "closed_positions": [],
        "funding_events": [],
        "cb_events": [],
        "daily_history": [],
        "unscaled_spot_1x": {
            "initial_equity_usd": eq,
            "equity_usd": eq,
            "prev_daily_equity_usd": eq,
            "positions": {},
            "daily_returns": [],
        },
    }


def verify_engine2_accounting(state: dict[str, Any], tol: float = 1e-6) -> float:
    """Assert exact component-level accounting identity (< 1e-6) and utilization <= 100%."""
    comp_net = (
        float(state["cum_spot_trend_pnl_usd"])
        + float(state["cum_carry_spot_pnl_usd"])
        + float(state["cum_carry_perp_pnl_usd"])
        + float(state["cum_carry_funding_pnl_usd"])
        - float(state["cum_fee_usd"])
        - float(state["cum_slip_usd"])
    )
    err = (float(state["equity_usd"]) - float(state["initial_equity_usd"])) - comp_net
    if abs(err) >= tol:
        raise AssertionError(f"Engine 2 accounting error {err:.12f} exceeds tolerance {tol}")

    eq = float(state["equity_usd"])
    if eq > 0:
        spot_notl = sum(float(p["qty"]) * float(p["last_px"]) for p in state["spot_positions"].values())
        carry_spot_notl = sum(float(p["qty"]) * float(p["last_spot_px"]) for p in state["carry_positions"].values())
        total_util = (spot_notl + carry_spot_notl) / eq
        if total_util > 1.000001:
            raise AssertionError(f"Engine 2 margin double-use violation: total_util={total_util:.6f} > 1.0")
    return err


def _mark_engine2_positions(state: dict[str, Any], bundles: dict[str, SymbolMarketBundle]) -> None:
    """Mark all open Spot Trend and Carry positions to current real market prices."""
    for sym, pos in state["spot_positions"].items():
        b = bundles.get(sym)
        if b is None or b.spot_price_raw is None or b.spot_price_raw <= 0:
            continue
        px = float(b.spot_price_raw)
        dp = float(pos["qty"]) * (px - float(pos["last_px"]))
        if dp != 0.0:
            state["equity_usd"] = float(state["equity_usd"]) + dp
            state["cum_spot_trend_pnl_usd"] = float(state["cum_spot_trend_pnl_usd"]) + dp
            pos["acc_pnl_usd"] = float(pos.get("acc_pnl_usd", 0.0)) + dp
            pos["last_px"] = px

    for sym, pos in state["carry_positions"].items():
        b = bundles.get(sym)
        if b is None or b.spot_price_scaled is None or b.spot_price_scaled <= 0 or b.perp_price <= 0:
            continue
        s_px = float(b.spot_price_scaled)
        p_px = float(b.perp_price)
        q = float(pos["qty"])
        d_spot = q * (s_px - float(pos["last_spot_px"]))
        d_perp = -q * (p_px - float(pos["last_perp_px"]))
        d_basis = d_spot + d_perp
        if d_spot != 0.0 or d_perp != 0.0:
            state["equity_usd"] = float(state["equity_usd"]) + d_basis
            state["cum_carry_spot_pnl_usd"] = float(state["cum_carry_spot_pnl_usd"]) + d_spot
            state["cum_carry_perp_pnl_usd"] = float(state["cum_carry_perp_pnl_usd"]) + d_perp
            pos["acc_spot_pnl_usd"] = float(pos.get("acc_spot_pnl_usd", 0.0)) + d_spot
            pos["acc_perp_pnl_usd"] = float(pos.get("acc_perp_pnl_usd", 0.0)) + d_perp
            pos["last_spot_px"] = s_px
            pos["last_perp_px"] = p_px

    # Mark unscaled_spot_1x
    ref_spot = state["unscaled_spot_1x"]
    for sym, pos in ref_spot["positions"].items():
        b = bundles.get(sym)
        if b is None or b.spot_price_raw is None or b.spot_price_raw <= 0:
            continue
        px = float(b.spot_price_raw)
        dp = float(pos["qty"]) * (px - float(pos["last_px"]))
        ref_spot["equity_usd"] = float(ref_spot["equity_usd"]) + dp
        pos["last_px"] = px


def _charge_carry_cost(
    state: dict[str, Any],
    dq_abs: float,
    s_px: float,
    p_px: float,
    is_cb: bool = False,
) -> dict[str, float]:
    spot_turn = dq_abs * s_px
    perp_turn = dq_abs * p_px
    pair_turn = 0.5 * (spot_turn + perp_turn)
    extra_half = (0.5 * CB_EXTRA_SLIP_TOTAL) if is_cb else 0.0

    s_fee = spot_turn * SPOT_FEE_RATE
    s_slip = spot_turn * (SPOT_SLIP_RATE + extra_half)
    p_fee = perp_turn * PERP_FEE_RATE
    p_slip = perp_turn * (PERP_SLIP_RATE + extra_half)
    fee_tot = s_fee + p_fee
    slip_tot = s_slip + p_slip
    cost_tot = fee_tot + slip_tot

    state["equity_usd"] = float(state["equity_usd"]) - cost_tot
    state["cum_fee_usd"] = float(state["cum_fee_usd"]) + fee_tot
    state["cum_slip_usd"] = float(state["cum_slip_usd"]) + slip_tot
    state["cum_carry_cost_usd"] = float(state["cum_carry_cost_usd"]) + cost_tot
    state["cum_turnover_usd"] = float(state["cum_turnover_usd"]) + pair_turn
    return {
        "spot_turn": spot_turn,
        "perp_turn": perp_turn,
        "pair_turn": pair_turn,
        "fee_tot": fee_tot,
        "slip_tot": slip_tot,
        "cost_tot": cost_tot,
    }


_CARRY_CLOSE_REASON_ZH = {
    "CB_1H_SETTLE": "熔斷平倉（1 小時結算）",
    "CB_EXTREME_RATE": "熔斷平倉（極端費率）",
    "CB_NEG_FUND": "熔斷平倉（費率轉負）",
    "DEMON_EXIT": "極端幣風控出場",
    "NEG_FUNDING": "費率轉負平倉",
    "LOW_AVG_FUNDING": "費率轉弱平倉",
    "IDLE_CASH_CLOSE": "全平套利騰出現金",
}


def _calc_holding_days_iso(entry_utc: str | None, exit_utc: str | None) -> float:
    if not entry_utc or not exit_utc:
        return 0.0
    try:
        t0 = datetime.strptime(str(entry_utc), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        t1 = datetime.strptime(str(exit_utc), "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        return max(0.0, round((t1 - t0).total_seconds() / 86400.0, 2))
    except Exception:
        return 0.0


def _close_carry_position(
    state: dict[str, Any],
    sym: str,
    s_px: float,
    p_px: float,
    now_iso: str,
    reason: str,
    is_cb: bool = False,
    cb_meta: dict[str, Any] | None = None,
) -> dict[str, float]:
    pos = state["carry_positions"][sym]
    c = _charge_carry_cost(state, float(pos["qty"]), s_px, p_px, is_cb=is_cb)
    basis_pnl = float(pos.get("acc_spot_pnl_usd", 0.0)) + float(pos.get("acc_perp_pnl_usd", 0.0))
    tot_cost = float(pos.get("entry_cost_usd", 0.0)) + float(pos.get("rebal_cost_usd", 0.0)) + c["cost_tot"]
    net_pnl = basis_pnl + float(pos.get("acc_funding_usd", 0.0)) - tot_cost
    entry_spot_px = float(pos.get("entry_spot_px") or s_px)
    entry_notl = float(pos["qty"]) * entry_spot_px
    ret_pct = (net_pnl / entry_notl * 100.0) if entry_notl > 1e-9 else 0.0

    rec = {
        "ts_utc": now_iso,
        "module": "CARRY",
        "symbol": sym,
        "spot_symbol": pos.get("spot_symbol"),
        "action": f"CARRY_CLOSE_{reason}",
        "is_cb": is_cb,
        "spot_px": s_px,
        "perp_px": p_px,
        "qty": float(pos["qty"]),
        "turnover_usd": c["pair_turn"],
        "fee_usd": c["fee_tot"],
        "slip_usd": c["slip_tot"],
        "basis_pnl_usd": basis_pnl,
        "funding_pnl_usd": float(pos.get("acc_funding_usd", 0.0)),
        "net_pnl_usd": net_pnl,
    }
    state["trades"].append(rec)
    state.setdefault("closed_positions", []).append(
        {
            "engine": "engine2_carry",
            "engine_zh": "引擎二（期現套利）",
            "symbol": sym,
            "side": "CARRY",
            "side_zh": "期現套利",
            "qty": round(float(pos["qty"]), 8),
            "entry_utc": pos.get("entry_utc"),
            "entry_px": round(entry_spot_px, 8),
            "exit_utc": now_iso,
            "exit_px": round(s_px, 8),
            "holding_days": _calc_holding_days_iso(pos.get("entry_utc"), now_iso),
            "close_reason": f"CARRY_CLOSE_{reason}",
            "close_reason_zh": _CARRY_CLOSE_REASON_ZH.get(reason, f"套利平倉（{reason}）"),
            "price_pnl_usd": round(basis_pnl, 4),
            "funding_pnl_usd": round(float(pos.get("acc_funding_usd", 0.0)), 4),
            "total_cost_usd": round(tot_cost, 4),
            "realized_pnl_usd": round(net_pnl, 4),
            "realized_ret_pct": round(ret_pct, 2),
            "entry_notional_usd": round(entry_notl, 2),
            "close_type": "FULL",
            "closed_qty": round(float(pos["qty"]), 8),
            "closed_notional_usd": round(float(pos["qty"]) * s_px, 4),
            "fee_usd": round(c["fee_tot"], 6),
            "slip_usd": round(c["slip_tot"], 6),
        }
    )
    rec.update(
        {
            "close_type": "FULL",
            "entry_px": round(entry_spot_px, 8),
            "exit_px": round(s_px, 8),
            "closed_qty": round(float(pos["qty"]), 8),
            "closed_notional_usd": round(float(pos["qty"]) * s_px, 4),
            "realized_pnl_usd": round(net_pnl, 4),
            "realized_ret_pct": round(ret_pct, 2),
        }
    )
    if is_cb:
        state["cb_events"].append({**rec, "cb_meta": cb_meta or {}})
    del state["carry_positions"][sym]
    return c


def should_run_daily_spot_check(state: dict[str, Any], now_utc: datetime, force_initial: bool = False) -> bool:
    """Daily at 04:00 UTC (Taipei 12:00), or on initial launch."""
    dt = now_utc.astimezone(timezone.utc)
    today_str = dt.strftime("%Y-%m-%d")
    if state.get("last_spot_daily_date") is None:
        return bool(force_initial or dt.hour >= 4)
    return dt.hour >= 4 and state.get("last_spot_daily_date") != today_str


def step_engine2(
    state: dict[str, Any],
    snapshot: dict[str, Any],
    now_utc: datetime | None = None,
    force_initial: bool = False,
) -> dict[str, Any]:
    """
    Run one 4h patrol + optional daily 04:00 UTC Spot MA50 check on Engine 2:
      1. Settle real funding on open Carry short-perp legs.
      2. Mark all Spot Trend & Carry positions to current real prices.
      3. Check 4h real-time Carry Circuit Breakers (1h settle / |rate|>=0.5% / negative rate) & weak avg funding exits.
      4. If daily 04:00 UTC (or initial launch):
           - Evaluate Spot MA50 Top 10 target weights (VT20 <= 1.0x).
           - Compute allowed Carry cap = min(0.80*eq, max(0, eq - desired_spot - 0.10*eq)).
           - PRIORITY RELEASE: Scale down (or close) Carry legs FIRST if cur_carry > allowed_carry_cap.
           - Execute Spot Trend orders only if weight/notional changed (>= $1).
      5. Check +-20% Carry drift/cap rebalancing and open new veteran (>=180d) Carry positions into free slots
         using strictly post-Spot available idle cash.
      6. Verify accounting identity (< 1e-6) and total utilization <= 100%.
    """
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_ms = int(now.timestamp() * 1000)
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    today_str = now.strftime("%Y-%m-%d")
    bundles: dict[str, SymbolMarketBundle] = snapshot["bundles"]
    latest_closed_bar_ts = int(snapshot["latest_closed_bar_ts"])

    # 1. Settle real funding on open Carry short perp positions
    for sym in sorted(list(state["carry_positions"].keys())):
        pos = state["carry_positions"][sym]
        b = bundles.get(sym)
        if b is None:
            continue
        last_f_ts = int(pos.get("last_funding_ts_ms") or pos.get("entry_ts_ms") or now_ms)
        events = b.funding.events_in_window(last_f_ts, now_ms)
        for ft, rate, dt_h in events:
            mark_px = b.perp_klines.get_ohlc(ft, scaled=True)[0]
            if mark_px <= 0:
                mark_px = float(b.perp_price)
            f_pnl = float(pos["qty"]) * mark_px * rate  # short perp receives positive funding
            state["equity_usd"] = float(state["equity_usd"]) + f_pnl
            state["cum_carry_funding_pnl_usd"] = float(state["cum_carry_funding_pnl_usd"]) + f_pnl
            pos["acc_funding_usd"] = float(pos.get("acc_funding_usd", 0.0)) + f_pnl
            pos["n_funding"] = int(pos.get("n_funding", 0)) + 1
            pos["last_funding_ts_ms"] = ft
            state["funding_events"].append(
                {
                    "ts_utc": _ms_to_iso(ft),
                    "symbol": sym,
                    "qty": float(pos["qty"]),
                    "mark_price": mark_px,
                    "funding_rate": rate,
                    "dt_hours": dt_h,
                    "funding_pnl_usd": f_pnl,
                }
            )

    # 2. Mark all positions to current real prices
    _mark_engine2_positions(state, bundles)

    # Record daily unscaled_spot_1x return once per UTC day
    ref_spot = state["unscaled_spot_1x"]
    if state.get("last_daily_date") != today_str and (now.hour >= 4 or state.get("last_daily_date") is None):
        prev_s_eq = float(ref_spot.get("prev_daily_equity_usd") or ref_spot["initial_equity_usd"])
        cur_s_eq = float(ref_spot["equity_usd"])
        if state.get("last_daily_date") is not None and prev_s_eq > 0:
            ref_spot["daily_returns"].append({"date": today_str, "ret": (cur_s_eq / prev_s_eq) - 1.0})
            ref_spot["daily_returns"] = ref_spot["daily_returns"][-400:]
        ref_spot["prev_daily_equity_usd"] = cur_s_eq

    # 3. 4h Carry Circuit Breakers & Weak-Funding Exits
    for sym in sorted(list(state["carry_positions"].keys())):
        pos = state["carry_positions"][sym]
        b = bundles.get(sym)
        if b is None or b.spot_price_scaled is None or b.spot_price_scaled <= 0 or b.perp_price <= 0:
            continue
        s_px = float(b.spot_price_scaled)
        p_px = float(b.perp_price)

        recent_ev = b.funding.events_in_window(now_ms - FOUR_H_MS, now_ms)
        cb_reason: str | None = None
        cb_meta: dict[str, Any] | None = None
        for ft, rate, dt_h in recent_ev:
            if dt_h <= 1.5:
                cb_reason = "CB_1H_SETTLE"
                cb_meta = {"event_ts": _ms_to_iso(ft), "rate": rate, "dt_h": dt_h}
                break
            if abs(rate) >= EXTREME_FUNDING_ABS:
                cb_reason = "CB_EXTREME_RATE"
                cb_meta = {"event_ts": _ms_to_iso(ft), "rate": rate, "dt_h": dt_h}
                break
            if rate < 0.0:
                cb_reason = "CB_NEG_FUND"
                cb_meta = {"event_ts": _ms_to_iso(ft), "rate": rate, "dt_h": dt_h}
                break
        if cb_reason is not None:
            _close_carry_position(state, sym, s_px, p_px, now_iso, cb_reason, is_cb=True, cb_meta=cb_meta)
            continue

        # Normal funding weakness / demon exit check
        is_sq, _, _ = b.funding.is_1h_or_extreme_in_window(now_ms - WEEK_MS, now_ms, EXTREME_FUNDING_ABS)
        if is_sq:
            _close_carry_position(state, sym, s_px, p_px, now_iso, "DEMON_EXIT", is_cb=False)
            continue
        _, rate_last = b.funding.latest_rate_at_or_before(now_ms, max_age_ms=DAY_MS)
        if rate_last is None or rate_last < 0.0:
            _close_carry_position(state, sym, s_px, p_px, now_iso, "NEG_FUNDING", is_cb=False)
            continue
        fsum, fcnt = b.funding.sum_and_count_in_window(now_ms - WEEK_MS, now_ms)
        avg8h = fsum / 21.0
        if fcnt < 15 or avg8h < CARRY_EXIT_RATE_8H:
            _close_carry_position(state, sym, s_px, p_px, now_iso, "LOW_AVG_FUNDING", is_cb=False)
            continue

    # 4. Daily 04:00 UTC Spot MA50 Check + Priority Carry Scale-Down BEFORE Spot Buy
    did_spot_check = False
    target_spot_w: dict[str, float] | None = None
    base_1x_spot_w: dict[str, float] | None = None
    if should_run_daily_spot_check(state, now, force_initial=force_initial):
        vt_scale, ref_vol = compute_spot_vt_scale(ref_spot["daily_returns"], before_date=today_str)
        target_spot_w, base_1x_spot_w, spot_meta = select_spot_ma50_targets(
            sig_ts_ms=latest_closed_bar_ts,
            ranked_perp_symbols=snapshot["ranked_perp_symbols"],
            bundles=bundles,
            vt_scale=vt_scale,
        )
        state["current_vt_scale"] = vt_scale
        state["current_ref_vol_28d"] = ref_vol
        state["last_spot_meta"] = spot_meta
        did_spot_check = True

    eq_pre = float(state["equity_usd"])
    if target_spot_w is not None:
        desired_spot_notl = sum(w * eq_pre for w in target_spot_w.values()) if eq_pre > 0 else 0.0
    else:
        desired_spot_notl = sum(
            float(pos["qty"]) * float(pos["last_px"]) for pos in state["spot_positions"].values()
        )

    allowed_carry_cap = calc_carry_cap(eq_pre, desired_spot_notl)

    # 4A. Single-pass Carry Priority Scale-Down + +-20% Drift Rebalance (strictly BEFORE Spot Buy)
    if state["carry_positions"] and eq_pre > 0:
        n_open = len(state["carry_positions"])
        slot_target = (
            min(CARRY_BASE_SLOT_FRAC * eq_pre, allowed_carry_cap / float(n_open))
            if allowed_carry_cap > 0
            else 0.0
        )
        cur_notls: dict[str, float] = {}
        drift_reasons: dict[str, str] = {}
        for sym, pos in state["carry_positions"].items():
            s_px = float(pos["last_spot_px"])
            p_px = float(pos["last_perp_px"])
            s_notl = float(pos["qty"]) * s_px
            p_notl = float(pos["qty"]) * p_px
            cur_notls[sym] = s_notl
            b_drift = abs(p_notl - s_notl) / s_notl if s_notl > 0 else 0.0
            a_drift = (
                max(abs(s_notl - slot_target) / slot_target, abs(p_notl - slot_target) / slot_target)
                if slot_target >= 100.0
                else 0.0
            )
            if b_drift > CARRY_DRIFT_THRESH or a_drift > CARRY_DRIFT_THRESH:
                drift_reasons[sym] = "REBAL_DRIFT"

        cur_carry_tot = sum(cur_notls.values())
        need_scaledown = cur_carry_tot > allowed_carry_cap + 1.0

        if drift_reasons or need_scaledown:
            desired_notl: dict[str, float] = {}
            adj_reason: dict[str, str | None] = {}
            for sym in sorted(state["carry_positions"].keys()):
                if sym in drift_reasons:
                    desired_notl[sym] = slot_target
                    adj_reason[sym] = drift_reasons[sym]
                else:
                    desired_notl[sym] = cur_notls[sym]
                    adj_reason[sym] = None

            des_tot = sum(desired_notl.values())
            if des_tot > allowed_carry_cap + 1.0:
                scale_ratio = (allowed_carry_cap / des_tot) if (allowed_carry_cap >= 1.0 and des_tot > 0) else 0.0
                for sym in sorted(state["carry_positions"].keys()):
                    desired_notl[sym] *= scale_ratio
                    if adj_reason[sym] is None:
                        adj_reason[sym] = "IDLE_SCALE_DOWN"
                    elif scale_ratio < 0.999999:
                        adj_reason[sym] = f"{adj_reason[sym]}+SCALE_DOWN"

            for sym in sorted(list(state["carry_positions"].keys())):
                r_lbl = adj_reason.get(sym)
                if r_lbl is None:
                    continue
                pos = state["carry_positions"][sym]
                s_px = float(pos["last_spot_px"])
                p_px = float(pos["last_perp_px"])
                if s_px <= 0 or p_px <= 0:
                    continue
                target_n = desired_notl[sym]
                if target_n < 1.0:
                    _close_carry_position(state, sym, s_px, p_px, now_iso, "IDLE_CASH_CLOSE", is_cb=False)
                    continue
                old_q = float(pos["qty"])
                new_q = target_n / s_px
                dq = new_q - old_q
                if abs(dq) * s_px < 1.0:
                    continue
                c = _charge_carry_cost(state, abs(dq), s_px, p_px, is_cb=False)
                pos["qty"] = new_q
                pos["n_rebals"] = int(pos.get("n_rebals", 0)) + 1
                trade_rec = {
                    "ts_utc": now_iso,
                    "module": "CARRY",
                    "symbol": sym,
                    "spot_symbol": pos.get("spot_symbol"),
                    "action": f"CARRY_{r_lbl}",
                    "spot_px": s_px,
                    "perp_px": p_px,
                    "old_qty": old_q,
                    "new_qty": new_q,
                    "turnover_usd": c["pair_turn"],
                    "fee_usd": c["fee_tot"],
                    "slip_usd": c["slip_tot"],
                }
                if new_q + 1e-12 < old_q:
                    closed_qty = old_q - new_q
                    close_frac = closed_qty / max(1e-15, old_q)
                    keep_ratio = new_q / max(1e-15, old_q)
                    rel_spot = float(pos.get("acc_spot_pnl_usd", 0.0)) * close_frac
                    rel_perp = float(pos.get("acc_perp_pnl_usd", 0.0)) * close_frac
                    rel_basis = rel_spot + rel_perp
                    rel_fund = float(pos.get("acc_funding_usd", 0.0)) * close_frac
                    rel_entry_cost = float(pos.get("entry_cost_usd", 0.0)) * close_frac
                    rel_rebal_cost = float(pos.get("rebal_cost_usd", 0.0)) * close_frac
                    part_total_cost = rel_entry_cost + rel_rebal_cost + c["cost_tot"]
                    part_net_pnl = rel_basis + rel_fund - part_total_cost
                    # Scale remaining open position accumulators proportionally; this trim's
                    # transaction cost is already booked into part_total_cost above.
                    pos["acc_spot_pnl_usd"] = float(pos.get("acc_spot_pnl_usd", 0.0)) * keep_ratio
                    pos["acc_perp_pnl_usd"] = float(pos.get("acc_perp_pnl_usd", 0.0)) * keep_ratio
                    pos["acc_funding_usd"] = float(pos.get("acc_funding_usd", 0.0)) * keep_ratio
                    pos["entry_cost_usd"] = float(pos.get("entry_cost_usd", 0.0)) * keep_ratio
                    pos["rebal_cost_usd"] = float(pos.get("rebal_cost_usd", 0.0)) * keep_ratio

                    entry_spot_px = float(pos.get("entry_spot_px") or s_px)
                    entry_notl = closed_qty * entry_spot_px
                    ret_pct = (part_net_pnl / entry_notl * 100.0) if entry_notl > 1e-9 else 0.0
                    closed_rec = enrich_closed_record(
                        {
                            "engine": "engine2_carry",
                            "engine_zh": "引擎二（期現套利）",
                            "symbol": sym,
                            "side": "CARRY",
                            "side_zh": "期現套利",
                            "qty": round(closed_qty, 8),
                            "entry_utc": pos.get("entry_utc"),
                            "entry_px": round(entry_spot_px, 8),
                            "exit_utc": now_iso,
                            "exit_px": round(s_px, 8),
                            "holding_days": _calc_holding_days_iso(pos.get("entry_utc"), now_iso),
                            "close_reason": f"CARRY_{r_lbl}",
                            "close_reason_zh": "縮減套利部位",
                            "close_type": "PARTIAL",
                            "price_pnl_usd": round(rel_basis, 4),
                            "funding_pnl_usd": round(rel_fund, 4),
                            "total_cost_usd": round(part_total_cost, 4),
                            "fee_usd": round(c["fee_tot"], 6),
                            "slip_usd": round(c["slip_tot"], 6),
                            "closed_qty": round(closed_qty, 8),
                            "closed_notional_usd": round(closed_qty * s_px, 4),
                            "entry_notional_usd": round(entry_notl, 2),
                            "realized_pnl_usd": round(part_net_pnl, 4),
                            "realized_ret_pct": round(ret_pct, 2),
                        },
                        close_type="PARTIAL",
                    )
                    state.setdefault("closed_positions", []).append(closed_rec)
                    trade_rec.update(
                        {
                            "close_type": "PARTIAL",
                            "entry_px": closed_rec.get("entry_px"),
                            "exit_px": closed_rec.get("exit_px"),
                            "closed_qty": closed_rec.get("closed_qty"),
                            "closed_notional_usd": closed_rec.get("closed_notional_usd"),
                            "fee_usd": closed_rec.get("fee_usd"),
                            "slip_usd": closed_rec.get("slip_usd"),
                            "realized_pnl_usd": closed_rec.get("realized_pnl_usd"),
                            "realized_ret_pct": closed_rec.get("realized_ret_pct"),
                        }
                    )
                else:
                    # Carry scale-up: keep cost in rebal_cost_usd until future scale-down or full close.
                    pos["rebal_cost_usd"] = float(pos.get("rebal_cost_usd", 0.0)) + c["cost_tot"]
                state["trades"].append(trade_rec)

    # 4B. Execute Daily Spot MA50 Orders (only when changed >= $1)
    if target_spot_w is not None:
        eq_spot_exec = float(state["equity_usd"])
        target_qty: dict[str, float] = {}
        if eq_spot_exec > 0:
            # Ensure spot notional + buy cost never exceeds eq_spot_exec - current carry_spot_notional (strictly <= 100% utilization)
            cur_carry_spot = sum(
                float(p["qty"]) * float(p["last_spot_px"]) for p in state["carry_positions"].values()
            )
            max_spot_budget = max(0.0, (eq_spot_exec - cur_carry_spot) / (1.0 + SPOT_FEE_RATE + SPOT_SLIP_RATE))
            raw_spot_sum = sum(w * eq_spot_exec for w in target_spot_w.values())
            cap_scale = min(1.0, max_spot_budget / raw_spot_sum) if raw_spot_sum > max_spot_budget and raw_spot_sum > 0 else 1.0
            for sym, w in target_spot_w.items():
                b = bundles.get(sym)
                if b is None or b.spot_price_raw is None or b.spot_price_raw <= 0:
                    continue
                if w > 1e-12:
                    target_qty[sym] = (w * cap_scale * eq_spot_exec) / float(b.spot_price_raw)

        all_spot_syms = sorted(set(state["spot_positions"].keys()) | set(target_qty.keys()))
        for sym in all_spot_syms:
            b = bundles.get(sym)
            old_q = float(state["spot_positions"][sym]["qty"]) if sym in state["spot_positions"] else 0.0
            new_q = float(target_qty.get(sym, 0.0))
            px = float(b.spot_price_raw) if (b is not None and b.spot_price_raw) else float(state["spot_positions"][sym]["last_px"])
            turn = abs(new_q - old_q) * px
            if turn < 1.0 and not (new_q <= 1e-15 and old_q > 0):
                continue

            fee = turn * SPOT_FEE_RATE
            slip = turn * SPOT_SLIP_RATE
            cost = fee + slip
            state["equity_usd"] = float(state["equity_usd"]) - cost
            state["cum_fee_usd"] = float(state["cum_fee_usd"]) + fee
            state["cum_slip_usd"] = float(state["cum_slip_usd"]) + slip
            state["cum_spot_cost_usd"] = float(state["cum_spot_cost_usd"]) + cost
            state["cum_turnover_usd"] = float(state["cum_turnover_usd"]) + turn

            closed_rec = None
            if new_q <= 1e-15:
                action = "SPOT_MA50_EXIT"
                old_pos = state["spot_positions"][sym]
                entry_px = float(old_pos.get("entry_px") or px)
                entry_notl = old_q * entry_px
                price_pnl = old_q * (px - entry_px)
                entry_cost = float(old_pos.get("entry_cost_usd", 0.0))
                total_cost = entry_cost + cost
                net_pnl = price_pnl - total_cost
                ret_pct = (net_pnl / entry_notl * 100.0) if entry_notl > 1e-9 else 0.0
                closed_rec = {
                    "engine": "engine2_spot",
                    "engine_zh": "引擎二（現貨 50MA）",
                    "symbol": str(old_pos.get("spot_symbol") or sym),
                    "side": "LONG",
                    "side_zh": "現貨買進",
                    "qty": round(old_q, 8),
                    "entry_utc": old_pos.get("entry_utc"),
                    "entry_px": round(entry_px, 8),
                    "exit_utc": now_iso,
                    "exit_px": round(px, 8),
                    "holding_days": _calc_holding_days_iso(old_pos.get("entry_utc"), now_iso),
                    "close_reason": "SPOT_MA50_EXIT",
                    "close_reason_zh": "跌破 50 日均線賣出",
                    "close_type": "FULL",
                    "price_pnl_usd": round(price_pnl, 4),
                    "funding_pnl_usd": 0.0,
                    "total_cost_usd": round(total_cost, 4),
                    "fee_usd": round(fee, 6),
                    "slip_usd": round(slip, 6),
                    "realized_pnl_usd": round(net_pnl, 4),
                    "realized_ret_pct": round(ret_pct, 2),
                    "entry_notional_usd": round(entry_notl, 2),
                    "closed_qty": round(old_q, 8),
                    "closed_notional_usd": round(old_q * px, 4),
                }
                state.setdefault("closed_positions", []).append(closed_rec)
                del state["spot_positions"][sym]
            elif old_q <= 1e-15:
                action = "SPOT_MA50_ENTRY"
                state["spot_positions"][sym] = {
                    "symbol": sym,
                    "spot_symbol": b.spot_symbol if b else sym,
                    "qty": new_q,
                    "entry_px": px,
                    "last_px": px,
                    "entry_utc": now_iso,
                    "entry_cost_usd": cost,
                    "acc_pnl_usd": 0.0,
                }
            else:
                action = "SPOT_WEIGHT_ADJ"
                old_pos = state["spot_positions"][sym]
                if new_q > old_q:
                    add_q = new_q - old_q
                    old_pos["entry_px"] = (old_q * float(old_pos["entry_px"]) + add_q * px) / new_q
                    old_pos["entry_cost_usd"] = float(old_pos.get("entry_cost_usd", 0.0)) + cost
                else:
                    closed_qty = old_q - new_q
                    entry_px = float(old_pos.get("entry_px") or px)
                    close_frac = closed_qty / max(1e-15, old_q)
                    entry_cost = float(old_pos.get("entry_cost_usd", 0.0)) * close_frac
                    price_pnl = closed_qty * (px - entry_px)
                    total_cost = entry_cost + cost
                    net_pnl = price_pnl - total_cost
                    entry_notl = closed_qty * entry_px
                    ret_pct = (net_pnl / entry_notl * 100.0) if entry_notl > 1e-9 else 0.0
                    closed_rec = {
                        "engine": "engine2_spot",
                        "engine_zh": "引擎二（現貨 50MA）",
                        "symbol": str(old_pos.get("spot_symbol") or sym),
                        "side": "LONG",
                        "side_zh": "現貨買進",
                        "qty": round(closed_qty, 8),
                        "entry_utc": old_pos.get("entry_utc"),
                        "entry_px": round(entry_px, 8),
                        "exit_utc": now_iso,
                        "exit_px": round(px, 8),
                        "holding_days": _calc_holding_days_iso(old_pos.get("entry_utc"), now_iso),
                        "close_reason": "SPOT_WEIGHT_ADJ",
                        "close_reason_zh": "現貨權重微調減倉",
                        "close_type": "PARTIAL",
                        "price_pnl_usd": round(price_pnl, 4),
                        "funding_pnl_usd": 0.0,
                        "total_cost_usd": round(total_cost, 4),
                        "fee_usd": round(fee, 6),
                        "slip_usd": round(slip, 6),
                        "realized_pnl_usd": round(net_pnl, 4),
                        "realized_ret_pct": round(ret_pct, 2),
                        "entry_notional_usd": round(entry_notl, 2),
                        "closed_qty": round(closed_qty, 8),
                        "closed_notional_usd": round(closed_qty * px, 4),
                    }
                    state.setdefault("closed_positions", []).append(closed_rec)
                    keep_ratio = new_q / max(1e-15, old_q)
                    old_pos["entry_cost_usd"] = float(old_pos.get("entry_cost_usd", 0.0)) * keep_ratio
                old_pos["qty"] = new_q
                old_pos["last_px"] = px

            trade_rec = {
                "ts_utc": now_iso,
                "module": "SPOT_MA50",
                "symbol": sym,
                "spot_symbol": b.spot_symbol if b else sym,
                "action": action,
                "exec_px": px,
                "old_qty": old_q,
                "new_qty": new_q,
                "desired_notional_usd": new_q * px,
                "turnover_usd": turn,
                "fee_usd": fee,
                "slip_usd": slip,
            }
            if closed_rec is not None:
                trade_rec.update(
                    {
                        "close_type": closed_rec.get("close_type"),
                        "entry_px": closed_rec.get("entry_px"),
                        "exit_px": closed_rec.get("exit_px"),
                        "closed_qty": closed_rec.get("closed_qty"),
                        "closed_notional_usd": closed_rec.get("closed_notional_usd"),
                        "realized_pnl_usd": closed_rec.get("realized_pnl_usd"),
                        "realized_ret_pct": closed_rec.get("realized_ret_pct"),
                    }
                )
            state["trades"].append(trade_rec)

        # Mirror base 1.0x unscaled Spot portfolio in unscaled_spot_1x
        if base_1x_spot_w is not None:
            s_eq = float(ref_spot["equity_usd"])
            new_s_pos: dict[str, dict[str, Any]] = {}
            for sym in sorted(set(ref_spot["positions"].keys()) | set(base_1x_spot_w.keys())):
                b = bundles.get(sym)
                old_q = float(ref_spot["positions"][sym]["qty"]) if sym in ref_spot["positions"] else 0.0
                px = float(b.spot_price_raw) if (b is not None and b.spot_price_raw) else float(ref_spot["positions"][sym]["last_px"])
                w = float(base_1x_spot_w.get(sym, 0.0))
                new_q = (w * s_eq / px) if (px > 0 and s_eq > 0 and w > 1e-12) else 0.0
                turn = abs(new_q - old_q) * px
                ref_spot["equity_usd"] = float(ref_spot["equity_usd"]) - turn * (SPOT_FEE_RATE + SPOT_SLIP_RATE)
                if new_q > 1e-15:
                    new_s_pos[sym] = {"qty": new_q, "last_px": px}
            ref_spot["positions"] = new_s_pos

        state["last_spot_daily_date"] = today_str
        state["last_spot_rebal_utc"] = now_iso

    # 5. Evaluate & Open New Veteran (>=180d) Carry Entries using strictly post-Spot available idle cash
    eq_post_spot = float(state["equity_usd"])
    actual_spot_notl = sum(float(p["qty"]) * float(p["last_px"]) for p in state["spot_positions"].values())
    post_carry_cap = calc_carry_cap(eq_post_spot, actual_spot_notl)
    cur_carry_notl = sum(float(p["qty"]) * float(p["last_spot_px"]) for p in state["carry_positions"].values())
    slots_left = max(0, CARRY_MAX_SLOTS - len(state["carry_positions"]))

    carry_candidates_diag: list[dict[str, Any]] = []
    carry_pool = snapshot["ranked_perp_symbols"][:SPOT_TOP_N]
    qualified_entries: list[tuple[str, float]] = []

    for sym in carry_pool:
        b = bundles.get(sym)
        if b is None:
            continue
        listed_days = b.days_listed(now_ms)
        has_both = (
            b.spot_symbol is not None
            and b.spot_price_scaled is not None
            and b.spot_price_scaled > 0
            and b.perp_price > 0
        )
        is_sq, _, _ = b.funding.is_1h_or_extreme_in_window(now_ms - WEEK_MS, now_ms, EXTREME_FUNDING_ABS)
        _, rate_last = b.funding.latest_rate_at_or_before(now_ms, max_age_ms=DAY_MS)
        fsum, fcnt = b.funding.sum_and_count_in_window(now_ms - WEEK_MS, now_ms)
        avg8h = fsum / 21.0

        eligible = (
            sym not in state["carry_positions"]
            and has_both
            and listed_days >= CARRY_MIN_LISTED_DAYS
            and not is_sq
            and rate_last is not None
            and rate_last >= 0.0
            and fcnt >= 15
            and avg8h > CARRY_ENTRY_RATE_8H
        )
        carry_candidates_diag.append(
            {
                "symbol": sym,
                "spot_symbol": b.spot_symbol,
                "listed_days": round(listed_days, 1),
                "latest_rate_8h": round(rate_last, 6) if rate_last is not None else None,
                "avg_7d_rate_8h": round(avg8h, 6),
                "funding_count_7d": fcnt,
                "is_extreme_7d": is_sq,
                "eligible": eligible,
                "held": sym in state["carry_positions"],
            }
        )
        if eligible:
            qualified_entries.append((sym, avg8h))

    qualified_entries.sort(key=lambda x: (-x[1], x[0]))

    if slots_left > 0 and eq_post_spot > 0 and qualified_entries:
        slot_notl_cap = CARRY_BASE_SLOT_FRAC * eq_post_spot
        for sym, avg_r8 in qualified_entries:
            if slots_left <= 0:
                break
            if sym in state["carry_positions"]:
                continue
            avail = max(0.0, post_carry_cap - cur_carry_notl)
            notl = min(slot_notl_cap, avail)
            if notl < 100.0:
                break
            b = bundles[sym]
            assert b.spot_price_scaled is not None
            s_px = float(b.spot_price_scaled)
            p_px = float(b.perp_price)
            if s_px <= 0 or p_px <= 0:
                continue
            qty = notl / s_px
            c = _charge_carry_cost(state, qty, s_px, p_px, is_cb=False)
            tid = int(state.get("next_carry_trade_id", 1))
            state["next_carry_trade_id"] = tid + 1
            state["carry_positions"][sym] = {
                "trade_id": tid,
                "symbol": sym,
                "spot_symbol": b.spot_symbol,
                "price_mult": b.price_mult,
                "qty": qty,
                "entry_qty": qty,
                "entry_spot_px": s_px,
                "entry_perp_px": p_px,
                "last_spot_px": s_px,
                "last_perp_px": p_px,
                "entry_ts_ms": now_ms,
                "entry_utc": now_iso,
                "last_funding_ts_ms": now_ms,
                "entry_avg_8h": avg_r8,
                "acc_spot_pnl_usd": 0.0,
                "acc_perp_pnl_usd": 0.0,
                "acc_funding_usd": 0.0,
                "n_funding": 0,
                "entry_cost_usd": c["cost_tot"],
                "rebal_cost_usd": 0.0,
                "n_rebals": 0,
            }
            state["trades"].append(
                {
                    "ts_utc": now_iso,
                    "module": "CARRY",
                    "symbol": sym,
                    "spot_symbol": b.spot_symbol,
                    "action": "CARRY_ENTRY",
                    "spot_px": s_px,
                    "perp_px": p_px,
                    "qty": qty,
                    "desired_notional_usd": notl,
                    "turnover_usd": c["pair_turn"],
                    "fee_usd": c["fee_tot"],
                    "slip_usd": c["slip_tot"],
                    "entry_avg_8h": avg_r8,
                }
            )
            cur_carry_notl += notl
            slots_left -= 1

    # 6. Final post-trade metrics, Peak/MDD, Utilization & Accounting Verification
    eq = float(state["equity_usd"])
    if eq > float(state["peak_equity_usd"]):
        state["peak_equity_usd"] = eq
    peak = float(state["peak_equity_usd"])
    dd_pct = ((peak - eq) / peak * 100.0) if peak > 0 else 0.0
    if dd_pct > float(state["max_drawdown_pct"]):
        state["max_drawdown_pct"] = dd_pct

    spot_notl_now = sum(float(p["qty"]) * float(p["last_px"]) for p in state["spot_positions"].values())
    carry_spot_notl_now = sum(float(p["qty"]) * float(p["last_spot_px"]) for p in state["carry_positions"].values())
    carry_perp_notl_now = sum(float(p["qty"]) * float(p["last_perp_px"]) for p in state["carry_positions"].values())
    carry_notl_now = 0.5 * (carry_spot_notl_now + carry_perp_notl_now)
    free_cash_now = max(0.0, eq - spot_notl_now - carry_spot_notl_now)
    total_util_pct = ((spot_notl_now + carry_spot_notl_now) / eq * 100.0) if eq > 0 else 0.0

    state["last_carry_meta"] = {
        "allowed_carry_cap_usd": round(calc_carry_cap(eq, spot_notl_now), 4),
        "spot_notional_usd": round(spot_notl_now, 4),
        "carry_notional_usd": round(carry_notl_now, 4),
        "free_cash_usd": round(free_cash_now, 4),
        "free_cash_pct": round((free_cash_now / eq * 100.0) if eq > 0 else 0.0, 2),
        "total_utilization_pct": round(total_util_pct, 2),
        "candidates": carry_candidates_diag,
    }

    if state.get("last_daily_date") != today_str:
        state["daily_history"].append(
            {
                "date": today_str,
                "ts_utc": now_iso,
                "equity_usd": round(eq, 6),
                "spot_notional_usd": round(spot_notl_now, 4),
                "carry_notional_usd": round(carry_notl_now, 4),
                "total_util_pct": round(total_util_pct, 2),
                "n_spot": len(state["spot_positions"]),
                "n_carry": len(state["carry_positions"]),
            }
        )
        state["last_daily_date"] = today_str
    elif state["daily_history"]:
        state["daily_history"][-1].update(
            {
                "ts_utc": now_iso,
                "equity_usd": round(eq, 6),
                "spot_notional_usd": round(spot_notl_now, 4),
                "carry_notional_usd": round(carry_notl_now, 4),
                "total_util_pct": round(total_util_pct, 2),
                "n_spot": len(state["spot_positions"]),
                "n_carry": len(state["carry_positions"]),
            }
        )

    # Keep complete closed_positions and trades history so realized PnL always reconciles exactly.
    state.setdefault("closed_positions", [])
    state["funding_events"] = state["funding_events"][-10000:]
    state["cb_events"] = state["cb_events"][-500:]
    state["latest_ma50_board"] = build_engine2_ma50_board(
        sig_ts_ms=latest_closed_bar_ts,
        ranked_perp_symbols=snapshot["ranked_perp_symbols"],
        bundles=bundles,
        spot_positions=state["spot_positions"],
    )
    state["last_step_utc"] = now_iso

    acct_err = verify_engine2_accounting(state)
    return {
        "did_spot_check": did_spot_check,
        "equity_usd": eq,
        "spot_notional_usd": spot_notl_now,
        "carry_notional_usd": carry_notl_now,
        "free_cash_usd": free_cash_now,
        "total_utilization_pct": total_util_pct,
        "accounting_error_usd": acct_err,
    }
