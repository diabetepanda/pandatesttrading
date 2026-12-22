"""Phase 37 R1：抗通膨閘門＋低相關三檔輪動。

訊號只用當日收盤（含息調整價）；成交在下一個交易日開盤。
開盤成交價換算：adj_open = Open * AdjClose / Close，使開盤與含息收盤落在同一價格基準。
同一天的 Open/Close 比值不受調整因子影響，因此盤中報酬等於真實開盤到收盤的比值。
除息日的調整因子在開盤前已由已公告股息決定，不用未來價格。
"""

from __future__ import annotations

import itertools
import math
from dataclasses import dataclass
from datetime import date, datetime
from typing import Any

import numpy as np
import pandas as pd

MOM_WINDOWS = (21, 63, 126, 252)
CORR_LOOKBACK = 252
WARMUP = 252
N_BATCHES = 21
MA_FILTER = 126
VOL_CAP = 0.12
IDENTITY_LIMIT = 1e-6

MAIN_POOL = ["SPY", "QQQ", "IWM", "VNQ", "IEF", "TLT", "EFA", "EEM", "DBC", "GLD"]
SENS_POOL = ["SPY", "QQQ", "IWM", "VNQ", "IEF", "TLT", "IEFA", "IEMG", "PDBC", "GLD"]
GATE = "TIP"
CASH_ETF = "BIL"
DEFENSIVE = ("IEF", "BIL")

VARIANTS: dict[str, dict[str, Any]] = {
    "G1": {
        "label": "月底換倉・等權 1/3",
        "schedule": "month_end",
        "weighting": "equal",
        "vol_lookback": None,
        "ma_filter": False,
        "vol_cap": False,
    },
    "G2": {
        "label": "21 批每日滾動・等權 1/3",
        "schedule": "batches21",
        "weighting": "equal",
        "vol_lookback": None,
        "ma_filter": False,
        "vol_cap": False,
    },
    "G3": {
        "label": "21 批每日滾動・20 日逆波動",
        "schedule": "batches21",
        "weighting": "invvol",
        "vol_lookback": 20,
        "ma_filter": False,
        "vol_cap": False,
    },
    "G4": {
        "label": "21 批每日滾動・60 日逆波動",
        "schedule": "batches21",
        "weighting": "invvol",
        "vol_lookback": 60,
        "ma_filter": False,
        "vol_cap": False,
    },
    "G5": {
        "label": "21 批每日滾動・20 日逆波動＋126MA",
        "schedule": "batches21",
        "weighting": "invvol",
        "vol_lookback": 20,
        "ma_filter": True,
        "vol_cap": False,
    },
    "G6": {
        "label": "21 批每日滾動・20 日逆波動＋12% 波動上限",
        "schedule": "batches21",
        "weighting": "invvol",
        "vol_lookback": 20,
        "ma_filter": False,
        "vol_cap": True,
    },
}


@dataclass
class Panel:
    dates: list[date]
    symbols: list[str]
    pool: list[str]
    open_raw: np.ndarray
    close_raw: np.ndarray
    adj_close: np.ndarray
    adj_open: np.ndarray
    source: str


def _as_date(value: Any) -> date:
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    ts = pd.Timestamp(value)
    return ts.date()


def download_panel(symbols: list[str], pool: list[str], start: str, end: str) -> Panel:
    import yfinance as yf

    raw = yf.download(
        symbols,
        start=start,
        end=end,
        auto_adjust=False,
        progress=False,
        threads=True,
        group_by="ticker",
    )
    if raw is None or raw.empty:
        raise RuntimeError("yfinance 沒有回傳資料")

    frames: dict[str, pd.DataFrame] = {}
    for sym in symbols:
        sub = raw[sym][["Open", "Close", "Adj Close"]].copy()
        sub.index = pd.Index([_as_date(x) for x in sub.index])
        frames[sym] = sub

    # 以 SPY 交易日為主曆；任一標的缺值即該日不可用。不做前值填補。
    calendar = frames["SPY"].dropna(subset=["Open", "Close", "Adj Close"]).index
    aligned_index: list[date] = []
    dropped: list[str] = []
    for dt in calendar:
        ok = True
        for sym in symbols:
            if dt not in frames[sym].index:
                ok = False
                break
            row = frames[sym].loc[dt]
            vals = [row["Open"], row["Close"], row["Adj Close"]]
            if any(pd.isna(v) or float(v) <= 0.0 for v in vals):
                ok = False
                break
        if ok:
            aligned_index.append(dt)
        else:
            dropped.append(str(dt))

    if dropped:
        raise RuntimeError(f"對齊後仍有缺值日期，拒絕填補：{dropped[:12]} … 共 {len(dropped)} 日")

    n = len(aligned_index)
    m = len(symbols)
    open_raw = np.empty((n, m), dtype=np.float64)
    close_raw = np.empty((n, m), dtype=np.float64)
    adj_close = np.empty((n, m), dtype=np.float64)
    for j, sym in enumerate(symbols):
        sub = frames[sym].loc[aligned_index]
        open_raw[:, j] = sub["Open"].to_numpy(dtype=np.float64)
        close_raw[:, j] = sub["Close"].to_numpy(dtype=np.float64)
        adj_close[:, j] = sub["Adj Close"].to_numpy(dtype=np.float64)

    if not np.isfinite(open_raw).all() or not np.isfinite(close_raw).all() or not np.isfinite(adj_close).all():
        raise RuntimeError("價格含非有限值")
    if (open_raw <= 0).any() or (close_raw <= 0).any() or (adj_close <= 0).any():
        raise RuntimeError("價格含非正值")

    factor = adj_close / close_raw
    if not np.isfinite(factor).all() or (factor <= 0).any():
        raise RuntimeError("調整因子無效")
    adj_open = open_raw * factor

    return Panel(
        dates=aligned_index,
        symbols=list(symbols),
        pool=list(pool),
        open_raw=open_raw,
        close_raw=close_raw,
        adj_close=adj_close,
        adj_open=adj_open,
        source="yfinance auto_adjust=False",
    )


def panel_to_frame(panel: Panel) -> pd.DataFrame:
    rows = {"date": [d.isoformat() for d in panel.dates]}
    for j, sym in enumerate(panel.symbols):
        rows[f"{sym}_open"] = panel.open_raw[:, j]
        rows[f"{sym}_close"] = panel.close_raw[:, j]
        rows[f"{sym}_adj_close"] = panel.adj_close[:, j]
        rows[f"{sym}_adj_open"] = panel.adj_open[:, j]
    return pd.DataFrame(rows)


def compute_features(panel: Panel) -> dict[str, Any]:
    px = panel.adj_close
    n, m = px.shape
    rets = np.full((n, m), np.nan, dtype=np.float64)
    rets[1:] = px[1:] / px[:-1] - 1.0

    mom = np.full((n, m), np.nan, dtype=np.float64)
    for i in range(WARMUP, n):
        parts = []
        for w in MOM_WINDOWS:
            parts.append(px[i] / px[i - w] - 1.0)
        mom[i] = np.mean(np.vstack(parts), axis=0)

    sma126 = np.full((n, m), np.nan, dtype=np.float64)
    for i in range(MA_FILTER - 1, n):
        sma126[i] = px[i - MA_FILTER + 1 : i + 1].mean(axis=0)

    vol20 = np.full((n, m), np.nan, dtype=np.float64)
    vol60 = np.full((n, m), np.nan, dtype=np.float64)
    for i in range(20, n):
        vol20[i] = rets[i - 19 : i + 1].std(axis=0, ddof=1)
    for i in range(60, n):
        vol60[i] = rets[i - 59 : i + 1].std(axis=0, ddof=1)

    return {
        "rets": rets,
        "mom": mom,
        "sma126": sma126,
        "vol20": vol20,
        "vol60": vol60,
    }


def _sym_index(panel: Panel) -> dict[str, int]:
    return {s: i for i, s in enumerate(panel.symbols)}


def _pairwise_avg_corr(rets: np.ndarray, i: int, idxs: tuple[int, int, int]) -> float:
    window = rets[i - CORR_LOOKBACK + 1 : i + 1][:, list(idxs)]
    if window.shape[0] != CORR_LOOKBACK or not np.isfinite(window).all():
        raise RuntimeError(f"相關窗資料不完整：index {i}")
    corr = np.corrcoef(window, rowvar=False)
    pairs = [(0, 1), (0, 2), (1, 2)]
    vals = []
    for a, b in pairs:
        c = float(corr[a, b])
        if not math.isfinite(c):
            c = 1.0
        vals.append(c)
    return float(sum(vals) / 3.0)


def select_slots(panel: Panel, feat: dict[str, Any], i: int) -> dict[str, Any]:
    """收盤 i 的選股。只讀取 index <= i 的特徵。"""
    if i < WARMUP:
        raise RuntimeError("預熱不足")
    idx = _sym_index(panel)
    mom = feat["mom"][i]
    if not np.isfinite(mom).all():
        raise RuntimeError(f"動能含缺值：{panel.dates[i]}")

    tip_mom = float(mom[idx[GATE]])
    bil_mom = float(mom[idx[CASH_ETF]])
    ief_mom = float(mom[idx["IEF"]])

    if tip_mom <= 0.0:
        # 動能相同時取 BIL（防禦平手規則，預先鎖定）
        winner = "IEF" if ief_mom > bil_mom else "BIL"
        return {
            "gate_on": False,
            "tip_mom": tip_mom,
            "bil_mom": bil_mom,
            "ief_mom": ief_mom,
            "eligible": [],
            "candidates": [],
            "slots": [winner],
            "defensive": winner,
            "triplet_corr": None,
            "reason": "gate_off",
        }

    eligible = []
    for sym in panel.pool:
        score = float(mom[idx[sym]])
        if score > bil_mom:
            eligible.append((sym, score))
    eligible.sort(key=lambda x: (-x[1], x[0]))
    candidates = eligible[:5] if len(eligible) > 5 else list(eligible)
    cand_syms = [s for s, _ in candidates]

    if len(cand_syms) >= 3:
        best = None
        best_corr = None
        best_mom_sum = None
        for combo in itertools.combinations(cand_syms, 3):
            corr = _pairwise_avg_corr(feat["rets"], i, (idx[combo[0]], idx[combo[1]], idx[combo[2]]))
            mom_sum = float(mom[idx[combo[0]]] + mom[idx[combo[1]]] + mom[idx[combo[2]]])
            key_better = False
            if best is None:
                key_better = True
            elif corr < best_corr - 1e-15:
                key_better = True
            elif abs(corr - best_corr) <= 1e-15 and mom_sum > best_mom_sum + 1e-15:
                key_better = True
            elif (
                abs(corr - best_corr) <= 1e-15
                and abs(mom_sum - best_mom_sum) <= 1e-15
                and combo < best
            ):
                key_better = True
            if key_better:
                best = combo
                best_corr = corr
                best_mom_sum = mom_sum
        slots = list(best)
        reason = "triplet"
        triplet_corr = best_corr
    else:
        slots = list(cand_syms) + [CASH_ETF] * (3 - len(cand_syms))
        reason = "partial_bil"
        triplet_corr = None

    return {
        "gate_on": True,
        "tip_mom": tip_mom,
        "bil_mom": bil_mom,
        "ief_mom": ief_mom,
        "eligible": [s for s, _ in eligible],
        "candidates": cand_syms,
        "slots": slots,
        "defensive": None,
        "triplet_corr": triplet_corr,
        "reason": reason,
    }


def _invvol_slot_weights(panel: Panel, feat: dict[str, Any], i: int, slots: list[str], lookback: int) -> list[float]:
    idx = _sym_index(panel)
    vol = feat["vol20"][i] if lookback == 20 else feat["vol60"][i]
    inv = []
    for sym in slots:
        v = float(vol[idx[sym]])
        if not math.isfinite(v) or v <= 0.0:
            v = 1e-8
        inv.append(1.0 / v)
    total = float(sum(inv))
    return [x / total for x in inv]


def weights_from_selection(
    panel: Panel,
    feat: dict[str, Any],
    i: int,
    selection: dict[str, Any],
    variant: dict[str, Any],
) -> dict[str, float]:
    slots: list[str] = list(selection["slots"])
    if len(slots) == 1:
        slot_w = [1.0]
    elif variant["weighting"] == "equal":
        slot_w = [1.0 / len(slots)] * len(slots)
    elif variant["weighting"] == "invvol":
        slot_w = _invvol_slot_weights(panel, feat, i, slots, int(variant["vol_lookback"]))
    else:
        raise RuntimeError(f"未知加權：{variant['weighting']}")

    if variant["ma_filter"]:
        idx = _sym_index(panel)
        px = panel.adj_close[i]
        ma = feat["sma126"][i]
        new_slots = []
        for sym in slots:
            if sym != CASH_ETF and float(px[idx[sym]]) < float(ma[idx[sym]]):
                new_slots.append(CASH_ETF)
            else:
                new_slots.append(sym)
        slots = new_slots

    weights: dict[str, float] = {}
    for sym, w in zip(slots, slot_w):
        weights[sym] = weights.get(sym, 0.0) + float(w)

    if variant["vol_cap"]:
        weights = apply_vol_cap(panel, feat, i, weights)

    total = float(sum(weights.values()))
    if abs(total - 1.0) > 1e-12:
        raise RuntimeError(f"權重和不是 1：{total} @ {panel.dates[i]}")
    return weights


def apply_vol_cap(panel: Panel, feat: dict[str, Any], i: int, weights: dict[str, float]) -> dict[str, float]:
    idx = _sym_index(panel)
    window = feat["rets"][i - 19 : i + 1]
    if window.shape[0] != 20 or not np.isfinite(window).all():
        raise RuntimeError(f"20 日報酬窗不完整：{panel.dates[i]}")
    port = np.zeros(20, dtype=np.float64)
    for sym, w in weights.items():
        port += window[:, idx[sym]] * float(w)
    vol = float(port.std(ddof=1) * math.sqrt(252.0))
    if not math.isfinite(vol) or vol <= VOL_CAP or vol <= 0.0:
        return dict(weights)
    scale = VOL_CAP / vol
    out: dict[str, float] = {}
    for sym, w in weights.items():
        if sym == CASH_ETF:
            continue
        out[sym] = float(w) * scale
    bil_w = float(weights.get(CASH_ETF, 0.0)) * scale + (1.0 - scale)
    out[CASH_ETF] = bil_w
    return out


def precompute_targets(panel: Panel, feat: dict[str, Any]) -> dict[str, Any]:
    n = len(panel.dates)
    selections: list[dict[str, Any] | None] = [None] * n
    targets: dict[str, list[dict[str, float] | None]] = {k: [None] * n for k in VARIANTS}
    for i in range(WARMUP, n):
        sel = select_slots(panel, feat, i)
        selections[i] = sel
        for name, variant in VARIANTS.items():
            targets[name][i] = weights_from_selection(panel, feat, i, sel, variant)
    return {"selections": selections, "targets": targets}


def lookahead_audit(panel: Panel, feat: dict[str, Any], targets: dict[str, list]) -> dict[str, Any]:
    """把截止日之後的價格乘上 1.7，重算截止日（含）以前的目標，必須完全相同。"""
    n = len(panel.dates)
    cutoff = n - 40
    if cutoff <= WARMUP + 5:
        cutoff = n // 2
    shocked = Panel(
        dates=panel.dates,
        symbols=panel.symbols,
        pool=panel.pool,
        open_raw=panel.open_raw.copy(),
        close_raw=panel.close_raw.copy(),
        adj_close=panel.adj_close.copy(),
        adj_open=panel.adj_open.copy(),
        source=panel.source,
    )
    shocked.adj_close[cutoff + 1 :] *= 1.7
    shocked.close_raw[cutoff + 1 :] *= 1.7
    shocked.open_raw[cutoff + 1 :] *= 1.7
    shocked.adj_open[cutoff + 1 :] *= 1.7
    feat2 = compute_features(shocked)
    checked = 0
    for i in range(WARMUP, cutoff + 1):
        sel = select_slots(shocked, feat2, i)
        base_sel_slots = None
        # 以重算目標比對
        for name, variant in VARIANTS.items():
            w2 = weights_from_selection(shocked, feat2, i, sel, variant)
            w1 = targets[name][i]
            if set(w1) != set(w2):
                raise RuntimeError(f"前視稽核失敗（標的集合）：{name} {panel.dates[i]}")
            for sym in w1:
                if abs(w1[sym] - w2[sym]) > 1e-12:
                    raise RuntimeError(f"前視稽核失敗（權重）：{name} {panel.dates[i]} {sym}")
            checked += 1
        base_sel_slots = sel["slots"]
        _ = base_sel_slots
    return {
        "cutoff_date": panel.dates[cutoff].isoformat(),
        "signals_checked": cutoff - WARMUP + 1,
        "variant_targets_checked": checked,
        "passed": True,
    }


def is_month_end(dates: list[date], i: int) -> bool:
    if i >= len(dates) - 1:
        return False
    return dates[i].month != dates[i + 1].month


def _rebalance_book(
    cash: float,
    shares: np.ndarray,
    prices: np.ndarray,
    target: dict[str, float],
    sym_index: dict[str, int],
    cost_rate: float,
) -> tuple[float, np.ndarray, float, float, float]:
    """以 prices 成交，把帳本調到 target。回傳 cash, shares, cost, traded_notional, equity_before。"""
    equity = cash + float(np.dot(shares, prices))
    if equity <= 0.0:
        raise RuntimeError("權益非正，無法再平衡")
    cost = 0.0
    new_shares = shares.copy()
    for _ in range(12):
        deploy = equity - cost
        new_shares = np.zeros_like(shares)
        for sym, w in target.items():
            j = sym_index[sym]
            new_shares[j] = float(w) * deploy / float(prices[j])
        traded = float(np.abs(new_shares - shares) @ prices)
        new_cost = cost_rate * traded
        if abs(new_cost - cost) < 1e-18:
            cost = new_cost
            break
        cost = new_cost
    traded = float(np.abs(new_shares - shares) @ prices)
    cost = cost_rate * traded
    # 以收斂後的成本重算一次持股，確保成本與成交一致
    deploy = equity - cost
    new_shares = np.zeros_like(shares)
    for sym, w in target.items():
        j = sym_index[sym]
        new_shares[j] = float(w) * deploy / float(prices[j])
    traded = float(np.abs(new_shares - shares) @ prices)
    cost = cost_rate * traded
    cash_after = equity - cost - float(np.dot(new_shares, prices))
    return cash_after, new_shares, cost, traded, equity


@dataclass
class SimResult:
    variant: str
    cost_rate: float
    dates: list[date]
    equity: np.ndarray
    cash: np.ndarray
    shares: np.ndarray
    weights_eod: np.ndarray
    cost: np.ndarray
    turnover_one_way: np.ndarray
    identity_error: np.ndarray
    traded: np.ndarray
    first_exec_index: int
    eval_start_index: int
    symbols: list[str]


def simulate_variant(
    panel: Panel,
    targets: list[dict[str, float] | None],
    variant_name: str,
    cost_rate: float,
    eval_start_index: int,
) -> SimResult:
    variant = VARIANTS[variant_name]
    n = len(panel.dates)
    m = len(panel.symbols)
    sym_index = _sym_index(panel)
    px_open = panel.adj_open
    px_close = panel.adj_close

    # 找出第一個可執行日：訊號日 >= WARMUP，且下一日存在
    first_signal = WARMUP
    if variant["schedule"] == "month_end":
        while first_signal < n - 1 and not is_month_end(panel.dates, first_signal):
            first_signal += 1
        if first_signal >= n - 1:
            raise RuntimeError("找不到月底訊號")
    first_exec = first_signal + 1

    equity = np.full(n, np.nan)
    cash_arr = np.full(n, np.nan)
    shares_arr = np.full((n, m), np.nan)
    weights_eod = np.full((n, m), np.nan)
    cost_arr = np.zeros(n)
    turn_arr = np.zeros(n)
    ident_arr = np.zeros(n)
    traded_arr = np.zeros(n)

    if variant["schedule"] == "month_end":
        cash = 1.0
        shares = np.zeros(m, dtype=np.float64)
        # 進場前：現金
        for i in range(0, first_exec):
            equity[i] = cash
            cash_arr[i] = cash
            shares_arr[i] = shares
            weights_eod[i] = 0.0
        last_target = targets[first_signal]
        if last_target is None:
            raise RuntimeError("G1 首個目標缺失")

        for t in range(first_exec, n):
            prev_equity = float(equity[t - 1])
            shares_before = shares.copy()
            cash_before = cash
            # 隔夜：昨收持倉以今開計價
            overnight = float(np.dot(shares_before, px_open[t] - px_close[t - 1]))
            equity_open_before = cash_before + float(np.dot(shares_before, px_open[t]))
            # 昨收權益 + 隔夜損益 應等於開盤前權益
            if abs((prev_equity + overnight) - equity_open_before) > 1e-9:
                # 仍記錄，稍後用更嚴的恆等式
                pass

            do_trade = False
            target = None
            if t == first_exec:
                do_trade = True
                target = last_target
            elif is_month_end(panel.dates, t - 1):
                do_trade = True
                target = targets[t - 1]
                if target is None:
                    raise RuntimeError(f"月底目標缺失：{panel.dates[t - 1]}")

            cost = 0.0
            traded = 0.0
            if do_trade:
                cash, shares, cost, traded, _eq_before = _rebalance_book(
                    cash_before, shares_before, px_open[t], target, sym_index, cost_rate
                )
            else:
                cash = cash_before
                shares = shares_before

            equity_open_after = cash + float(np.dot(shares, px_open[t]))
            intraday = float(np.dot(shares, px_close[t] - px_open[t]))
            equity_close = cash + float(np.dot(shares, px_close[t]))
            expected = prev_equity + overnight - cost + intraday
            ident = abs(equity_close - expected)
            # 開盤成交後權益應等於開盤前權益減成本
            ident = max(ident, abs(equity_open_after - (equity_open_before - cost)))
            ident = max(ident, abs(equity_close - (cash + float(np.dot(shares, px_close[t])))))

            equity[t] = equity_close
            cash_arr[t] = cash
            shares_arr[t] = shares
            if equity_close != 0.0:
                weights_eod[t] = shares * px_close[t] / equity_close
            cost_arr[t] = cost
            traded_arr[t] = traded
            turn_arr[t] = (0.5 * traded / equity_open_before) if equity_open_before else 0.0
            ident_arr[t] = ident
    else:
        # 21 個獨立批次。每個交易日只讓一個批次依前一日收盤目標換倉。
        sleeve_cash = np.full(N_BATCHES, 1.0 / N_BATCHES, dtype=np.float64)
        sleeve_shares = np.zeros((N_BATCHES, m), dtype=np.float64)
        deployed = 0
        exec_count = 0

        cash0 = float(sleeve_cash.sum())
        shares0 = sleeve_shares.sum(axis=0)
        for i in range(0, first_exec):
            equity[i] = cash0
            cash_arr[i] = cash0
            shares_arr[i] = shares0
            weights_eod[i] = 0.0

        for t in range(first_exec, n):
            prev_equity = float(equity[t - 1])
            shares_before = sleeve_shares.sum(axis=0)
            cash_before = float(sleeve_cash.sum())
            overnight = float(np.dot(shares_before, px_open[t] - px_close[t - 1]))
            equity_open_before = cash_before + float(np.dot(shares_before, px_open[t]))

            target = targets[t - 1]
            if target is None:
                raise RuntimeError(f"批次目標缺失：{panel.dates[t - 1]}")
            sleeve = exec_count % N_BATCHES
            cash_s, shares_s, cost, traded, _ = _rebalance_book(
                float(sleeve_cash[sleeve]),
                sleeve_shares[sleeve].copy(),
                px_open[t],
                target,
                sym_index,
                cost_rate,
            )
            sleeve_cash[sleeve] = cash_s
            sleeve_shares[sleeve] = shares_s
            exec_count += 1
            if deployed < N_BATCHES:
                deployed += 1

            cash = float(sleeve_cash.sum())
            shares = sleeve_shares.sum(axis=0)
            equity_open_after = cash + float(np.dot(shares, px_open[t]))
            intraday = float(np.dot(shares, px_close[t] - px_open[t]))
            equity_close = cash + float(np.dot(shares, px_close[t]))
            expected = prev_equity + overnight - cost + intraday
            ident = abs(equity_close - expected)
            ident = max(ident, abs(equity_open_after - (equity_open_before - cost)))

            equity[t] = equity_close
            cash_arr[t] = cash
            shares_arr[t] = shares
            weights_eod[t] = shares * px_close[t] / equity_close
            cost_arr[t] = cost
            traded_arr[t] = traded
            turn_arr[t] = (0.5 * traded / equity_open_before) if equity_open_before else 0.0
            ident_arr[t] = ident

    return SimResult(
        variant=variant_name,
        cost_rate=cost_rate,
        dates=panel.dates,
        equity=equity,
        cash=cash_arr,
        shares=shares_arr,
        weights_eod=weights_eod,
        cost=cost_arr,
        turnover_one_way=turn_arr,
        identity_error=ident_arr,
        traded=traded_arr,
        first_exec_index=first_exec,
        eval_start_index=eval_start_index,
        symbols=panel.symbols,
    )


def batches_fully_deployed_index(panel: Panel) -> int:
    """21 批全部完成首次建倉的收盤日 index。"""
    first_exec = WARMUP + 1
    # 第 21 次執行發生在 first_exec + 20
    last_fill_exec = first_exec + (N_BATCHES - 1)
    if last_fill_exec >= len(panel.dates):
        raise RuntimeError("樣本不足以完成 21 批建倉")
    return last_fill_exec


def first_g1_exec_index(panel: Panel) -> int:
    i = WARMUP
    while i < len(panel.dates) - 1 and not is_month_end(panel.dates, i):
        i += 1
    return i + 1


def common_eval_start(panel: Panel) -> int:
    """評估起點：G1 已可進場，且 21 批已全部建倉的那個收盤日。"""
    g1_exec = first_g1_exec_index(panel)
    batch_ready = batches_fully_deployed_index(panel)
    # 評估從該收盤開始，當天收盤權益作為基準 1
    return max(g1_exec, batch_ready)


def _slice_returns(equity: np.ndarray, start: int, end: int) -> np.ndarray:
    # start 是基準收盤 index，報酬從 start+1 到 end
    eq = equity[start : end + 1]
    if not np.isfinite(eq).all():
        raise RuntimeError("權益曲線含缺值")
    return eq[1:] / eq[:-1] - 1.0


def max_drawdown(equity: np.ndarray, dates: list[date], start: int, end: int) -> dict[str, Any]:
    peak = float(equity[start])
    peak_i = start
    max_dd = 0.0
    trough_i = start
    dd_peak_i = start
    for i in range(start, end + 1):
        eq = float(equity[i])
        if eq > peak:
            peak = eq
            peak_i = i
        dd = eq / peak - 1.0
        if dd < max_dd:
            max_dd = dd
            trough_i = i
            dd_peak_i = peak_i
    return {
        "max_drawdown": float(-max_dd),
        "peak_date": dates[dd_peak_i].isoformat(),
        "trough_date": dates[trough_i].isoformat(),
        "peak_index": dd_peak_i,
        "trough_index": trough_i,
        "peak_equity": float(equity[dd_peak_i]),
        "trough_equity": float(equity[trough_i]),
    }


def cagr_calendar(equity_start: float, equity_end: float, d0: date, d1: date) -> float:
    days = (d1 - d0).days
    if days <= 0 or equity_start <= 0.0 or equity_end <= 0.0:
        raise RuntimeError("CAGR 輸入無效")
    return float((equity_end / equity_start) ** (365.25 / days) - 1.0)


def sharpe_rf0(daily: np.ndarray) -> float:
    if daily.size < 2:
        raise RuntimeError("Sharpe 樣本不足")
    mu = float(daily.mean())
    sd = float(daily.std(ddof=1))
    if sd == 0.0:
        raise RuntimeError("Sharpe 標準差為 0")
    return float(mu / sd * math.sqrt(252.0))


def xirr(cashflows: list[tuple[date, float]]) -> dict[str, Any]:
    """Excel 相容 XIRR：actual/365。回傳未四捨五入利率與 NPV 殘差。"""
    if len(cashflows) < 2:
        raise RuntimeError("XIRR 現金流不足")
    d0 = cashflows[0][0]

    def npv(rate: float) -> float:
        total = 0.0
        for dt, amt in cashflows:
            years = (dt - d0).days / 365.0
            total += amt / ((1.0 + rate) ** years)
        return total

    def d_npv(rate: float) -> float:
        total = 0.0
        for dt, amt in cashflows:
            years = (dt - d0).days / 365.0
            if years == 0.0:
                continue
            total += -years * amt / ((1.0 + rate) ** (years + 1.0))
        return total

    rate = 0.1
    for _ in range(100):
        f = npv(rate)
        df = d_npv(rate)
        if abs(df) < 1e-18:
            break
        nxt = rate - f / df
        if nxt <= -0.999999:
            nxt = (rate - 0.999999) / 2.0
        if abs(nxt - rate) < 1e-16:
            rate = nxt
            break
        rate = nxt
    residual = npv(rate)
    # 若牛頓法殘差偏大，改用二分法
    if abs(residual) > 1e-10:
        lo, hi = -0.9, 5.0
        flo, fhi = npv(lo), npv(hi)
        if flo * fhi > 0:
            raise RuntimeError(f"XIRR 無法括住根：npv({lo})={flo}, npv({hi})={fhi}")
        for _ in range(200):
            mid = 0.5 * (lo + hi)
            fm = npv(mid)
            if abs(fm) < 1e-14 or (hi - lo) < 1e-16:
                rate = mid
                residual = fm
                break
            if flo * fm <= 0:
                hi = mid
                fhi = fm
            else:
                lo = mid
                flo = fm
        else:
            rate = 0.5 * (lo + hi)
            residual = npv(rate)
    return {"rate": float(rate), "npv_residual": float(residual), "n_cashflows": len(cashflows)}


def spy_dca_xirr(panel: Panel, start_index: int, end_index: int) -> dict[str, Any]:
    """同期 SPY 含息每月定期定額。

    每月第一個交易日（若評估起點落在月中，則該月改在評估起點）以含息收盤價投入 1。
    期末在評估終點收盤以含息價結算。不扣交易成本（對策略較嚴的對照）。
    """
    spy = panel.symbols.index("SPY")
    dates = panel.dates
    start_d = dates[start_index]
    end_d = dates[end_index]
    buy_indices: list[int] = []
    seen_month: set[tuple[int, int]] = set()
    for i in range(start_index, end_index + 1):
        key = (dates[i].year, dates[i].month)
        if key in seen_month:
            continue
        # 該月第一個落在窗內的交易日
        seen_month.add(key)
        buy_indices.append(i)

    shares = 0.0
    cashflows: list[tuple[date, float]] = []
    buys = []
    for i in buy_indices:
        px = float(panel.adj_close[i, spy])
        shares += 1.0 / px
        cashflows.append((dates[i], -1.0))
        buys.append({"date": dates[i].isoformat(), "adj_close": px, "shares_bought": 1.0 / px})
    terminal = shares * float(panel.adj_close[end_index, spy])
    cashflows.append((end_d, terminal))
    solved = xirr(cashflows)
    return {
        "xirr": solved["rate"],
        "npv_residual": solved["npv_residual"],
        "n_contributions": len(buy_indices),
        "terminal_value_per_unit_sum": float(terminal),
        "total_contributed": float(len(buy_indices)),
        "start": start_d.isoformat(),
        "end": end_d.isoformat(),
        "price": "SPY Adj Close（含息）",
        "cost": 0.0,
        "day_count": "actual/365",
        "buys_head": buys[:3],
        "buys_tail": buys[-2:],
    }


def window_stats(sim: SimResult, start: int, end: int) -> dict[str, Any]:
    daily = _slice_returns(sim.equity, start, end)
    dd = max_drawdown(sim.equity, sim.dates, start, end)
    eq0 = float(sim.equity[start])
    eq1 = float(sim.equity[end])
    # 換手與成本只統計評估窗內的交易日（start 的下一交易日到 end）
    turn = sim.turnover_one_way[start + 1 : end + 1]
    costs = sim.cost[start + 1 : end + 1]
    years = (sim.dates[end] - sim.dates[start]).days / 365.25
    avg_w = np.nanmean(sim.weights_eod[start : end + 1], axis=0)
    return {
        "start": sim.dates[start].isoformat(),
        "end": sim.dates[end].isoformat(),
        "equity_start": eq0,
        "equity_end": eq1,
        "total_return": float(eq1 / eq0 - 1.0),
        "cagr": cagr_calendar(eq0, eq1, sim.dates[start], sim.dates[end]),
        "sharpe": sharpe_rf0(daily),
        "max_drawdown": dd["max_drawdown"],
        "dd_peak_date": dd["peak_date"],
        "dd_trough_date": dd["trough_date"],
        "n_daily_returns": int(daily.size),
        "ann_one_way_turnover": float(turn.sum() / years) if years > 0 else None,
        "mean_daily_one_way_turnover": float(turn.mean()) if turn.size else None,
        "total_cost_drag": float(costs.sum()),
        "avg_weights": {sim.symbols[j]: float(avg_w[j]) for j in range(len(sim.symbols))},
        "identity_max_abs": float(np.nanmax(sim.identity_error[start : end + 1])),
    }


def yearly_returns(sim: SimResult, start: int, end: int) -> list[dict[str, Any]]:
    out = []
    # 以評估起點為第一年的基準
    year_start_eq = float(sim.equity[start])
    year_start_date = sim.dates[start]
    current_year = sim.dates[start].year
    last_i = start
    for i in range(start + 1, end + 1):
        if sim.dates[i].year != current_year:
            # i-1 是上一年最後交易日
            eq_end = float(sim.equity[i - 1])
            out.append(
                {
                    "year": current_year,
                    "start": year_start_date.isoformat(),
                    "end": sim.dates[i - 1].isoformat(),
                    "return": float(eq_end / year_start_eq - 1.0),
                    "partial": False,
                }
            )
            year_start_eq = eq_end
            year_start_date = sim.dates[i - 1]
            current_year = sim.dates[i].year
        last_i = i
    eq_end = float(sim.equity[end])
    # 首年若不是從 1 月開始，或末年尚未走到 12 月下旬，標為不完整年度
    if out:
        out[0]["partial"] = sim.dates[start].month != 1 or sim.dates[start].day > 7
    out.append(
        {
            "year": current_year,
            "start": year_start_date.isoformat(),
            "end": sim.dates[end].isoformat(),
            "return": float(eq_end / year_start_eq - 1.0),
            "partial": sim.dates[end].month != 12 or sim.dates[end].day < 24,
        }
    )
    _ = last_i
    return out


def period_return_and_dd(sim: SimResult, start_date: date, end_date: date, eval_start: int, eval_end: int) -> dict[str, Any] | None:
    dates = sim.dates
    # 窗前最後一個收盤作為基準；若窗起點早於評估起點，改用評估起點
    i0 = None
    for i in range(eval_start, eval_end + 1):
        if dates[i] >= start_date:
            i0 = i
            break
    if i0 is None:
        return None
    base = i0 - 1 if i0 - 1 >= eval_start else i0
    i1 = None
    for i in range(eval_end, base - 1, -1):
        if dates[i] <= end_date:
            i1 = i
            break
    if i1 is None or i1 <= base:
        return None
    dd = max_drawdown(sim.equity, dates, base, i1)
    return {
        "base_date": dates[base].isoformat(),
        "end_date": dates[i1].isoformat(),
        "return": float(sim.equity[i1] / sim.equity[base] - 1.0),
        "max_drawdown": dd["max_drawdown"],
        "dd_peak_date": dd["peak_date"],
        "dd_trough_date": dd["trough_date"],
    }


def spy_period(panel: Panel, start_date: date, end_date: date, eval_start: int, eval_end: int) -> dict[str, Any] | None:
    spy = panel.symbols.index("SPY")
    dates = panel.dates
    i0 = None
    for i in range(eval_start, eval_end + 1):
        if dates[i] >= start_date:
            i0 = i
            break
    if i0 is None:
        return None
    base = i0 - 1 if i0 - 1 >= eval_start else i0
    i1 = None
    for i in range(eval_end, base - 1, -1):
        if dates[i] <= end_date:
            i1 = i
            break
    if i1 is None or i1 <= base:
        return None
    px = panel.adj_close[:, spy]
    # 用價格序列做回撤
    peak = float(px[base])
    max_dd = 0.0
    for i in range(base, i1 + 1):
        peak = max(peak, float(px[i]))
        max_dd = min(max_dd, float(px[i]) / peak - 1.0)
    return {
        "base_date": dates[base].isoformat(),
        "end_date": dates[i1].isoformat(),
        "return": float(px[i1] / px[base] - 1.0),
        "max_drawdown": float(-max_dd),
    }


def attribute_drawdown(
    panel: Panel,
    feat: dict[str, Any],
    selections: list,
    sim: SimResult,
    start: int,
    end: int,
) -> dict[str, Any]:
    dd = max_drawdown(sim.equity, sim.dates, start, end)
    p = dd["peak_index"]
    t = dd["trough_index"]
    idx = _sym_index(panel)
    # 區間內平均權重、閘門關閉比例、各標的含息報酬
    w = np.nanmean(sim.weights_eod[p : t + 1], axis=0)
    gate_off = 0
    gate_n = 0
    slot_counts: dict[str, int] = {}
    for i in range(p, t + 1):
        sel = selections[i]
        if sel is None:
            continue
        gate_n += 1
        if not sel["gate_on"]:
            gate_off += 1
        key = "+".join(sel["slots"])
        slot_counts[key] = slot_counts.get(key, 0) + 1
    asset_rets = {}
    for sym, j in idx.items():
        asset_rets[sym] = float(panel.adj_close[t, j] / panel.adj_close[p, j] - 1.0)
    top_slots = sorted(slot_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:8]
    # 權重貢獻近似：平均權重 * 區間報酬
    contrib = []
    for sym, j in idx.items():
        if w[j] > 1e-6:
            contrib.append(
                {
                    "symbol": sym,
                    "avg_weight": float(w[j]),
                    "asset_return": asset_rets[sym],
                    "weight_times_return": float(w[j] * asset_rets[sym]),
                }
            )
    contrib.sort(key=lambda r: r["weight_times_return"])
    spy_ret = asset_rets["SPY"]
    return {
        "peak_date": dd["peak_date"],
        "trough_date": dd["trough_date"],
        "max_drawdown": dd["max_drawdown"],
        "peak_equity": dd["peak_equity"],
        "trough_equity": dd["trough_equity"],
        "trading_days": int(t - p),
        "gate_off_days": gate_off,
        "gate_days": gate_n,
        "gate_off_fraction": float(gate_off / gate_n) if gate_n else None,
        "avg_weights": {sim.symbols[j]: float(w[j]) for j in range(len(sim.symbols)) if w[j] > 1e-8},
        "asset_returns": asset_rets,
        "spy_return": spy_ret,
        "top_slot_combos": [{"slots": k, "days": v} for k, v in top_slots],
        "contribution_approx": contrib,
        "tip_mom_at_peak": float(feat["mom"][p, idx[GATE]]) if p >= WARMUP else None,
        "tip_mom_at_trough": float(feat["mom"][t, idx[GATE]]) if t >= WARMUP else None,
    }


def ledger_frame(sim: SimResult, panel: Panel) -> pd.DataFrame:
    rows = {
        "date": [d.isoformat() for d in sim.dates],
        "cash": sim.cash,
        "equity": sim.equity,
        "cost": sim.cost,
        "traded_notional": sim.traded,
        "turnover_one_way": sim.turnover_one_way,
        "identity_error": sim.identity_error,
    }
    for j, sym in enumerate(sim.symbols):
        rows[f"shares_{sym}"] = sim.shares[:, j]
        rows[f"adj_close_{sym}"] = panel.adj_close[:, j]
        rows[f"mv_{sym}"] = sim.shares[:, j] * panel.adj_close[:, j]
        rows[f"weight_{sym}"] = sim.weights_eod[:, j]
    df = pd.DataFrame(rows)
    # 只保留已開始記帳的列（權益非缺值）
    return df[np.isfinite(sim.equity)].copy()


def month_end_nav(sim: SimResult, start: int, end: int) -> list[dict[str, Any]]:
    base = float(sim.equity[start])
    out = [{"date": sim.dates[start].isoformat(), "nav": 1.0}]
    for i in range(start + 1, end + 1):
        if i == end or sim.dates[i].month != sim.dates[i + 1].month:
            out.append({"date": sim.dates[i].isoformat(), "nav": float(sim.equity[i] / base)})
    return out
