"""Real-market public API client for Signal Desk V2 (Binance Perp/Spot + Yahoo Finance TW ETF & USD/TWD)."""

from __future__ import annotations

import bisect
import math
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

import numpy as np
import requests
import yfinance as yf

USER_AGENT = "SignalDeskV2/2.0 (+https://github.com/diabetepanda/pandatesttrading)"

FOUR_H_MS = 4 * 3600 * 1000
DAY_MS = 86400 * 1000
WEEK_MS = 7 * DAY_MS

STABLECOIN_BASES = frozenset(
    {
        "USDT",
        "USDC",
        "BUSD",
        "FDUSD",
        "TUSD",
        "USDP",
        "DAI",
        "USDE",
        "USD1",
        "USDD",
        "PYUSD",
        "RLUSD",
        "EUR",
        "AEUR",
        "EURI",
        "USTC",
        "UST",
        "BFUSD",
        "XUSD",
    }
)

BINANCE_FAPI_HOSTS = (
    "https://fapi.binance.com",
    "https://fapi1.binance.com",
    "https://fapi2.binance.com",
    "https://fapi3.binance.com",
)

BINANCE_SPOT_HOSTS = (
    "https://data-api.binance.vision",
    "https://api.binance.com",
    "https://api1.binance.com",
    "https://api2.binance.com",
)


class FundingSeries:
    """Exact funding rate history matching Phase 4 / Phase 8 / Phase 10 semantics."""

    __slots__ = ("times", "rates", "dt_hours", "prefix_sum")

    def __init__(self, times_arr: list[int], rates_arr: list[float]) -> None:
        pairs = sorted(zip((int(t) for t in times_arr), (float(r) for r in rates_arr)), key=lambda x: x[0])
        dedup_t: list[int] = []
        dedup_r: list[float] = []
        for t, r in pairs:
            if dedup_t and dedup_t[-1] == t:
                dedup_r[-1] = r
            else:
                dedup_t.append(t)
                dedup_r.append(r)

        self.times = dedup_t
        self.rates = dedup_r
        dt_h: list[float] = []
        ps = [0.0]
        acc = 0.0
        for i, (t, r) in enumerate(zip(self.times, self.rates)):
            acc += r
            ps.append(acc)
            if i == 0:
                dt_h.append(8.0)
            else:
                raw_h = (t - self.times[i - 1]) / 3600000.0
                if raw_h <= 1.5:
                    dt_h.append(1.0)
                elif raw_h <= 2.5:
                    dt_h.append(2.0)
                elif raw_h <= 5.0:
                    dt_h.append(4.0)
                else:
                    dt_h.append(8.0)
        self.dt_hours = dt_h
        self.prefix_sum = ps

    def events_in_window(self, start_excl_ms: int, end_incl_ms: int) -> list[tuple[int, float, float]]:
        lo = bisect.bisect_right(self.times, start_excl_ms)
        hi = bisect.bisect_right(self.times, end_incl_ms)
        return [(self.times[k], self.rates[k], self.dt_hours[k]) for k in range(lo, hi)]

    def sum_and_count_in_window(self, start_excl_ms: int, end_incl_ms: int) -> tuple[float, int]:
        lo = bisect.bisect_right(self.times, start_excl_ms)
        hi = bisect.bisect_right(self.times, end_incl_ms)
        if hi <= lo:
            return 0.0, 0
        return self.prefix_sum[hi] - self.prefix_sum[lo], hi - lo

    def latest_rate_at_or_before(self, ts_ms: int, max_age_ms: int = DAY_MS) -> tuple[int | None, float | None]:
        hi = bisect.bisect_right(self.times, ts_ms)
        if hi == 0:
            return None, None
        t_last = self.times[hi - 1]
        if ts_ms - t_last > max_age_ms:
            return None, None
        return t_last, self.rates[hi - 1]

    def is_1h_or_extreme_in_window(
        self,
        start_excl_ms: int,
        end_incl_ms: int,
        abs_rate_thresh: float = 0.005,
    ) -> tuple[bool, bool, bool]:
        """
        True if within (start_excl_ms, end_incl_ms]:
          - Any consecutive settlement interval <= 1.5h (1h funding frequency), OR
          - Any single funding rate |rate| >= abs_rate_thresh (0.5%).
        """
        lo = bisect.bisect_right(self.times, start_excl_ms)
        hi = bisect.bisect_right(self.times, end_incl_ms)
        if hi <= lo:
            return False, False, False
        has_1h = False
        has_extreme = False
        for k in range(lo, hi):
            if abs(self.rates[k]) >= abs_rate_thresh:
                has_extreme = True
            if k > lo and (self.times[k] - self.times[k - 1]) <= 5400 * 1000:
                has_1h = True
        return (has_1h or has_extreme), has_1h, has_extreme


class KlineSeries4h:
    """Clean 4h OHLC series (closed bars) matching Phase 4 / Phase 8 / Phase 10 math."""

    __slots__ = ("sym", "ts", "o", "h", "l", "c", "ts_to_idx", "first_ts", "last_ts", "price_mult")

    def __init__(
        self,
        sym: str,
        ts: list[int] | np.ndarray,
        o: list[float] | np.ndarray,
        h: list[float] | np.ndarray,
        l: list[float] | np.ndarray,
        c: list[float] | np.ndarray,
        price_mult: float = 1.0,
    ) -> None:
        self.sym = sym
        self.price_mult = float(price_mult)
        self.ts = np.asarray(ts, dtype=np.int64)
        self.o = np.asarray(o, dtype=np.float64)
        self.h = np.asarray(h, dtype=np.float64)
        self.l = np.asarray(l, dtype=np.float64)
        self.c = np.asarray(c, dtype=np.float64)
        self.first_ts = int(self.ts[0]) if len(self.ts) > 0 else 0
        self.last_ts = int(self.ts[-1]) if len(self.ts) > 0 else 0
        self.ts_to_idx = {int(t): i for i, t in enumerate(self.ts)}

    def has_bar(self, ts_ms: int) -> bool:
        return int(ts_ms) in self.ts_to_idx

    def latest_close(self, scaled: bool = True) -> float | None:
        if len(self.c) == 0:
            return None
        m = self.price_mult if scaled else 1.0
        return float(self.c[-1]) * m

    def get_ohlc(self, ts_ms: int, scaled: bool = True) -> tuple[float, float, float, float, bool]:
        m = self.price_mult if scaled else 1.0
        idx = self.ts_to_idx.get(int(ts_ms))
        if idx is not None:
            return (
                float(self.o[idx]) * m,
                float(self.h[idx]) * m,
                float(self.l[idx]) * m,
                float(self.c[idx]) * m,
                True,
            )
        if len(self.ts) == 0:
            return 0.0, 0.0, 0.0, 0.0, False
        pos = int(np.searchsorted(self.ts, int(ts_ms), side="right")) - 1
        px = float(self.c[max(0, pos)]) * m
        return px, px, px, px, False

    def bars_after(self, after_excl_ms: int) -> list[tuple[int, float, float, float, float]]:
        """Return all closed 4h bars with open_time > after_excl_ms."""
        if len(self.ts) == 0:
            return []
        idx = int(np.searchsorted(self.ts, int(after_excl_ms), side="right"))
        m = self.price_mult
        out: list[tuple[int, float, float, float, float]] = []
        for i in range(idx, len(self.ts)):
            out.append(
                (
                    int(self.ts[i]),
                    float(self.o[i]) * m,
                    float(self.h[i]) * m,
                    float(self.l[i]) * m,
                    float(self.c[i]) * m,
                )
            )
        return out

    def ret_and_vol(self, sig_ts_ms: int, n_bars: int) -> tuple[float | None, float | None]:
        """Exact Phase 4 n_bars (4h) total return and realized vol strictly using bars <= sig_ts_ms."""
        idx = self.ts_to_idx.get(int(sig_ts_ms))
        if idx is None or idx < n_bars:
            return None, None
        prev_ts = int(sig_ts_ms) - n_bars * FOUR_H_MS
        prev_idx = self.ts_to_idx.get(prev_ts)
        if prev_idx is None:
            return None, None
        c_now = float(self.c[idx])
        c_prev = float(self.c[prev_idx])
        if c_prev <= 0 or c_now <= 0:
            return None, None
        ret = c_now / c_prev - 1.0
        closes = self.c[prev_idx : idx + 1]
        if len(closes) >= 10:
            lrets = np.diff(np.log(closes))
            vol = float(np.std(lrets, ddof=1)) * math.sqrt(float(n_bars))
        else:
            vol = None
        return ret, vol

    def ma_daily_and_vol28(self, sig_ts_ms: int, ma_days: int = 50) -> tuple[float | None, float | None, float | None]:
        """Exact Phase 8 / Phase 10 50-day daily-sampled MA and 28-day realized vol."""
        idx = self.ts_to_idx.get(int(sig_ts_ms))
        need_bars = (ma_days - 1) * 6
        if idx is None or idx < max(need_bars, 168):
            return None, None, None
        if int(sig_ts_ms) - int(self.ts[idx - need_bars]) > (need_bars + 3) * FOUR_H_MS:
            return None, None, None
        c_now = float(self.c[idx])
        if c_now <= 0:
            return None, None, None
        sample_idx = idx - np.arange(ma_days) * 6
        ma_val = float(np.mean(self.c[sample_idx]))
        _, v28 = self.ret_and_vol(sig_ts_ms, 168)
        if v28 is None or v28 < 1e-6:
            return None, None, None
        return c_now, ma_val, v28


@dataclass
class SymbolMarketBundle:
    """Bundled market data for a single crypto symbol (Perp + optional real Spot + Funding)."""

    symbol: str
    quote_volume_24h: float
    onboard_ts_ms: int
    perp_klines: KlineSeries4h
    perp_price: float
    funding: FundingSeries
    spot_symbol: str | None = None
    price_mult: float = 1.0
    spot_klines: KlineSeries4h | None = None
    spot_price_raw: float | None = None
    source: str = "binance"

    @property
    def spot_price_scaled(self) -> float | None:
        if self.spot_price_raw is None:
            return None
        return self.spot_price_raw * self.price_mult

    def days_listed(self, now_ms: int) -> float:
        if self.onboard_ts_ms > 0:
            return max(0.0, (now_ms - self.onboard_ts_ms) / float(DAY_MS))
        if self.perp_klines.first_ts > 0:
            return max(0.0, (now_ms - self.perp_klines.first_ts) / float(DAY_MS))
        return 0.0


def resolve_spot_symbol(perp_symbol: str, active_spot_symbols: set[str]) -> tuple[str | None, float]:
    """Map Binance USDT-M perp symbol to active real Spot symbol + price multiplier (e.g. 1000PEPEUSDT -> PEPEUSDT, 1000)."""
    if perp_symbol in active_spot_symbols:
        return perp_symbol, 1.0
    for prefix, mult in (("1000000", 1_000_000.0), ("1000", 1000.0)):
        if perp_symbol.startswith(prefix):
            stripped = perp_symbol[len(prefix) :]
            if stripped in active_spot_symbols:
                return stripped, mult
    return None, 1.0


class BinancePublicClient:
    """Resilient Binance public REST client (no API key required) with multi-host failover."""

    def __init__(self, timeout_sec: int = 12, max_workers: int = 8) -> None:
        self.timeout_sec = timeout_sec
        self.max_workers = max_workers
        self._session = requests.Session()
        self._session.headers.update({"User-Agent": USER_AGENT})
        self._preferred_fapi: str | None = None
        self._preferred_spot: str | None = None

    def _get_json(self, hosts: tuple[str, ...], path: str, params: dict[str, Any] | None = None, is_fapi: bool = True) -> tuple[Any, str]:
        preferred = self._preferred_fapi if is_fapi else self._preferred_spot
        ordered = ([preferred] + [h for h in hosts if h != preferred]) if preferred else list(hosts)
        last_err: Exception | None = None
        for host in ordered:
            url = f"{host}{path}"
            for attempt in range(2):
                try:
                    resp = self._session.get(url, params=params, timeout=self.timeout_sec)
                    if resp.status_code == 451:
                        last_err = RuntimeError(f"HTTP 451 region block at {host}")
                        break
                    if resp.status_code == 429:
                        time.sleep(0.6 * (attempt + 1))
                        continue
                    resp.raise_for_status()
                    data = resp.json()
                    if is_fapi:
                        self._preferred_fapi = host
                    else:
                        self._preferred_spot = host
                    return data, host
                except Exception as exc:
                    last_err = exc
                    time.sleep(0.2)
        raise RuntimeError(f"Failed GET {path} across hosts {ordered}: {last_err}")

    def fetch_perp_exchange_info(self) -> dict[str, dict[str, Any]]:
        """Return active USDT perpetual symbols mapped to metadata (baseAsset, onboardDate)."""
        data, _ = self._get_json(BINANCE_FAPI_HOSTS, "/fapi/v1/exchangeInfo", is_fapi=True)
        out: dict[str, dict[str, Any]] = {}
        for s in data.get("symbols", []):
            if s.get("contractType") != "PERPETUAL":
                continue
            if s.get("quoteAsset") != "USDT":
                continue
            if s.get("status") != "TRADING":
                continue
            base = str(s.get("baseAsset", "")).upper()
            if base in STABLECOIN_BASES:
                continue
            sym = str(s["symbol"])
            out[sym] = {
                "symbol": sym,
                "baseAsset": base,
                "onboardDate": int(s.get("onboardDate") or 0),
            }
        return out

    def fetch_spot_exchange_info(self) -> set[str]:
        """Return set of active USDT spot symbols on Binance."""
        data, _ = self._get_json(BINANCE_SPOT_HOSTS, "/api/v3/exchangeInfo", is_fapi=False)
        active: set[str] = set()
        for s in data.get("symbols", []):
            if s.get("quoteAsset") == "USDT" and s.get("status") == "TRADING":
                active.add(str(s["symbol"]))
        return active

    def fetch_perp_24h_tickers(self) -> dict[str, dict[str, float]]:
        """Return 24h lastPrice & quoteVolume for all USDT perpetual contracts."""
        rows, _ = self._get_json(BINANCE_FAPI_HOSTS, "/fapi/v1/ticker/24hr", is_fapi=True)
        out: dict[str, dict[str, float]] = {}
        for r in rows:
            sym = str(r.get("symbol", ""))
            try:
                px = float(r.get("lastPrice", 0.0))
                qv = float(r.get("quoteVolume", 0.0))
            except Exception:
                continue
            if sym and px > 0:
                out[sym] = {"last_price": px, "quote_volume": qv}
        return out

    def fetch_spot_prices(self) -> dict[str, float]:
        """Return latest price for all Binance Spot symbols."""
        rows, _ = self._get_json(BINANCE_SPOT_HOSTS, "/api/v3/ticker/price", is_fapi=False)
        out: dict[str, float] = {}
        for r in rows:
            sym = str(r.get("symbol", ""))
            try:
                px = float(r.get("price", 0.0))
            except Exception:
                continue
            if sym and px > 0:
                out[sym] = px
        return out

    def fetch_klines_4h(
        self,
        symbol: str,
        limit: int = 400,
        is_perp: bool = True,
        now_ms: int | None = None,
        price_mult: float = 1.0,
    ) -> KlineSeries4h:
        """Fetch closed 4h klines (up to `limit` bars)."""
        cur_ms = now_ms if now_ms is not None else int(datetime.now(timezone.utc).timestamp() * 1000)
        hosts = BINANCE_FAPI_HOSTS if is_perp else BINANCE_SPOT_HOSTS
        path = "/fapi/v1/klines" if is_perp else "/api/v3/klines"
        rows_by_ts: dict[int, tuple[float, float, float, float]] = {}

        end_time: int | None = None
        remaining = max(1, limit)
        max_pages = min(5, (remaining + 999) // 1000 + 1)
        for _ in range(max_pages):
            batch = min(remaining + 2, 1000)
            params: dict[str, Any] = {"symbol": symbol, "interval": "4h", "limit": batch}
            if end_time is not None:
                params["endTime"] = end_time
            raw, _ = self._get_json(hosts, path, params=params, is_fapi=is_perp)
            if not raw:
                break
            earliest: int | None = None
            for row in raw:
                open_ms = int(row[0])
                if earliest is None or open_ms < earliest:
                    earliest = open_ms
                # Keep strictly closed 4h bars (open_ms + 4h <= now_ms)
                if open_ms + FOUR_H_MS > cur_ms:
                    continue
                rows_by_ts[open_ms] = (float(row[1]), float(row[2]), float(row[3]), float(row[4]))
            if len(raw) < batch or len(rows_by_ts) >= limit or earliest is None:
                break
            end_time = earliest - 1
            remaining = max(1, limit - len(rows_by_ts))

        ordered_ts = sorted(rows_by_ts.keys())[-limit:]
        o_arr = [rows_by_ts[t][0] for t in ordered_ts]
        h_arr = [rows_by_ts[t][1] for t in ordered_ts]
        l_arr = [rows_by_ts[t][2] for t in ordered_ts]
        c_arr = [rows_by_ts[t][3] for t in ordered_ts]
        return KlineSeries4h(symbol, ordered_ts, o_arr, h_arr, l_arr, c_arr, price_mult=price_mult)

    def fetch_funding_history(
        self,
        symbol: str,
        start_ms: int,
        end_ms: int,
    ) -> FundingSeries:
        """Fetch real Binance USDT-M funding rate settlements in [start_ms, end_ms]."""
        times: list[int] = []
        rates: list[float] = []
        cursor = int(start_ms)
        for _ in range(10):
            params = {
                "symbol": symbol,
                "startTime": cursor,
                "endTime": int(end_ms),
                "limit": 1000,
            }
            raw, _ = self._get_json(BINANCE_FAPI_HOSTS, "/fapi/v1/fundingRate", params=params, is_fapi=True)
            if not raw:
                break
            last_t = cursor
            for row in raw:
                ft = int(row["fundingTime"])
                fr = float(row["fundingRate"])
                # Normalize Binance millisecond jitter (e.g. 00:00:00.005 -> exact minute/second)
                ft_norm = int(round(ft / 1000.0) * 1000)
                times.append(ft_norm)
                rates.append(fr)
                if ft > last_t:
                    last_t = ft
            if len(raw) < 1000 or last_t >= end_ms:
                break
            cursor = last_t + 1
        return FundingSeries(times, rates)

    def build_market_snapshot(
        self,
        top_n: int = 40,
        extra_symbols: set[str] | None = None,
        kline_limit: int = 380,
        funding_lookback_days: int = 10,
        now_utc: datetime | None = None,
    ) -> dict[str, Any]:
        """
        Fetch full real-time Binance snapshot for Engine 1 (Top 40 Perp) & Engine 2 (Top 10 Spot + Veteran Carry).
        """
        now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
        now_ms = int(now.timestamp() * 1000)
        # Latest closed 4h bar open timestamp
        latest_closed_bar_ts = ((now_ms // FOUR_H_MS) - 1) * FOUR_H_MS

        perp_meta = self.fetch_perp_exchange_info()
        spot_active = self.fetch_spot_exchange_info()
        perp_tickers = self.fetch_perp_24h_tickers()
        spot_prices = self.fetch_spot_prices()

        # Rank USDT perps by 24h quoteVolume (always keep BTCUSDT, ETHUSDT at top matching Phase 4/8)
        ranked_alts = sorted(
            [
                (sym, perp_tickers[sym]["quote_volume"])
                for sym in perp_meta
                if sym in perp_tickers and sym not in ("BTCUSDT", "ETHUSDT")
            ],
            key=lambda x: (-x[1], x[0]),
        )
        ranked_all = [s for s in ("BTCUSDT", "ETHUSDT") if s in perp_meta and s in perp_tickers] + [
            s for s, _ in ranked_alts
        ]

        # Top 40 for Engine 1 + extra buffer to ensure Top 10 with active Spot backfill
        pool_top40 = ranked_all[:top_n]
        top_spot_candidates: list[str] = []
        for s in ranked_all:
            sp_sym, _ = resolve_spot_symbol(s, spot_active)
            if sp_sym is not None and sp_sym in spot_prices:
                top_spot_candidates.append(s)
                if len(top_spot_candidates) >= 15:
                    break

        fetch_syms = sorted(set(pool_top40) | set(top_spot_candidates) | set(extra_symbols or ()))
        fetch_syms = [s for s in fetch_syms if s in perp_meta and s in perp_tickers]

        funding_start_ms = now_ms - funding_lookback_days * DAY_MS

        def _load_one(sym: str) -> SymbolMarketBundle | None:
            try:
                perp_ks = self.fetch_klines_4h(sym, limit=kline_limit, is_perp=True, now_ms=now_ms)
                fund = self.fetch_funding_history(sym, funding_start_ms, now_ms)
                sp_sym, mult = resolve_spot_symbol(sym, spot_active)
                spot_ks: KlineSeries4h | None = None
                spot_px_raw: float | None = None
                # Fetch Spot 4h klines for symbols in Top 15 spot candidates or extra held symbols
                need_spot = (sym in top_spot_candidates) or (extra_symbols is not None and sym in extra_symbols)
                if sp_sym is not None and sp_sym in spot_prices:
                    spot_px_raw = float(spot_prices[sp_sym])
                    if need_spot:
                        spot_ks = self.fetch_klines_4h(
                            sp_sym,
                            limit=kline_limit,
                            is_perp=False,
                            now_ms=now_ms,
                            price_mult=mult,
                        )
                return SymbolMarketBundle(
                    symbol=sym,
                    quote_volume_24h=float(perp_tickers[sym]["quote_volume"]),
                    onboard_ts_ms=int(perp_meta[sym]["onboardDate"]),
                    perp_klines=perp_ks,
                    perp_price=float(perp_tickers[sym]["last_price"]),
                    funding=fund,
                    spot_symbol=sp_sym,
                    price_mult=mult,
                    spot_klines=spot_ks,
                    spot_price_raw=spot_px_raw,
                    source="binance",
                )
            except Exception:
                return None

        bundles: dict[str, SymbolMarketBundle] = {}
        with ThreadPoolExecutor(max_workers=self.max_workers) as ex:
            futs = {ex.submit(_load_one, s): s for s in fetch_syms}
            for fut in as_completed(futs):
                b = fut.result()
                if b is not None:
                    bundles[b.symbol] = b

        return {
            "now_utc": now.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "now_ms": now_ms,
            "latest_closed_bar_ts": latest_closed_bar_ts,
            "ranked_perp_symbols": ranked_all,
            "pool_top40": [s for s in pool_top40 if s in bundles],
            "bundles": bundles,
        }


def _fetch_yahoo_chart_api(ticker: str, range_str: str = "3mo", timeout_sec: int = 10) -> list[dict[str, Any]]:
    """Direct Yahoo Finance v8 chart JSON endpoint fallback (no yfinance dependency issues)."""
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
    closes = quote.get("close") or []
    div_events = res.get("events", {}).get("dividends") or {}
    div_by_date: dict[str, float] = {}
    for dv in div_events.values():
        d_ts = dv.get("date")
        amt = dv.get("amount")
        if d_ts is not None and amt is not None:
            d_str = datetime.fromtimestamp(int(d_ts), tz=timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
            div_by_date[d_str] = div_by_date.get(d_str, 0.0) + float(amt)

    tz_offset = int(res.get("meta", {}).get("gmtoffset") or 0)
    tz = timezone(timedelta(seconds=tz_offset))
    by_date: dict[str, dict[str, Any]] = {}
    for ts, cl in zip(timestamps, closes):
        if cl is None or (isinstance(cl, float) and (math.isnan(cl) or cl <= 0)):
            continue
        d_str = datetime.fromtimestamp(int(ts), tz=tz).strftime("%Y-%m-%d")
        by_date[d_str] = {
            "date": d_str,
            "close": float(cl),
            "dividend": div_by_date.get(d_str, 0.0),
        }
    return [by_date[k] for k in sorted(by_date.keys())]


def fetch_yahoo_daily_history(ticker: str, period: str = "3mo", timeout_sec: int = 10) -> list[dict[str, Any]]:
    """
    Fetch valid (non-NaN, >0) daily close prices and dividends for Yahoo Finance ticker
    (e.g., '0050.TW', '00631L.TW', 'TWD=X').
    """
    rows: list[dict[str, Any]] = []
    try:
        df = yf.Ticker(ticker).history(period=period, interval="1d", auto_adjust=False)
        if df is not None and not df.empty and "Close" in df.columns:
            div_col = df["Dividends"] if "Dividends" in df.columns else None
            for idx, r in df.iterrows():
                cl = float(r["Close"]) if r["Close"] is not None else float("nan")
                if math.isnan(cl) or cl <= 0:
                    continue
                d_str = idx.strftime("%Y-%m-%d")
                dv = 0.0
                if div_col is not None:
                    raw_dv = float(r["Dividends"]) if r["Dividends"] is not None else 0.0
                    if not math.isnan(raw_dv) and raw_dv > 0:
                        dv = raw_dv
                rows.append({"date": d_str, "close": cl, "dividend": dv})
    except Exception:
        rows = []

    if not rows:
        rows = _fetch_yahoo_chart_api(ticker, range_str=period, timeout_sec=timeout_sec)

    # Deduplicate by date preserving last valid close
    dedup: dict[str, dict[str, Any]] = {}
    for r in rows:
        dedup[r["date"]] = r
    return [dedup[k] for k in sorted(dedup.keys())]


def fetch_pk_market_quotes(timeout_sec: int = 10) -> dict[str, Any]:
    """Fetch latest valid Yahoo Finance quotes & recent daily history for 0050.TW, 00631L.TW, and USD/TWD."""
    h_0050 = fetch_yahoo_daily_history("0050.TW", period="3mo", timeout_sec=timeout_sec)
    h_631l = fetch_yahoo_daily_history("00631L.TW", period="3mo", timeout_sec=timeout_sec)
    h_fx = fetch_yahoo_daily_history("TWD=X", period="3mo", timeout_sec=timeout_sec)

    if not h_0050:
        raise RuntimeError("Failed to fetch valid Yahoo Finance quotes for 0050.TW")
    if not h_631l:
        raise RuntimeError("Failed to fetch valid Yahoo Finance quotes for 00631L.TW")
    if not h_fx:
        raise RuntimeError("Failed to fetch valid Yahoo Finance quotes for TWD=X (USD/TWD)")

    return {
        "0050.TW": h_0050,
        "00631L.TW": h_631l,
        "TWD=X": h_fx,
        "latest": {
            "0050.TW": h_0050[-1],
            "00631L.TW": h_631l[-1],
            "TWD=X": h_fx[-1],
        },
    }
