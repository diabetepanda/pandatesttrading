"""Unified CLI & scheduled runner for Signal Desk V2 (4h patrol, daily 04:00 UTC spot+PK, Monday 04:00 UTC weekly L/S)."""

from __future__ import annotations

import argparse
import json
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from src.jobs.data_sync import append_run_log
from src.v2.archive_settle_v1 import archive_and_settle_v1
from src.v2.dca_pk import create_initial_pk_state, step_pk_board
from src.v2.engine1_weekly_ls import create_initial_engine1_state, step_engine1
from src.v2.engine2_spot_carry import create_initial_engine2_state, step_engine2
from src.v2.market_data import BinancePublicClient, fetch_pk_market_quotes
from src.v2.state_io import load_v2_state, save_v2_outputs, write_json_atomic


TAIPEI_TZ = timezone(timedelta(hours=8))


def initialize_v2_from_v1(
    out_dir: Path,
    config_path: Path | None = None,
    now_utc: datetime | None = None,
    settlement_price_overrides: dict[str, float] | None = None,
) -> dict[str, Any]:
    """
    One-time V1 -> V2 handoff:
      1. Archive all V1 data to archive/v1/ (never delete V1 history).
      2. Close all open V1 positions at real market prices (deducting real spread/slip/fee/overnight).
      3. Continue exact settled total equity (50% Engine 1, 50% Engine 2) — NEVER reset to $100,000.
      4. Initialize continuous equity curve + TWD Monthly NT$10,000 PK board.
    """
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    today_taipei = now.astimezone(TAIPEI_TZ).strftime("%Y-%m-%d")

    report = archive_and_settle_v1(
        data_dir=out_dir,
        config_path=config_path,
        now_utc=now,
        price_overrides=settlement_price_overrides,
    )
    v2_start_eq = float(report["final_settled_equity_usd"])
    e1_init = v2_start_eq * 0.5
    e2_init = v2_start_eq - e1_init  # exact sum == v2_start_eq

    v1_hist_path = out_dir / "archive" / "v1" / "v1_equity_history.json"
    v1_pts: list[dict[str, Any]] = []
    if v1_hist_path.exists():
        v1_pts = json.loads(v1_hist_path.read_text(encoding="utf-8")).get("points", [])

    v2_state: dict[str, Any] = {
        "version": "2.0",
        "created_at_utc": now_iso,
        "v1_handoff": {
            "v1_start_ts_utc": report["v1_start_ts_utc"],
            "v1_settled_at_utc": report["settled_at_utc"],
            "v1_initial_capital_usd": report["v1_initial_capital_usd"],
            "pre_settlement_estimated_equity_usd": report["pre_settlement_estimated_equity_usd"],
            "v2_start_equity_usd": v2_start_eq,
            "settled_positions_count": report["settled_positions_count"],
            "settlement_exit_fees_usd": report["settlement_exit_fees_usd"],
            "settlement_exit_overnight_usd": report["settlement_exit_overnight_usd"],
        },
        "engine1": create_initial_engine1_state(e1_init, now_iso),
        "engine2": create_initial_engine2_state(e2_init, now_iso),
        "pk_twd": create_initial_pk_state(today_taipei),
        "v1_equity_points": v1_pts,
        "v2_equity_points": [],
    }
    return v2_state


def run_v2_cycle(
    out_dir: Path,
    now_utc: datetime | None = None,
    force_initial: bool = False,
    binance_client: BinancePublicClient | None = None,
    snapshot_override: dict[str, Any] | None = None,
    pk_quotes_override: dict[str, Any] | None = None,
    config_path: Path | None = None,
    settlement_price_overrides: dict[str, float] | None = None,
) -> dict[str, Any]:
    """
    Execute one Signal Desk V2 cycle:
      - If v2_state.json does not exist yet, automatically performs V1 archive & real settlement first.
      - Fetches real Binance market snapshot (Top 40 perp + Top 10 spot + 4h klines + real funding history).
      - Steps Engine 1 (4h funding & SHORT -35% SL patrol; Monday 04:00 UTC rebalance or initial build).
      - Steps Engine 2 (4h carry funding, CB, +-20% rebal, entry; daily 04:00 UTC Spot MA50 with priority carry release).
      - Updates TWD Monthly NT$10,000 Four-Contestant PK Board (daily at >=04:00 UTC, initial day, or when quotes available).
      - Appends V2 point onto continuous Day-1 equity curve and verifies all accounting identities (< 1e-6).
    """
    t0 = time.monotonic()
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    today_taipei = now.astimezone(TAIPEI_TZ).strftime("%Y-%m-%d")

    v2_state = load_v2_state(out_dir)
    is_bootstrap = False
    if v2_state is None:
        v2_state = initialize_v2_from_v1(
            out_dir=out_dir,
            config_path=config_path,
            now_utc=now,
            settlement_price_overrides=settlement_price_overrides,
        )
        is_bootstrap = True

    e1_held = set(v2_state["engine1"]["positions"].keys())
    e2_held = set(v2_state["engine2"]["spot_positions"].keys()) | set(v2_state["engine2"]["carry_positions"].keys())
    extra_syms = e1_held | e2_held

    if snapshot_override is not None:
        snapshot = snapshot_override
    else:
        client = binance_client or BinancePublicClient()
        snapshot = client.build_market_snapshot(
            top_n=40,
            extra_symbols=extra_syms,
            kline_limit=380,
            funding_lookback_days=10,
            now_utc=now,
        )

    e1_res = step_engine1(
        state=v2_state["engine1"],
        snapshot=snapshot,
        now_utc=now,
        force_initial_rebalance=(force_initial or is_bootstrap),
    )
    e2_res = step_engine2(
        state=v2_state["engine2"],
        snapshot=snapshot,
        now_utc=now,
        force_initial=(force_initial or is_bootstrap),
    )

    # Update TWD PK board daily (>=04:00 UTC = Taipei 12:00) or on initial launch or every 4h valuation refresh
    e1_nav = float(v2_state["engine1"]["equity_usd"]) / max(1e-9, float(v2_state["engine1"]["initial_equity_usd"]))
    e2_nav = float(v2_state["engine2"]["equity_usd"]) / max(1e-9, float(v2_state["engine2"]["initial_equity_usd"]))

    pk_res: dict[str, Any] | None = None
    should_refresh_pk = (
        is_bootstrap
        or force_initial
        or v2_state["pk_twd"].get("last_update_date_taipei") != today_taipei
        or now.hour >= 4
        or pk_quotes_override is not None
    )
    if should_refresh_pk:
        try:
            pk_quotes = pk_quotes_override if pk_quotes_override is not None else fetch_pk_market_quotes()
            pk_res = step_pk_board(
                state=v2_state["pk_twd"],
                engine1_nav=e1_nav,
                engine2_nav=e2_nav,
                pk_quotes=pk_quotes,
                now_utc=now,
            )
        except Exception as exc:
            # Never fail crypto engine cycle if Yahoo Finance is momentarily unavailable after bootstrap
            if is_bootstrap:
                raise
            pk_res = {"error": str(exc)}

    # Append V2 continuous equity curve point
    total_eq = float(v2_state["engine1"]["equity_usd"]) + float(v2_state["engine2"]["equity_usd"])
    v2_pt = {
        "ts_utc": now_iso,
        "total_equity_usd": round(total_eq, 6),
        "engine1_equity_usd": round(float(v2_state["engine1"]["equity_usd"]), 6),
        "engine2_equity_usd": round(float(v2_state["engine2"]["equity_usd"]), 6),
        "phase": "v2",
    }
    v2_pts = v2_state.setdefault("v2_equity_points", [])
    if v2_pts and v2_pts[-1].get("ts_utc") == now_iso:
        v2_pts[-1] = v2_pt
    else:
        v2_pts.append(v2_pt)
    v2_state["v2_equity_points"] = v2_pts[-3000:]

    dashboard, pk_payload = save_v2_outputs(out_dir, v2_state, now)

    # Keep data_health.json & run_log.json fresh for site status lights
    duration_sec = round(time.monotonic() - t0, 2)
    perp_source = str(snapshot.get("perp_source") or "binance")
    spot_source = str(snapshot.get("spot_source") or "binance")
    write_json_atomic(
        out_dir / "data_health.json",
        {
            "updated_at_utc": now_iso,
            "version": "2.0",
            "status": "ok",
            "scheduler_status": "ok",
            "perp_source": perp_source,
            "spot_source": spot_source,
            "engine1_equity_usd": dashboard["summary"]["engine1_equity_usd"],
            "engine2_equity_usd": dashboard["summary"]["engine2_equity_usd"],
            "total_equity_usd": dashboard["summary"]["total_equity_usd"],
            "duration_sec": duration_sec,
        },
    )
    append_run_log(
        out_dir,
        {
            "run_at_utc": now_iso,
            "job": "v2_engines",
            "status": "ok",
            "duration_sec": duration_sec,
            "perp_source": perp_source,
            "spot_source": spot_source,
            "engine1_rebalanced": e1_res["did_rebalance"],
            "engine2_spot_checked": e2_res["did_spot_check"],
            "total_equity_usd": dashboard["summary"]["total_equity_usd"],
        },
        keep_n=200,
    )

    return {
        "bootstrap": is_bootstrap,
        "updated_at_utc": now_iso,
        "duration_sec": duration_sec,
        "perp_source": perp_source,
        "spot_source": spot_source,
        "engine1": e1_res,
        "engine2": e2_res,
        "pk_twd": pk_res,
        "dashboard": dashboard,
        "pk_payload": pk_payload,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Run Signal Desk V2 Dual Engines & TWD Monthly PK update")
    parser.add_argument("--out-dir", type=Path, required=True, help="Path to data branch directory")
    parser.add_argument("--config", type=Path, default=None, help="Optional config.yaml path")
    parser.add_argument("--force-initial", action="store_true", help="Force initial build if never rebalanced")
    args = parser.parse_args()

    res = run_v2_cycle(
        out_dir=args.out_dir,
        force_initial=args.force_initial,
        config_path=args.config,
    )
    summary = res["dashboard"]["summary"]
    print(
        f"[Signal Desk V2] updated={res['updated_at_utc']} "
        f"perp_source={res.get('perp_source')} spot_source={res.get('spot_source')} "
        f"total=${summary['total_equity_usd']:,.2f} "
        f"(E1=${summary['engine1_equity_usd']:,.2f}, E2=${summary['engine2_equity_usd']:,.2f}) "
        f"duration={res['duration_sec']}s"
    )


if __name__ == "__main__":
    main()
