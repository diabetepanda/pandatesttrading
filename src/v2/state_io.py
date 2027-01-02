"""State persistence, accounting verification, and frontend dashboard JSON builders for Signal Desk V2."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from src.v2.archive_settle_v1 import filter_equity_glitches
from src.v2.dca_pk import CONTESTANT_META, verify_pk_accounting
from src.v2.engine1_weekly_ls import verify_engine1_accounting
from src.v2.engine2_spot_carry import verify_engine2_accounting
from src.v2.settlement import enrich_closed_record, reconstruct_engine1_settlements, reconstruct_engine2_partials


TAIPEI_TZ = timezone(timedelta(hours=8))


def fmt_taipei(iso_utc: str | None) -> str:
    if not iso_utc:
        return "--"
    try:
        dt = datetime.strptime(iso_utc, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        return dt.astimezone(TAIPEI_TZ).strftime("%Y/%m/%d %H:%M")
    except Exception:
        return str(iso_utc)


def compute_next_4h_run(now_utc: datetime) -> tuple[str, str]:
    """Next scheduled 4h run at 00:05, 04:05, 08:05, 12:05, 16:05, 20:05 UTC."""
    dt = now_utc.astimezone(timezone.utc)
    base_hour = (dt.hour // 4) * 4
    cand = dt.replace(hour=base_hour, minute=5, second=0, microsecond=0)
    if cand <= dt:
        cand = cand + timedelta(hours=4)
    iso_u = cand.strftime("%Y-%m-%dT%H:%M:%SZ")
    return iso_u, cand.astimezone(TAIPEI_TZ).strftime("%Y/%m/%d %H:%M")


def write_json_atomic(path: Path, data: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(path)


def load_v2_state(out_dir: Path) -> dict[str, Any] | None:
    p = out_dir / "v2_state.json"
    if not p.exists():
        return None
    return json.loads(p.read_text(encoding="utf-8"))


def verify_all_v2_accounting(v2_state: dict[str, Any], tol: float = 1e-6) -> dict[str, float]:
    """Verify Engine 1, Engine 2, Portfolio Sum, and PK Board accounting identities (< 1e-6)."""
    e1 = v2_state["engine1"]
    e2 = v2_state["engine2"]
    err1 = verify_engine1_accounting(e1, tol=tol)
    err2 = verify_engine2_accounting(e2, tol=tol)

    v2_init = float(v2_state["v1_handoff"]["v2_start_equity_usd"])
    init_sum_err = (float(e1["initial_equity_usd"]) + float(e2["initial_equity_usd"])) - v2_init
    if abs(init_sum_err) >= tol:
        raise AssertionError(f"Engine1+Engine2 initial equity mismatch: {init_sum_err}")

    if "pk_twd" in v2_state and v2_state["pk_twd"]:
        verify_pk_accounting(v2_state["pk_twd"], tol=tol)

    return {
        "engine1_err_usd": err1,
        "engine2_err_usd": err2,
        "initial_split_err_usd": init_sum_err,
    }


ACTION_ZH_MAP = {
    "OPEN_LONG": "建立多單",
    "OPEN_SHORT": "建立空單",
    "CLOSE": "跌出榜平滑清倉",
    "SMOOTH_ADD_LONG": "每日 1/7 平滑加碼（多）",
    "SMOOTH_ADD_SHORT": "每日 1/7 平滑加碼（空）",
    "SMOOTH_TRIM": "每日 1/7 平滑減碼",
    "SMOOTH_FLIP": "多空反手平倉",
    "REBALANCE": "平滑調倉",
    "STOP_LOSS_S35": "空單 -35% 硬停損",
    "SPOT_MA50_ENTRY": "站上 50 日均線買進",
    "SPOT_MA50_EXIT": "跌破 50 日均線賣出",
    "SPOT_WEIGHT_ADJ": "現貨權重微調",
    "CARRY_ENTRY": "開啟期現套利",
    "CARRY_REBAL_DRIFT": "套利雙腿再平衡",
    "CARRY_IDLE_SCALE_DOWN": "縮減套利騰出現金",
    "CARRY_REBAL_DRIFT+SCALE_DOWN": "再平衡並縮減套利",
    "CARRY_CLOSE_CB_1H_SETTLE": "熔斷平倉（1 小時結算）",
    "CARRY_CLOSE_CB_EXTREME_RATE": "熔斷平倉（極端費率）",
    "CARRY_CLOSE_CB_NEG_FUND": "熔斷平倉（費率轉負）",
    "CARRY_CLOSE_DEMON_EXIT": "極端幣風控出場",
    "CARRY_CLOSE_NEG_FUNDING": "費率轉負平倉",
    "CARRY_CLOSE_LOW_AVG_FUNDING": "費率轉弱平倉",
    "CARRY_CLOSE_IDLE_CASH_CLOSE": "全平套利騰出現金",
}


def _taipei_date_str(iso_utc: str | None) -> str:
    if not iso_utc:
        return ""
    try:
        dt = datetime.strptime(iso_utc, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        return dt.astimezone(TAIPEI_TZ).strftime("%Y-%m-%d")
    except Exception:
        return ""


def _taipei_time_hm(iso_utc: str | None) -> str:
    if not iso_utc:
        return "--:--"
    try:
        dt = datetime.strptime(iso_utc, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        return dt.astimezone(TAIPEI_TZ).strftime("%H:%M")
    except Exception:
        return "--:--"


def _fmt_px_short(px: Any) -> str:
    try:
        v = float(px)
    except Exception:
        return "--"
    if v <= 0:
        return "--"
    if v >= 1000:
        return f"${v:,.2f}"
    if v >= 1:
        return f"${v:,.4f}"
    return f"${v:.6f}".rstrip("0").rstrip(".")


def build_today_summary(v2_state: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    """Build plain-language Traditional Chinese daily summary + structured action list for #/wall."""
    now = now_utc.astimezone(timezone.utc)
    now_tp = now.astimezone(TAIPEI_TZ)
    today_tp = now_tp.strftime("%Y-%m-%d")
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")

    e1 = v2_state["engine1"]
    e2 = v2_state["engine2"]

    e1_n_long = sum(1 for p in e1.get("positions", {}).values() if float(p.get("qty", 0.0)) > 0)
    e1_n_short = sum(1 for p in e1.get("positions", {}).values() if float(p.get("qty", 0.0)) < 0)
    e2_n_spot = len(e2.get("spot_positions", {}))
    e2_n_carry = len(e2.get("carry_positions", {}))
    e2_eq = float(e2.get("equity_usd", 0.0))
    e2_spot_notl = sum(float(p["qty"]) * float(p["last_px"]) for p in e2.get("spot_positions", {}).values())
    e2_carry_spot_notl = sum(float(p["qty"]) * float(p["last_spot_px"]) for p in e2.get("carry_positions", {}).values())
    e2_free_cash_pct = (max(0.0, e2_eq - e2_spot_notl - e2_carry_spot_notl) / e2_eq * 100.0) if e2_eq > 0 else 0.0

    actions: list[dict[str, Any]] = []

    e1_today_trades = [t for t in e1.get("trades", []) if _taipei_date_str(t.get("ts_utc")) == today_tp]
    e2_today_trades = [t for t in e2.get("trades", []) if _taipei_date_str(t.get("ts_utc")) == today_tp]

    e1_rebal_today = _taipei_date_str(e1.get("last_rebal_utc")) == today_tp
    e1_stops_today = [t for t in e1_today_trades if t.get("action") == "STOP_LOSS_S35"]

    for t in e1_today_trades:
        act = str(t.get("action", ""))
        px = t.get("exec_px") or t.get("fill_px")
        turn = float(t.get("turnover_usd") or 0.0)
        actions.append(
            {
                "ts_utc": t.get("ts_utc"),
                "time_taipei": _taipei_time_hm(t.get("ts_utc")),
                "engine": "engine1",
                "engine_zh": "引擎一（強弱配對）",
                "symbol": str(t.get("symbol", "")),
                "action": act,
                "action_zh": ACTION_ZH_MAP.get(act, act),
                "price": px,
                "turnover_usd": round(turn, 2),
                "detail_zh": f"成交價 {_fmt_px_short(px)}，成交額 ${turn:,.2f}",
            }
        )

    e2_spot_buys: list[str] = []
    e2_spot_sells: list[str] = []
    e2_carry_changes: list[str] = []

    for t in e2_today_trades:
        act = str(t.get("action", ""))
        sym = str(t.get("spot_symbol") or t.get("symbol") or "")
        px = t.get("exec_px") or t.get("spot_px")
        turn = float(t.get("turnover_usd") or 0.0)
        if act == "SPOT_MA50_ENTRY":
            e2_spot_buys.append(sym)
        elif act == "SPOT_MA50_EXIT":
            e2_spot_sells.append(sym)
        elif str(t.get("module")) == "CARRY" or act.startswith("CARRY_"):
            e2_carry_changes.append(f"{sym}（{ACTION_ZH_MAP.get(act, act)}）")
        actions.append(
            {
                "ts_utc": t.get("ts_utc"),
                "time_taipei": _taipei_time_hm(t.get("ts_utc")),
                "engine": "engine2",
                "engine_zh": "引擎二（現貨＋套利）",
                "symbol": sym,
                "action": act,
                "action_zh": ACTION_ZH_MAP.get(act, act),
                "price": px,
                "turnover_usd": round(turn, 2),
                "detail_zh": f"成交價 {_fmt_px_short(px)}，成交額 ${turn:,.2f}",
            }
        )

    actions.sort(key=lambda a: str(a.get("ts_utc") or ""), reverse=True)

    # Engine 1 plain-language status (Daily 12:00 Taipei 1/7 smooth rebalance)
    e1_new_opens = [t for t in e1_today_trades if t.get("action") in ("OPEN_LONG", "OPEN_SHORT")]
    e1_closes = [t for t in e1_today_trades if t.get("action") in ("CLOSE", "SMOOTH_FLIP")]
    if e1_rebal_today:
        parts = [f"今日 12:00 已執行每日 1/7 平滑調倉（共調整 {len(e1_today_trades)} 筆"]
        detail_segs = []
        if e1_new_opens:
            detail_segs.append(f"新開倉 {len(e1_new_opens)} 檔")
        if e1_closes:
            detail_segs.append(f"清倉 {len(e1_closes)} 檔")
        if detail_segs:
            parts[0] += "：" + "、".join(detail_segs) + "）"
        else:
            parts[0] += "）"
        if e1_stops_today:
            stop_syms = "、".join(str(t.get("symbol", "")) for t in e1_stops_today)
            parts.append(f"另觸發空單 -35% 停損：{stop_syms}")
        parts.append(f"目前持有 {e1_n_long} 多 / {e1_n_short} 空")
        e1_status_zh = "，".join(parts) + "。"
    elif e1_stops_today:
        stop_syms = "、".join(str(t.get("symbol", "")) for t in e1_stops_today)
        e1_status_zh = f"今日觸發空單 -35% 停損：{stop_syms}；目前維持 {e1_n_long} 多 / {e1_n_short} 空，每日 12:00（台北時間）將依最新榜單執行 1/7 平滑調倉。"
    else:
        e1_status_zh = f"等待今日 12:00（台北時間）依最新前 40 大強弱榜執行 1/7 平滑調倉與新進榜開倉（目前維持 {e1_n_long} 多 / {e1_n_short} 空，每 4 小時巡邏停損與資費）。"

    # Engine 2 plain-language status
    e2_spot_checked_today = _taipei_date_str(e2.get("last_spot_rebal_utc")) == today_tp
    e2_parts: list[str] = []
    if e2_spot_buys or e2_spot_sells:
        seg = []
        if e2_spot_buys:
            seg.append(f"買進 {'、'.join(e2_spot_buys)}")
        if e2_spot_sells:
            seg.append(f"賣出 {'、'.join(e2_spot_sells)}")
        e2_parts.append(f"今日 12:00 現貨檢查{'，'.join(seg)}")
    elif e2_spot_checked_today:
        e2_parts.append(f"今日 12:00 現貨 50MA 檢查完成，持倉維持不變（現貨 {e2_n_spot} 檔）")
    else:
        e2_parts.append(f"等待今日 12:00（台北時間）執行前 10 大現貨 50MA 檢查（目前現貨 {e2_n_spot} 檔）")

    if e2_carry_changes:
        e2_parts.append(f"套利變動：{'、'.join(e2_carry_changes[:4])}")
    else:
        e2_parts.append(f"套利部位無變動（{e2_n_carry} / 5 槽，自由現金 {e2_free_cash_pct:.1f}%）")
    e2_status_zh = "；".join(e2_parts) + "。"

    # Overall headline
    if actions:
        e1_cnt = len(e1_today_trades)
        e2_cnt = len(e2_today_trades)
        segs = []
        if e1_cnt:
            segs.append(f"引擎一 {e1_cnt} 筆")
        if e2_cnt:
            segs.append(f"引擎二 {e2_cnt} 筆")
        headline_zh = f"今日（{today_tp}）共執行 {len(actions)} 筆操作（{'、'.join(segs)}），請見下方明細。"
    else:
        headline_zh = f"今日（{today_tp}）尚無新開倉或平倉動作；雙引擎每 4 小時正常巡邏中（引擎一維持 {e1_n_long} 多 / {e1_n_short} 空，引擎二現貨 {e2_n_spot} 檔、套利 {e2_n_carry} 檔）。"

    return {
        "date_taipei": today_tp,
        "updated_at_utc": now_iso,
        "updated_at_taipei": fmt_taipei(now_iso),
        "has_actions_today": len(actions) > 0,
        "actions_count": len(actions),
        "headline_zh": headline_zh,
        "engine1_status_zh": e1_status_zh,
        "engine2_status_zh": e2_status_zh,
        "actions": actions,
    }


def _compute_combined_mdd_pct(v2_points: list[dict[str, Any]], v2_start_eq: float) -> float:
    peak = max(1e-9, float(v2_start_eq))
    mdd = 0.0
    for pt in v2_points:
        eq = float(pt.get("total_equity_usd", v2_start_eq))
        if eq > peak:
            peak = eq
        dd = ((peak - eq) / peak * 100.0) if peak > 0 else 0.0
        if dd > mdd:
            mdd = dd
    return mdd


def _collect_v2_closed_positions(v2_state: dict[str, Any]) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Collect, format, and summarize all V2 closed positions across Engine 1 & Engine 2 (newest first)."""
    e1 = v2_state["engine1"]
    e2 = v2_state["engine2"]
    rows: list[dict[str, Any]] = []
    seen_keys: set[tuple[str, str, str]] = set()

    def _push(raw: dict[str, Any]) -> None:
        eng = str(raw.get("engine") or "")
        sym = str(raw.get("symbol") or "")
        exit_u = str(raw.get("exit_utc") or raw.get("ts_utc") or "")
        key = (eng, sym, exit_u)
        if key in seen_keys:
            return
        seen_keys.add(key)
        entry_u = raw.get("entry_utc")
        rows.append(
            {
                "engine": eng,
                "engine_zh": str(raw.get("engine_zh") or ("引擎一（強弱配對）" if eng == "engine1" else "引擎二（現貨＋套利）")),
                "symbol": sym,
                "side": str(raw.get("side") or ""),
                "side_zh": str(raw.get("side_zh") or raw.get("side") or "--"),
                "qty": raw.get("qty"),
                "entry_utc": entry_u,
                "entry_taipei": fmt_taipei(entry_u),
                "entry_px": raw.get("entry_px"),
                "exit_utc": exit_u,
                "exit_taipei": fmt_taipei(exit_u),
                "exit_px": raw.get("exit_px"),
                "holding_days": float(raw.get("holding_days") or 0.0),
                "close_reason": str(raw.get("close_reason") or ""),
                "close_reason_zh": str(raw.get("close_reason_zh") or ACTION_ZH_MAP.get(str(raw.get("close_reason") or ""), str(raw.get("close_reason") or "--"))),
                "realized_pnl_usd": (
                    None
                    if ("realized_pnl_usd" in raw and raw.get("realized_pnl_usd") is None)
                    else round(float(raw.get("realized_pnl_usd") or 0.0), 4)
                ),
                "realized_ret_pct": (
                    None
                    if ("realized_ret_pct" in raw and raw.get("realized_ret_pct") is None)
                    else round(float(raw.get("realized_ret_pct") or 0.0), 2)
                ),
                "funding_pnl_usd": round(float(raw.get("funding_pnl_usd") or 0.0), 4),
                "total_cost_usd": round(float(raw.get("total_cost_usd") or 0.0), 4),
                "entry_notional_usd": (
                    None
                    if raw.get("entry_notional_usd") is None
                    else round(float(raw.get("entry_notional_usd") or 0.0), 2)
                ),
                "close_type": raw.get("close_type") or "FULL",
                "closed_qty": raw.get("closed_qty") if raw.get("closed_qty") is not None else raw.get("qty"),
                "closed_notional_usd": raw.get("closed_notional_usd"),
                "fee_usd": raw.get("fee_usd"),
                "slip_usd": raw.get("slip_usd"),
            }
        )

    for rec in e1.get("closed_positions", []):
        _push(rec)
    for rec in e2.get("closed_positions", []):
        _push(rec)

    # Fallback for any pre-upgrade stop-loss or carry close events not yet in closed_positions
    for ev in e1.get("stop_events", []):
        entry_px = float(ev.get("entry_px") or 0.0)
        qty = float(ev.get("qty") or 0.0)
        entry_notl = abs(qty) * entry_px
        net_p = float(ev.get("net_pnl_usd") or 0.0)
        _push(
            {
                "engine": "engine1",
                "engine_zh": "引擎一（強弱配對）",
                "symbol": ev.get("symbol"),
                "side": "SHORT",
                "side_zh": "做空",
                "qty": qty,
                "entry_utc": None,
                "entry_px": entry_px,
                "exit_utc": ev.get("ts_utc"),
                "exit_px": ev.get("fill_px"),
                "holding_days": 0.0,
                "close_reason": "STOP_LOSS_S35",
                "close_reason_zh": "空單 -35% 硬停損",
                "realized_pnl_usd": net_p,
                "realized_ret_pct": (net_p / entry_notl * 100.0) if entry_notl > 1e-9 else 0.0,
                "funding_pnl_usd": float(ev.get("funding_pnl_usd") or 0.0),
                "total_cost_usd": float(ev.get("fee_usd") or 0.0) + float(ev.get("slip_usd") or 0.0),
                "entry_notional_usd": entry_notl,
            }
        )

    # Fallback for any pre-upgrade Engine 2 Spot MA50 exits or Carry closes not yet in closed_positions
    open_spot_tracker: dict[str, dict[str, Any]] = {}
    for tr in e2.get("trades", []):
        act = str(tr.get("action") or "")
        sym = str(tr.get("symbol") or "")
        spot_sym = str(tr.get("spot_symbol") or sym)
        ts_u = str(tr.get("ts_utc") or "")
        tr_cost = float(tr.get("fee_usd") or 0.0) + float(tr.get("slip_usd") or 0.0)
        if act == "SPOT_MA50_ENTRY":
            open_spot_tracker[sym] = {
                "symbol": spot_sym,
                "entry_utc": ts_u,
                "entry_px": float(tr.get("exec_px") or 0.0),
                "qty": float(tr.get("new_qty") or 0.0),
                "entry_cost_usd": tr_cost,
            }
        elif act == "SPOT_WEIGHT_ADJ" and sym in open_spot_tracker:
            op = open_spot_tracker[sym]
            old_q = float(op["qty"])
            new_q = float(tr.get("new_qty") or old_q)
            px = float(tr.get("exec_px") or op["entry_px"])
            if new_q > old_q and new_q > 1e-15:
                op["entry_px"] = (old_q * float(op["entry_px"]) + (new_q - old_q) * px) / new_q
                op["entry_cost_usd"] = float(op["entry_cost_usd"]) + tr_cost
            elif old_q > 1e-15:
                op["entry_cost_usd"] = float(op["entry_cost_usd"]) * (new_q / old_q)
            op["qty"] = new_q
        elif act == "SPOT_MA50_EXIT":
            op = open_spot_tracker.pop(sym, None)
            exit_px = float(tr.get("exec_px") or 0.0)
            old_q = float(tr.get("old_qty") or (op["qty"] if op else 0.0))
            entry_px = float(op["entry_px"]) if (op and op.get("entry_px")) else None
            entry_u = op["entry_utc"] if op else None
            entry_cost = float(op["entry_cost_usd"]) if op else 0.0
            tot_cost = entry_cost + tr_cost
            if entry_px is None:
                entry_notl = None
                net_p = None
                ret_p = None
            else:
                entry_notl = old_q * entry_px
                price_pnl = old_q * (exit_px - entry_px)
                net_p = price_pnl - tot_cost
                ret_p = (net_p / entry_notl * 100.0) if entry_notl > 1e-9 else 0.0
            hold_d = 0.0
            if entry_u and ts_u:
                try:
                    t0 = datetime.strptime(entry_u, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
                    t1 = datetime.strptime(ts_u, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
                    hold_d = max(0.0, round((t1 - t0).total_seconds() / 86400.0, 2))
                except Exception:
                    hold_d = 0.0
            _push(
                {
                    "engine": "engine2_spot",
                    "engine_zh": "引擎二（現貨 50MA）",
                    "symbol": spot_sym,
                    "side": "LONG",
                    "side_zh": "現貨買進",
                    "qty": round(old_q, 8),
                    "entry_utc": entry_u,
                    "entry_px": None if entry_px is None else round(entry_px, 8),
                    "exit_utc": ts_u,
                    "exit_px": round(exit_px, 8),
                    "holding_days": hold_d,
                    "close_reason": "SPOT_MA50_EXIT",
                    "close_reason_zh": "跌破 50 日均線賣出",
                    "close_type": "FULL",
                    "realized_pnl_usd": net_p,
                    "realized_ret_pct": ret_p,
                    "funding_pnl_usd": 0.0,
                    "total_cost_usd": tot_cost,
                    "entry_notional_usd": entry_notl,
                    "fee_usd": tr.get("fee_usd"),
                    "slip_usd": tr.get("slip_usd"),
                    "closed_qty": old_q,
                    "closed_notional_usd": old_q * exit_px,
                }
            )
        elif act.startswith("CARRY_CLOSE_"):
            net_p = float(tr.get("net_pnl_usd") or 0.0)
            s_px = float(tr.get("spot_px") or 0.0)
            qty = float(tr.get("qty") or 0.0)
            notl = qty * s_px
            _push(
                {
                    "engine": "engine2_carry",
                    "engine_zh": "引擎二（期現套利）",
                    "symbol": tr.get("symbol"),
                    "side": "CARRY",
                    "side_zh": "期現套利",
                    "qty": qty,
                    "entry_utc": None,
                    "entry_px": tr.get("entry_px"),
                    "exit_utc": tr.get("ts_utc"),
                    "exit_px": tr.get("exit_px") if tr.get("exit_px") is not None else s_px,
                    "holding_days": 0.0,
                    "close_reason": act,
                    "close_reason_zh": ACTION_ZH_MAP.get(act, act),
                    "realized_pnl_usd": net_p,
                    "realized_ret_pct": (net_p / notl * 100.0) if notl > 1e-9 else 0.0,
                    "funding_pnl_usd": float(tr.get("funding_pnl_usd") or 0.0),
                    "total_cost_usd": tr_cost,
                    "entry_notional_usd": notl,
                }
            )

    for rec in reconstruct_engine1_settlements(e1) + reconstruct_engine2_partials(e2):
        _push(enrich_closed_record(rec, close_type=rec.get("close_type")))

    rows.sort(key=lambda r: str(r.get("exit_utc") or ""), reverse=True)
    known = [r for r in rows if r.get("realized_pnl_usd") is not None]
    wins = sum(1 for r in known if float(r["realized_pnl_usd"]) > 0)
    losses = sum(1 for r in known if float(r["realized_pnl_usd"]) < 0)
    tot_pnl = round(sum(float(r["realized_pnl_usd"]) for r in known), 2)
    summary = {
        "total_count": len(rows),
        "engine1_count": sum(1 for r in rows if r["engine"] == "engine1"),
        "engine2_count": sum(1 for r in rows if r["engine"].startswith("engine2")),
        "win_count": wins,
        "loss_count": losses,
        "total_realized_pnl_usd": tot_pnl,
    }
    return rows, summary


def build_v2_dashboard_payload(v2_state: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    """Build clean Traditional Chinese (Taiwan) frontend payload for Upper Main Account (Dual Engines)."""
    now = now_utc.astimezone(timezone.utc)
    now_iso = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    next_u, next_tp = compute_next_4h_run(now)

    handoff = v2_state["v1_handoff"]
    e1 = v2_state["engine1"]
    e2 = v2_state["engine2"]

    e1_init = float(e1["initial_equity_usd"])
    e1_eq = float(e1["equity_usd"])
    e1_pnl = e1_eq - e1_init
    e1_ret_pct = (e1_pnl / e1_init * 100.0) if e1_init > 0 else 0.0

    e2_init = float(e2["initial_equity_usd"])
    e2_eq = float(e2["equity_usd"])
    e2_pnl = e2_eq - e2_init
    e2_ret_pct = (e2_pnl / e2_init * 100.0) if e2_init > 0 else 0.0

    v1_init = float(handoff.get("v1_initial_capital_usd", 100000.0))
    v2_start_eq = float(handoff["v2_start_equity_usd"])
    total_eq = e1_eq + e2_eq
    v2_pnl = total_eq - v2_start_eq
    v2_ret_pct = (v2_pnl / v2_start_eq * 100.0) if v2_start_eq > 0 else 0.0
    since_day1_ret_pct = ((total_eq / v1_init) - 1.0) * 100.0 if v1_init > 0 else 0.0

    acct_errs = verify_all_v2_accounting(v2_state)

    # Engine 1 positions table
    e1_positions_out: list[dict[str, Any]] = []
    e1_long_notl = 0.0
    e1_short_notl = 0.0
    e1_unreal_pnl = 0.0
    for sym, p in sorted(e1["positions"].items(), key=lambda kv: (0 if kv[1]["side"] == "LONG" else 1, -abs(kv[1]["qty"] * kv[1]["last_mark"]))):
        qty = float(p["qty"])
        mark = float(p["last_mark"])
        entry = float(p["entry_px"])
        notl = abs(qty * mark)
        if qty > 0:
            e1_long_notl += notl
        else:
            e1_short_notl += notl
        price_unreal_pnl = qty * (mark - entry)
        acc_funding = float(p.get("acc_funding_usd", 0.0))
        entry_cost = float(p.get("entry_cost_usd", 0.0))
        unreal_pnl = price_unreal_pnl + acc_funding - entry_cost
        e1_unreal_pnl += unreal_pnl
        ret_pct = ((mark / entry - 1.0) * 100.0 if qty > 0 else (1.0 - mark / entry) * 100.0) if entry > 0 else 0.0
        stop_px = p.get("stop_px")
        dist_to_sl_pct = ((float(stop_px) / mark - 1.0) * 100.0) if (stop_px and mark > 0) else None
        e1_positions_out.append(
            {
                "symbol": sym,
                "side": p["side"],
                "side_zh": "做多" if p["side"] == "LONG" else "做空",
                "qty": round(qty, 8),
                "entry_px": round(entry, 8),
                "mark_px": round(mark, 8),
                "stop_px": round(float(stop_px), 8) if stop_px is not None else None,
                "dist_to_sl_pct": round(dist_to_sl_pct, 2) if dist_to_sl_pct is not None else None,
                "notional_usd": round(notl, 2),
                "weight_of_equity_pct": round((notl / e1_eq * 100.0) if e1_eq > 0 else 0.0, 2),
                "price_unrealized_pnl_usd": round(price_unreal_pnl, 2),
                "entry_cost_usd": round(entry_cost, 4),
                "unrealized_pnl_usd": round(unreal_pnl, 2),
                "unrealized_ret_pct": round(ret_pct, 2),
                "acc_funding_usd": round(acc_funding, 4),
                "entry_utc": p.get("entry_utc"),
                "entry_taipei": fmt_taipei(p.get("entry_utc")),
            }
        )

    e1_gross_notl = e1_long_notl + e1_short_notl
    e1_eff_lev = (e1_gross_notl / e1_eq) if e1_eq > 0 else 0.0

    # Engine 2 spot & carry positions tables
    ma_by_sym = {
        c["symbol"]: c
        for c in (e2.get("last_spot_meta", {}).get("coin_checks") or [])
        if isinstance(c, dict) and "symbol" in c
    }
    carry_diag_by_sym = {
        c["symbol"]: c
        for c in (e2.get("last_carry_meta", {}).get("candidates") or [])
        if isinstance(c, dict) and "symbol" in c
    }

    e2_spot_out: list[dict[str, Any]] = []
    e2_spot_notl = 0.0
    e2_spot_unreal_pnl = 0.0
    for sym, p in sorted(e2["spot_positions"].items(), key=lambda kv: -(kv[1]["qty"] * kv[1]["last_px"])):
        qty = float(p["qty"])
        entry = float(p["entry_px"])
        mark = float(p["last_px"])
        notl = qty * mark
        e2_spot_notl += notl
        price_unreal_pnl = qty * (mark - entry)
        entry_cost = float(p.get("entry_cost_usd", 0.0))
        unreal_pnl = price_unreal_pnl - entry_cost
        e2_spot_unreal_pnl += unreal_pnl
        ret_pct = ((mark / entry - 1.0) * 100.0) if entry > 0 else 0.0
        ma_info = ma_by_sym.get(sym, {})
        e2_spot_out.append(
            {
                "symbol": sym,
                "spot_symbol": p.get("spot_symbol", sym),
                "qty": round(qty, 8),
                "entry_px": round(entry, 8),
                "mark_px": round(mark, 8),
                "ma50": ma_info.get("ma50"),
                "notional_usd": round(notl, 2),
                "weight_of_equity_pct": round((notl / e2_eq * 100.0) if e2_eq > 0 else 0.0, 2),
                "price_unrealized_pnl_usd": round(price_unreal_pnl, 2),
                "entry_cost_usd": round(entry_cost, 4),
                "unrealized_pnl_usd": round(unreal_pnl, 2),
                "unrealized_ret_pct": round(ret_pct, 2),
                "entry_utc": p.get("entry_utc"),
                "entry_taipei": fmt_taipei(p.get("entry_utc")),
            }
        )

    e2_carry_out: list[dict[str, Any]] = []
    e2_carry_spot_notl = 0.0
    e2_carry_perp_notl = 0.0
    e2_carry_unreal_pnl = 0.0
    for sym, p in sorted(e2["carry_positions"].items(), key=lambda kv: -(kv[1]["qty"] * kv[1]["last_spot_px"])):
        qty = float(p["qty"])
        s_px = float(p["last_spot_px"])
        p_px = float(p["last_perp_px"])
        s_notl = qty * s_px
        p_notl = qty * p_px
        e2_carry_spot_notl += s_notl
        e2_carry_perp_notl += p_notl
        basis_pct = ((p_px - s_px) / s_px * 100.0) if s_px > 0 else 0.0
        basis_pnl = float(p.get("acc_spot_pnl_usd", 0.0)) + float(p.get("acc_perp_pnl_usd", 0.0))
        acc_funding = float(p.get("acc_funding_usd", 0.0))
        carry_cost = float(p.get("entry_cost_usd", 0.0)) + float(p.get("rebal_cost_usd", 0.0))
        open_carry_unreal = basis_pnl + acc_funding - carry_cost
        e2_carry_unreal_pnl += open_carry_unreal
        diag = carry_diag_by_sym.get(sym, {})
        e2_carry_out.append(
            {
                "symbol": sym,
                "spot_symbol": p.get("spot_symbol"),
                "price_mult": p.get("price_mult", 1.0),
                "qty": round(qty, 8),
                "entry_spot_px": round(float(p["entry_spot_px"]), 8),
                "entry_perp_px": round(float(p["entry_perp_px"]), 8),
                "last_spot_px": round(s_px, 8),
                "last_perp_px": round(p_px, 8),
                "basis_pct": round(basis_pct, 4),
                "notional_usd": round(0.5 * (s_notl + p_notl), 2),
                "weight_of_equity_pct": round((s_notl / e2_eq * 100.0) if e2_eq > 0 else 0.0, 2),
                "avg_7d_rate_8h_pct": round(float(diag.get("avg_7d_rate_8h", p.get("entry_avg_8h", 0.0))) * 100.0, 4),
                "acc_funding_usd": round(acc_funding, 4),
                "basis_pnl_usd": round(basis_pnl, 4),
                "entry_cost_usd": round(carry_cost, 4),
                "unrealized_pnl_usd": round(open_carry_unreal, 2),
                "entry_utc": p.get("entry_utc"),
                "entry_taipei": fmt_taipei(p.get("entry_utc")),
            }
        )

    e2_carry_notl = 0.5 * (e2_carry_spot_notl + e2_carry_perp_notl)
    e2_free_cash = max(0.0, e2_eq - e2_spot_notl - e2_carry_spot_notl)
    e2_util_pct = ((e2_spot_notl + e2_carry_spot_notl) / e2_eq * 100.0) if e2_eq > 0 else 0.0

    # Exact Realized + Unrealized PnL decomposition (both V2-start and Day-1-start, cent-exact identity)
    e1_pnl_r = round(e1_pnl, 2)
    e1_unreal_r = round(e1_unreal_pnl, 2)
    e1_real_r = round(e1_pnl_r - e1_unreal_r, 2)

    e2_pnl_r = round(e2_pnl, 2)
    e2_unreal_r = round(e2_spot_unreal_pnl + e2_carry_unreal_pnl, 2)
    e2_real_r = round(e2_pnl_r - e2_unreal_r, 2)

    v2_pnl_r = round(v2_pnl, 2)
    v2_unreal_r = round(e1_unreal_pnl + e2_spot_unreal_pnl + e2_carry_unreal_pnl, 2)
    v2_real_r = round(v2_pnl_r - v2_unreal_r, 2)

    since_day1_pnl = total_eq - v1_init
    since_day1_pnl_r = round(since_day1_pnl, 2)
    since_day1_real_r = round(since_day1_pnl_r - v2_unreal_r, 2)

    # Continuous Day-1 -> V1 Settlement -> V2 Equity Curve (glitch-filtered)
    v1_pts = filter_equity_glitches(v2_state.get("v1_equity_points", []))
    v2_pts = v2_state.get("v2_equity_points", [])
    all_curve_pts = filter_equity_glitches(v1_pts + v2_pts)

    v2_mdd_pct = _compute_combined_mdd_pct(v2_pts, v2_start_eq)
    today_summary = build_today_summary(v2_state, now)
    e1_momentum_board = list(e1.get("latest_momentum_board") or [])
    e2_ma50_board = list(e2.get("latest_ma50_board") or [])
    closed_positions, closed_summary = _collect_v2_closed_positions(v2_state)

    return {
        "version": "2.0",
        "updated_at_utc": now_iso,
        "updated_at_taipei": fmt_taipei(now_iso),
        "next_scheduled_utc": next_u,
        "next_scheduled_taipei": next_tp,
        "today_summary": today_summary,
        "engine1_momentum_board": e1_momentum_board,
        "engine2_ma50_board": e2_ma50_board,
        "closed_positions": closed_positions,
        "closed_positions_summary": closed_summary,
        "v1_handoff": {
            "v1_start_ts_utc": handoff.get("v1_start_ts_utc"),
            "v1_start_taipei": fmt_taipei(handoff.get("v1_start_ts_utc")),
            "v1_settled_at_utc": handoff.get("v1_settled_at_utc"),
            "v1_settled_taipei": fmt_taipei(handoff.get("v1_settled_at_utc")),
            "v1_initial_capital_usd": round(v1_init, 2),
            "v1_final_equity_usd": round(v2_start_eq, 2),
            "v1_realized_pnl_usd": round(v2_start_eq - v1_init, 2),
            "v1_return_pct": round(((v2_start_eq / v1_init) - 1.0) * 100.0, 2) if v1_init > 0 else 0.0,
            "v1_settled_positions_count": int(handoff.get("settled_positions_count", 0)),
            "archive_path": "archive/v1/",
            "transition_label": "V1 → V2 策略改版分界線",
        },
        "summary": {
            "total_equity_usd": round(total_eq, 2),
            "v1_initial_capital_usd": round(v1_init, 2),
            "v2_start_equity_usd": round(v2_start_eq, 2),
            "v2_net_pnl_usd": v2_pnl_r,
            "v2_return_pct": round(v2_ret_pct, 2),
            "v2_realized_pnl_usd": v2_real_r,
            "v2_unrealized_pnl_usd": v2_unreal_r,
            "since_day1_net_pnl_usd": since_day1_pnl_r,
            "since_day1_return_pct": round(since_day1_ret_pct, 2),
            "since_day1_realized_pnl_usd": since_day1_real_r,
            "since_day1_unrealized_pnl_usd": v2_unreal_r,
            "v2_max_drawdown_pct": round(v2_mdd_pct, 2),
            "engine1_equity_usd": round(e1_eq, 2),
            "engine2_equity_usd": round(e2_eq, 2),
            "total_funding_pnl_usd": round(float(e1["cum_funding_pnl_usd"]) + float(e2["cum_carry_funding_pnl_usd"]), 4),
            "total_fee_usd": round(float(e1["cum_fee_usd"]) + float(e2["cum_fee_usd"]), 4),
            "total_slip_usd": round(float(e1["cum_slip_usd"]) + float(e2["cum_slip_usd"]), 4),
            "accounting_errors": acct_errs,
        },
        "equity_curve": {
            "transition_marker": {
                "ts_utc": handoff.get("v1_settled_at_utc"),
                "taipei": fmt_taipei(handoff.get("v1_settled_at_utc")),
                "label": "V1 → V2 策略改版分界線",
                "v1_final_equity_usd": round(v2_start_eq, 2),
            },
            "points": all_curve_pts,
        },
        "engine1": {
            "name_zh": "加密強弱配對合約（每日 1/7 平滑）",
            "rebalance_mode": "daily_smooth_1_7",
            "subtitle_zh": "50% 本金｜Gate.io 永續前 40 大、多 8 強空 8 弱目標、每日 12:00（台北時間）1/7 平滑開倉與調倉、空單 -35% 硬停損",
            "initial_equity_usd": round(e1_init, 2),
            "equity_usd": round(e1_eq, 2),
            "net_pnl_usd": e1_pnl_r,
            "realized_pnl_usd": e1_real_r,
            "unrealized_pnl_usd": e1_unreal_r,
            "return_pct": round(e1_ret_pct, 2),
            "max_drawdown_pct": round(float(e1["max_drawdown_pct"]), 2),
            "week_leverage": round(float(e1["current_week_leverage"]), 3),
            "vol_warmup_days": len(e1.get("unscaled_1x", {}).get("daily_returns", [])),
            "ref_vol_28d_pct": round(float(e1["current_ref_vol_28d"]) * 100.0, 2) if e1.get("current_ref_vol_28d") is not None else None,
            "long_notional_usd": round(e1_long_notl, 2),
            "short_notional_usd": round(e1_short_notl, 2),
            "gross_notional_usd": round(e1_gross_notl, 2),
            "eff_leverage": round(e1_eff_lev, 3),
            "n_long": sum(1 for p in e1_positions_out if p["side"] == "LONG"),
            "n_short": sum(1 for p in e1_positions_out if p["side"] == "SHORT"),
            "cum_price_pnl_usd": round(float(e1["cum_price_pnl_usd"]), 4),
            "cum_funding_pnl_usd": round(float(e1["cum_funding_pnl_usd"]), 4),
            "cum_fee_usd": round(float(e1["cum_fee_usd"]), 4),
            "cum_slip_usd": round(float(e1["cum_slip_usd"]), 4),
            "last_rebal_utc": e1.get("last_rebal_utc"),
            "last_rebal_taipei": fmt_taipei(e1.get("last_rebal_utc")),
            "positions": e1_positions_out,
            "recent_trades": list(reversed(e1.get("trades", [])[-40:])),
            "trade_history": list(reversed(e1.get("trades", [])[-500:])),
            "recent_funding": list(reversed(e1.get("funding_events", [])[-40:])),
            "funding_history": list(reversed(e1.get("funding_events", [])[-1000:])),
            "stop_events": list(reversed(e1.get("stop_events", [])[-20:])),
            "selection_meta": e1.get("last_selection_meta", {}),
        },
        "engine2": {
            "name_zh": "加密現貨 50 日均線＋閒錢套利",
            "subtitle_zh": "50% 本金｜前 10 大真實現貨每日 12:00（台北時間）站上 50 日均線持有、空手閒錢自動投入 180 天老幣期現套利",
            "initial_equity_usd": round(e2_init, 2),
            "equity_usd": round(e2_eq, 2),
            "net_pnl_usd": e2_pnl_r,
            "realized_pnl_usd": e2_real_r,
            "unrealized_pnl_usd": e2_unreal_r,
            "return_pct": round(e2_ret_pct, 2),
            "max_drawdown_pct": round(float(e2["max_drawdown_pct"]), 2),
            "vt_scale": round(float(e2["current_vt_scale"]), 3),
            "vol_warmup_days": len(e2.get("unscaled_spot_1x", {}).get("daily_returns", [])),
            "ref_vol_28d_pct": round(float(e2["current_ref_vol_28d"]) * 100.0, 2) if e2.get("current_ref_vol_28d") is not None else None,
            "spot_notional_usd": round(e2_spot_notl, 2),
            "spot_pct_equity": round((e2_spot_notl / e2_eq * 100.0) if e2_eq > 0 else 0.0, 2),
            "carry_notional_usd": round(e2_carry_notl, 2),
            "carry_pct_equity": round((e2_carry_spot_notl / e2_eq * 100.0) if e2_eq > 0 else 0.0, 2),
            "free_cash_usd": round(e2_free_cash, 2),
            "free_cash_pct": round((e2_free_cash / e2_eq * 100.0) if e2_eq > 0 else 0.0, 2),
            "total_utilization_pct": round(e2_util_pct, 2),
            "n_spot": len(e2_spot_out),
            "n_carry": len(e2_carry_out),
            "cum_spot_trend_pnl_usd": round(float(e2["cum_spot_trend_pnl_usd"]), 4),
            "cum_carry_basis_pnl_usd": round(float(e2["cum_carry_spot_pnl_usd"]) + float(e2["cum_carry_perp_pnl_usd"]), 4),
            "cum_carry_funding_pnl_usd": round(float(e2["cum_carry_funding_pnl_usd"]), 4),
            "cum_fee_usd": round(float(e2["cum_fee_usd"]), 4),
            "cum_slip_usd": round(float(e2["cum_slip_usd"]), 4),
            "last_spot_rebal_utc": e2.get("last_spot_rebal_utc"),
            "last_spot_rebal_taipei": fmt_taipei(e2.get("last_spot_rebal_utc")),
            "spot_positions": e2_spot_out,
            "carry_positions": e2_carry_out,
            "spot_checks": e2.get("last_spot_meta", {}).get("coin_checks", []),
            "carry_candidates": e2.get("last_carry_meta", {}).get("candidates", []),
            "recent_trades": list(reversed(e2.get("trades", [])[-40:])),
            "trade_history": list(reversed(e2.get("trades", [])[-500:])),
            "recent_funding": list(reversed(e2.get("funding_events", [])[-40:])),
            "funding_history": list(reversed(e2.get("funding_events", [])[-1000:])),
            "cb_events": list(reversed(e2.get("cb_events", [])[-20:])),
        },
    }


def build_pk_twd_payload(pk_state: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    """Build clean Traditional Chinese (Taiwan) frontend payload for Lower Monthly NT$10,000 PK Board."""
    now_iso = now_utc.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    ordered_ids = ("p1_weekly_ls", "p2_spot_carry", "p3_0050", "p4_7030", "ref_dual_5050")
    contestants_list: list[dict[str, Any]] = []
    for cid in ordered_ids:
        rec = pk_state["contestants"][cid]
        meta = CONTESTANT_META[cid]
        last_contrib = rec["contributions"][-1] if rec.get("contributions") else None
        contestants_list.append(
            {
                "id": cid,
                "rank_label": meta["rank_label"],
                "name_zh": meta["name_zh"],
                "short_name_zh": meta["short_name_zh"],
                "description_zh": meta["description_zh"],
                "is_reference": meta["is_reference"],
                "color": meta["color"],
                "cumulative_invested_twd": round(float(rec["cumulative_invested_twd"]), 2),
                "market_value_twd": round(float(rec["market_value_twd"]), 2),
                "net_pnl_twd": round(float(rec["net_pnl_twd"]), 2),
                "return_on_cost_pct": round(float(rec["return_on_cost_pct"]), 2),
                "xirr_pct": round(float(rec["xirr_pct"]), 2) if rec.get("xirr_pct") is not None else None,
                "max_drawdown_pct": round(float(rec["max_drawdown_pct"]), 2),
                "cum_fees_and_tax_twd": round(float(rec.get("cum_fees_and_tax_twd", 0.0)), 2),
                "cum_dividends_twd": round(float(rec.get("cum_dividends_twd", 0.0)), 2),
                "contributions_count": len(rec.get("contributions", [])),
                "last_contribution": last_contrib,
                "rebalance_events": rec.get("rebalance_events", []),
                "holdings": {
                    k: round(float(rec[k]), 6)
                    for k in ("units", "units_e1", "units_e2", "shares_0050", "shares_00631L")
                    if k in rec
                },
            }
        )

    return {
        "title_zh": "每月 NT$10,000 四選手定期定額 PK 看板",
        "subtitle_zh": "統一新台幣（TWD）計價｜上線首月即刻投入 NT$10,000 起跑，後續每月 1 號（台股遇假日順延至首交易日）同步加碼 NT$10,000；嚴格分離本金投入與真實投資損益。",
        "currency": "TWD",
        "monthly_amount_twd": float(pk_state.get("monthly_amount_twd", 10000.0)),
        "started_date_taipei": pk_state.get("started_date_taipei"),
        "contributed_months": pk_state.get("contributed_months", []),
        "months_count": len(pk_state.get("contributed_months", [])),
        "updated_at_utc": now_iso,
        "updated_at_taipei": fmt_taipei(now_iso),
        "latest_quotes": pk_state.get("latest_quotes", {}),
        "contestants": contestants_list,
        "daily_series": pk_state.get("daily_series", []),
    }


def save_v2_outputs(out_dir: Path, v2_state: dict[str, Any], now_utc: datetime) -> tuple[dict[str, Any], dict[str, Any]]:
    """Verify accounting, persist v2_state.json + v2_dashboard.json + v2_pk_twd.json + compatible equity_curve.json."""
    verify_all_v2_accounting(v2_state)
    dashboard = build_v2_dashboard_payload(v2_state, now_utc)
    pk_payload = build_pk_twd_payload(v2_state["pk_twd"], now_utc)

    write_json_atomic(out_dir / "v2_state.json", v2_state)
    write_json_atomic(out_dir / "v2_dashboard.json", dashboard)
    write_json_atomic(out_dir / "v2_pk_twd.json", pk_payload)

    # Also keep equity_curve.json updated with continuous Day-1 -> V1->V2 marker -> V2 points
    write_json_atomic(
        out_dir / "equity_curve.json",
        {
            "updated_at_utc": dashboard["updated_at_utc"],
            "version": "2.0",
            "transition_marker": dashboard["equity_curve"]["transition_marker"],
            "points": dashboard["equity_curve"]["points"],
        },
    )

    # Append lightweight V2 4h snapshot log for immutable audit trail
    snap_dir = out_dir / "v2_equity_snapshots"
    snap_dir.mkdir(parents=True, exist_ok=True)
    month_key = dashboard["updated_at_utc"][:7]
    snap_line = {
        "ts_utc": dashboard["updated_at_utc"],
        "total_equity_usd": dashboard["summary"]["total_equity_usd"],
        "engine1_equity_usd": dashboard["summary"]["engine1_equity_usd"],
        "engine2_equity_usd": dashboard["summary"]["engine2_equity_usd"],
    }
    with (snap_dir / f"{month_key}.jsonl").open("a", encoding="utf-8") as f:
        f.write(json.dumps(snap_line, ensure_ascii=False) + "\n")

    return dashboard, pk_payload
