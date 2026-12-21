"""Yahoo Finance daily OHLCV fetch for US ETFs (no API key)."""

from __future__ import annotations

import math
from datetime import datetime, timedelta, timezone
from typing import Any
from zoneinfo import ZoneInfo

import requests

NY_TZ = ZoneInfo("America/New_York")
TAIPEI_TZ = timezone(timedelta(hours=8))


def _drop_incomplete_session(rows: list[dict[str, Any]], now_utc: datetime | None = None) -> list[dict[str, Any]]:
    """Drop today's bar if the US cash session has not fully closed yet."""
    if not rows:
        return rows
    now = (now_utc or datetime.now(timezone.utc)).astimezone(NY_TZ)
    last_date = str(rows[-1]["date"])
    today = now.strftime("%Y-%m-%d")
    # Regular close 16:00 ET; wait until 16:20 ET before treating today's bar as final.
    session_done = now.hour > 16 or (now.hour == 16 and now.minute >= 20)
    if last_date == today and not session_done:
        return rows[:-1]
    return rows


def _fetch_yahoo_chart_ohlcv(ticker: str, range_str: str = "2y", timeout_sec: int = 15) -> list[dict[str, Any]]:
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{ticker}"
    resp = requests.get(
        url,
        params={"interval": "1d", "range": range_str, "events": "div"},
        headers={"User-Agent": "Mozilla/5.0"},
        timeout=timeout_sec,
    )
    resp.raise_for_status()
    payload = resp.json()
    res = (payload.get("chart", {}).get("result") or [None])[0]
    if not res:
        return []
    timestamps = res.get("timestamp") or []
    quote = (res.get("indicators", {}).get("quote") or [{}])[0]
    adj = ((res.get("indicators", {}).get("adjclose") or [{}])[0]).get("adjclose") or []
    opens = quote.get("open") or []
    highs = quote.get("high") or []
    lows = quote.get("low") or []
    closes = quote.get("close") or []
    div_events = res.get("events", {}).get("dividends") or {}
    div_by_date: dict[str, float] = {}
    tz_offset = int(res.get("meta", {}).get("gmtoffset") or 0)
    tz = timezone(timedelta(seconds=tz_offset))
    for dv in div_events.values():
        d_ts = dv.get("date")
        amt = dv.get("amount")
        if d_ts is None or amt is None:
            continue
        d_str = datetime.fromtimestamp(int(d_ts), tz=tz).strftime("%Y-%m-%d")
        div_by_date[d_str] = div_by_date.get(d_str, 0.0) + float(amt)

    by_date: dict[str, dict[str, Any]] = {}
    for i, ts in enumerate(timestamps):
        cl = closes[i] if i < len(closes) else None
        op = opens[i] if i < len(opens) else None
        if cl is None or op is None:
            continue
        cl_f = float(cl)
        op_f = float(op)
        if math.isnan(cl_f) or math.isnan(op_f) or cl_f <= 0 or op_f <= 0:
            continue
        d_str = datetime.fromtimestamp(int(ts), tz=tz).strftime("%Y-%m-%d")
        adj_f = None
        if i < len(adj) and adj[i] is not None:
            try:
                cand = float(adj[i])
                if not math.isnan(cand) and cand > 0:
                    adj_f = cand
            except Exception:
                adj_f = None
        hi = float(highs[i]) if i < len(highs) and highs[i] is not None else cl_f
        lo = float(lows[i]) if i < len(lows) and lows[i] is not None else cl_f
        by_date[d_str] = {
            "date": d_str,
            "open": op_f,
            "high": hi,
            "low": lo,
            "close": cl_f,
            "adj_close": adj_f if adj_f is not None else cl_f,
            "dividend": float(div_by_date.get(d_str, 0.0)),
        }
    return [by_date[k] for k in sorted(by_date.keys())]


def fetch_yahoo_daily_ohlcv(
    ticker: str,
    period: str = "2y",
    timeout_sec: int = 15,
    now_utc: datetime | None = None,
    drop_incomplete_us_session: bool = True,
) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    try:
        import yfinance as yf

        df = yf.Ticker(ticker).history(period=period, interval="1d", auto_adjust=False, actions=True)
        if df is not None and not df.empty and "Close" in df.columns:
            for idx, r in df.iterrows():
                cl = float(r["Close"]) if r["Close"] is not None else float("nan")
                op = float(r["Open"]) if r.get("Open") is not None else float("nan")
                if math.isnan(cl) or math.isnan(op) or cl <= 0 or op <= 0:
                    continue
                adj = cl
                if "Adj Close" in df.columns and r.get("Adj Close") is not None:
                    try:
                        cand = float(r["Adj Close"])
                        if not math.isnan(cand) and cand > 0:
                            adj = cand
                    except Exception:
                        adj = cl
                dv = 0.0
                if "Dividends" in df.columns and r.get("Dividends") is not None:
                    raw_dv = float(r["Dividends"])
                    if not math.isnan(raw_dv) and raw_dv > 0:
                        dv = raw_dv
                rows.append(
                    {
                        "date": idx.strftime("%Y-%m-%d"),
                        "open": op,
                        "high": float(r["High"]) if r.get("High") is not None else cl,
                        "low": float(r["Low"]) if r.get("Low") is not None else cl,
                        "close": cl,
                        "adj_close": adj,
                        "dividend": dv,
                    }
                )
    except Exception:
        rows = []

    if not rows:
        range_str = "2y" if period in ("2y", "1y", "6mo") else "5y"
        rows = _fetch_yahoo_chart_ohlcv(ticker, range_str=range_str, timeout_sec=timeout_sec)

    dedup: dict[str, dict[str, Any]] = {}
    for r in rows:
        dedup[str(r["date"])] = r
    ordered = [dedup[k] for k in sorted(dedup.keys())]
    if drop_incomplete_us_session:
        return _drop_incomplete_session(ordered, now_utc=now_utc)
    return ordered


def fetch_universe_history(
    symbols: list[str],
    period: str = "2y",
    timeout_sec: int = 15,
    now_utc: datetime | None = None,
    min_bars: int = 60,
) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {}
    missing: list[str] = []
    for sym in symbols:
        rows = fetch_yahoo_daily_ohlcv(sym, period=period, timeout_sec=timeout_sec, now_utc=now_utc)
        if len(rows) < min_bars:
            missing.append(sym)
        out[sym] = rows
    if missing:
        raise RuntimeError(f"Yahoo Finance 日線不足或失敗：{', '.join(missing)}")
    return out


def _drop_incomplete_utc_day(rows: list[dict[str, Any]], now_utc: datetime | None = None) -> list[dict[str, Any]]:
    """Crypto UTC daily bars are final only after 00:00 UTC next day."""
    if not rows:
        return rows
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    today = now.strftime("%Y-%m-%d")
    if str(rows[-1]["date"]) == today:
        return rows[:-1]
    return rows


def _fetch_binance_vision_daily(pair: str, limit: int = 800, timeout_sec: int = 15) -> list[dict[str, Any]]:
    """Public Binance Vision klines (US-friendly). Never calls api.binance.com."""
    url = "https://data-api.binance.vision/api/v3/klines"
    resp = requests.get(
        url,
        params={"symbol": pair, "interval": "1d", "limit": limit},
        headers={"User-Agent": "Mozilla/5.0"},
        timeout=timeout_sec,
    )
    resp.raise_for_status()
    raw = resp.json()
    if not isinstance(raw, list):
        return []
    rows: list[dict[str, Any]] = []
    for item in raw:
        try:
            open_ms = int(item[0])
            op = float(item[1])
            hi = float(item[2])
            lo = float(item[3])
            cl = float(item[4])
        except Exception:
            continue
        if op <= 0 or cl <= 0 or math.isnan(op) or math.isnan(cl):
            continue
        d_str = datetime.fromtimestamp(open_ms / 1000.0, tz=timezone.utc).strftime("%Y-%m-%d")
        rows.append(
            {
                "date": d_str,
                "open": op,
                "high": hi,
                "low": lo,
                "close": cl,
                "adj_close": cl,
                "dividend": 0.0,
            }
        )
    dedup: dict[str, dict[str, Any]] = {str(r["date"]): r for r in rows}
    return [dedup[k] for k in sorted(dedup.keys())]


def fetch_crypto_daily_ohlcv(
    book_symbol: str,
    period: str = "5y",
    timeout_sec: int = 15,
    now_utc: datetime | None = None,
) -> list[dict[str, Any]]:
    """Fetch crypto spot daily bars via yfinance, then Yahoo chart, then Binance Vision."""
    from src.strategy_desk.symbols import CRYPTO_BINANCE, CRYPTO_YF

    yf_ticker = CRYPTO_YF[book_symbol]
    rows: list[dict[str, Any]] = []
    try:
        rows = fetch_yahoo_daily_ohlcv(
            yf_ticker,
            period=period,
            timeout_sec=timeout_sec,
            now_utc=now_utc,
            drop_incomplete_us_session=False,
        )
    except Exception:
        rows = []
    if len(rows) < 60:
        try:
            rows = _fetch_yahoo_chart_ohlcv(yf_ticker, range_str="5y", timeout_sec=timeout_sec)
        except Exception:
            rows = []
    if len(rows) < 60:
        pair = CRYPTO_BINANCE[book_symbol]
        rows = _fetch_binance_vision_daily(pair, timeout_sec=timeout_sec)
    rows = _drop_incomplete_utc_day(rows, now_utc=now_utc)
    if len(rows) < 60:
        raise RuntimeError(f"加密現貨日線不足或失敗：{book_symbol}")
    return rows


def fetch_crypto_universe(
    book_symbols: list[str],
    period: str = "5y",
    timeout_sec: int = 15,
    now_utc: datetime | None = None,
) -> dict[str, list[dict[str, Any]]]:
    out: dict[str, list[dict[str, Any]]] = {}
    for sym in book_symbols:
        out[sym] = fetch_crypto_daily_ohlcv(sym, period=period, timeout_sec=timeout_sec, now_utc=now_utc)
    return out
