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
