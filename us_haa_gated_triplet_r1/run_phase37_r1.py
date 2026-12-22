#!/usr/bin/env python3
"""Phase 37 R1 嚴格回測入口。"""

from __future__ import annotations

import json
import math
from datetime import date
from pathlib import Path

import numpy as np

from engine import (
    CASH_ETF,
    GATE,
    MAIN_POOL,
    SENS_POOL,
    VARIANTS,
    WARMUP,
    attribute_drawdown,
    common_eval_start,
    compute_features,
    download_panel,
    ledger_frame,
    lookahead_audit,
    month_end_nav,
    panel_to_frame,
    period_return_and_dd,
    precompute_targets,
    simulate_variant,
    spy_dca_xirr,
    spy_period,
    window_stats,
    yearly_returns,
)

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
LEDGERS = ROOT / "ledgers"
RESULTS = ROOT / "results"
REPORTS = ROOT / "reports"

BEAR_WINDOWS = {
    "gfc_2008": (date(2008, 9, 2), date(2009, 3, 9), "2008 金融海嘯（2008-09-02 至 2009-03-09）"),
    "covid_2020": (date(2020, 2, 19), date(2020, 3, 23), "2020 COVID（2020-02-19 至 2020-03-23）"),
    "bear_2022": (date(2022, 1, 3), date(2022, 10, 12), "2022 股債雙殺（2022-01-03 至 2022-10-12）"),
    "year_2022": (date(2022, 1, 3), date(2022, 12, 30), "2022 全年"),
}


def _json_default(obj):
    if isinstance(obj, (np.floating,)):
        return float(obj)
    if isinstance(obj, (np.integer,)):
        return int(obj)
    if isinstance(obj, date):
        return obj.isoformat()
    raise TypeError(type(obj))


def data_gate(panel, label: str) -> dict:
    n = len(panel.dates)
    issues = []
    if n < WARMUP + 30:
        issues.append("樣本短於預熱")
    for arr_name, arr in (
        ("open", panel.open_raw),
        ("close", panel.close_raw),
        ("adj_close", panel.adj_close),
        ("adj_open", panel.adj_open),
    ):
        if not np.isfinite(arr).all():
            issues.append(f"{arr_name} 非有限")
        if (arr <= 0).any():
            issues.append(f"{arr_name} 非正")
    # 開盤換算必須保持當日 Open/Close 比值
    ratio_raw = panel.open_raw / panel.close_raw
    ratio_adj = panel.adj_open / panel.adj_close
    max_ratio_err = float(np.max(np.abs(ratio_raw - ratio_adj)))
    if max_ratio_err > 1e-12:
        issues.append(f"開盤換算改變了 Open/Close 比值：{max_ratio_err}")
    return {
        "label": label,
        "passed": len(issues) == 0,
        "issues": issues,
        "n_days": n,
        "first_date": panel.dates[0].isoformat(),
        "last_date": panel.dates[-1].isoformat(),
        "symbols": panel.symbols,
        "pool": panel.pool,
        "missing_filled": False,
        "open_close_ratio_max_abs_err": max_ratio_err,
        "source": panel.source,
    }


def evaluate_gates(full_1x, full_2x, oos_1x, oos_2x, dca_full, dca_oos, data_ok, ident_max) -> dict:
    checks = []

    def add(gid, name, passed, value, threshold, detail):
        checks.append(
            {
                "id": gid,
                "name": name,
                "passed": bool(passed),
                "value": value,
                "threshold": threshold,
                "detail": detail,
            }
        )

    add(1, "Data Gate", data_ok, data_ok, True, "零缺值、零前視、開盤換算不改 Open/Close 比值")
    add(
        2,
        "OOS 1x CAGR > SPY 定額 XIRR",
        oos_1x["cagr"] > dca_oos["xirr"],
        oos_1x["cagr"],
        dca_oos["xirr"],
        "未四捨五入比較",
    )
    add(3, "OOS 1x Sharpe >= 1.0", oos_1x["sharpe"] >= 1.0, oos_1x["sharpe"], 1.0, "rf=0，日報酬，sqrt(252)")
    add(
        4,
        "OOS 2x CAGR > SPY 定額 XIRR",
        oos_2x["cagr"] > dca_oos["xirr"],
        oos_2x["cagr"],
        dca_oos["xirr"],
        "單邊 6 bps",
    )
    add(5, "OOS 2x Sharpe >= 0.85", oos_2x["sharpe"] >= 0.85, oos_2x["sharpe"], 0.85, "rf=0")
    dd_vals = {
        "full_1x": full_1x["max_drawdown"],
        "full_2x": full_2x["max_drawdown"],
        "oos_1x": oos_1x["max_drawdown"],
        "oos_2x": oos_2x["max_drawdown"],
    }
    dd_ok = all(v <= 0.25 for v in dd_vals.values())
    dd_20 = {k: bool(v <= 0.20) for k, v in dd_vals.items()}
    add(6, "全期與 OOS 的 1x/2x 最大回撤皆 <= 25%", dd_ok, dd_vals, 0.25, {"also_le_20pct": dd_20})
    add(7, "帳本恆等式最大誤差 < 1e-6", ident_max < 1e-6, ident_max, 1e-6, "現金＋持倉")
    return {
        "passed_all": all(c["passed"] for c in checks),
        "n_passed": sum(1 for c in checks if c["passed"]),
        "checks": checks,
        "drawdown_le_20pct": dd_20,
    }


def run_universe(panel, tag: str, write_ledgers: bool) -> dict:
    feat = compute_features(panel)
    pre = precompute_targets(panel, feat)
    audit = lookahead_audit(panel, feat, pre["targets"])
    gate = data_gate(panel, tag)
    gate["lookahead_audit"] = audit
    gate["passed"] = bool(gate["passed"] and audit["passed"])

    eval_start = common_eval_start(panel)
    eval_end = len(panel.dates) - 1
    # OOS：2019-01-01 前最後一個交易日收盤為基準
    oos_start = None
    for i, dt in enumerate(panel.dates):
        if dt >= date(2019, 1, 1):
            oos_start = i - 1
            break
    if oos_start is None or oos_start < eval_start:
        raise RuntimeError("OOS 起點無效")

    dca_full = spy_dca_xirr(panel, eval_start, eval_end)
    dca_oos = spy_dca_xirr(panel, oos_start, eval_end)

    # 敏感度窗若評估起點已在 2015 之後，全窗即為該宇宙的可交易全期
    variants_out = {}
    sims = {}
    for name in VARIANTS:
        sims[name] = {}
        for cost_tag, cost in (("1x", 0.0003), ("2x", 0.0006)):
            sim = simulate_variant(panel, pre["targets"][name], name, cost, eval_start)
            sims[name][cost_tag] = sim
            if write_ledgers:
                ledger_frame(sim, panel).to_csv(
                    LEDGERS / f"{tag}_{name}_{cost_tag}_daily.csv",
                    index=False,
                    float_format="%.16g",
                )

        full_1x = window_stats(sims[name]["1x"], eval_start, eval_end)
        full_2x = window_stats(sims[name]["2x"], eval_start, eval_end)
        oos_1x = window_stats(sims[name]["1x"], oos_start, eval_end)
        oos_2x = window_stats(sims[name]["2x"], oos_start, eval_end)
        ident_max = max(
            full_1x["identity_max_abs"],
            full_2x["identity_max_abs"],
            float(np.nanmax(sims[name]["1x"].identity_error)),
            float(np.nanmax(sims[name]["2x"].identity_error)),
        )
        gates = evaluate_gates(full_1x, full_2x, oos_1x, oos_2x, dca_full, dca_oos, gate["passed"], ident_max)

        bears = {}
        for key, (d0, d1, label) in BEAR_WINDOWS.items():
            bears[key] = {
                "label": label,
                "strategy_1x": period_return_and_dd(sims[name]["1x"], d0, d1, eval_start, eval_end),
                "spy": spy_period(panel, d0, d1, eval_start, eval_end),
            }

        variants_out[name] = {
            "label": VARIANTS[name]["label"],
            "full_1x": full_1x,
            "full_2x": full_2x,
            "oos_1x": oos_1x,
            "oos_2x": oos_2x,
            "identity_max_abs": ident_max,
            "gates": gates,
            "yearly_1x": yearly_returns(sims[name]["1x"], eval_start, eval_end),
            "yearly_oos_note": "逐年報酬以全期 1x 淨值計算",
            "bears": bears,
            "nav_month_end_1x": month_end_nav(sims[name]["1x"], eval_start, eval_end),
        }

    g2_attr = attribute_drawdown(
        panel,
        feat,
        pre["selections"],
        sims["G2"]["1x"],
        eval_start,
        eval_end,
    )

    # 閘門統計
    gate_off = 0
    gate_n = 0
    for i in range(eval_start, eval_end + 1):
        sel = pre["selections"][i]
        if sel is None:
            continue
        gate_n += 1
        if not sel["gate_on"]:
            gate_off += 1

    spy_nav = []
    spy_j = panel.symbols.index("SPY")
    base = float(panel.adj_close[eval_start, spy_j])
    spy_nav.append({"date": panel.dates[eval_start].isoformat(), "nav": 1.0})
    for i in range(eval_start + 1, eval_end + 1):
        if i == eval_end or panel.dates[i].month != panel.dates[i + 1].month:
            spy_nav.append({"date": panel.dates[i].isoformat(), "nav": float(panel.adj_close[i, spy_j] / base)})

    return {
        "tag": tag,
        "data_gate": gate,
        "eval_start": panel.dates[eval_start].isoformat(),
        "eval_end": panel.dates[eval_end].isoformat(),
        "oos_base": panel.dates[oos_start].isoformat(),
        "oos_first_session": panel.dates[oos_start + 1].isoformat(),
        "warmup_days": WARMUP,
        "first_panel_date": panel.dates[0].isoformat(),
        "dca_full": dca_full,
        "dca_oos": dca_oos,
        "gate_off_fraction_eval": float(gate_off / gate_n) if gate_n else None,
        "gate_off_days": gate_off,
        "gate_days": gate_n,
        "variants": variants_out,
        "g2_drawdown_attribution": g2_attr,
        "spy_buyhold_month_end_nav": spy_nav,
        "n_variants_passing_all_gates": sum(1 for v in variants_out.values() if v["gates"]["passed_all"]),
    }


def main() -> None:
    DATA.mkdir(parents=True, exist_ok=True)
    LEDGERS.mkdir(parents=True, exist_ok=True)
    RESULTS.mkdir(parents=True, exist_ok=True)
    REPORTS.mkdir(parents=True, exist_ok=True)

    main_symbols = MAIN_POOL + [GATE, CASH_ETF]
    # IEF、BIL 已在清單邏輯中；MAIN_POOL 含 IEF，避險 BIL 另加。TIP 另加。
    main_symbols = list(dict.fromkeys(MAIN_POOL + [GATE, CASH_ETF]))
    sens_symbols = list(dict.fromkeys(SENS_POOL + [GATE, CASH_ETF]))

    print("下載主樣本…")
    main_panel = download_panel(main_symbols, MAIN_POOL, "2007-05-30", "2026-12-23")
    panel_to_frame(main_panel).to_csv(DATA / "main_panel.csv", index=False, float_format="%.16g")
    print(f"主樣本 {main_panel.dates[0]} → {main_panel.dates[-1]}，{len(main_panel.dates)} 日")

    print("下載敏感度樣本…")
    sens_panel = download_panel(sens_symbols, SENS_POOL, "2014-11-07", "2026-12-23")
    panel_to_frame(sens_panel).to_csv(DATA / "sensitivity_panel.csv", index=False, float_format="%.16g")
    print(f"敏感度 {sens_panel.dates[0]} → {sens_panel.dates[-1]}，{len(sens_panel.dates)} 日")

    print("回測主樣本…")
    main_res = run_universe(main_panel, "main", write_ledgers=True)
    print("回測敏感度…")
    sens_res = run_universe(sens_panel, "sensitivity", write_ledgers=True)

    # 主宇宙在敏感度同一評估起點上的對照，避免把起點差異誤判成標的差異
    print("主宇宙對齊敏感度起點…")
    # 重新用主面板，但把評估起點改成敏感度評估起點之後的第一個主面板日期
    sens_start = date.fromisoformat(sens_res["eval_start"])
    aligned = aligned_main_on_sens_window(main_panel, sens_start)

    payload = {
        "phase": "37-R1",
        "title": "抗通膨閘門＋低相關三檔輪動（HAA-Gated Triplet）",
        "rules_locked": {
            "momentum": "mean(21,63,126,252) 交易日含息報酬",
            "gate": "mom(TIP)<=0 則 100% 轉入 IEF 與 BIL 中動能較高者；平手取 BIL",
            "selection": "mom>mom(BIL)；超過 5 檔取前 5；>=3 檔則枚舉三檔組合取 252 日平均兩兩相關最低",
            "execution": "收盤訊號，下一交易日開盤成交",
            "cost_1x": 0.0003,
            "cost_2x": 0.0006,
            "batches": "G2–G6 將資金均分 21 批，每個交易日輪替 1 批，依前一日收盤目標換倉",
            "cagr": "日曆年化 (end/start)^(365.25/days)-1",
            "sharpe": "rf=0，日報酬平均/樣本標準差*sqrt(252)",
            "xirr": "SPY 含息收盤每月定額，Excel actual/365，不扣成本",
            "oos": "基準日為 2019-01-01 前最後交易日收盤",
        },
        "main": main_res,
        "sensitivity": sens_res,
        "main_aligned_to_sensitivity_start": aligned,
    }
    out = RESULTS / "phase37_r1_results.json"
    out.write_text(json.dumps(payload, ensure_ascii=False, indent=2, default=_json_default), encoding="utf-8")
    print(f"寫入 {out}")
    print("主樣本通過全部硬門檻的變體數：", main_res["n_variants_passing_all_gates"])
    for name, v in main_res["variants"].items():
        g = v["gates"]
        print(
            name,
            "pass" if g["passed_all"] else "FAIL",
            f"{g['n_passed']}/7",
            "OOS1x CAGR",
            v["oos_1x"]["cagr"],
            "Sharpe",
            v["oos_1x"]["sharpe"],
            "MDD",
            v["full_1x"]["max_drawdown"],
            "ident",
            v["identity_max_abs"],
        )
    print("DCA OOS XIRR", main_res["dca_oos"]["xirr"], "residual", main_res["dca_oos"]["npv_residual"])
    print("eval", main_res["eval_start"], "→", main_res["eval_end"], "oos base", main_res["oos_base"])


def aligned_main_on_sens_window(panel, sens_start: date) -> dict:
    """主宇宙在敏感度評估起點之後的同一段績效，供對照。"""
    feat = compute_features(panel)
    pre = precompute_targets(panel, feat)
    eval_end = len(panel.dates) - 1
    eval_start = None
    for i, dt in enumerate(panel.dates):
        if dt >= sens_start:
            eval_start = i
            break
    if eval_start is None:
        raise RuntimeError("對齊起點不存在")
    oos_start = None
    for i, dt in enumerate(panel.dates):
        if dt >= date(2019, 1, 1):
            oos_start = i - 1
            break
    dca_oos = spy_dca_xirr(panel, oos_start, eval_end)
    out = {"eval_start": panel.dates[eval_start].isoformat(), "eval_end": panel.dates[eval_end].isoformat(), "variants": {}}
    for name in VARIANTS:
        sim = simulate_variant(panel, pre["targets"][name], name, 0.0003, common_eval_start(panel))
        # 模擬仍從該變體自己的可交易日起跑，只把統計窗切到敏感度起點
        full = window_stats(sim, eval_start, eval_end)
        oos = window_stats(sim, oos_start, eval_end)
        out["variants"][name] = {
            "window_1x": full,
            "oos_1x": oos,
            "oos_cagr_gt_dca": bool(oos["cagr"] > dca_oos["xirr"]),
        }
    out["dca_oos"] = dca_oos
    return out


if __name__ == "__main__":
    main()
