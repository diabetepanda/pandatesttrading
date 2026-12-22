#!/usr/bin/env python3
"""由 phase37_r1_results.json 產生未四捨五入報告。"""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
RES = json.loads((ROOT / "results" / "phase37_r1_results.json").read_text(encoding="utf-8"))
OUT = ROOT / "reports" / "phase37_r1_report.md"


def n(x) -> str:
    if isinstance(x, bool):
        return "是" if x else "否"
    if isinstance(x, float):
        return repr(x)
    return str(x)


def pct_note(x: float) -> str:
    return repr(x)


def main() -> None:
    m = RES["main"]
    s = RES["sensitivity"]
    al = RES["main_aligned_to_sensitivity_start"]
    lines: list[str] = []
    a = lines.append

    passed = [k for k, v in m["variants"].items() if v["gates"]["passed_all"]]
    failed = [k for k, v in m["variants"].items() if not v["gates"]["passed_all"]]

    a("# Phase 37 R1：抗通膨閘門＋低相關三檔輪動（HAA-Gated Triplet）")
    a("")
    a("## 總判決")
    a("")
    a(
        f"主樣本七道硬門檻：**{', '.join(passed)} 全部通過**；"
        f"**{', '.join(failed)} 未全部通過**。"
        "主判決以預鎖六組為準，不以事後挑選的單一變體取代。"
    )
    a("")
    a(
        f"- 評估窗：{m['eval_start']} 收盤至 {m['eval_end']} 收盤。"
        "BIL 於 2007-05-30 上市，252 日預熱後最早動能日為 2008-05-29；"
        "21 批在 2008-06-27 收盤完成首次建倉，故績效窗從該日起算。"
        "2008-01 至 2008-06-26 沒有足夠的 BIL 真實歷史可算 252 日動能，未用合成價格補上。"
    )
    a(f"- 樣本外基準日：{m['oos_base']} 收盤；樣本外第一個交易日：{m['oos_first_session']}。")
    a(f"- 同期 SPY 含息每月定期定額 XIRR（全期）：{n(m['dca_full']['xirr'])}。")
    a(f"- 同期 SPY 含息每月定期定額 XIRR（樣本外）：{n(m['dca_oos']['xirr'])}。")
    a(f"- 評估窗內 TIP 動能閘門關閉比例：{n(m['gate_off_fraction_eval'])}（{m['gate_off_days']} / {m['gate_days']} 日）。")
    a("- 判定使用未四捨五入原值。CAGR 為日曆年化；Sharpe 為 rf=0 的日報酬年化；XIRR 為 Excel actual/365。")
    a("")
    a("G5 的樣本外 1x CAGR 仍高於 SPY 定額 XIRR，但 2x 成本後跌破該 XIRR，硬門檻第 4 道失敗。")
    a("G6 的樣本外 1x 與 2x CAGR 都低於 SPY 定額 XIRR，硬門檻第 2、4 道失敗。")
    a("G1 全期 1x/2x 最大回撤高於 20% 但未超過 25%；G2 至 G6 的四項回撤皆不高於 20%。")
    a("")

    a("## 資料閘門")
    a("")
    dg = m["data_gate"]
    a(f"- 主樣本通過：{n(dg['passed'])}。來源：{dg['source']}。區間 {dg['first_date']} 至 {dg['last_date']}，共 {dg['n_days']} 個交易日。")
    a(f"- 缺值填補：{n(dg['missing_filled'])}。開盤換算後 Open/Close 比值最大誤差：{n(dg['open_close_ratio_max_abs_err'])}。")
    la = dg["lookahead_audit"]
    a(
        f"- 前視稽核：截止日 {la['cutoff_date']} 之後價格乘 1.7，重算其前 {la['signals_checked']} 個訊號日、"
        f"{la['variant_targets_checked']} 組變體目標，結果通過：{n(la['passed'])}。"
    )
    a("- 訊號價：Adj Close。成交價：Open × Adj Close / Close。持倉以 Adj Close 逐日盯市。")
    a("- 主風險池：SPY, QQQ, IWM, VNQ, IEF, TLT, EFA, EEM, DBC, GLD。閘門：TIP。避險：IEF, BIL。")
    a("")

    a("## 預鎖規則")
    a("")
    for k, v in RES["rules_locked"].items():
        a(f"- {k}：{v}")
    a("- 相關平手：先取平均兩兩相關較低者，再取動能合計較高者，再取代號排序較前者。")
    a("- 閘門關閉且 IEF 與 BIL 動能相同時，取 BIL。")
    a("- G5：先依 20 日逆波動決定三個份額權重，再把收盤低於自身 126 日均線的非 BIL 份額改放 BIL。")
    a("- G6：以目標權重的過去 20 日組合報酬樣本標準差乘 sqrt(252) 作為年化實現波動；高於 12% 時按比例縮放，釋出權重放入 BIL。")
    a("- 單邊換手率 = 0.5 × 成交名目金額 / 開盤前權益。年化換手率 = 評估窗內單邊換手率合計 / 年數。")
    a("")

    a("## 七道硬門檻（主樣本，未四捨五入）")
    a("")
    a("| 變體 | 全過 | 通過數 | OOS 1x CAGR | OOS 1x Sharpe | OOS 2x CAGR | OOS 2x Sharpe | 全期 1x MDD | 全期 2x MDD | OOS 1x MDD | OOS 2x MDD | 帳本最大誤差 |")
    a("|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|")
    for name, v in m["variants"].items():
        a(
            "| {name} | {ok} | {np}/7 | {c1} | {s1} | {c2} | {s2} | {d1} | {d2} | {d3} | {d4} | {ie} |".format(
                name=name,
                ok="通過" if v["gates"]["passed_all"] else "未通過",
                np=v["gates"]["n_passed"],
                c1=n(v["oos_1x"]["cagr"]),
                s1=n(v["oos_1x"]["sharpe"]),
                c2=n(v["oos_2x"]["cagr"]),
                s2=n(v["oos_2x"]["sharpe"]),
                d1=n(v["full_1x"]["max_drawdown"]),
                d2=n(v["full_2x"]["max_drawdown"]),
                d3=n(v["oos_1x"]["max_drawdown"]),
                d4=n(v["oos_2x"]["max_drawdown"]),
                ie=n(v["identity_max_abs"]),
            )
        )
    a("")
    a(f"樣本外 SPY 定額 XIRR 門檻原值：{n(m['dca_oos']['xirr'])}。")
    a("")
    a("### 各變體失敗門檻")
    a("")
    for name, v in m["variants"].items():
        fails = [c for c in v["gates"]["checks"] if not c["passed"]]
        if not fails:
            a(f"- {name}：無。")
        else:
            bits = [f"第 {c['id']} 道 {c['name']}（原值 {n(c['value'])}，門檻 {n(c['threshold'])}）" for c in fails]
            a(f"- {name}：" + "；".join(bits))
    a("")
    a("### 回撤是否不高於 20%")
    a("")
    a("| 變體 | 全期 1x | 全期 2x | OOS 1x | OOS 2x |")
    a("|---|---|---|---|---|")
    for name, v in m["variants"].items():
        dd = v["gates"]["drawdown_le_20pct"]
        a(f"| {name} | {n(dd['full_1x'])} | {n(dd['full_2x'])} | {n(dd['oos_1x'])} | {n(dd['oos_2x'])} |")
    a("")

    a("## 全期與樣本外績效（1x / 2x）")
    a("")
    a("| 變體 | 全期 1x CAGR | 全期 1x Sharpe | 全期 1x 總報酬 | 全期 2x CAGR | 全期 2x Sharpe | 年化單邊換手 |")
    a("|---|---:|---:|---:|---:|---:|---:|")
    for name, v in m["variants"].items():
        a(
            f"| {name} | {n(v['full_1x']['cagr'])} | {n(v['full_1x']['sharpe'])} | {n(v['full_1x']['total_return'])} | "
            f"{n(v['full_2x']['cagr'])} | {n(v['full_2x']['sharpe'])} | {n(v['full_1x']['ann_one_way_turnover'])} |"
        )
    a("")
    a("最大回撤的高峰與谷底：")
    a("")
    for name, v in m["variants"].items():
        a(
            f"- {name} 全期 1x：{v['full_1x']['dd_peak_date']} → {v['full_1x']['dd_trough_date']}，"
            f"回撤 {n(v['full_1x']['max_drawdown'])}；"
            f"樣本外 1x：{v['oos_1x']['dd_peak_date']} → {v['oos_1x']['dd_trough_date']}，"
            f"回撤 {n(v['oos_1x']['max_drawdown'])}。"
        )
    a("")

    a("## 逐年報酬（1x，未四捨五入）")
    a("")
    a("2008 年自 2008-06-27 起算，2026 年至 2026-12-21 止，這兩年不是完整日曆年。其餘年度為前一年最後交易日收盤至當年最後交易日收盤。")
    a("")
    years = [y["year"] for y in m["variants"]["G1"]["yearly_1x"]]
    a("| 年 | " + " | ".join(m["variants"]) + " |")
    a("|---|" + "|".join(["---:"] * 6) + "|")
    for i, year in enumerate(years):
        cells = [n(m["variants"][name]["yearly_1x"][i]["return"]) for name in m["variants"]]
        a(f"| {year} | " + " | ".join(cells) + " |")
    a("")

    a("## 熊市窗（1x）")
    a("")
    a("報酬以窗前最後交易日收盤為基準。2008 最深回撤發生在 7 月至 10 月，早於下列雷曼窗起點，因此另見 G2 回撤歸因。")
    a("")
    a("| 變體 | 窗 | 策略報酬 | 策略窗內 MDD | SPY 報酬 | SPY MDD |")
    a("|---|---|---:|---:|---:|---:|")
    for name, v in m["variants"].items():
        for key in ("gfc_2008", "covid_2020", "bear_2022", "year_2022"):
            b = v["bears"][key]
            st = b["strategy_1x"]
            sp = b["spy"]
            a(
                f"| {name} | {b['label']} | {n(st['return'])} | {n(st['max_drawdown'])} | "
                f"{n(sp['return'])} | {n(sp['max_drawdown'])} |"
            )
    a("")

    g2 = m["g2_drawdown_attribution"]
    a("## G2 二十一 批平滑後最深回撤歸因")
    a("")
    a(
        f"G2 全期 1x 最深回撤為 {n(g2['max_drawdown'])}，"
        f"高峰 {g2['peak_date']}，谷底 {g2['trough_date']}，共 {g2['trading_days']} 個交易日。"
    )
    a(
        f"同一段 SPY 含息報酬為 {n(g2['spy_return'])}。"
        f"高峰日 TIP 動能 {n(g2['tip_mom_at_peak'])}，谷底日 TIP 動能 {n(g2['tip_mom_at_trough'])}。"
        f"區間內閘門關閉日比例 {n(g2['gate_off_fraction'])}（{g2['gate_off_days']} / {g2['gate_days']}）。"
    )
    a("")
    a("回撤主因是 2008 年 7 月商品與黃金動能仍強、閘門尚未關閉時，組合持有 DBC 與 GLD；隨後商品崩跌。IEF 平均權重最高，且該段 IEF、TLT、BIL 報酬接近零或小幅為正，因此回撤沒有擴大到股票熊市的幅度，但仍由商品部位主導。")
    a("")
    a("| 標的 | 區間平均權重 | 區間含息報酬 | 權重×報酬（近似貢獻） |")
    a("|---|---:|---:|---:|")
    for row in g2["contribution_approx"]:
        a(f"| {row['symbol']} | {n(row['avg_weight'])} | {n(row['asset_return'])} | {n(row['weight_times_return'])} |")
    a("")
    a("區間內出現最多的收盤訊號組合：")
    a("")
    for row in g2["top_slot_combos"]:
        a(f"- {row['slots']}：{row['days']} 日")
    a("")

    a("## 平均權重與換手（全期 1x）")
    a("")
    syms = ["SPY", "QQQ", "IWM", "VNQ", "IEF", "TLT", "EFA", "EEM", "DBC", "GLD", "BIL"]
    a("| 變體 | " + " | ".join(syms) + " | 年化單邊換手 |")
    a("|---|" + "|".join(["---:"] * (len(syms) + 1)) + "|")
    for name, v in m["variants"].items():
        w = v["full_1x"]["avg_weights"]
        cells = [n(w.get(sym, 0.0)) for sym in syms]
        a(f"| {name} | " + " | ".join(cells) + f" | {n(v['full_1x']['ann_one_way_turnover'])} |")
    a("")

    a("## 2015–2026 敏感度（IEFA / IEMG / PDBC）")
    a("")
    a(
        f"PDBC 於 2014-11-07 上市。敏感度宇宙在 252 日預熱與 21 批建倉後，評估起點為 {s['eval_start']}，"
        f"終點 {s['eval_end']}。這是真實上市限制，沒有把 EFA/EEM/DBC 價格接回 PDBC 之前。"
        "敏感度不改主判決。"
    )
    a("")
    a(f"敏感度樣本外 SPY 定額 XIRR：{n(s['dca_oos']['xirr'])}。通過全部硬門檻的變體數：{s['n_variants_passing_all_gates']}。")
    a("")
    a("| 變體 | 全過 | 通過數 | OOS 1x CAGR | OOS 1x Sharpe | 全期 1x MDD | 失敗門檻 |")
    a("|---|---|---:|---:|---:|---:|---|")
    for name, v in s["variants"].items():
        fails = ",".join(str(c["id"]) for c in v["gates"]["checks"] if not c["passed"]) or "無"
        a(
            f"| {name} | {'通過' if v['gates']['passed_all'] else '未通過'} | {v['gates']['n_passed']} | "
            f"{n(v['oos_1x']['cagr'])} | {n(v['oos_1x']['sharpe'])} | {n(v['full_1x']['max_drawdown'])} | {fails} |"
        )
    a("")
    a(
        f"主宇宙對齊同一起點 {al['eval_start']} 後的 1x 窗內 CAGR，以及樣本外 CAGR（樣本外起點仍為 2019，故與主表樣本外相同）："
    )
    a("")
    a("| 變體 | 主宇宙對齊窗 CAGR | 敏感度全期 1x CAGR | 主宇宙 OOS CAGR | 敏感度 OOS CAGR |")
    a("|---|---:|---:|---:|---:|")
    for name in m["variants"]:
        a(
            f"| {name} | {n(al['variants'][name]['window_1x']['cagr'])} | {n(s['variants'][name]['full_1x']['cagr'])} | "
            f"{n(al['variants'][name]['oos_1x']['cagr'])} | {n(s['variants'][name]['oos_1x']['cagr'])} |"
        )
    a("")
    a("對照結論：換成 IEFA/IEMG/PDBC 後，G1–G4 仍全部通過，G5 與 G6 仍未通過。通過名單與主樣本一致。敏感度 G5 的樣本外 1x CAGR 也低於該窗 SPY 定額 XIRR，比主樣本多失敗第 2 道；此差異只作敏感度紀錄。")
    a("")

    a("## 帳本與重跑")
    a("")
    a("- 每日帳本：`ledgers/main_G*_1x_daily.csv`、`ledgers/main_G*_2x_daily.csv`，敏感度同樣各一份。")
    a("- 原始結果：`results/phase37_r1_results.json`。")
    a("- 價格面板：`data/main_panel.csv`、`data/sensitivity_panel.csv`。")
    a("- 重跑：在本目錄執行 `python3 run_phase37_r1.py`，再執行 `python3 write_report.py`。yfinance 若修正調整價，原值可能出現極小差異，判定仍以當次未四捨五入結果為準。")
    a("")

    OUT.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
