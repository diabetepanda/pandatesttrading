"""Archive V1 32-day history to archive/v1/ and settle all active V1 trades at real market prices."""

from __future__ import annotations

import json
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import requests

from src.config_loader import load_config
from src.data.adapters import FallbackDataFetcher, USER_AGENT
from src.engine.simulator import SimulationEngine
from src.signals.models import LifecycleState


V1_ARCHIVE_FILES = (
    "trades.json",
    "ledgers_state.json",
    "equity_curve.json",
    "signals_index.json",
    "performance_stats.json",
    "risk_status.json",
    "backtest_results.json",
    "state.json",
    "watch_today.json",
    "watch_today_daily.json",
)

V1_ARCHIVE_DIRS = (
    "equity_snapshots",
    "fills",
    "signals",
    "snapshots",
    "signal_updates",
    "risk_events",
    "watch_log",
)


def _fmt_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _copy_if_exists(src: Path, dst: Path) -> None:
    if not src.exists():
        return
    if src.is_dir():
        if dst.exists():
            shutil.rmtree(dst)
        shutil.copytree(src, dst)
    else:
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, dst)


def fetch_live_settlement_prices(
    symbols_by_market: dict[str, str],
    config: dict[str, Any],
    fallback_marks: dict[str, float],
    timeout_sec: int = 10,
) -> tuple[dict[str, float], dict[str, str]]:
    """Fetch real current market prices for all active V1 symbols (Binance public API + Yahoo/fallback)."""
    prices: dict[str, float] = {}
    sources: dict[str, str] = {}

    # 1. Fetch all crypto symbols in one call from Binance public Spot/Vision API
    crypto_syms = [s for s, m in symbols_by_market.items() if m == "crypto"]
    if crypto_syms:
        binance_map: dict[str, float] = {}
        for url in (
            "https://data-api.binance.vision/api/v3/ticker/price",
            "https://api.binance.com/api/v3/ticker/price",
            "https://fapi.binance.com/fapi/v1/ticker/price",
        ):
            try:
                resp = requests.get(url, headers={"User-Agent": USER_AGENT}, timeout=timeout_sec)
                if resp.status_code == 200:
                    rows = resp.json()
                    if isinstance(rows, list):
                        for row in rows:
                            sym = row.get("symbol")
                            px = float(row.get("price", 0.0))
                            if sym and px > 0:
                                binance_map[sym] = px
                        if binance_map:
                            src_label = "binance_vision" if "vision" in url else ("binance_fapi" if "fapi" in url else "binance_spot")
                            for s in crypto_syms:
                                if s in binance_map:
                                    prices[s] = binance_map[s]
                                    sources[s] = src_label
                            break
            except Exception:
                continue

    # 2. Fetch remaining non-crypto (or missing crypto) symbols via FallbackDataFetcher
    inst_by_sym = {i["symbol"]: i for i in config.get("instruments", [])}
    missing = [s for s in symbols_by_market if s not in prices]
    if missing:
        fetcher = FallbackDataFetcher(timeout_sec=timeout_sec)
        for sym in missing:
            inst = inst_by_sym.get(sym)
            if inst is not None:
                for iv in ("15m", "1d"):
                    try:
                        res = fetcher.fetch(inst, iv, limit=10)
                        if res.ok and res.bars and res.bars[-1].close > 0:
                            prices[sym] = float(res.bars[-1].close)
                            sources[sym] = f"{res.source_used}:{iv}"
                            break
                    except Exception:
                        continue
            if sym not in prices and sym in fallback_marks and float(fallback_marks[sym]) > 0:
                prices[sym] = float(fallback_marks[sym])
                sources[sym] = "latest_v1_mark"

    return prices, sources


def filter_equity_glitches(points: list[dict[str, Any]], jump_threshold_usd: float = 1000.0) -> list[dict[str, Any]]:
    """Remove isolated single-point corrupted equity glitches (e.g. momentary drop to ~$100,000 that snaps back)."""
    if len(points) < 3:
        return list(points)
    cleaned: list[dict[str, Any]] = [points[0]]
    for i in range(1, len(points) - 1):
        prev_v = float(cleaned[-1].get("total_equity_usd", 0.0))
        cur_v = float(points[i].get("total_equity_usd", 0.0))
        next_v = float(points[i + 1].get("total_equity_usd", 0.0))
        # Isolated transient spike/drop: deviates sharply from both neighbors while neighbors agree
        if (
            abs(cur_v - prev_v) > jump_threshold_usd
            and abs(cur_v - next_v) > jump_threshold_usd
            and abs(next_v - prev_v) < jump_threshold_usd * 0.6
        ):
            continue
        cleaned.append(points[i])
    cleaned.append(points[-1])
    return cleaned


def extract_v1_day1_equity_history(
    data_dir: Path,
    settlement_ts_utc: str,
    settlement_equity_usd: float,
    bucket_hours: int = 4,
) -> list[dict[str, Any]]:
    """
    Reconstruct continuous V1 equity curve from Day 1 (2026-11-16) using all equity_snapshots/*.jsonl,
    downsampled cleanly to 4h buckets while strictly preserving Day 1 first point and final V1 settlement point.
    """
    eq_dir = data_dir / "equity_snapshots"
    raw_points: list[dict[str, Any]] = []
    if eq_dir.exists():
        for p in sorted(eq_dir.glob("*.jsonl")):
            for line in p.read_text(encoding="utf-8").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                ts = obj.get("ts_utc")
                if not ts:
                    continue
                if "total_equity_usd" in obj:
                    tot = float(obj["total_equity_usd"])
                    st = float(obj.get("short_term_equity_usd", 0.0))
                    lt = float(obj.get("long_term_equity_usd", 0.0))
                elif isinstance(obj.get("ledgers"), dict):
                    led = obj["ledgers"].get("E") or next(iter(obj["ledgers"].values()), {})
                    if "total_equity_usd" not in led:
                        continue
                    tot = float(led["total_equity_usd"])
                    st = float(led.get("short_term_equity_usd", 0.0))
                    lt = float(led.get("long_term_equity_usd", 0.0))
                else:
                    continue
                raw_points.append(
                    {
                        "ts_utc": str(ts),
                        "total_equity_usd": round(tot, 6),
                        "short_term_equity_usd": round(st, 6),
                        "long_term_equity_usd": round(lt, 6),
                        "phase": "v1",
                    }
                )

    raw_points.sort(key=lambda x: x["ts_utc"])
    raw_points = filter_equity_glitches(raw_points)
    if not raw_points:
        return [
            {
                "ts_utc": settlement_ts_utc,
                "total_equity_usd": round(settlement_equity_usd, 6),
                "phase": "v1",
                "is_v1_settlement": True,
            }
        ]

    # Bucket to 4h intervals while preserving the very first Day-1 snapshot
    sampled: list[dict[str, Any]] = [raw_points[0]]
    last_bucket: str | None = None
    bucket_sec = max(1, bucket_hours) * 3600
    for pt in raw_points[1:]:
        try:
            dt = datetime.strptime(pt["ts_utc"], "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
            b_idx = int(dt.timestamp()) // bucket_sec
            b_key = str(b_idx)
        except Exception:
            b_key = pt["ts_utc"][:13]
        if b_key != last_bucket:
            sampled.append(pt)
            last_bucket = b_key
        else:
            # Keep the latest snapshot inside the same 4h bucket
            sampled[-1] = pt

    # Append exact V1 final settlement point
    settlement_pt = {
        "ts_utc": settlement_ts_utc,
        "total_equity_usd": round(settlement_equity_usd, 6),
        "phase": "v1",
        "is_v1_settlement": True,
    }
    if sampled and sampled[-1]["ts_utc"] == settlement_ts_utc:
        sampled[-1] = settlement_pt
    else:
        sampled.append(settlement_pt)
    return sampled


def archive_and_settle_v1(
    data_dir: Path,
    config_path: Path | None = None,
    now_utc: datetime | None = None,
    price_overrides: dict[str, float] | None = None,
) -> dict[str, Any]:
    """
    1. Archive pre-settlement V1 data into data_dir/archive/v1/pre_settlement/.
    2. Liquidate all active V1 trades at real market prices (deducting real spread/slippage/fees/overnight).
    3. Save post-settlement V1 state & archive full V1 artifacts to data_dir/archive/v1/.
    4. Extract continuous Day-1 -> V1 settlement equity curve.
    """
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_iso = _fmt_utc(now)
    config = load_config(config_path)

    archive_root = data_dir / "archive" / "v1"
    pre_dir = archive_root / "pre_settlement"
    pre_dir.mkdir(parents=True, exist_ok=True)

    # Step 1: Preserve pre-settlement raw V1 snapshot (never delete V1 history)
    for fname in V1_ARCHIVE_FILES:
        _copy_if_exists(data_dir / fname, pre_dir / fname)
    for dname in V1_ARCHIVE_DIRS:
        _copy_if_exists(data_dir / dname, pre_dir / dname)

    # Step 2: Load V1 SimulationEngine, reconcile realized PnL from raw trades/fills, and inspect active trades
    engine = SimulationEngine(config, out_dir=data_dir)
    engine.load_state()
    engine.ledger.reconcile_realized_pnl()
    pre_closed_count = sum(
        1 for tr in engine.ledger.trades.values() if tr.state == LifecycleState.CLOSED
    )
    pre_realized_total = (
        sum(float(v) for v in engine.ledger.strategy_realized_pnl.values())
        + float(engine.ledger.retired_short_term_realized_pnl)
    )
    pre_equity = float(engine.ledger.compute_equity(engine.latest_marks))
    active_trades = [
        tr for tr in engine.ledger.trades.values() if tr.state == LifecycleState.ACTIVE
    ]

    symbols_by_market = {tr.symbol: tr.market for tr in active_trades}
    if price_overrides is not None:
        live_prices = {s: float(price_overrides[s]) for s in symbols_by_market if s in price_overrides}
        price_sources = {s: "override" for s in live_prices}
        for s in symbols_by_market:
            if s not in live_prices and s in engine.latest_marks:
                live_prices[s] = float(engine.latest_marks[s])
                price_sources[s] = "latest_v1_mark"
    else:
        live_prices, price_sources = fetch_live_settlement_prices(
            symbols_by_market=symbols_by_market,
            config=config,
            fallback_marks=engine.latest_marks,
        )

    settled_details: list[dict[str, Any]] = []
    total_exit_fees = 0.0
    total_exit_overnight = 0.0
    total_settled_pnl = 0.0

    for tr in sorted(active_trades, key=lambda x: x.signal_id):
        mkt_px = float(live_prices.get(tr.symbol, engine.latest_marks.get(tr.symbol, tr.avg_entry_price)))
        engine.latest_marks[tr.symbol] = mkt_px
        prev_fees = tr.total_fees_usd
        prev_overnight = tr.total_overnight_usd
        qty_before = tr.remaining_qty

        engine.close_retired_strategy_trade(tr, mkt_px, now_iso)

        exit_fee = tr.total_fees_usd - prev_fees
        exit_overnight = tr.total_overnight_usd - prev_overnight
        total_exit_fees += exit_fee
        total_exit_overnight += exit_overnight
        total_settled_pnl += tr.realized_pnl_usd

        settled_details.append(
            {
                "signal_id": tr.signal_id,
                "strategy": tr.strategy,
                "symbol": tr.symbol,
                "market": tr.market,
                "direction": tr.direction,
                "qty": round(qty_before, 8),
                "avg_entry_price": tr.avg_entry_price,
                "market_price": mkt_px,
                "price_source": price_sources.get(tr.symbol, "unknown"),
                "exec_exit_price": tr.exit_price,
                "exit_fee_usd": round(exit_fee, 6),
                "exit_overnight_usd": round(exit_overnight, 6),
                "total_trade_fees_usd": round(tr.total_fees_usd, 6),
                "total_trade_realized_pnl_usd": round(tr.realized_pnl_usd, 6),
                "closed_at_utc": tr.closed_at_utc,
                "exit_reason": tr.exit_reason,
            }
        )

    remaining_active = [tr for tr in engine.ledger.trades.values() if tr.state == LifecycleState.ACTIVE]
    if remaining_active:
        raise RuntimeError(f"Expected 0 active V1 trades after settlement, found {len(remaining_active)}")

    # Verify exact V1 settlement equations before writing handoff report
    v1_init_cap = float(config.get("account", {}).get("initial_capital_usd", 100000.0))
    final_equity = float(engine.ledger.compute_equity(engine.latest_marks))
    v1_total_realized = final_equity - v1_init_cap
    expected_from_delta = pre_realized_total + total_settled_pnl
    if abs(expected_from_delta - v1_total_realized) > 1e-3:
        raise AssertionError(
            f"V1 settlement continuity mismatch: pre_realized+settled={expected_from_delta:.6f} "
            f"vs equity-initial={v1_total_realized:.6f}"
        )
    if pre_closed_count > 0:
        closed_trades_sum = sum(
            float(tr.realized_pnl_usd)
            for tr in engine.ledger.trades.values()
            if tr.state == LifecycleState.CLOSED
        )
        if abs(closed_trades_sum - v1_total_realized) > 1e-3:
            raise AssertionError(
                f"V1 settlement realized PnL mismatch: closed_trades_sum={closed_trades_sum:.6f} "
                f"vs equity-initial={v1_total_realized:.6f}"
            )
    final_by_strategy = {
        sid: round(float(engine.ledger.compute_strategy_realized_equity(sid)), 6)
        for sid in engine.ledger.STRATEGY_IDS
    }
    retired_short_pnl = round(float(engine.ledger.retired_short_term_realized_pnl), 6)

    # Persist post-settlement V1 state
    engine.save_state(now_iso)

    # Build continuous Day-1 -> V1 settlement history
    v1_history = extract_v1_day1_equity_history(
        data_dir=data_dir,
        settlement_ts_utc=now_iso,
        settlement_equity_usd=final_equity,
        bucket_hours=4,
    )

    report = {
        "settled_at_utc": now_iso,
        "v1_start_ts_utc": v1_history[0]["ts_utc"] if v1_history else "2026-11-16T06:40:07Z",
        "v1_initial_capital_usd": v1_init_cap,
        "pre_settlement_estimated_equity_usd": round(pre_equity, 6),
        "final_settled_equity_usd": round(final_equity, 6),
        "v1_total_realized_pnl_usd": round(final_equity - v1_init_cap, 6),
        "v1_total_return_pct": round((final_equity / v1_init_cap - 1.0) * 100.0, 4),
        "settled_positions_count": len(settled_details),
        "remaining_active_positions": 0,
        "settlement_exit_fees_usd": round(total_exit_fees, 6),
        "settlement_exit_overnight_usd": round(total_exit_overnight, 6),
        "final_strategy_equities_usd": final_by_strategy,
        "retired_s1_realized_pnl_usd": retired_short_pnl,
        "v2_engine1_initial_capital_usd": round(final_equity * 0.5, 6),
        "v2_engine2_initial_capital_usd": round(final_equity * 0.5, 6),
        "settled_trades": settled_details,
    }

    # Step 3: Archive post-settlement V1 state & report to archive/v1/
    for fname in V1_ARCHIVE_FILES:
        _copy_if_exists(data_dir / fname, archive_root / fname)
    for dname in V1_ARCHIVE_DIRS:
        _copy_if_exists(data_dir / dname, archive_root / dname)

    (archive_root / "v1_settlement_report.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    (archive_root / "v1_equity_history.json").write_text(
        json.dumps(
            {
                "updated_at_utc": now_iso,
                "v1_initial_capital_usd": v1_init_cap,
                "v1_final_equity_usd": round(final_equity, 6),
                "points": v1_history,
            },
            ensure_ascii=False,
            indent=2,
        )
        + "\n",
        encoding="utf-8",
    )
    return report
