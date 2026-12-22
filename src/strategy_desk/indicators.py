"""Pure indicator helpers for the US all-weather dual engine (no look-ahead)."""

from __future__ import annotations

from typing import Sequence


def sma(values: Sequence[float], n: int) -> float | None:
    if n <= 0 or len(values) < n:
        return None
    window = values[-n:]
    return float(sum(window) / n)


def simple_return(values: Sequence[float], n: int) -> float | None:
    if n <= 0 or len(values) < n + 1:
        return None
    prev = float(values[-n - 1])
    last = float(values[-1])
    if prev <= 0 or last <= 0:
        return None
    return last / prev - 1.0


def realized_vol(values: Sequence[float], n: int) -> float | None:
    """Sample standard deviation of the last n daily simple returns."""
    if n <= 1 or len(values) < n + 1:
        return None
    rets: list[float] = []
    start = len(values) - n
    for i in range(start, len(values)):
        prev = float(values[i - 1])
        cur = float(values[i])
        if prev <= 0 or cur <= 0:
            return None
        rets.append(cur / prev - 1.0)
    mean = sum(rets) / n
    var = sum((r - mean) ** 2 for r in rets) / (n - 1)
    if var < 0:
        return None
    return var ** 0.5


def vol_adjusted_momentum(values: Sequence[float], lookback: int = 20) -> float | None:
    ret = simple_return(values, lookback)
    vol = realized_vol(values, lookback)
    if ret is None or vol is None or vol <= 1e-12:
        return None
    return ret / vol


def equal_weight_momentum(values: Sequence[float], lookbacks: Sequence[int]) -> float | None:
    """Average of simple returns across the given lookbacks. None if any window is missing."""
    scores: list[float] = []
    for n in lookbacks:
        ret = simple_return(values, int(n))
        if ret is None:
            return None
        scores.append(ret)
    if not scores:
        return None
    return float(sum(scores) / len(scores))


def daily_simple_returns(values: Sequence[float], n: int) -> list[float] | None:
    """Last n daily simple returns. Needs n+1 prices."""
    if n <= 0 or len(values) < n + 1:
        return None
    rets: list[float] = []
    start = len(values) - n
    for i in range(start, len(values)):
        prev = float(values[i - 1])
        cur = float(values[i])
        if prev <= 0 or cur <= 0:
            return None
        rets.append(cur / prev - 1.0)
    return rets


def pearson_corr(xs: Sequence[float], ys: Sequence[float]) -> float | None:
    n = min(len(xs), len(ys))
    if n < 2:
        return None
    mx = sum(float(xs[i]) for i in range(n)) / n
    my = sum(float(ys[i]) for i in range(n)) / n
    num = 0.0
    dx = 0.0
    dy = 0.0
    for i in range(n):
        a = float(xs[i]) - mx
        b = float(ys[i]) - my
        num += a * b
        dx += a * a
        dy += b * b
    if dx <= 1e-18 or dy <= 1e-18:
        return None
    return num / ((dx ** 0.5) * (dy ** 0.5))


def pairwise_avg_corr(series: dict[str, Sequence[float]]) -> float | None:
    """Average of all unique pairwise Pearson correlations."""
    keys = list(series.keys())
    if len(keys) < 2:
        return None
    vals: list[float] = []
    for i in range(len(keys)):
        for j in range(i + 1, len(keys)):
            corr = pearson_corr(series[keys[i]], series[keys[j]])
            if corr is None:
                return None
            vals.append(corr)
    if not vals:
        return None
    return float(sum(vals) / len(vals))


def inverse_vol_weights(vols: dict[str, float]) -> dict[str, float]:
    inv: dict[str, float] = {}
    for sym, vol in vols.items():
        if vol is None or vol <= 1e-12:
            continue
        inv[sym] = 1.0 / float(vol)
    total = sum(inv.values())
    if total <= 0:
        n = len(vols)
        if n <= 0:
            return {}
        return {sym: 1.0 / n for sym in vols}
    return {sym: inv[sym] / total for sym in inv}


def rsi_wilder(values: Sequence[float], period: int = 2) -> float | None:
    """Wilder RSI. RSI(2) needs period+1 closes at minimum; uses full history for smoothing."""
    if period <= 0 or len(values) < period + 1:
        return None
    gains: list[float] = []
    losses: list[float] = []
    for i in range(1, len(values)):
        delta = float(values[i]) - float(values[i - 1])
        gains.append(max(delta, 0.0))
        losses.append(max(-delta, 0.0))
    avg_gain = sum(gains[:period]) / period
    avg_loss = sum(losses[:period]) / period
    for i in range(period, len(gains)):
        avg_gain = (avg_gain * (period - 1) + gains[i]) / period
        avg_loss = (avg_loss * (period - 1) + losses[i]) / period
    if avg_loss <= 1e-15:
        if avg_gain <= 1e-15:
            return 50.0
        return 100.0
    rs = avg_gain / avg_loss
    return 100.0 - (100.0 / (1.0 + rs))
