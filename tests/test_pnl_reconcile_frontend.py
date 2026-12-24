"""Signal Desk display reconciliation stays on original books and does not trade."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def test_reconcile_assets_are_wired_and_pages_hide_internal_names() -> None:
    index_html = (ROOT / "index.html").read_text(encoding="utf-8")
    strategies_js = (ROOT / "assets" / "strategies.js").read_text(encoding="utf-8")
    v2_js = (ROOT / "assets" / "v2.js").read_text(encoding="utf-8")
    app_js = (ROOT / "assets" / "app.js").read_text(encoding="utf-8")
    assert "pnl_reconcile.js" in index_html
    assert "us_dividend_events.json" in strategies_js
    assert "applyDividendsToLedger" in strategies_js
    assert "兩數並列" not in strategies_js
    assert "兩數並列" not in v2_js
    assert "不改寫其中一個" not in strategies_js
    assert "不改寫其中一個" not in v2_js
    assert "損益怎麼加總" not in strategies_js
    assert "只修正顯示" not in strategies_js
    assert "fmtRawSignedUsd" not in strategies_js
    assert "fmtRawSignedUsd" not in v2_js
    assert "不改寫原始資料" not in strategies_js
    assert "fmtPrice(px)" in v2_js
    assert "instruments.json" not in index_html
    assert "control/control.json" not in index_html
    assert 'fileAgeNote("instruments.json"' not in app_js
    events = json.loads((ROOT / "assets" / "us_dividend_events.json").read_text(encoding="utf-8"))
    symbols = {(row["symbol"], row["ex_date"], row["amount_usd"]) for row in events["events"]}
    assert symbols == {("BIL", "2026-12-22", 0.319), ("XLE", "2026-12-21", 0.398), ("QLD", "2026-12-23", 0.14)}


def test_reconcile_math_matches_live_books() -> None:
    script = r"""
const fs = require('fs');
const vm = require('vm');
const ctx = { window: {} };
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('assets/pnl_reconcile.js','utf8'), ctx);
const R = ctx.SignalDeskReconcile;
const dash = JSON.parse(fs.readFileSync(process.argv[1],'utf8'));
const state = JSON.parse(fs.readFileSync(process.argv[2],'utf8'));
const trades = JSON.parse(fs.readFileSync(process.argv[3],'utf8'));
const report = JSON.parse(fs.readFileSync(process.argv[4],'utf8'));
const c = R.cryptoComposition(state, dash);
const v1 = R.v1Composition(trades, report);
const day1 = Number(v1.trade_sum_usd) + Number(c.v2_net_pnl_usd) - Number(v1.uncleared_gap_usd);
if (Math.abs(day1 - Number(c.since_day1_net_pnl_usd)) > 1e-8) throw new Error('day1 identity');
if (Math.abs((c.engine2_closed_sum_usd - c.open_entry_cost_usd) - c.engine2_realized_pnl_usd) > 1e-9) throw new Error('e2 identity');
if (Math.abs((c.engine1_realized_pnl_usd + c.engine2_realized_pnl_usd) - c.v2_realized_pnl_usd) > 1e-9) throw new Error('v2 realized identity');
if (!(v1.trade_count > 0) || !(v1.closed_count > 0)) throw new Error('v1 trades missing');
if (R.decSub(R.decSub(v1.trade_sum_usd, v1.equity_realized_usd), v1.uncleared_gap_usd) !== '0') throw new Error('v1 gap ' + v1.uncleared_gap_usd);
if (String(v1.equity_realized_usd) !== '2265.694565') throw new Error('v1 equity realized ' + v1.equity_realized_usd);
if (String(v1.trade_sum_usd) !== '2774.5981') throw new Error('v1 trade sum ' + v1.trade_sum_usd);
const pepe = c.patched_closed.find((r) => r.symbol === 'PEPEUSDT' && String(r.engine).startsWith('engine2'));
if (!pepe || !(pepe.realized_pnl_usd < -42)) throw new Error('pepe entry cost missing');
const events = JSON.parse(fs.readFileSync('assets/us_dividend_events.json','utf8')).events;
const st = JSON.parse(fs.readFileSync(process.argv[5],'utf8'));
const cashBefore = st.cash_usd;
const eqBefore = st.equity_usd;
const led = { equity_usd: 1, initial_capital_usd: 50000 };
R.applyDividendsToLedger(led, st, events);
if (!(led.dividend_cash_usd > 0)) throw new Error('dividend overlay');
if (led.equity_usd !== st.equity_usd + led.dividend_cash_usd) throw new Error('display equity');
if (st.cash_usd !== cashBefore || st.equity_usd !== eqBefore) throw new Error('state mutated');
console.log('ok');
"""
    data_root = Path("/tmp/sd-live-test")
    files = {
        "v2_dashboard.json": data_root / "v2_dashboard.json",
        "v2_state.json": data_root / "v2_state.json",
        "archive/v1/trades.json": data_root / "trades.json",
        "archive/v1/v1_settlement_report.json": data_root / "report.json",
        "strategies/defense_first_state.json": data_root / "defense.json",
    }
    data_root.mkdir(parents=True, exist_ok=True)
    for remote, dest in files.items():
        try:
            raw = subprocess.check_output(["git", "show", f"origin/data:{remote}"], cwd=ROOT)
        except subprocess.CalledProcessError:
            import pytest
            pytest.skip("origin/data is not available")
        dest.write_bytes(raw)
    proc = subprocess.run(
        [
            "node",
            "-e",
            script,
            str(files["v2_dashboard.json"]),
            str(files["v2_state.json"]),
            str(files["archive/v1/trades.json"]),
            str(files["archive/v1/v1_settlement_report.json"]),
            str(files["strategies/defense_first_state.json"]),
        ],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout
