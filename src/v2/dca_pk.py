"""Monthly NT$10,000 Four-Contestant (+ Dual-Engine 50/50 Reference) DCA PK Board in TWD."""

from __future__ import annotations

import math
from datetime import datetime, timedelta, timezone
from typing import Any


MONTHLY_DCA_TWD = 10000.0
TW_BUY_FEE_RATE = 0.001425 * 0.6     # 0.0855% = 8.55 bps (Taiwan broker 60% discount)
TW_SELL_FEE_RATE = 0.001425 * 0.6    # 8.55 bps
TW_ETF_SELL_TAX_RATE = 0.001000      # 0.10% = 10.0 bps Taiwan ETF transaction tax
TW_SELL_TOTAL_COST_RATE = TW_SELL_FEE_RATE + TW_ETF_SELL_TAX_RATE  # 18.55 bps

CONTESTANT_META = {
    "p1_weekly_ls": {
        "id": "p1_weekly_ls",
        "rank_label": "選手 1",
        "name_zh": "加密強弱配對合約（每日 1/7 平滑）",
        "short_name_zh": "加密強弱配對（每日）",
        "is_reference": False,
        "description_zh": "依上層引擎一每日真實 USD 報酬率，結合每日真實 USD/TWD 匯率等比例滾動。",
        "color": "#38bdf8",
    },
    "p2_spot_carry": {
        "id": "p2_spot_carry",
        "rank_label": "選手 2",
        "name_zh": "加密現貨 50 日均線＋閒錢套利",
        "short_name_zh": "加密現貨 MA50＋套利",
        "is_reference": False,
        "description_zh": "依上層引擎二每日真實 USD 報酬率，結合每日真實 USD/TWD 匯率等比例滾動。",
        "color": "#34d399",
    },
    "p3_0050": {
        "id": "p3_0050",
        "rank_label": "選手 3",
        "name_zh": "純 0050 定期定額",
        "short_name_zh": "純 0050",
        "is_reference": False,
        "description_zh": "每月 1 號（遇台股假日順延至首交易日）依 Yahoo Finance 0050.TW 真實市價零股買進 NT$10,000（計入 8.55 bps 買進手續費）。",
        "color": "#fbbf24",
    },
    "p4_7030": {
        "id": "p4_7030",
        "rank_label": "選手 4",
        "name_zh": "70% 0050 ＋ 30% 00631L 定期定額",
        "short_name_zh": "70% 0050 + 30% 00631L",
        "is_reference": False,
        "description_zh": "每月固定 NT$7,000 買 0050、NT$3,000 買 00631L（無 200 日線濾網），每年 1 月首交易日自動再平衡回 70/30（計入手續費與 0.1% 賣出交易稅）。",
        "color": "#f472b6",
    },
    "ref_dual_5050": {
        "id": "ref_dual_5050",
        "rank_label": "參考線",
        "name_zh": "加密雙引擎合體（50/50）",
        "short_name_zh": "雙引擎合體 (50/50)",
        "is_reference": True,
        "description_zh": "每月各投 NT$5,000 進選手 1 與選手 2，方便直接與純 0050 及 7:3 組合對照。",
        "color": "#a78bfa",
    },
}


def _parse_date(d_str: str) -> datetime:
    return datetime.strptime(d_str, "%Y-%m-%d").replace(tzinfo=timezone.utc)


def compute_xirr(
    cashflows: list[tuple[str, float]],
    valuation_date: str,
    terminal_value: float,
    min_days: int = 7,
) -> float | None:
    """
    Compute annualized XIRR (decimal, e.g. 0.125 = +12.5%) for irregular cashflows.
    `cashflows` contains negative contributions [(date_str, -10000.0), ...].
    Returns None if span < min_days or terminal_value <= 0.
    """
    if not cashflows or terminal_value <= 0:
        return None
    d0 = _parse_date(cashflows[0][0])
    d_end = _parse_date(valuation_date)
    span_days = (d_end - d0).days
    if span_days < min_days:
        return None

    flows: list[tuple[float, float]] = []
    for ds, amt in cashflows:
        t_yr = (_parse_date(ds) - d0).days / 365.0
        flows.append((t_yr, float(amt)))
    flows.append((span_days / 365.0, float(terminal_value)))

    def npv(rate: float) -> float:
        if rate <= -0.999999:
            return float("inf")
        base = 1.0 + rate
        return sum(amt / (base ** t) for t, amt in flows)

    # Bracket search + bisection for rock-solid convergence (never diverges like raw Newton)
    lo, hi = -0.99, 10.0
    f_lo = npv(lo)
    f_hi = npv(hi)
    while f_lo * f_hi > 0 and hi < 1000.0:
        hi *= 2.0
        f_hi = npv(hi)
    if f_lo * f_hi > 0:
        return None

    for _ in range(100):
        mid = 0.5 * (lo + hi)
        f_mid = npv(mid)
        if abs(f_mid) < 1e-9 or (hi - lo) < 1e-10:
            return mid
        if f_lo * f_mid <= 0:
            hi = mid
            f_hi = f_mid
        else:
            lo = mid
            f_lo = f_mid
    return 0.5 * (lo + hi)


def _new_contestant_record(cid: str) -> dict[str, Any]:
    meta = CONTESTANT_META[cid]
    rec: dict[str, Any] = {
        "id": cid,
        "rank_label": meta["rank_label"],
        "name_zh": meta["name_zh"],
        "short_name_zh": meta["short_name_zh"],
        "is_reference": meta["is_reference"],
        "color": meta["color"],
        "cumulative_invested_twd": 0.0,
        "market_value_twd": 0.0,
        "net_pnl_twd": 0.0,
        "return_on_cost_pct": 0.0,
        "xirr_pct": None,
        "twr_nav": 1.0,
        "peak_twr_nav": 1.0,
        "max_drawdown_pct": 0.0,
        "cum_fees_and_tax_twd": 0.0,
        "cum_dividends_twd": 0.0,
        "cashflows": [],
        "contributions": [],
        "rebalance_events": [],
        "last_valuation_value_twd": 0.0,
    }
    if cid in ("p1_weekly_ls", "p2_spot_carry"):
        rec["units"] = 0.0
    elif cid == "ref_dual_5050":
        rec["units_e1"] = 0.0
        rec["units_e2"] = 0.0
    elif cid == "p3_0050":
        rec["shares_0050"] = 0.0
        rec["last_div_date_0050"] = None
    elif cid == "p4_7030":
        rec["shares_0050"] = 0.0
        rec["shares_00631L"] = 0.0
        rec["last_div_date_0050"] = None
        rec["last_div_date_00631L"] = None
        rec["rebalanced_years"] = []
    return rec


def create_initial_pk_state(start_date_taipei: str) -> dict[str, Any]:
    """Create initial TWD Monthly NT$10,000 DCA PK board state."""
    return {
        "currency": "TWD",
        "monthly_amount_twd": MONTHLY_DCA_TWD,
        "started_date_taipei": start_date_taipei,
        "contributed_months": [],
        "last_update_date_taipei": None,
        "last_update_utc": None,
        "latest_quotes": {},
        "contestants": {cid: _new_contestant_record(cid) for cid in CONTESTANT_META},
        "daily_series": [],
    }


def _rebalance_7030_exact(
    shares_0050: float,
    shares_631l: float,
    px_0050: float,
    px_631l: float,
    target_w_0050: float = 0.70,
) -> tuple[float, float, float, dict[str, Any] | None]:
    """
    Exact closed-form annual rebalance back to 70% 0050 / 30% 00631L,
    deducting real TW broker buy/sell fee (8.55 bps) and ETF sell tax (10 bps).
    Returns (new_shares_0050, new_shares_631l, total_cost_twd, event_dict_or_none).
    """
    v1 = shares_0050 * px_0050
    v2 = shares_631l * px_631l
    v_tot = v1 + v2
    if v_tot <= 1.0:
        return shares_0050, shares_631l, 0.0, None

    cur_w1 = v1 / v_tot
    if abs(cur_w1 - target_w_0050) < 1e-4:
        return shares_0050, shares_631l, 0.0, None

    r_net = (1.0 - TW_SELL_TOTAL_COST_RATE) / (1.0 + TW_BUY_FEE_RATE)
    target_w_631l = 1.0 - target_w_0050

    if cur_w1 > target_w_0050:
        # Sell 0050, buy 00631L
        sell_gross = (target_w_631l * v1 - target_w_0050 * v2) / (target_w_631l + target_w_0050 * r_net)
        sell_fee = sell_gross * TW_SELL_FEE_RATE
        sell_tax = sell_gross * TW_ETF_SELL_TAX_RATE
        net_cash = sell_gross - sell_fee - sell_tax
        buy_net = net_cash / (1.0 + TW_BUY_FEE_RATE)
        buy_fee = net_cash - buy_net
        new_s1 = shares_0050 - (sell_gross / px_0050)
        new_s2 = shares_631l + (buy_net / px_631l)
        cost = sell_fee + sell_tax + buy_fee
        ev = {
            "sell_symbol": "0050.TW",
            "buy_symbol": "00631L.TW",
            "sell_gross_twd": round(sell_gross, 4),
            "buy_net_twd": round(buy_net, 4),
            "fee_and_tax_twd": round(cost, 4),
            "pre_weight_0050_pct": round(cur_w1 * 100.0, 2),
            "post_weight_0050_pct": round((new_s1 * px_0050) / (new_s1 * px_0050 + new_s2 * px_631l) * 100.0, 2),
        }
        return new_s1, new_s2, cost, ev
    else:
        # Sell 00631L, buy 0050
        sell_gross = (target_w_0050 * v2 - target_w_631l * v1) / (target_w_0050 + target_w_631l * r_net)
        sell_fee = sell_gross * TW_SELL_FEE_RATE
        sell_tax = sell_gross * TW_ETF_SELL_TAX_RATE
        net_cash = sell_gross - sell_fee - sell_tax
        buy_net = net_cash / (1.0 + TW_BUY_FEE_RATE)
        buy_fee = net_cash - buy_net
        new_s2 = shares_631l - (sell_gross / px_631l)
        new_s1 = shares_0050 + (buy_net / px_0050)
        cost = sell_fee + sell_tax + buy_fee
        ev = {
            "sell_symbol": "00631L.TW",
            "buy_symbol": "0050.TW",
            "sell_gross_twd": round(sell_gross, 4),
            "buy_net_twd": round(buy_net, 4),
            "fee_and_tax_twd": round(cost, 4),
            "pre_weight_0050_pct": round(cur_w1 * 100.0, 2),
            "post_weight_0050_pct": round((new_s1 * px_0050) / (new_s1 * px_0050 + new_s2 * px_631l) * 100.0, 2),
        }
        return new_s1, new_s2, cost, ev


def _compute_contestant_mv(
    cid: str,
    rec: dict[str, Any],
    e1_nav: float,
    e2_nav: float,
    fx_usdtwd: float,
    px_0050: float,
    px_631l: float,
) -> float:
    if cid == "p1_weekly_ls":
        return float(rec["units"]) * e1_nav * fx_usdtwd
    if cid == "p2_spot_carry":
        return float(rec["units"]) * e2_nav * fx_usdtwd
    if cid == "ref_dual_5050":
        return (float(rec["units_e1"]) * e1_nav + float(rec["units_e2"]) * e2_nav) * fx_usdtwd
    if cid == "p3_0050":
        return float(rec["shares_0050"]) * px_0050
    if cid == "p4_7030":
        return float(rec["shares_0050"]) * px_0050 + float(rec["shares_00631L"]) * px_631l
    raise ValueError(f"Unknown contestant id: {cid}")


def _process_dividends(
    rec: dict[str, Any],
    hist_rows: list[dict[str, Any]],
    shares_key: str,
    last_div_key: str,
    start_date: str,
) -> None:
    """Reinvest any real ex-dividend cash payouts occurring strictly after launch date."""
    shares = float(rec.get(shares_key, 0.0))
    if shares <= 0:
        return
    last_d = rec.get(last_div_key) or start_date
    for r in hist_rows:
        d = str(r["date"])
        div = float(r.get("dividend", 0.0))
        px = float(r.get("close", 0.0))
        if d > last_d and div > 0 and px > 0:
            payout = shares * div
            net_buy = payout / (1.0 + TW_BUY_FEE_RATE)
            fee = payout - net_buy
            shares += net_buy / px
            rec["cum_dividends_twd"] = float(rec.get("cum_dividends_twd", 0.0)) + payout
            rec["cum_fees_and_tax_twd"] = float(rec.get("cum_fees_and_tax_twd", 0.0)) + fee
            last_d = d
    rec[shares_key] = shares
    rec[last_div_key] = last_d


def verify_pk_accounting(state: dict[str, Any], tol: float = 1e-6) -> None:
    """Verify strict accounting invariants across every PK contestant."""
    for cid, rec in state["contestants"].items():
        expected_invested = sum(-float(amt) for _, amt in rec["cashflows"])
        if abs(float(rec["cumulative_invested_twd"]) - expected_invested) >= tol:
            raise AssertionError(
                f"PK {cid} invested mismatch: {rec['cumulative_invested_twd']} vs {expected_invested}"
            )
        expected_pnl = float(rec["market_value_twd"]) - float(rec["cumulative_invested_twd"])
        if abs(float(rec["net_pnl_twd"]) - expected_pnl) >= tol:
            raise AssertionError(
                f"PK {cid} net_pnl mismatch: {rec['net_pnl_twd']} vs {expected_pnl}"
            )


def step_pk_board(
    state: dict[str, Any],
    engine1_nav: float,
    engine2_nav: float,
    pk_quotes: dict[str, Any],
    now_utc: datetime | None = None,
) -> dict[str, Any]:
    """
    Update TWD Monthly NT$10,000 PK board:
      - Uses latest valid Yahoo Finance quotes for 0050.TW, 00631L.TW, and USD/TWD.
      - Strictly separates new monthly NT$10,000 capital contributions from investment returns
        via Time-Weighted Return (TWR NAV) for MDD and exact cashflow XIRR.
      - Triggers monthly NT$10,000 contribution on Day 1 (launch month) and thereafter on the
        first Taiwan trading day of each new calendar month (when 0050.TW has a valid bar in that month).
      - Triggers automatic 70/30 rebalance for Contestant 4 on the first trading day of every January
        after launch year.
    """
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    now_taipei = now.astimezone(timezone(timedelta(hours=8)))
    today_taipei = now_taipei.strftime("%Y-%m-%d")
    start_date = str(state["started_date_taipei"])

    h_0050 = pk_quotes["0050.TW"]
    h_631l = pk_quotes["00631L.TW"]
    h_fx = pk_quotes["TWD=X"]

    latest_0050 = h_0050[-1]
    latest_631l = h_631l[-1]
    latest_fx = h_fx[-1]

    px_0050 = float(latest_0050["close"])
    px_631l = float(latest_631l["close"])
    fx_usdtwd = float(latest_fx["close"])
    tw_trade_date = str(latest_0050["date"])
    tw_trade_month = tw_trade_date[:7]
    cur_taipei_month = today_taipei[:7]

    # 1. Reinvest any new ETF dividends first
    _process_dividends(state["contestants"]["p3_0050"], h_0050, "shares_0050", "last_div_date_0050", start_date)
    _process_dividends(state["contestants"]["p4_7030"], h_0050, "shares_0050", "last_div_date_0050", start_date)
    _process_dividends(state["contestants"]["p4_7030"], h_631l, "shares_00631L", "last_div_date_00631L", start_date)

    # 2. Compute pre-contribution market values and update TWR NAV (strictly BEFORE any new deposit!)
    for cid, rec in state["contestants"].items():
        prev_val = float(rec.get("last_valuation_value_twd") or 0.0)
        pre_mv = _compute_contestant_mv(cid, rec, engine1_nav, engine2_nav, fx_usdtwd, px_0050, px_631l)
        if prev_val > 0 and pre_mv > 0:
            step_ret = (pre_mv / prev_val) - 1.0
            rec["twr_nav"] = float(rec["twr_nav"]) * (1.0 + step_ret)
            if rec["twr_nav"] > float(rec["peak_twr_nav"]):
                rec["peak_twr_nav"] = rec["twr_nav"]
            dd = ((float(rec["peak_twr_nav"]) - float(rec["twr_nav"])) / float(rec["peak_twr_nav"])) * 100.0
            if dd > float(rec["max_drawdown_pct"]):
                rec["max_drawdown_pct"] = dd

    # 3. Determine whether a new monthly NT$10,000 contribution is due
    #    - Month 1 (launch): immediate on launch day using latest valid quotes
    #    - Subsequent months: on the first Taiwan trading day of that month (tw_trade_month == cur_taipei_month
    #      and not yet contributed)
    contributed_months: list[str] = state["contributed_months"]
    is_initial_month = len(contributed_months) == 0
    target_month = cur_taipei_month if is_initial_month else tw_trade_month
    should_contribute = is_initial_month or (
        tw_trade_month == cur_taipei_month and tw_trade_month not in contributed_months
    )
    did_contribute = False

    if should_contribute:
        contrib_date = today_taipei if is_initial_month else tw_trade_date
        amt = float(state.get("monthly_amount_twd", MONTHLY_DCA_TWD))
        usd_in = amt / fx_usdtwd

        # Contestant 1: Engine 1 Weekly L/S
        r1 = state["contestants"]["p1_weekly_ls"]
        add_u1 = usd_in / max(1e-12, engine1_nav)
        r1["units"] = float(r1["units"]) + add_u1
        r1["cumulative_invested_twd"] = float(r1["cumulative_invested_twd"]) + amt
        r1["cashflows"].append([contrib_date, -amt])
        r1["contributions"].append(
            {
                "month": target_month,
                "date": contrib_date,
                "amount_twd": amt,
                "fx_usdtwd": round(fx_usdtwd, 4),
                "usd_amount": round(usd_in, 4),
                "engine_nav": round(engine1_nav, 6),
                "units_added": round(add_u1, 6),
            }
        )

        # Contestant 2: Engine 2 Spot MA50 + Idle Carry
        r2 = state["contestants"]["p2_spot_carry"]
        add_u2 = usd_in / max(1e-12, engine2_nav)
        r2["units"] = float(r2["units"]) + add_u2
        r2["cumulative_invested_twd"] = float(r2["cumulative_invested_twd"]) + amt
        r2["cashflows"].append([contrib_date, -amt])
        r2["contributions"].append(
            {
                "month": target_month,
                "date": contrib_date,
                "amount_twd": amt,
                "fx_usdtwd": round(fx_usdtwd, 4),
                "usd_amount": round(usd_in, 4),
                "engine_nav": round(engine2_nav, 6),
                "units_added": round(add_u2, 6),
            }
        )

        # Reference Line: Dual-Engine 50/50 (NT$5,000 E1 + NT$5,000 E2)
        r_ref = state["contestants"]["ref_dual_5050"]
        half_usd = (amt * 0.5) / fx_usdtwd
        add_re1 = half_usd / max(1e-12, engine1_nav)
        add_re2 = half_usd / max(1e-12, engine2_nav)
        r_ref["units_e1"] = float(r_ref["units_e1"]) + add_re1
        r_ref["units_e2"] = float(r_ref["units_e2"]) + add_re2
        r_ref["cumulative_invested_twd"] = float(r_ref["cumulative_invested_twd"]) + amt
        r_ref["cashflows"].append([contrib_date, -amt])
        r_ref["contributions"].append(
            {
                "month": target_month,
                "date": contrib_date,
                "amount_twd": amt,
                "fx_usdtwd": round(fx_usdtwd, 4),
                "e1_twd": amt * 0.5,
                "e2_twd": amt * 0.5,
            }
        )

        # Contestant 3: Pure 0050.TW (odd-lot, 8.55 bps buy fee)
        r3 = state["contestants"]["p3_0050"]
        net_buy_3 = amt / (1.0 + TW_BUY_FEE_RATE)
        fee_3 = amt - net_buy_3
        sh_3 = net_buy_3 / px_0050
        r3["shares_0050"] = float(r3["shares_0050"]) + sh_3
        r3["cumulative_invested_twd"] = float(r3["cumulative_invested_twd"]) + amt
        r3["cum_fees_and_tax_twd"] = float(r3["cum_fees_and_tax_twd"]) + fee_3
        r3["cashflows"].append([contrib_date, -amt])
        r3["contributions"].append(
            {
                "month": target_month,
                "date": contrib_date,
                "amount_twd": amt,
                "price_0050": round(px_0050, 4),
                "shares_added": round(sh_3, 6),
                "fee_twd": round(fee_3, 4),
            }
        )

        # Contestant 4: 70% 0050.TW + 30% 00631L.TW (no MA200 filter, 8.55 bps buy fee)
        r4 = state["contestants"]["p4_7030"]
        amt_50 = amt * 0.70
        amt_631 = amt * 0.30
        net_50 = amt_50 / (1.0 + TW_BUY_FEE_RATE)
        fee_50 = amt_50 - net_50
        sh_50 = net_50 / px_0050
        net_631 = amt_631 / (1.0 + TW_BUY_FEE_RATE)
        fee_631 = amt_631 - net_631
        sh_631 = net_631 / px_631l
        r4["shares_0050"] = float(r4["shares_0050"]) + sh_50
        r4["shares_00631L"] = float(r4["shares_00631L"]) + sh_631
        r4["cumulative_invested_twd"] = float(r4["cumulative_invested_twd"]) + amt
        r4["cum_fees_and_tax_twd"] = float(r4["cum_fees_and_tax_twd"]) + fee_50 + fee_631
        r4["cashflows"].append([contrib_date, -amt])
        r4["contributions"].append(
            {
                "month": target_month,
                "date": contrib_date,
                "amount_twd": amt,
                "price_0050": round(px_0050, 4),
                "shares_0050_added": round(sh_50, 6),
                "price_00631L": round(px_631l, 4),
                "shares_00631L_added": round(sh_631, 6),
                "fee_twd": round(fee_50 + fee_631, 4),
            }
        )

        contributed_months.append(target_month)
        did_contribute = True

        # Annual January first-trading-day auto-rebalance back to 70/30 for Contestant 4
        contrib_year = int(target_month[:4])
        contrib_mon = int(target_month[5:7])
        launch_year = int(start_date[:4])
        if contrib_mon == 1 and contrib_year > launch_year and contrib_year not in r4["rebalanced_years"]:
            new_s50, new_s631, reb_cost, reb_ev = _rebalance_7030_exact(
                float(r4["shares_0050"]), float(r4["shares_00631L"]), px_0050, px_631l, target_w_0050=0.70
            )
            r4["shares_0050"] = new_s50
            r4["shares_00631L"] = new_s631
            r4["cum_fees_and_tax_twd"] = float(r4["cum_fees_and_tax_twd"]) + reb_cost
            r4["rebalanced_years"].append(contrib_year)
            if reb_ev is not None:
                r4["rebalance_events"].append({"date": contrib_date, "year": contrib_year, **reb_ev})

    # 4. Final post-contribution valuation, PnL, XIRR, and daily history point
    snap_row: dict[str, Any] = {
        "date": today_taipei,
        "ts_utc": now_iso,
        "fx_usdtwd": round(fx_usdtwd, 4),
        "price_0050": round(px_0050, 4),
        "price_00631L": round(px_631l, 4),
        "invested_twd": 0.0,
        "values": {},
        "returns_pct": {},
    }

    for cid, rec in state["contestants"].items():
        mv = _compute_contestant_mv(cid, rec, engine1_nav, engine2_nav, fx_usdtwd, px_0050, px_631l)
        inv = float(rec["cumulative_invested_twd"])
        pnl = mv - inv
        roc_pct = (pnl / inv * 100.0) if inv > 0 else 0.0
        xirr_dec = compute_xirr([(c[0], float(c[1])) for c in rec["cashflows"]], today_taipei, mv, min_days=7)

        rec["market_value_twd"] = mv
        rec["net_pnl_twd"] = pnl
        rec["return_on_cost_pct"] = roc_pct
        rec["xirr_pct"] = (xirr_dec * 100.0) if xirr_dec is not None else None
        # Anchor next step's TWR baseline to post-deposit market value so new deposits NEVER count as profit
        rec["last_valuation_value_twd"] = mv

        snap_row["invested_twd"] = round(inv, 2)
        snap_row["values"][cid] = round(mv, 2)
        snap_row["returns_pct"][cid] = round(roc_pct, 4)

    if state["daily_series"] and state["daily_series"][-1]["date"] == today_taipei:
        state["daily_series"][-1] = snap_row
    else:
        state["daily_series"].append(snap_row)

    state["latest_quotes"] = {
        "0050.TW": latest_0050,
        "00631L.TW": latest_631l,
        "TWD=X": latest_fx,
        "engine1_nav": round(engine1_nav, 6),
        "engine2_nav": round(engine2_nav, 6),
    }
    state["last_update_date_taipei"] = today_taipei
    state["last_update_utc"] = now_iso

    verify_pk_accounting(state)
    return {
        "did_contribute": did_contribute,
        "months_count": len(contributed_months),
        "fx_usdtwd": fx_usdtwd,
        "price_0050": px_0050,
        "price_00631L": px_631l,
    }
