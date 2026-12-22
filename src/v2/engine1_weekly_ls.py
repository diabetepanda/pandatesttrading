"""Engine 1: Crypto Daily 1/7 Smooth Long/Short Strength Pairs (Phase 4 + Phase 11 A_SL_S35 + Phase 12 Daily_A_Smooth)."""

from __future__ import annotations

import math
from datetime import datetime, timezone
from typing import Any

import numpy as np

from src.v2.market_data import DAY_MS, FOUR_H_MS, WEEK_MS, SymbolMarketBundle
from src.v2.settlement import make_partial_e1_record


# Exact Phase 4 / Phase 11 A_SL_S35 / Phase 12 Daily_A_Smooth parameters
POOL_SIZE = 40
K_PER_LEG = 8
SMOOTH_STEP_ALPHA = 1.0 / 7.0   # Daily 1/7 smooth move toward target weights (Phase 12 winner)
DUST_CLOSE_WEIGHT_FRAC = 0.005  # Close residual position (< 0.5% of target gross) once out of target list
INV_VOL_CAP_GROSS = 0.15        # 15% of total gross => 30% of each leg
SHORT_STOP_LOSS_PCT = 0.35      # -35% hard stop-loss on SHORT positions only
VOL_TARGET_ANN = 0.20           # 20% annualized volatility target
LEV_MIN = 0.30
LEV_MAX = 1.50
FEE_RATE = 0.00045              # 4.5 bps
SLIP_RATE = 0.00050             # 5.0 bps (total base one-way = 9.5 bps)
STOP_EXTRA_SLIP = 0.00500       # +50.0 bps extra slip on stop-loss (total stop one-way = 59.5 bps)
EXTREME_FUNDING_ABS = 0.005     # |rate| >= 0.5%
SHORT_NEG_FUNDING_THRESH = -0.0003  # past 24h 8h-equiv < -0.03%


def _ms_to_iso(ms: int) -> str:
    return datetime.fromtimestamp(int(ms) / 1000.0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _iso_week_key(dt: datetime) -> str:
    iso = dt.astimezone(timezone.utc).isocalendar()
    return f"{iso[0]}-W{iso[1]:02d}"


def calc_capped_inv_vol_weights(picks: list[dict[str, Any]], cap_gross_frac: float = INV_VOL_CAP_GROSS) -> dict[str, float]:
    """
    Exact Phase 4 inverse 28d realized volatility weights for one leg (summing to 1.0 of the leg).
    Single-coin cap = cap_gross_frac of 1.0x total gross => cap_leg = cap_gross_frac / 0.50 = 0.30.
    """
    n = len(picks)
    if n == 0:
        return {}
    cap_leg = min(1.0, max(1.0 / n, cap_gross_frac / 0.50))
    raw: dict[str, float] = {}
    for x in picks:
        v = x.get("vol_28d")
        raw[x["sym"]] = (1.0 / float(v)) if (v is not None and float(v) > 1e-8) else 1.0

    fixed: dict[str, float] = {}
    free = set(raw.keys())
    rem_mass = 1.0
    while free:
        s_raw = sum(raw[s] for s in free)
        if s_raw <= 0:
            eq = rem_mass / len(free)
            for s in free:
                fixed[s] = eq
            break
        over = [s for s in free if (raw[s] / s_raw) * rem_mass > cap_leg + 1e-12]
        if not over:
            for s in free:
                fixed[s] = (raw[s] / s_raw) * rem_mass
            break
        for s in over:
            fixed[s] = cap_leg
            free.remove(s)
            rem_mass -= cap_leg

    tot = sum(fixed.values())
    if tot > 0:
        for s in fixed:
            fixed[s] /= tot
    return fixed


def zscore_map(values_dict: dict[str, float]) -> dict[str, float]:
    """Cross-sectional Z-score (ddof=1 if N>1 else 0)."""
    keys = list(values_dict.keys())
    arr = np.array([values_dict[k] for k in keys], dtype=np.float64)
    if len(arr) <= 1:
        return {k: 0.0 for k in keys}
    mu = float(np.mean(arr))
    sd = float(np.std(arr, ddof=1))
    if sd < 1e-12:
        return {k: 0.0 for k in keys}
    return {k: (values_dict[k] - mu) / sd for k in keys}


def select_engine1_targets(
    sig_ts_ms: int,
    pool_top40: list[str],
    bundles: dict[str, SymbolMarketBundle],
    k_per_leg: int = K_PER_LEG,
) -> tuple[dict[str, float], dict[str, float], dict[str, Any]]:
    """
    Exact Phase 4 / Phase 11 multi-horizon (14d/28d/60d) vol-adjusted momentum selection:
      - Pool: Binance USDT-M perp Top 40 by volume (BTC/ETH included)
      - Exclude past 7d 1h settlement or |funding| >= 0.5%
      - Score: equal-weight cross-sectional Z-score of 14d/28d/60d vol-adj momentum
      - Long top 8; Short bottom 8 excluding past-24h 8h-equiv funding < -0.03%
      - Weights: capped inverse-28d-vol (15% gross / 30% leg cap)
    """
    candidates: list[dict[str, Any]] = []
    excluded_squeeze: list[dict[str, Any]] = []
    skipped_history: list[str] = []

    for sym in pool_top40[:POOL_SIZE]:
        b = bundles.get(sym)
        if b is None or b.perp_klines is None or len(b.perp_klines.ts) == 0:
            skipped_history.append(sym)
            continue

        # Use sig_ts_ms if available on this symbol, else latest closed bar <= sig_ts_ms
        eval_ts = sig_ts_ms if b.perp_klines.has_bar(sig_ts_ms) else b.perp_klines.last_ts
        if eval_ts <= 0 or abs(sig_ts_ms - eval_ts) > 2 * FOUR_H_MS:
            skipped_history.append(sym)
            continue

        is_sq, has_1h, has_ext = b.funding.is_1h_or_extreme_in_window(
            sig_ts_ms - WEEK_MS, sig_ts_ms, EXTREME_FUNDING_ABS
        )
        if is_sq:
            excluded_squeeze.append({"symbol": sym, "has_1h": has_1h, "has_extreme": has_ext})
            continue

        r14, v14 = b.perp_klines.ret_and_vol(eval_ts, 84)
        r28, v28 = b.perp_klines.ret_and_vol(eval_ts, 168)
        r60, v60 = b.perp_klines.ret_and_vol(eval_ts, 360)
        if (
            r14 is None or v14 is None or v14 < 1e-6
            or r28 is None or v28 is None or v28 < 1e-6
            or r60 is None or v60 is None or v60 < 1e-6
        ):
            skipped_history.append(sym)
            continue

        va_14d = r14 / v14
        va_28d = r28 / v28
        va_60d = r60 / v60

        f24_sum, f24_cnt = b.funding.sum_and_count_in_window(sig_ts_ms - DAY_MS, sig_ts_ms)
        f24_8h = (f24_sum / 3.0) if f24_cnt > 0 else None

        candidates.append(
            {
                "sym": sym,
                "ret_14d": r14,
                "ret_28d": r28,
                "ret_60d": r60,
                "vol_28d": v28,
                "va_14d": va_14d,
                "va_28d": va_28d,
                "va_60d": va_60d,
                "f24_8h": f24_8h,
            }
        )

    n_cand = len(candidates)
    k = min(k_per_leg, n_cand // 2)
    if k == 0:
        return {}, {}, {
            "n_candidates": n_cand,
            "excluded_squeeze": excluded_squeeze,
            "excluded_neg_funding": [],
            "skipped_history": skipped_history,
        }

    z14 = zscore_map({x["sym"]: x["va_14d"] for x in candidates})
    z28 = zscore_map({x["sym"]: x["va_28d"] for x in candidates})
    z60 = zscore_map({x["sym"]: x["va_60d"] for x in candidates})
    for x in candidates:
        s = x["sym"]
        x["z_14d"] = z14[s]
        x["z_28d"] = z28[s]
        x["z_60d"] = z60[s]
        x["score"] = (z14[s] + z28[s] + z60[s]) / 3.0

    desc = sorted(candidates, key=lambda x: (-x["score"], x["sym"]))
    long_picks = desc[:k]
    long_set = {x["sym"] for x in long_picks}

    asc = sorted(candidates, key=lambda x: (x["score"], x["sym"]))
    short_picks: list[dict[str, Any]] = []
    excluded_neg_funding: list[dict[str, Any]] = []
    for x in asc:
        if x["sym"] in long_set:
            continue
        if x["f24_8h"] is None:
            continue
        if x["f24_8h"] < SHORT_NEG_FUNDING_THRESH:
            excluded_neg_funding.append(
                {"symbol": x["sym"], "f24_8h": round(x["f24_8h"], 6), "score": round(x["score"], 4)}
            )
            continue
        short_picks.append(x)
        if len(short_picks) >= k:
            break

    long_weights = calc_capped_inv_vol_weights(long_picks, cap_gross_frac=INV_VOL_CAP_GROSS)
    short_weights = calc_capped_inv_vol_weights(short_picks, cap_gross_frac=INV_VOL_CAP_GROSS)

    meta = {
        "n_candidates": n_cand,
        "k_selected_long": len(long_weights),
        "k_selected_short": len(short_weights),
        "long_info": [
            {
                "symbol": x["sym"],
                "score": round(x["score"], 4),
                "vol_28d": round(x["vol_28d"], 4),
                "weight_leg": round(long_weights.get(x["sym"], 0.0), 6),
                "f24_8h": round(x["f24_8h"], 6) if x["f24_8h"] is not None else None,
            }
            for x in long_picks
        ],
        "short_info": [
            {
                "symbol": x["sym"],
                "score": round(x["score"], 4),
                "vol_28d": round(x["vol_28d"], 4),
                "weight_leg": round(short_weights.get(x["sym"], 0.0), 6),
                "f24_8h": round(x["f24_8h"], 6) if x["f24_8h"] is not None else None,
            }
            for x in short_picks
        ],
        "excluded_squeeze": excluded_squeeze,
        "excluded_neg_funding": excluded_neg_funding,
        "skipped_history": skipped_history,
    }
    return long_weights, short_weights, meta


def build_engine1_momentum_board(
    sig_ts_ms: int,
    pool_top40: list[str],
    bundles: dict[str, SymbolMarketBundle],
    current_positions: dict[str, dict[str, Any]] | None = None,
    k_per_leg: int = K_PER_LEG,
) -> list[dict[str, Any]]:
    """
    Build the complete Top-40 USDT Perpetual momentum & return ranking board for frontend #/wall display,
    sorted strongest-to-weakest by composite 14d/28d/60d vol-adjusted momentum Z-score.
    """
    held_map = current_positions or {}
    eligible_rows: list[dict[str, Any]] = []
    excluded_rows: list[dict[str, Any]] = []

    for sym in pool_top40[:POOL_SIZE]:
        b = bundles.get(sym)
        if b is None or b.perp_klines is None or len(b.perp_klines.ts) == 0:
            continue

        eval_ts = sig_ts_ms if b.perp_klines.has_bar(sig_ts_ms) else b.perp_klines.last_ts
        r24_bars, _ = b.perp_klines.ret_and_vol(eval_ts, 6) if eval_ts > 0 else (None, None)
        chg_24h = (
            float(b.price_change_pct_24h)
            if b.price_change_pct_24h is not None
            else (r24_bars * 100.0 if r24_bars is not None else None)
        )

        r14, v14 = b.perp_klines.ret_and_vol(eval_ts, 84) if eval_ts > 0 else (None, None)
        r28, v28 = b.perp_klines.ret_and_vol(eval_ts, 168) if eval_ts > 0 else (None, None)
        r60, v60 = b.perp_klines.ret_and_vol(eval_ts, 360) if eval_ts > 0 else (None, None)

        is_sq, has_1h, has_ext = b.funding.is_1h_or_extreme_in_window(
            sig_ts_ms - WEEK_MS, sig_ts_ms, EXTREME_FUNDING_ABS
        )
        f24_sum, f24_cnt = b.funding.sum_and_count_in_window(sig_ts_ms - DAY_MS, sig_ts_ms)
        f24_8h = (f24_sum / 3.0) if f24_cnt > 0 else None

        held_side = held_map[sym].get("side") if sym in held_map else None
        base_row: dict[str, Any] = {
            "symbol": sym,
            "price": round(float(b.perp_price), 8),
            "change_24h_pct": round(chg_24h, 2) if chg_24h is not None else None,
            "ret_14d_pct": round(r14 * 100.0, 2) if r14 is not None else None,
            "ret_28d_pct": round(r28 * 100.0, 2) if r28 is not None else None,
            "ret_60d_pct": round(r60 * 100.0, 2) if r60 is not None else None,
            "momentum_z": None,
            "f24_8h": f24_8h,
            "held_side": held_side,
        }

        if is_sq:
            if has_1h and has_ext:
                sq_code, sq_zh = "1h_and_extreme", "排除（1h 結算＋極端費率）"
            elif has_1h:
                sq_code, sq_zh = "1h_funding", "排除（1h 高頻結算）"
            else:
                sq_code, sq_zh = "extreme_funding", "排除（|費率| ≥ 0.5%）"
            excluded_rows.append(
                {
                    **base_row,
                    "squeeze_status": sq_code,
                    "squeeze_status_zh": sq_zh,
                    "selection_tag": "EXCLUDED",
                    "selection_tag_zh": "軋空排除",
                }
            )
            continue

        stale_bar = eval_ts <= 0 or abs(sig_ts_ms - eval_ts) > 2 * FOUR_H_MS
        if (
            stale_bar
            or r14 is None or v14 is None or v14 < 1e-6
            or r28 is None or v28 is None or v28 < 1e-6
            or r60 is None or v60 is None or v60 < 1e-6
        ):
            excluded_rows.append(
                {
                    **base_row,
                    "squeeze_status": "insufficient_history",
                    "squeeze_status_zh": "排除（歷史未滿 60 天）",
                    "selection_tag": "EXCLUDED",
                    "selection_tag_zh": "資料不足排除",
                }
            )
            continue

        eligible_rows.append(
            {
                **base_row,
                "va_14d": r14 / v14,
                "va_28d": r28 / v28,
                "va_60d": r60 / v60,
                "squeeze_status": "pass",
                "squeeze_status_zh": "通過",
            }
        )

    n_cand = len(eligible_rows)
    k = min(k_per_leg, n_cand // 2)
    if n_cand > 0:
        z14 = zscore_map({x["symbol"]: x["va_14d"] for x in eligible_rows})
        z28 = zscore_map({x["symbol"]: x["va_28d"] for x in eligible_rows})
        z60 = zscore_map({x["symbol"]: x["va_60d"] for x in eligible_rows})
        for x in eligible_rows:
            s = x["symbol"]
            x["momentum_z"] = round((z14[s] + z28[s] + z60[s]) / 3.0, 4)

    desc = sorted(eligible_rows, key=lambda x: (-(x["momentum_z"] if x["momentum_z"] is not None else -999.0), x["symbol"]))
    long_set = {x["symbol"] for x in desc[:k]} if k > 0 else set()

    asc = sorted(eligible_rows, key=lambda x: ((x["momentum_z"] if x["momentum_z"] is not None else 999.0), x["symbol"]))
    short_set: set[str] = set()
    neg_fund_excluded: set[str] = set()
    if k > 0:
        for x in asc:
            s = x["symbol"]
            if s in long_set:
                continue
            f24 = x.get("f24_8h")
            if f24 is None or f24 < SHORT_NEG_FUNDING_THRESH:
                if f24 is not None and f24 < SHORT_NEG_FUNDING_THRESH:
                    neg_fund_excluded.add(s)
                continue
            short_set.add(s)
            if len(short_set) >= k:
                break

    final_rows: list[dict[str, Any]] = []
    for x in desc:
        s = x["symbol"]
        if s in long_set:
            tag, tag_zh = "LONG_TOP8", "前 8 強做多"
            sq_st, sq_zh = "pass", "通過"
        elif s in short_set:
            tag, tag_zh = "SHORT_BOTTOM8", "後 8 弱放空"
            sq_st, sq_zh = "pass", "通過"
        elif s in neg_fund_excluded:
            tag, tag_zh = "EXCLUDED", "負費率禁空"
            sq_st, sq_zh = "neg_funding_short_block", "禁空（負費率 < -0.03%）"
        else:
            tag, tag_zh = "NEUTRAL", "觀望"
            sq_st, sq_zh = "pass", "通過"
        final_rows.append(
            {
                "symbol": s,
                "price": x["price"],
                "change_24h_pct": x["change_24h_pct"],
                "ret_14d_pct": x["ret_14d_pct"],
                "ret_28d_pct": x["ret_28d_pct"],
                "ret_60d_pct": x["ret_60d_pct"],
                "momentum_z": x["momentum_z"],
                "squeeze_status": sq_st,
                "squeeze_status_zh": sq_zh,
                "selection_tag": tag,
                "selection_tag_zh": tag_zh,
                "held_side": x["held_side"],
            }
        )

    excluded_rows.sort(
        key=lambda x: (
            -(x["ret_28d_pct"] if x["ret_28d_pct"] is not None else -9999.0),
            -(x["change_24h_pct"] if x["change_24h_pct"] is not None else -9999.0),
            x["symbol"],
        )
    )
    for x in excluded_rows:
        final_rows.append(
            {
                "symbol": x["symbol"],
                "price": x["price"],
                "change_24h_pct": x["change_24h_pct"],
                "ret_14d_pct": x["ret_14d_pct"],
                "ret_28d_pct": x["ret_28d_pct"],
                "ret_60d_pct": x["ret_60d_pct"],
                "momentum_z": None,
                "squeeze_status": x["squeeze_status"],
                "squeeze_status_zh": x["squeeze_status_zh"],
                "selection_tag": "EXCLUDED",
                "selection_tag_zh": x["selection_tag_zh"],
                "held_side": x["held_side"],
            }
        )

    for idx, row in enumerate(final_rows, start=1):
        row["rank"] = idx

    return final_rows


def compute_vol_target_leverage(
    unscaled_1x_daily_returns: list[dict[str, Any]],
    before_date: str,
    vol_target_ann: float = VOL_TARGET_ANN,
    lev_min: float = LEV_MIN,
    lev_max: float = LEV_MAX,
) -> tuple[float, float | None]:
    """
    Zero-lookahead 20% annualized target vol scaling [0.3x, 1.5x] using past 28 full daily returns
    of the 1.0x unscaled underlying strategy strictly before `before_date`.
    During warmup (<28 days), uses base 1.0x matching Phase 4.
    """
    valid = [float(r["ret"]) for r in unscaled_1x_daily_returns if str(r.get("date", "")) < before_date]
    if len(valid) < 28:
        return 1.0, None
    win = valid[-28:]
    std_d = float(np.std(win, ddof=1))
    if std_d < 1e-8:
        return lev_max, 0.0
    ann_v = std_d * math.sqrt(365.0)
    clamped = min(lev_max, max(lev_min, vol_target_ann / ann_v))
    return clamped, ann_v


def create_initial_engine1_state(initial_equity_usd: float, start_ts_utc: str) -> dict[str, Any]:
    """Initialize Engine 1 standalone account state + parallel 1.0x unscaled reference book."""
    eq = float(initial_equity_usd)
    return {
        "name_zh": "加密強弱配對合約（每日 1/7 平滑）",
        "rebalance_mode": "daily_smooth_1_7",
        "started_at_utc": start_ts_utc,
        "initial_equity_usd": eq,
        "equity_usd": eq,
        "peak_equity_usd": eq,
        "max_drawdown_pct": 0.0,
        "current_week_leverage": 1.0,
        "current_ref_vol_28d": None,
        "cum_price_pnl_usd": 0.0,
        "cum_funding_pnl_usd": 0.0,
        "cum_fee_usd": 0.0,
        "cum_slip_usd": 0.0,
        "cum_turnover_usd": 0.0,
        "positions": {},
        "last_rebal_week": None,
        "last_rebal_date": None,
        "last_rebal_utc": None,
        "last_step_utc": start_ts_utc,
        "last_daily_date": None,
        "last_selection_meta": {},
        "trades": [],
        "closed_positions": [],
        "funding_events": [],
        "stop_events": [],
        "daily_history": [],
        "unscaled_1x": {
            "initial_equity_usd": eq,
            "equity_usd": eq,
            "prev_daily_equity_usd": eq,
            "cum_price_pnl_usd": 0.0,
            "cum_funding_pnl_usd": 0.0,
            "cum_fee_usd": 0.0,
            "cum_slip_usd": 0.0,
            "positions": {},
            "daily_returns": [],
        },
    }


def verify_engine1_accounting(state: dict[str, Any], tol: float = 1e-6) -> float:
    """Assert exact accounting identity: (equity - initial) == price_pnl + funding - fee - slip."""
    net = (
        float(state["cum_price_pnl_usd"])
        + float(state["cum_funding_pnl_usd"])
        - float(state["cum_fee_usd"])
        - float(state["cum_slip_usd"])
    )
    err = (float(state["equity_usd"]) - float(state["initial_equity_usd"])) - net
    if abs(err) >= tol:
        raise AssertionError(f"Engine 1 accounting error {err:.12f} exceeds tolerance {tol}")
    return err


def _holding_days(entry_ts_ms: int | None, exit_ts_ms: int) -> float:
    if not entry_ts_ms or entry_ts_ms <= 0 or exit_ts_ms <= entry_ts_ms:
        return 0.0
    return round((exit_ts_ms - int(entry_ts_ms)) / float(DAY_MS), 2)


def _make_e1_closed_record(
    pos: dict[str, Any],
    exit_px: float,
    exit_ts_ms: int,
    exit_utc: str,
    exit_fee_usd: float,
    exit_slip_usd: float,
    close_reason: str,
    close_reason_zh: str,
) -> dict[str, Any]:
    qty = float(pos["qty"])
    entry_px = float(pos["entry_px"])
    entry_notl = abs(qty) * entry_px
    price_pnl = qty * (exit_px - entry_px)
    funding_pnl = float(pos.get("acc_funding_usd", 0.0))
    entry_cost = float(pos.get("entry_cost_usd", 0.0))
    total_cost = entry_cost + exit_fee_usd + exit_slip_usd
    net_pnl = price_pnl + funding_pnl - total_cost
    ret_pct = (net_pnl / entry_notl * 100.0) if entry_notl > 1e-9 else 0.0
    return {
        "engine": "engine1",
        "engine_zh": "引擎一（強弱配對）",
        "symbol": str(pos.get("symbol", "")),
        "side": str(pos.get("side", "LONG" if qty > 0 else "SHORT")),
        "side_zh": "做多" if qty > 0 else "做空",
        "qty": round(qty, 8),
        "entry_utc": pos.get("entry_utc"),
        "entry_px": round(entry_px, 8),
        "exit_utc": exit_utc,
        "exit_px": round(exit_px, 8),
        "holding_days": _holding_days(pos.get("entry_ts_ms"), exit_ts_ms),
        "close_reason": close_reason,
        "close_reason_zh": close_reason_zh,
        "price_pnl_usd": round(price_pnl, 4),
        "funding_pnl_usd": round(funding_pnl, 4),
        "total_cost_usd": round(total_cost, 4),
        "realized_pnl_usd": round(net_pnl, 4),
        "realized_ret_pct": round(ret_pct, 2),
        "entry_notional_usd": round(entry_notl, 2),
        "close_type": "FULL",
        "closed_qty": round(abs(qty), 8),
        "closed_notional_usd": round(abs(qty) * float(exit_px), 4),
        "fee_usd": round(float(exit_fee_usd), 6),
        "slip_usd": round(float(exit_slip_usd), 6),
    }


def _settle_funding_and_stops_on_book(
    book: dict[str, Any],
    bundles: dict[str, SymbolMarketBundle],
    now_ms: int,
    now_iso: str,
    record_logs: bool,
    trade_log_target: list[dict[str, Any]] | None = None,
    funding_log_target: list[dict[str, Any]] | None = None,
    stop_log_target: list[dict[str, Any]] | None = None,
    closed_log_target: list[dict[str, Any]] | None = None,
) -> None:
    """Settle real funding, patrol SHORT -35% hard stop-loss on 4h bars, and mark remaining positions."""
    positions: dict[str, dict[str, Any]] = book["positions"]

    for sym in sorted(list(positions.keys())):
        pos = positions[sym]
        b = bundles.get(sym)
        if b is None:
            continue

        # 1. Settle real Binance funding events strictly after pos["last_funding_ts_ms"] up to now_ms
        last_f_ts = int(pos.get("last_funding_ts_ms") or pos.get("entry_ts_ms") or now_ms)
        f_events = b.funding.events_in_window(last_f_ts, now_ms)
        for ft, rate, dt_h in f_events:
            mark_px = b.perp_klines.get_ohlc(ft, scaled=True)[0]
            if mark_px <= 0:
                mark_px = b.perp_price
            f_pnl = -(float(pos["qty"]) * mark_px) * rate
            book["equity_usd"] = float(book["equity_usd"]) + f_pnl
            book["cum_funding_pnl_usd"] = float(book["cum_funding_pnl_usd"]) + f_pnl
            pos["acc_funding_usd"] = float(pos.get("acc_funding_usd", 0.0)) + f_pnl
            pos["n_funding"] = int(pos.get("n_funding", 0)) + 1
            pos["last_funding_ts_ms"] = ft
            if record_logs and funding_log_target is not None:
                funding_log_target.append(
                    {
                        "ts_utc": _ms_to_iso(ft),
                        "symbol": sym,
                        "side": pos["side"],
                        "qty": pos["qty"],
                        "mark_price": mark_px,
                        "funding_rate": rate,
                        "dt_hours": dt_h,
                        "funding_pnl_usd": f_pnl,
                    }
                )

        # 2. Patrol SHORT -35% hard stop-loss across closed 4h bars & live price (LONG has no hard SL)
        if pos["qty"] < 0 and pos.get("stop_px") is not None:
            stop_px = float(pos["stop_px"])
            last_chk = int(pos.get("last_checked_bar_ts") or 0)
            new_bars = b.perp_klines.bars_after(last_chk)
            triggered_fill: tuple[float, str] | None = None
            for bar_ts, bar_o, bar_h, _bar_l, _bar_c in new_bars:
                # Only evaluate bars starting at or after entry
                if bar_ts + FOUR_H_MS <= int(pos.get("entry_ts_ms") or 0):
                    continue
                if bar_h >= stop_px:
                    triggered_fill = (max(bar_o, stop_px), _ms_to_iso(bar_ts))
                    break
            if new_bars:
                pos["last_checked_bar_ts"] = new_bars[-1][0]

            # Also check current live price if not already triggered on closed 4h bar
            if triggered_fill is None and b.perp_price >= stop_px:
                triggered_fill = (max(b.perp_price, stop_px), now_iso)

            if triggered_fill is not None:
                fill_px, trig_utc = triggered_fill
                qty = float(pos["qty"])
                dp = qty * (fill_px - float(pos["last_mark"]))
                turn = abs(qty) * fill_px
                fee = turn * FEE_RATE
                slip = turn * (SLIP_RATE + STOP_EXTRA_SLIP)
                book["equity_usd"] = float(book["equity_usd"]) + dp - fee - slip
                book["cum_price_pnl_usd"] = float(book["cum_price_pnl_usd"]) + dp
                book["cum_fee_usd"] = float(book["cum_fee_usd"]) + fee
                book["cum_slip_usd"] = float(book["cum_slip_usd"]) + slip
                if "cum_turnover_usd" in book:
                    book["cum_turnover_usd"] = float(book["cum_turnover_usd"]) + turn

                total_price_pnl = qty * (fill_px - float(pos["entry_px"]))
                ev = {
                    "ts_utc": trig_utc,
                    "exec_utc": now_iso,
                    "symbol": sym,
                    "side": "SHORT",
                    "action": "STOP_LOSS_S35",
                    "entry_px": float(pos["entry_px"]),
                    "stop_px": stop_px,
                    "fill_px": fill_px,
                    "qty": qty,
                    "turnover_usd": turn,
                    "fee_usd": fee,
                    "slip_usd": slip,
                    "price_pnl_usd": total_price_pnl,
                    "funding_pnl_usd": float(pos.get("acc_funding_usd", 0.0)),
                    "net_pnl_usd": total_price_pnl + float(pos.get("acc_funding_usd", 0.0)) - fee - slip - float(pos.get("entry_cost_usd", 0.0)),
                }
                closed_rec = _make_e1_closed_record(
                    pos=pos,
                    exit_px=fill_px,
                    exit_ts_ms=now_ms,
                    exit_utc=trig_utc,
                    exit_fee_usd=fee,
                    exit_slip_usd=slip,
                    close_reason="STOP_LOSS_S35",
                    close_reason_zh="空單 -35% 硬停損",
                )
                ev.update(
                    {
                        "close_type": "FULL",
                        "exit_px": closed_rec["exit_px"],
                        "closed_qty": closed_rec["closed_qty"],
                        "closed_notional_usd": closed_rec["closed_notional_usd"],
                        "realized_pnl_usd": closed_rec["realized_pnl_usd"],
                        "realized_ret_pct": closed_rec["realized_ret_pct"],
                    }
                )
                if record_logs:
                    if stop_log_target is not None:
                        stop_log_target.append(ev)
                    if trade_log_target is not None:
                        trade_log_target.append(ev)
                    if closed_log_target is not None:
                        closed_log_target.append(closed_rec)
                del positions[sym]
                continue

        # 3. Normal mark-to-market at current real perp price
        px_now = float(b.perp_price)
        dp = float(pos["qty"]) * (px_now - float(pos["last_mark"]))
        book["equity_usd"] = float(book["equity_usd"]) + dp
        book["cum_price_pnl_usd"] = float(book["cum_price_pnl_usd"]) + dp
        pos["last_mark"] = px_now
        pos["acc_price_pnl_usd"] = float(pos.get("acc_price_pnl_usd", 0.0)) + dp


def _execute_rebalance_on_book(
    book: dict[str, Any],
    long_weights: dict[str, float],
    short_weights: dict[str, float],
    week_lev: float,
    bundles: dict[str, SymbolMarketBundle],
    now_ms: int,
    now_iso: str,
    latest_closed_bar_ts: int,
    record_logs: bool,
    trade_log_target: list[dict[str, Any]] | None = None,
    closed_log_target: list[dict[str, Any]] | None = None,
    smooth_alpha: float = SMOOTH_STEP_ALPHA,
) -> list[dict[str, Any]]:
    """
    Execute Phase 12 Daily_A_Smooth (1/7 smooth transition) rebalance on a book (main or unscaled_1x):
      - w_new[s] = w_cur[s] + alpha * (w_tgt[s] - w_cur[s]), with alpha = 1/7
      - Dust cleanup: close residual (< 0.5% of day_lev) once symbol drops out of target list
      - Strict single-coin gross cap: |w_new[s]| <= 15% * day_lev
      - Strict per-leg gross cap: sum(long) <= 0.5 * day_lev, sum(short) <= 0.5 * day_lev
      - True weighted-average entry_px on additions; unchanged entry_px on trims (prevents SL drift)
      - Records full closed positions & direction flips into closed_log_target
    """
    positions: dict[str, dict[str, Any]] = book["positions"]
    eq_pre = float(book["equity_usd"])
    target_qty: dict[str, float] = {}

    if eq_pre > 0 and long_weights and short_weights:
        w_tgt: dict[str, float] = {}
        for s, w in long_weights.items():
            w_tgt[s] = w_tgt.get(s, 0.0) + 0.5 * week_lev * float(w)
        for s, w in short_weights.items():
            w_tgt[s] = w_tgt.get(s, 0.0) - 0.5 * week_lev * float(w)

        cap_w = INV_VOL_CAP_GROSS * week_lev
        dust_w = DUST_CLOSE_WEIGHT_FRAC * week_lev
        w_new: dict[str, float] = {}
        px_map: dict[str, float] = {}

        for s in sorted(set(positions.keys()) | set(w_tgt.keys())):
            b = bundles.get(s)
            px = float(b.perp_price) if b is not None else float(positions[s]["last_mark"])
            if px <= 0:
                continue
            px_map[s] = px
            cur_notl = (float(positions[s]["qty"]) * px) if s in positions else 0.0
            w_c = cur_notl / eq_pre
            w_t = w_tgt.get(s, 0.0)
            wn = w_c + smooth_alpha * (w_t - w_c)
            if abs(w_t) < 1e-12 and abs(wn) < dust_w:
                wn = 0.0
            if wn > cap_w:
                wn = cap_w
            elif wn < -cap_w:
                wn = -cap_w
            if abs(wn) > 1e-12:
                w_new[s] = wn

        long_sum = sum(v for v in w_new.values() if v > 0)
        short_sum = sum(-v for v in w_new.values() if v < 0)
        if long_sum > 0.5 * week_lev and long_sum > 1e-12:
            scale = (0.5 * week_lev) / long_sum
            for s in list(w_new.keys()):
                if w_new[s] > 0:
                    w_new[s] *= scale
        if short_sum > 0.5 * week_lev and short_sum > 1e-12:
            scale = (0.5 * week_lev) / short_sum
            for s in list(w_new.keys()):
                if w_new[s] < 0:
                    w_new[s] *= scale

        for s, wn in w_new.items():
            px = px_map.get(s, 0.0)
            if px > 0:
                target_qty[s] = (wn * eq_pre) / px

    all_touched = sorted(set(positions.keys()) | set(target_qty.keys()))
    new_positions: dict[str, dict[str, Any]] = {}
    exec_records: list[dict[str, Any]] = []

    for sym in all_touched:
        b = bundles.get(sym)
        if b is None:
            px_exec = float(positions[sym]["last_mark"])
        else:
            px_exec = float(b.perp_price)

        old_pos = positions.get(sym)
        old_q = float(old_pos["qty"]) if old_pos is not None else 0.0
        new_q = float(target_qty.get(sym, 0.0))
        delta_q = new_q - old_q
        turn = abs(delta_q) * px_exec
        fee = turn * FEE_RATE
        slip = turn * SLIP_RATE
        cost = fee + slip

        book["equity_usd"] = float(book["equity_usd"]) - cost
        book["cum_fee_usd"] = float(book["cum_fee_usd"]) + fee
        book["cum_slip_usd"] = float(book["cum_slip_usd"]) + slip
        if "cum_turnover_usd" in book:
            book["cum_turnover_usd"] = float(book["cum_turnover_usd"]) + turn

        # Record closed position on full close, side flip, or same-side partial trim.
        is_full_close = (old_pos is not None) and (abs(old_q) > 1e-15) and (abs(new_q) <= 1e-15)
        is_side_flip = (old_pos is not None) and (old_q * new_q < 0)
        is_partial_trim = (
            old_pos is not None
            and abs(old_q) > 1e-15
            and abs(new_q) > 1e-15
            and old_q * new_q > 0
            and abs(new_q) + 1e-15 < abs(old_q)
        )
        closed_rec = None
        if record_logs and closed_log_target is not None and (is_full_close or is_side_flip):
            close_frac = 1.0 if is_full_close else (abs(old_q) / max(1e-15, abs(delta_q)))
            closed_rec = _make_e1_closed_record(
                pos=old_pos,
                exit_px=px_exec,
                exit_ts_ms=now_ms,
                exit_utc=now_iso,
                exit_fee_usd=fee * close_frac,
                exit_slip_usd=slip * close_frac,
                close_reason="SMOOTH_FLIP" if is_side_flip else "CLOSE",
                close_reason_zh="多空反手平倉" if is_side_flip else "跌出榜平滑清倉",
            )
            closed_log_target.append(closed_rec)
        elif record_logs and closed_log_target is not None and is_partial_trim:
            closed_rec = make_partial_e1_record(
                old_pos,
                closed_qty_signed=old_q - new_q,
                exit_px=px_exec,
                exit_utc=now_iso,
                exit_fee_usd=fee,
                exit_slip_usd=slip,
            )
            closed_log_target.append(closed_rec)

        if abs(new_q) > 1e-15:
            side = "LONG" if new_q > 0 else "SHORT"
            if old_pos is None or is_side_flip or abs(old_q) <= 1e-15:
                open_frac = 1.0 if not is_side_flip else (abs(new_q) / max(1e-15, abs(delta_q)))
                entry_px = px_exec
                entry_ts_ms = now_ms
                entry_utc = now_iso
                last_f_ts = now_ms
                last_chk_bar = latest_closed_bar_ts
                acc_price_pnl = 0.0
                acc_funding = 0.0
                n_funding = 0
                entry_cost = cost * open_frac
            elif abs(new_q) > abs(old_q) + 1e-15:
                # Same-side addition -> weighted-average entry_px
                add_q = abs(new_q) - abs(old_q)
                entry_px = (abs(old_q) * float(old_pos["entry_px"]) + add_q * px_exec) / abs(new_q)
                entry_ts_ms = int(old_pos.get("entry_ts_ms") or now_ms)
                entry_utc = str(old_pos.get("entry_utc") or now_iso)
                last_f_ts = int(old_pos.get("last_funding_ts_ms") or now_ms)
                last_chk_bar = int(old_pos.get("last_checked_bar_ts") or latest_closed_bar_ts)
                acc_price_pnl = float(old_pos.get("acc_price_pnl_usd", 0.0))
                acc_funding = float(old_pos.get("acc_funding_usd", 0.0))
                n_funding = int(old_pos.get("n_funding", 0))
                entry_cost = float(old_pos.get("entry_cost_usd", 0.0)) + cost
            else:
                # Same-side hold or trim -> preserve entry_px & scale remaining cost/funding pro-rata
                keep_ratio = abs(new_q) / max(1e-15, abs(old_q))
                entry_px = float(old_pos["entry_px"])
                entry_ts_ms = int(old_pos.get("entry_ts_ms") or now_ms)
                entry_utc = str(old_pos.get("entry_utc") or now_iso)
                last_f_ts = int(old_pos.get("last_funding_ts_ms") or now_ms)
                last_chk_bar = int(old_pos.get("last_checked_bar_ts") or latest_closed_bar_ts)
                acc_price_pnl = float(old_pos.get("acc_price_pnl_usd", 0.0)) * keep_ratio
                acc_funding = float(old_pos.get("acc_funding_usd", 0.0)) * keep_ratio
                n_funding = int(old_pos.get("n_funding", 0))
                entry_cost = float(old_pos.get("entry_cost_usd", 0.0)) * keep_ratio

            stop_px = (entry_px * (1.0 + SHORT_STOP_LOSS_PCT)) if new_q < 0 else None
            new_positions[sym] = {
                "symbol": sym,
                "side": side,
                "qty": new_q,
                "entry_px": entry_px,
                "last_mark": px_exec,
                "stop_px": stop_px,
                "weight_leg": float(long_weights.get(sym, short_weights.get(sym, 0.0))),
                "entry_ts_ms": entry_ts_ms,
                "entry_utc": entry_utc,
                "last_funding_ts_ms": last_f_ts,
                "last_checked_bar_ts": last_chk_bar,
                "acc_price_pnl_usd": acc_price_pnl,
                "acc_funding_usd": acc_funding,
                "n_funding": n_funding,
                "entry_cost_usd": entry_cost,
            }

        if record_logs and turn > 1e-6:
            if abs(old_q) <= 1e-15 and new_q > 0:
                action = "OPEN_LONG"
            elif abs(old_q) <= 1e-15 and new_q < 0:
                action = "OPEN_SHORT"
            elif abs(new_q) <= 1e-15:
                action = "CLOSE"
            elif is_side_flip:
                action = "OPEN_LONG" if new_q > 0 else "OPEN_SHORT"
            elif abs(new_q) > abs(old_q):
                action = "SMOOTH_ADD_LONG" if new_q > 0 else "SMOOTH_ADD_SHORT"
            else:
                action = "SMOOTH_TRIM"

            rec = {
                "ts_utc": now_iso,
                "symbol": sym,
                "side": "LONG" if new_q > 0 else ("SHORT" if new_q < 0 else "CLOSED"),
                "action": action,
                "exec_px": px_exec,
                "stop_px": new_positions[sym]["stop_px"] if sym in new_positions else None,
                "old_qty": old_q,
                "new_qty": new_q,
                "delta_qty": delta_q,
                "desired_notional_usd": new_q * px_exec,
                "turnover_usd": turn,
                "fee_usd": fee,
                "slip_usd": slip,
                "week_leverage": week_lev,
            }
            if closed_rec is not None:
                rec.update(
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
            exec_records.append(rec)
            if trade_log_target is not None:
                trade_log_target.append(rec)

    book["positions"] = new_positions
    return exec_records


def should_rebalance_engine1(state: dict[str, Any], now_utc: datetime, force_initial: bool = False) -> bool:
    """
    Phase 12 Daily_A_Smooth trigger:
      1. First launch (`force_initial=True` and never rebalanced yet), OR
      2. Daily >= 04:00 UTC (Taipei 12:00) and we have not yet executed today's 1/7 smooth rebalance.
    """
    dt = now_utc.astimezone(timezone.utc)
    today_str = dt.strftime("%Y-%m-%d")
    last_rebal_date = state.get("last_rebal_date")
    if last_rebal_date is None and state.get("last_rebal_utc"):
        last_rebal_date = str(state["last_rebal_utc"])[:10]
    if last_rebal_date is None:
        return bool(force_initial or dt.hour >= 4)
    return dt.hour >= 4 and last_rebal_date != today_str


def step_engine1(
    state: dict[str, Any],
    snapshot: dict[str, Any],
    now_utc: datetime | None = None,
    force_initial_rebalance: bool = False,
) -> dict[str, Any]:
    """
    Run one 4h patrol + optional Monday 04:00 UTC weekly rebalance on Engine 1.
    Verifies exact accounting identity (< 1e-6) before returning.
    """
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_ms = int(now.timestamp() * 1000)
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    today_str = now.strftime("%Y-%m-%d")
    bundles: dict[str, SymbolMarketBundle] = snapshot["bundles"]
    latest_closed_bar_ts = int(snapshot["latest_closed_bar_ts"])

    # Ensure backward compatibility with existing v2_state.json
    state.setdefault("closed_positions", [])
    state["rebalance_mode"] = "daily_smooth_1_7"
    state["name_zh"] = "加密強弱配對合約（每日 1/7 平滑）"

    # 1. Settle real funding, check SHORT -35% hard stop-loss, and mark-to-market (both main & unscaled_1x)
    _settle_funding_and_stops_on_book(
        book=state,
        bundles=bundles,
        now_ms=now_ms,
        now_iso=now_iso,
        record_logs=True,
        trade_log_target=state["trades"],
        funding_log_target=state["funding_events"],
        stop_log_target=state["stop_events"],
        closed_log_target=state["closed_positions"],
    )
    ref_1x = state["unscaled_1x"]
    _settle_funding_and_stops_on_book(
        book=ref_1x,
        bundles=bundles,
        now_ms=now_ms,
        now_iso=now_iso,
        record_logs=False,
    )

    # 2. Record daily 1.0x reference return & main daily snapshot (once per UTC day >= 04:00 UTC or on initial day)
    if state.get("last_daily_date") != today_str and (now.hour >= 4 or state.get("last_daily_date") is None):
        prev_s_eq = float(ref_1x.get("prev_daily_equity_usd") or ref_1x["initial_equity_usd"])
        cur_s_eq = float(ref_1x["equity_usd"])
        if state.get("last_daily_date") is not None and prev_s_eq > 0:
            ref_1x["daily_returns"].append({"date": today_str, "ret": (cur_s_eq / prev_s_eq) - 1.0})
            ref_1x["daily_returns"] = ref_1x["daily_returns"][-400:]
        ref_1x["prev_daily_equity_usd"] = cur_s_eq

    # 3. Check daily 04:00 UTC (Taipei 12:00) 1/7 smooth rebalance (or initial launch build)
    did_rebalance = False
    rebal_records: list[dict[str, Any]] = []
    if should_rebalance_engine1(state, now, force_initial=force_initial_rebalance):
        long_w, short_w, sel_meta = select_engine1_targets(
            sig_ts_ms=latest_closed_bar_ts,
            pool_top40=snapshot["pool_top40"],
            bundles=bundles,
            k_per_leg=K_PER_LEG,
        )
        if long_w and short_w:
            week_lev, ref_vol = compute_vol_target_leverage(ref_1x["daily_returns"], before_date=today_str)
            rebal_records = _execute_rebalance_on_book(
                book=state,
                long_weights=long_w,
                short_weights=short_w,
                week_lev=week_lev,
                bundles=bundles,
                now_ms=now_ms,
                now_iso=now_iso,
                latest_closed_bar_ts=latest_closed_bar_ts,
                record_logs=True,
                trade_log_target=state["trades"],
                closed_log_target=state["closed_positions"],
            )
            _execute_rebalance_on_book(
                book=ref_1x,
                long_weights=long_w,
                short_weights=short_w,
                week_lev=1.0,
                bundles=bundles,
                now_ms=now_ms,
                now_iso=now_iso,
                latest_closed_bar_ts=latest_closed_bar_ts,
                record_logs=False,
            )
            state["current_week_leverage"] = week_lev
            state["current_ref_vol_28d"] = ref_vol
            state["last_rebal_week"] = _iso_week_key(now)
            state["last_rebal_date"] = today_str
            state["last_rebal_utc"] = now_iso
            state["last_selection_meta"] = sel_meta
            did_rebalance = True

    # 4. Update Peak / MDD, Daily History, and cap logs cleanly
    eq = float(state["equity_usd"])
    if eq > float(state["peak_equity_usd"]):
        state["peak_equity_usd"] = eq
    peak = float(state["peak_equity_usd"])
    dd_pct = ((peak - eq) / peak * 100.0) if peak > 0 else 0.0
    if dd_pct > float(state["max_drawdown_pct"]):
        state["max_drawdown_pct"] = dd_pct

    long_notl = sum(p["qty"] * p["last_mark"] for p in state["positions"].values() if p["qty"] > 0)
    short_notl = sum(abs(p["qty"] * p["last_mark"]) for p in state["positions"].values() if p["qty"] < 0)
    gross_notl = long_notl + short_notl
    eff_lev = (gross_notl / eq) if eq > 0 else 0.0

    if state.get("last_daily_date") != today_str:
        state["daily_history"].append(
            {
                "date": today_str,
                "ts_utc": now_iso,
                "equity_usd": round(eq, 6),
                "gross_notional_usd": round(gross_notl, 4),
                "eff_leverage": round(eff_lev, 4),
                "n_long": sum(1 for p in state["positions"].values() if p["qty"] > 0),
                "n_short": sum(1 for p in state["positions"].values() if p["qty"] < 0),
            }
        )
        state["last_daily_date"] = today_str
    elif state["daily_history"]:
        state["daily_history"][-1].update(
            {
                "ts_utc": now_iso,
                "equity_usd": round(eq, 6),
                "gross_notional_usd": round(gross_notl, 4),
                "eff_leverage": round(eff_lev, 4),
                "n_long": sum(1 for p in state["positions"].values() if p["qty"] > 0),
                "n_short": sum(1 for p in state["positions"].values() if p["qty"] < 0),
            }
        )

    state["trades"] = state["trades"][-500:]
    state["closed_positions"] = state["closed_positions"][-500:]
    state["funding_events"] = state["funding_events"][-1000:]
    state["stop_events"] = state["stop_events"][-200:]
    state["latest_momentum_board"] = build_engine1_momentum_board(
        sig_ts_ms=latest_closed_bar_ts,
        pool_top40=snapshot["pool_top40"],
        bundles=bundles,
        current_positions=state["positions"],
        k_per_leg=K_PER_LEG,
    )
    state["last_step_utc"] = now_iso

    acct_err = verify_engine1_accounting(state)
    return {
        "did_rebalance": did_rebalance,
        "rebal_count": len(rebal_records),
        "equity_usd": eq,
        "gross_notional_usd": gross_notl,
        "long_notional_usd": long_notl,
        "short_notional_usd": short_notl,
        "eff_leverage": eff_lev,
        "accounting_error_usd": acct_err,
    }
