"""Strategy Zone registry, routes, and Traditional Chinese labels."""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_registry_has_two_plain_language_strategies() -> None:
    reg = json.loads((ROOT / "assets" / "strategies_registry.json").read_text(encoding="utf-8"))
    ids = [s["id"] for s in reg["strategies"]]
    assert ids[:2] == ["crypto-v2-dual", "us-allweather-dual"]
    names = [s["name_zh"] for s in reg["strategies"]]
    assert names[:2] == ["加密 V2 雙引擎", "5 檔全天候雙引擎"]
    blob = json.dumps(reg, ensure_ascii=False)
    assert "A_DBC_M20S60_Top1_SmBIL_SmEMA" not in blob
    assert reg["strategies"][0]["adapter"] == "crypto_v2_dashboard"
    assert reg["strategies"][1]["source_file"] == "strategies/us_allweather_dual.json"


def test_registry_adds_four_plain_language_strategies() -> None:
    reg = json.loads((ROOT / "assets" / "strategies_registry.json").read_text(encoding="utf-8"))
    ids = [s["id"] for s in reg["strategies"]]
    names = [s["name_zh"] for s in reg["strategies"]]
    assert ids == [
        "crypto-v2-dual",
        "us-allweather-dual",
        "us-allweather-v2",
        "cross-market-momentum",
        "defense-first-levered-backup",
        "us-macro-dynamic",
        "us-inflation-gate-lowcorr",
    ]
    assert names[2:] == [
        "純美股零槓桿・8 檔全天候 V2（資金複用版）",
        "跨市場統一動能（美股＋黃金＋加密現貨）",
        "美股防禦優先＋2x 科技／低 Beta 備援",
        "純美股零槓桿・動態宏觀配置",
        "純美股零槓桿・抗通膨閘門低相關三檔",
    ]
    blob = json.dumps(reg, ensure_ascii=False)
    for banned in ("X6", "D6", "V2_E"):
        assert banned not in blob
    assert "M3" not in blob
    assert "G4" not in blob
    assert "HAA" not in blob
    for s in reg["strategies"][2:]:
        assert s["adapter"] == "standard_ledger"
        assert float(s["initial_capital_usd"]) == 50000.0
        assert s["name_zh"] not in {"X6", "D6", "M3", "V2_E", "G4", "HAA"}
    seventh = reg["strategies"][6]
    assert seventh["source_file"] == "strategies/inflation_gate_lowcorr.json"
    assert "60 日逆波動率" in seventh["subtitle_zh"]


def test_index_nav_and_routes_include_strategy_zone() -> None:
    html = (ROOT / "index.html").read_text(encoding="utf-8")
    assert 'href="#/strategies"' in html
    assert "策略專區" in html
    assert 'id="view-strategies"' in html
    assert 'id="view-strategy-detail"' in html
    assert "assets/strategies.js" in html
    # Existing pages remain.
    assert 'href="#/wall"' in html
    assert 'href="#/account"' in html
    assert 'href="#/news"' in html
    assert 'href="#/research"' in html
    assert "主動 vs 理財 PK" in html

    app = (ROOT / "assets" / "app.js").read_text(encoding="utf-8")
    assert 'route === "strategies"' in app

    js = (ROOT / "assets" / "strategies.js").read_text(encoding="utf-8")
    assert "strategies_registry.json" in js
    assert "crypto_v2_dashboard" in js
    assert "#/strategies/" in js
    assert "60日波動" in js
    assert "目前持倉" in js
    assert "歷史倉位／已結算" in js
    assert "全部成交明細" in js
    assert "部分平倉" in js
    assert "全部平倉" in js


def test_seventh_strategy_seed_ledger_exists() -> None:
    ledger = json.loads((ROOT / "data" / "strategies" / "inflation_gate_lowcorr.json").read_text(encoding="utf-8"))
    assert ledger["id"] == "us-inflation-gate-lowcorr"
    assert ledger["name_zh"] == "純美股零槓桿・抗通膨閘門低相關三檔"
    assert float(ledger["initial_capital_usd"]) == 50000.0
    assert ledger["rules"]["backtest_reference"]["summary_zh"]
    assert "15.72%" in ledger["backtest_summary_zh"]
    weights = ledger.get("target_weights") or {}
    assert abs(sum(float(v) for v in weights.values()) - 1.0) < 1e-6
    index = json.loads((ROOT / "data" / "strategies" / "index.json").read_text(encoding="utf-8"))
    ids = [s["id"] for s in index["strategies"]]
    assert "us-inflation-gate-lowcorr" in ids
    assert len(ids) == 7


def test_macro_nav_links_strategy_zone() -> None:
    html = (ROOT / "macro.html").read_text(encoding="utf-8")
    assert "策略專區" in html
    assert "#/strategies" in html
