"""Strategy Zone registry, routes, and Traditional Chinese labels."""

from __future__ import annotations

import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_registry_has_two_plain_language_strategies() -> None:
    reg = json.loads((ROOT / "assets" / "strategies_registry.json").read_text(encoding="utf-8"))
    ids = [s["id"] for s in reg["strategies"]]
    assert ids == ["crypto-v2-dual", "us-allweather-dual"]
    names = [s["name_zh"] for s in reg["strategies"]]
    assert names == ["加密 V2 雙引擎", "5 檔全天候雙引擎"]
    blob = json.dumps(reg, ensure_ascii=False)
    assert "A_DBC_M20S60_Top1_SmBIL_SmEMA" not in blob
    assert reg["strategies"][0]["adapter"] == "crypto_v2_dashboard"
    assert reg["strategies"][1]["source_file"] == "strategies/us_allweather_dual.json"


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


def test_macro_nav_links_strategy_zone() -> None:
    html = (ROOT / "macro.html").read_text(encoding="utf-8")
    assert "策略專區" in html
    assert "#/strategies" in html
