"""Standardized strategy ledger payloads for the Strategy Zone frontend."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
from typing import Any

from src.strategy_desk.paper_book import engine_keys, unrealized_pnl as book_unrealized, verify_book_accounting
from src.strategy_desk.settlement import collect_us_closed_positions
from src.strategy_desk.symbols import SYMBOL_ZH as EXTRA_SYMBOL_ZH
from src.strategy_desk.us_allweather import SYMBOL_ZH, unrealized_pnl, verify_accounting
from src.v2.state_io import ACTION_ZH_MAP

SYMBOL_ZH = {**EXTRA_SYMBOL_ZH, **SYMBOL_ZH}

TAIPEI_TZ = timezone(timedelta(hours=8))


def fmt_taipei(iso_utc: str | None) -> str:
    if not iso_utc:
        return "--"
    try:
        dt = datetime.strptime(iso_utc, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        return dt.astimezone(TAIPEI_TZ).strftime("%Y/%m/%d %H:%M")
    except Exception:
        return str(iso_utc)


def _mdd_from_curve(points: list[dict[str, Any]], key: str = "equity_usd") -> float:
    peak = None
    mdd = 0.0
    for p in points:
        eq = float(p.get(key) or p.get("total_equity_usd") or 0.0)
        if eq <= 0:
            continue
        peak = eq if peak is None else max(peak, eq)
        dd = (peak - eq) / peak * 100.0
        mdd = max(mdd, dd)
    return mdd


def _position_rows(engine_key: str, engine: dict[str, Any], engine_eq: float, total_eq: float) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for sym, p in sorted(engine.get("positions", {}).items(), key=lambda kv: -(float(kv[1]["qty"]) * float(kv[1]["last_px"]))):
        qty = float(p["qty"])
        last = float(p["last_px"])
        avg = float(p["avg_px"])
        mv = qty * last
        price_upnl = qty * (last - avg)
        entry_cost = float(p.get("entry_cost_usd") or 0.0)
        upnl = price_upnl - entry_cost
        rows.append(
            {
                "engine": engine_key,
                "engine_zh": "引擎 A" if engine_key == "engine_a" else "引擎 B",
                "symbol": sym,
                "name_zh": SYMBOL_ZH.get(sym, sym),
                "side": "LONG",
                "side_zh": "做多",
                "qty": round(qty, 6),
                "avg_px": round(avg, 4),
                "last_px": round(last, 4),
                "market_value_usd": round(mv, 2),
                "weight_pct": round((mv / total_eq * 100.0) if total_eq > 0 else 0.0, 2),
                "engine_weight_pct": round((mv / engine_eq * 100.0) if engine_eq > 0 else 0.0, 2),
                "price_unrealized_pnl_usd": round(price_upnl, 2),
                "entry_cost_usd": round(entry_cost, 4),
                "unrealized_pnl_usd": round(upnl, 2),
                "unrealized_ret_pct": round(((last / avg) - 1.0) * 100.0, 2) if avg > 0 else 0.0,
                "entry_date": p.get("entry_date"),
                "entry_utc": p.get("entry_utc") or p.get("entry_date"),
                "exit_rule_zh": p.get("exit_rule_zh"),
            }
        )
    cash = float(engine.get("cash_usd") or 0.0)
    if cash > 1.0:
        rows.append(
            {
                "engine": engine_key,
                "engine_zh": "引擎 A" if engine_key == "engine_a" else "引擎 B",
                "symbol": "CASH",
                "name_zh": "現金",
                "side": "CASH",
                "side_zh": "現金",
                "qty": round(cash, 2),
                "avg_px": 1.0,
                "last_px": 1.0,
                "market_value_usd": round(cash, 2),
                "weight_pct": round((cash / total_eq * 100.0) if total_eq > 0 else 0.0, 2),
                "engine_weight_pct": round((cash / engine_eq * 100.0) if engine_eq > 0 else 0.0, 2),
                "unrealized_pnl_usd": 0.0,
                "unrealized_ret_pct": 0.0,
                "entry_date": None,
            }
        )
    return rows


def build_us_allweather_ledger(state: dict[str, Any], cfg: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    now_iso = now_utc.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    verify_accounting(state)
    init_cap = float(state["initial_capital_usd"])
    equity = float(state["equity_usd"])
    pnl = equity - init_cap
    ret = (pnl / init_cap * 100.0) if init_cap > 0 else 0.0
    ea = state["engine_a"]
    eb = state["engine_b"]
    ea_eq = float(ea["equity_usd"])
    eb_eq = float(eb["equity_usd"])
    positions = _position_rows("engine_a", ea, ea_eq, equity) + _position_rows("engine_b", eb, eb_eq, equity)
    n_pos = sum(1 for r in positions if r["symbol"] != "CASH")
    curve = state.get("equity_points") or []
    spark = [{"t": p.get("date") or p.get("ts_utc"), "equity": p["equity_usd"]} for p in curve]
    bt = cfg.get("backtest_reference") or {}
    trades = list(reversed(state.get("trades") or []))[:80]
    pending = state.get("pending")

    rules = {
        "summary_zh": (
            "全美股 ETF、零槓桿。資金一半做 5 檔跨資產動能輪動，一半做多指數短期超跌反彈；"
            "每月第一個美股交易日把兩邊資金拉回 50/50。單邊交易成本 3 bps。"
        ),
        "allocation_zh": "50% 引擎 A ＋ 50% 引擎 B；每月第一個美股交易日執行跨引擎再平衡。",
        "engine_a_zh": (
            "標的池：黃金 GLD、大宗商品 DBC、美股 SPY、台灣 EWT、長天期美債 TLT，外加超短債 BIL。"
            "每日收盤計算 20 日波動調整動能（20 日報酬 ÷ 20 日已實現波動率），須同時站上 60 日均線且動能為正才合格，只取最強 1 檔。"
            "若無合格標的，BIL 近 60 日報酬大於 0.25% 則停泊 BIL，否則留現金。"
            "每日以 1/5 平滑調倉，權重變動小於 2% 不交易，次日開盤執行。"
        ),
        "engine_b_zh": (
            "標的池：SPY、QQQ、IWM、EWT，外加超短債 BIL。"
            "收盤站上 200 日均線且 RSI(2) < 10，次日開盤進場；最多同時 2 檔，每檔佔引擎 B 一半資金，RSI 較低者優先。"
            "收盤站上 5 日均線則次日開盤出場。空手資金同樣依 BIL 60 日報酬規則停泊或留現金。"
        ),
        "execution_zh": "訊號只用已收盤日線，避免未來函數；成交價取次一美股交易日開盤價，並扣除單邊 3 bps 成本。啟動日若美股尚未收盤，先以最近已收盤價寫入初始持倉。",
        "backtest_reference": {
            "label_zh": bt.get("label_zh"),
            "is_period": bt.get("is_period"),
            "is_cagr_pct": bt.get("is_cagr_pct"),
            "is_mdd_pct": bt.get("is_mdd_pct"),
            "is_sharpe": bt.get("is_sharpe"),
            "oos_period": bt.get("oos_period"),
            "oos_cagr_pct": bt.get("oos_cagr_pct"),
            "oos_mdd_pct": bt.get("oos_mdd_pct"),
            "oos_sharpe": bt.get("oos_sharpe"),
            "full_mdd_pct": bt.get("full_mdd_pct"),
            "note_zh": "以上為歷史嚴格回測參考，不是本模擬實盤帳本的績效。",
        },
    }

    total_realized = float(ea.get("realized_pnl_usd") or 0.0) + float(eb.get("realized_pnl_usd") or 0.0)
    total_unrealized = unrealized_pnl(ea) + unrealized_pnl(eb)
    return {
        "schema": "strategy_ledger_v1",
        "id": cfg["strategy_id"],
        "name_zh": cfg["name_zh"],
        "subtitle_zh": cfg.get("subtitle_zh"),
        "style_badge_zh": cfg.get("style_badge_zh"),
        "market_tags_zh": ["美股 ETF", "跨資產", "零槓桿"],
        "status_zh": "模擬實盤追蹤中",
        "currency": "USD",
        "started_date": state.get("started_date"),
        "initial_capital_usd": round(init_cap, 2),
        "equity_usd": round(equity, 2),
        "pnl_usd": round(pnl, 2),
        "realized_pnl_usd": round(total_realized, 2),
        "unrealized_pnl_usd": round(total_unrealized, 2),
        "return_pct": round(ret, 2),
        "max_drawdown_pct": round(float(state.get("max_drawdown_pct") or 0.0), 2),
        "n_positions": n_pos,
        "cash_usd": round(float(state.get("cash_usd") or 0.0), 2),
        "updated_at_utc": now_iso,
        "updated_at_taipei": fmt_taipei(now_iso),
        "last_bar_date": state.get("last_bar_date"),
        "launch_fill_note_zh": state.get("launch_fill_note_zh") or "",
        "sparkline": spark,
        "equity_curve": curve,
        "positions": positions,
        "engines": [
            {
                "id": "engine_a",
                "name_zh": ea.get("name_zh"),
                "allocation_pct": 50,
                "equity_usd": round(ea_eq, 2),
                "cash_usd": round(float(ea.get("cash_usd") or 0.0), 2),
                "unrealized_pnl_usd": round(unrealized_pnl(ea), 2),
                "realized_pnl_usd": round(float(ea.get("realized_pnl_usd") or 0.0), 2),
                "weights": {k: round(v, 4) for k, v in (ea.get("weights") or {}).items()},
                "target_weights": ea.get("target_weights") or {},
                "signal": ea.get("last_signal") or {},
            },
            {
                "id": "engine_b",
                "name_zh": eb.get("name_zh"),
                "allocation_pct": 50,
                "equity_usd": round(eb_eq, 2),
                "cash_usd": round(float(eb.get("cash_usd") or 0.0), 2),
                "unrealized_pnl_usd": round(unrealized_pnl(eb), 2),
                "realized_pnl_usd": round(float(eb.get("realized_pnl_usd") or 0.0), 2),
                "weights": {k: round(v, 4) for k, v in (eb.get("weights") or {}).items()},
                "target_weights": eb.get("target_weights") or {},
                "signal": eb.get("last_signal") or {},
            },
        ],
        "pending": pending,
        "trades": trades,
        "trade_history": list(reversed(state.get("trades") or []))[:500],
        "closed_positions": collect_us_closed_positions(state.get("trades") or []),
        "rules": rules,
        "accounting_ok": True,
    }


def build_crypto_v2_ledger(dashboard: dict[str, Any]) -> dict[str, Any]:
    """Map existing crypto V2 continuous book into the standard strategy ledger. Never resets equity."""
    summary = dashboard.get("summary") or {}
    curve_obj = dashboard.get("equity_curve") or {}
    points = curve_obj.get("points") or []
    init_cap = float(summary.get("v1_initial_capital_usd") or 100000.0)
    equity = float(summary.get("total_equity_usd") or 0.0)
    pnl = float(summary.get("since_day1_net_pnl_usd") if summary.get("since_day1_net_pnl_usd") is not None else (equity - init_cap))
    ret = float(summary.get("since_day1_return_pct") if summary.get("since_day1_return_pct") is not None else ((equity / init_cap - 1.0) * 100.0 if init_cap else 0.0))
    mdd = _mdd_from_curve(points, "total_equity_usd")
    e1 = dashboard.get("engine1") or {}
    e2 = dashboard.get("engine2") or {}

    positions: list[dict[str, Any]] = []
    for p in e1.get("positions") or []:
        positions.append(
            {
                "engine": "engine1",
                "engine_zh": "引擎一｜強弱配對合約",
                "symbol": p.get("symbol"),
                "name_zh": p.get("symbol"),
                "side": p.get("side"),
                "side_zh": p.get("side_zh") or ("做多" if p.get("side") == "LONG" else "做空"),
                "qty": p.get("qty"),
                "avg_px": p.get("entry_px"),
                "last_px": p.get("mark_px"),
                "market_value_usd": p.get("notional_usd"),
                "weight_pct": round((float(p.get("notional_usd") or 0.0) / equity * 100.0) if equity else 0.0, 2),
                "unrealized_pnl_usd": p.get("unrealized_pnl_usd"),
                "unrealized_ret_pct": p.get("unrealized_ret_pct"),
                "stop_px": p.get("stop_px"),
                "dist_to_sl_pct": p.get("dist_to_sl_pct"),
                "acc_funding_usd": p.get("acc_funding_usd"),
                "entry_utc": p.get("entry_utc"),
                "entry_taipei": p.get("entry_taipei"),
                "exit_rule_zh": (
                    f"空單硬停損價 {p.get('stop_px')}（距離 {p.get('dist_to_sl_pct')}%）"
                    if p.get("side") == "SHORT" and p.get("stop_px") is not None
                    else "多單無硬停損；跌出強弱榜後每日 1/7 平滑清倉"
                ),
            }
        )
    for p in e2.get("spot_positions") or []:
        positions.append(
            {
                "engine": "engine2_spot",
                "engine_zh": "引擎二｜現貨 50 日均線",
                "symbol": p.get("symbol"),
                "name_zh": p.get("symbol"),
                "side": "LONG",
                "side_zh": "現貨買進",
                "qty": p.get("qty"),
                "avg_px": p.get("entry_px"),
                "last_px": p.get("mark_px"),
                "market_value_usd": p.get("notional_usd"),
                "weight_pct": round((float(p.get("notional_usd") or 0.0) / equity * 100.0) if equity else 0.0, 2),
                "unrealized_pnl_usd": p.get("unrealized_pnl_usd"),
                "unrealized_ret_pct": p.get("unrealized_ret_pct"),
                "ma50": p.get("ma50"),
                "entry_utc": p.get("entry_utc"),
                "entry_taipei": p.get("entry_taipei"),
                "exit_rule_zh": "收盤跌破 50 日均線則賣出",
            }
        )
    for p in e2.get("carry_positions") or []:
        positions.append(
            {
                "engine": "engine2_carry",
                "engine_zh": "引擎二｜期現套利",
                "symbol": p.get("symbol"),
                "name_zh": p.get("symbol"),
                "side": "CARRY",
                "side_zh": "期現套利",
                "qty": p.get("qty"),
                "avg_px": p.get("entry_spot_px"),
                "last_px": p.get("last_spot_px"),
                "market_value_usd": p.get("notional_usd"),
                "weight_pct": p.get("weight_of_equity_pct"),
                "unrealized_pnl_usd": p.get("unrealized_pnl_usd") if p.get("unrealized_pnl_usd") is not None else p.get("basis_pnl_usd"),
                "unrealized_ret_pct": p.get("basis_pct"),
                "acc_funding_usd": p.get("acc_funding_usd"),
                "entry_utc": p.get("entry_utc"),
                "entry_taipei": p.get("entry_taipei"),
                "exit_rule_zh": "費率轉負、極端費率或熔斷條件觸發時平倉",
            }
        )

    trades: list[dict[str, Any]] = []
    for t in (e1.get("recent_trades") or [])[:40]:
        trades.append(
            {
                "ts_utc": t.get("ts_utc"),
                "engine_zh": "引擎一",
                "symbol": t.get("symbol"),
                "side_zh": ACTION_ZH_MAP.get(t.get("action"), t.get("action")),
                "qty": t.get("qty") or t.get("delta_qty"),
                "price": t.get("exec_px") or t.get("fill_px"),
                "reason_zh": ACTION_ZH_MAP.get(t.get("action"), t.get("action")),
                "notional_usd": t.get("turnover_usd"),
            }
        )
    for t in (e2.get("recent_trades") or [])[:40]:
        trades.append(
            {
                "ts_utc": t.get("ts_utc"),
                "engine_zh": "引擎二",
                "symbol": t.get("spot_symbol") or t.get("symbol"),
                "side_zh": ACTION_ZH_MAP.get(t.get("action"), t.get("action")),
                "qty": t.get("qty"),
                "price": t.get("exec_px") or t.get("spot_px"),
                "reason_zh": ACTION_ZH_MAP.get(t.get("action"), t.get("action")),
                "notional_usd": t.get("turnover_usd"),
            }
        )
    trades.sort(key=lambda r: str(r.get("ts_utc") or ""), reverse=True)

    spark = [{"t": p.get("ts_utc"), "equity": p.get("total_equity_usd")} for p in points]
    n_pos = (
        int(e1.get("n_long") or 0)
        + int(e1.get("n_short") or 0)
        + int(e2.get("n_spot") or 0)
        + int(e2.get("n_carry") or 0)
    )

    return {
        "schema": "strategy_ledger_v1",
        "id": "crypto-v2-dual",
        "name_zh": "加密 V2 雙引擎",
        "subtitle_zh": "強弱配對合約 ＋ 現貨均線與閒錢套利",
        "style_badge_zh": "加密多空動能",
        "market_tags_zh": ["加密貨幣", "永續合約", "現貨"],
        "status_zh": "模擬實盤追蹤中",
        "currency": "USD",
        "started_date": "2026-11-16",
        "initial_capital_usd": round(init_cap, 2),
        "equity_usd": round(equity, 2),
        "pnl_usd": round(pnl, 2),
        "realized_pnl_usd": summary.get("since_day1_realized_pnl_usd"),
        "unrealized_pnl_usd": summary.get("v2_unrealized_pnl_usd"),
        "return_pct": round(ret, 2),
        "max_drawdown_pct": round(mdd, 2),
        "n_positions": n_pos,
        "updated_at_utc": dashboard.get("updated_at_utc"),
        "updated_at_taipei": dashboard.get("updated_at_taipei"),
        "sparkline": spark,
        "equity_curve": points,
        "positions": positions,
        "engines": [
            {
                "id": "engine1",
                "name_zh": e1.get("name_zh") or "加密強弱配對合約（每日 1/7 平滑）",
                "allocation_pct": 50,
                "equity_usd": e1.get("equity_usd"),
                "signal_zh": (dashboard.get("today_summary") or {}).get("engine1_status_zh"),
                "n_long": e1.get("n_long"),
                "n_short": e1.get("n_short"),
                "board": dashboard.get("engine1_momentum_board") or [],
            },
            {
                "id": "engine2",
                "name_zh": e2.get("name_zh") or "加密現貨 50 日均線＋閒錢套利",
                "allocation_pct": 50,
                "equity_usd": e2.get("equity_usd"),
                "signal_zh": (dashboard.get("today_summary") or {}).get("engine2_status_zh"),
                "n_spot": e2.get("n_spot"),
                "n_carry": e2.get("n_carry"),
                "board": dashboard.get("engine2_ma50_board") or [],
            },
        ],
        "trades": trades[:80],
        "trade_history": trades[:500],
        "closed_positions": dashboard.get("closed_positions") or [],
        "cash_usd": (e2.get("free_cash_usd") if e2.get("free_cash_usd") is not None else None),
        "today_summary": dashboard.get("today_summary") or {},
        "v1_handoff": dashboard.get("v1_handoff") or {},
        "rules": {
            "summary_zh": "延續 Day 1 起 $100,000 連續淨值帳本，不重跑、不歸零。一半資金做加密強弱配對合約，一半做現貨 50 日均線與閒錢套利。",
            "engine_a_zh": e1.get("subtitle_zh")
            or "50% 本金｜Gate.io 永續前 40 大、多 8 強空 8 弱、每日 12:00（台北時間）1/7 平滑調倉、空單 -35% 硬停損。",
            "engine_b_zh": e2.get("subtitle_zh")
            or "50% 本金｜前 10 大現貨站上 50 日均線持有，空手閒錢做期現套利。",
            "execution_zh": "本策略直接讀取既有 V2 連續淨值帳本與倉位，策略專區只做展示轉接，不會改寫原始帳本。",
        },
        "source": "v2_dashboard.json",
        "preserved_v2_start_equity_usd": summary.get("v2_start_equity_usd"),
        "preserved_total_equity_usd": summary.get("total_equity_usd"),
    }


def _generic_position_rows(engine_key: str, engine: dict[str, Any], engine_eq: float, total_eq: float, allocation_pct: float) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for sym, p in sorted(engine.get("positions", {}).items(), key=lambda kv: -(float(kv[1]["qty"]) * float(kv[1]["last_px"]))):
        qty = float(p["qty"])
        last = float(p["last_px"])
        avg = float(p["avg_px"])
        mv = qty * last
        price_upnl = qty * (last - avg)
        entry_cost = float(p.get("entry_cost_usd") or 0.0)
        upnl = price_upnl - entry_cost
        rows.append(
            {
                "engine": engine_key,
                "engine_zh": engine.get("name_zh") or engine_key,
                "symbol": sym,
                "name_zh": SYMBOL_ZH.get(sym, sym),
                "side": "LONG",
                "side_zh": "做多",
                "qty": round(qty, 6),
                "avg_px": round(avg, 4),
                "last_px": round(last, 4),
                "market_value_usd": round(mv, 2),
                "weight_pct": round((mv / total_eq * 100.0) if total_eq > 0 else 0.0, 2),
                "engine_weight_pct": round((mv / engine_eq * 100.0) if engine_eq > 0 else 0.0, 2),
                "price_unrealized_pnl_usd": round(price_upnl, 2),
                "entry_cost_usd": round(entry_cost, 4),
                "unrealized_pnl_usd": round(upnl, 2),
                "unrealized_ret_pct": round(((last / avg) - 1.0) * 100.0, 2) if avg > 0 else 0.0,
                "entry_date": p.get("entry_date"),
                "entry_utc": p.get("entry_utc") or p.get("entry_date"),
            }
        )
    cash = float(engine.get("cash_usd") or 0.0)
    if cash > 1.0:
        rows.append(
            {
                "engine": engine_key,
                "engine_zh": engine.get("name_zh") or engine_key,
                "symbol": "CASH",
                "name_zh": "現金",
                "side": "CASH",
                "side_zh": "現金",
                "qty": round(cash, 2),
                "avg_px": 1.0,
                "last_px": 1.0,
                "market_value_usd": round(cash, 2),
                "weight_pct": round((cash / total_eq * 100.0) if total_eq > 0 else 0.0, 2),
                "engine_weight_pct": round((cash / engine_eq * 100.0) if engine_eq > 0 else 0.0, 2),
                "unrealized_pnl_usd": 0.0,
                "unrealized_ret_pct": 0.0,
                "entry_date": None,
            }
        )
    return rows


def _rules_from_cfg(cfg: dict[str, Any]) -> dict[str, Any]:
    bt = dict(cfg.get("backtest_reference") or {})
    bt.setdefault("note_zh", "以上為歷史嚴格回測參考，不是本模擬實盤帳本的績效。")
    return {
        "summary_zh": cfg.get("rules_summary_zh") or cfg.get("subtitle_zh"),
        "allocation_zh": cfg.get("rules_allocation_zh"),
        "engine_a_zh": cfg.get("rules_engine_zh"),
        "engine_b_zh": cfg.get("rules_engine_b_zh"),
        "execution_zh": cfg.get("rules_execution_zh")
        or "訊號只用已收盤日線，避免未來函數；成交價取次一美股交易日開盤價，並扣除單邊 3 bps 成本。",
        "backtest_reference": bt,
    }


RULES_TEXT = {
    "cross-market-momentum": {
        "rules_summary_zh": "同一套動能規則同時看美股 ETF、黃金與加密現貨。先用信用利差與公用事業判斷風險偏好，再從合格標的取前 4 名做逆波動率平價；加密須站上 50 日均線，且合計不超過 30%。",
        "rules_allocation_zh": "單一主帳 $50,000。雙週 10 批滾動平滑：每天把最新目標寫入其中一批，實際下單權重取 10 批平均。",
        "rules_engine_zh": "標的池：SPY、QQQ、IWM、EWT、XLE、TLT、DBC、GLD，加上 BTC、ETH、SOL、BNB 現貨，閒置停泊 BIL。領先指標 HYG/IEF 近 63 日報酬為正且 XLU/SPY 近 21 日未轉強，才開放股票與加密；否則只留黃金、長債、商品與短債。動能取 21/63/126 日等權平均。",
        "rules_execution_zh": "加密現貨訊號嚴格只用美股收盤前已完成的 UTC 前一日收盤價。美股收盤算訊號，下一個美股交易日開盤換倉。行情以 yfinance 為主，加密備援 Binance 公開歷史檔，不呼叫會被 451 封鎖的 Binance API。",
    },
    "defense-first-levered-backup": {
        "rules_summary_zh": "先排防禦五檔強弱，再把輸給短債的份額轉去 2 倍科技或低 Beta 備援。這套含 QLD，不是零槓桿。",
        "rules_allocation_zh": "防禦池由強到弱固定配重 35%／25%／20%／12%／8%。21 批每日滾動平滑後，次日開盤換倉。",
        "rules_engine_zh": "防禦池：TLT、GLD、DBC、UUP、XLE。動能用 21/63/126/252 日等權平均，並與 BIL 比較。凡動能低於 BIL 的防禦份額，一半改放 QLD；另一半若 BTAL 動能贏 BIL 就放 BTAL，否則也放 QLD。",
    },
    "us-macro-dynamic": {
        "rules_summary_zh": "純美股 ETF、零槓桿。從七檔宏觀池取動能最強兩檔，用 20 日逆波動率平價分配；若入選標的跌破自身 126 日均線，該份額改放 BIL。",
        "rules_allocation_zh": "單一主帳 $50,000。21 批每日滾動平滑，收盤算訊號、次日開盤換倉。",
        "rules_engine_zh": "標的池：MGK、DBC、GLD、AGG、TLT、SHY、VCSH，外加短債 BIL。動能取 21/63/126/189 日等權平均。",
    },
    "us-inflation-gate-lowcorr": {
        "rules_summary_zh": "純美股 ETF、零槓桿。先看抗通膨債 TIP 動能是否為正：若不為正，整批轉入 IEF 與 BIL 中動能較高者；若為正，從 10 檔主池挑動能勝過 BIL 的標的，最多取前 5 名，再選出過去 252 日平均相關最低的 3 檔。",
        "rules_allocation_zh": "單一主帳 $50,000。入選標的依 60 日逆波動率平價配重；不足 3 檔的份額先留給 BIL。21 批每日滾動平滑，收盤算訊號、次日開盤換倉。",
        "rules_engine_zh": "閘門：TIP。避險池：IEF、BIL。主風險池：SPY、QQQ、IWM、VNQ、IEF、TLT、EFA、EEM、DBC、GLD。動能取 21/63/126/252 日報酬等權平均。",
        "rules_execution_zh": "訊號只用已收盤日線，避免未來函數；成交價取次一美股交易日開盤價，並扣除單邊 3 bps 成本。啟動日若美股尚未收盤，先以最近已收盤價寫入初始持倉。",
    },
    "us-allweather-v2": {
        "rules_summary_zh": "純美股 ETF、零槓桿。70% 做 8 檔趨勢 Top 2 風險平價，30% 做急跌抄底；與既有「5 檔全天候雙引擎」並列，方便對照。每月第一個交易日把兩邊拉回 70/30。",
        "rules_allocation_zh": "70% 趨勢引擎＋30% 急跌抄底引擎。趨勢引擎每日以 1/5 平滑調倉。",
        "rules_engine_zh": "趨勢池：GLD、DBC、SPY、QQQ、EWT、XLE、TLT、IWM。20 日波動調整動能須大於 0 且收盤站上 60 日均線，取前 2 名做逆波動率平價；不足額停泊 GLD 或 BIL。",
        "rules_engine_b_zh": "抄底池：SPY、QQQ、IWM、EWT。收盤站上 200 日均線且 RSI(2) < 10 才進場，最多 2 檔、每檔一半；收盤站上 5 日均線出場。空手資金停泊 GLD 或 BIL。",
    },
}


def build_generic_strategy_ledger(state: dict[str, Any], cfg: dict[str, Any], now_utc: datetime) -> dict[str, Any]:
    now_iso = now_utc.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    verify_book_accounting(state)
    init_cap = float(state["initial_capital_usd"])
    equity = float(state["equity_usd"])
    pnl = equity - init_cap
    ret = (pnl / init_cap * 100.0) if init_cap > 0 else 0.0
    keys = engine_keys(state)
    positions: list[dict[str, Any]] = []
    engines: list[dict[str, Any]] = []
    alloc_map = {
        "engine_main": 100,
        "engine_trend": int(round(float(cfg.get("trend_split") or 0.7) * 100)),
        "engine_crash": int(round((1.0 - float(cfg.get("trend_split") or 0.7)) * 100)),
    }
    for key in keys:
        eng = state[key]
        eq = float(eng["equity_usd"])
        alloc = alloc_map.get(key, 100 if len(keys) == 1 else 50)
        positions.extend(_generic_position_rows(key, eng, eq, equity, alloc))
        engines.append(
            {
                "id": key,
                "name_zh": eng.get("name_zh"),
                "allocation_pct": alloc,
                "equity_usd": round(eq, 2),
                "cash_usd": round(float(eng.get("cash_usd") or 0.0), 2),
                "unrealized_pnl_usd": round(book_unrealized(eng), 2),
                "realized_pnl_usd": round(float(eng.get("realized_pnl_usd") or 0.0), 2),
                "weights": {k: round(v, 4) for k, v in (eng.get("weights") or {}).items()},
                "target_weights": eng.get("target_weights") or {},
                "signal": eng.get("last_signal") or {},
            }
        )
    n_pos = sum(1 for r in positions if r["symbol"] != "CASH")
    curve = state.get("equity_points") or []
    spark = [{"t": p.get("date") or p.get("ts_utc"), "equity": p["equity_usd"]} for p in curve]
    merged_cfg = dict(cfg)
    merged_cfg.update(RULES_TEXT.get(cfg["strategy_id"], {}))
    rules = _rules_from_cfg(merged_cfg)
    target = {}
    if len(engines) == 1:
        target = engines[0].get("target_weights") or {}
    total_realized = sum(float(state[k].get("realized_pnl_usd") or 0.0) for k in keys)
    total_unrealized = sum(book_unrealized(state[k]) for k in keys)
    return {
        "schema": "strategy_ledger_v1",
        "id": cfg["strategy_id"],
        "name_zh": cfg["name_zh"],
        "subtitle_zh": cfg.get("subtitle_zh"),
        "style_badge_zh": cfg.get("style_badge_zh"),
        "market_tags_zh": cfg.get("market_tags_zh") or [],
        "status_zh": "模擬實盤追蹤中",
        "currency": "USD",
        "started_date": state.get("started_date"),
        "initial_capital_usd": round(init_cap, 2),
        "equity_usd": round(equity, 2),
        "pnl_usd": round(pnl, 2),
        "realized_pnl_usd": round(total_realized, 2),
        "unrealized_pnl_usd": round(total_unrealized, 2),
        "return_pct": round(ret, 2),
        "max_drawdown_pct": round(float(state.get("max_drawdown_pct") or 0.0), 2),
        "n_positions": n_pos,
        "cash_usd": round(float(state.get("cash_usd") or 0.0), 2),
        "updated_at_utc": now_iso,
        "updated_at_taipei": fmt_taipei(now_iso),
        "last_bar_date": state.get("last_bar_date"),
        "launch_fill_note_zh": state.get("launch_fill_note_zh") or "",
        "sparkline": spark,
        "equity_curve": curve,
        "positions": positions,
        "engines": engines,
        "target_weights": target,
        "pending": state.get("pending"),
        "trades": list(reversed(state.get("trades") or []))[:80],
        "trade_history": list(reversed(state.get("trades") or []))[:500],
        "closed_positions": collect_us_closed_positions(state.get("trades") or []),
        "rules": rules,
        "backtest_summary_zh": (cfg.get("backtest_reference") or {}).get("summary_zh"),
        "accounting_ok": True,
    }
