"""Signal Desk display reconciliation stays strictly on raw data books and flags discrepancies in red."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def test_reconcile_assets_are_wired_and_pages_hide_internal_names() -> None:
    index_html = (ROOT / "index.html").read_text(encoding="utf-8")
    strategies_js = (ROOT / "assets" / "strategies.js").read_text(encoding="utf-8")
    v2_js = (ROOT / "assets" / "v2.js").read_text(encoding="utf-8")
    app_js = (ROOT / "assets" / "app.js").read_text(encoding="utf-8")
    ai_js = (ROOT / "assets" / "ai_shortterm.js").read_text(encoding="utf-8")

    assert "pnl_reconcile.js" in index_html
    assert "reconcileCryptoAccount" in strategies_js
    assert "reconcileStandardAccount" in strategies_js
    assert "renderAuditStripHtml" in strategies_js
    assert "reconcileCryptoAccount" in v2_js
    assert "reconcileStandardAccount" in v2_js
    assert "renderAuditStripHtml" in v2_js
    assert "reconcileAiShortTermAccount" in ai_js
    assert "applyDividendsToLedger" not in strategies_js
    assert "applyDividendsToLedger" not in v2_js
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


def test_reconcile_math_matches_live_books() -> None:
    js_bin = shutil.which("node")
    is_jsc = False
    if not js_bin:
        jsc_path = Path("/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc")
        if jsc_path.exists():
            js_bin = str(jsc_path)
            is_jsc = True
    assert js_bin is not None, "Expected either node or macOS jsc to verify reconciliation helpers"

    data_root = Path("/tmp/sd-live-test")
    files = {
        "v2_dashboard.json": data_root / "v2_dashboard.json",
        "v2_state.json": data_root / "v2_state.json",
        "archive/v1/trades.json": data_root / "trades.json",
        "archive/v1/v1_settlement_report.json": data_root / "report.json",
        "strategies/defense_first.json": data_root / "defense_dash.json",
        "strategies/defense_first_state.json": data_root / "defense_state.json",
    }
    data_root.mkdir(parents=True, exist_ok=True)
    for remote, dest in files.items():
        try:
            raw = subprocess.check_output(["git", "show", f"origin/data:{remote}"], cwd=ROOT)
        except subprocess.CalledProcessError:
            pytest.skip("origin/data is not available")
        dest.write_bytes(raw)

    aist_path = ROOT / "data" / "ai_shortterm" / "ledger.json"

    core_assertions = r"""
const R = window.SignalDeskReconcile;
const c = R.cryptoComposition(state, dash);
const v1 = R.v1Composition(trades, report);
const day1 = Number(v1.trade_sum_usd) + Number(c.v2_net_pnl_usd) - Number(v1.uncleared_gap_usd);
if (Math.abs(day1 - Number(c.since_day1_net_pnl_usd)) > 1e-8) throw new Error('day1 identity');
if (Math.abs((c.engine1_realized_pnl_usd + c.engine2_realized_pnl_usd) - c.v2_realized_pnl_usd) > 1e-9) throw new Error('v2 realized identity');
if (!(v1.trade_count > 0) || !(v1.closed_count > 0)) throw new Error('v1 trades missing');
if (R.decSub(R.decSub(v1.trade_sum_usd, v1.equity_realized_usd), v1.uncleared_gap_usd) !== '0') throw new Error('v1 gap ' + v1.uncleared_gap_usd);
if (String(v1.equity_realized_usd) !== '2774.5981') throw new Error('v1 equity realized ' + v1.equity_realized_usd);
if (String(v1.trade_sum_usd) !== '2774.5981') throw new Error('v1 trade sum ' + v1.trade_sum_usd);
if (String(v1.uncleared_gap_usd) !== '0') throw new Error('v1 uncleared gap must be 0, got ' + v1.uncleared_gap_usd);

// Strict reconciliation checks on repaired live books: all must reconcile cleanly
const cryptoRec = R.reconcileCryptoAccount(dash, state, trades, report);
if (cryptoRec.ok !== true) throw new Error('repaired crypto account must reconcile cleanly: ' + JSON.stringify(cryptoRec));
if (!(Math.abs(cryptoRec.v1_gap_usd) < 0.01)) throw new Error('unexpected v1 gap ' + cryptoRec.v1_gap_usd);
if (cryptoRec.null_realized_count !== 0) throw new Error('crypto closed_positions must have 0 null realized rows');

const stdRec = R.reconcileStandardAccount(defenseDash, defenseState);
if (stdRec.ok !== true) throw new Error('repaired defense_first account must reconcile cleanly: ' + JSON.stringify(stdRec));

const aistRec = R.reconcileAiShortTermAccount(aistLedger);
if (aistRec.ok !== true) throw new Error('AI shortterm ledger must reconcile cleanly: ' + JSON.stringify(aistRec));

// Tamper checks: broken books must still flag ok === false in red
const tamperedDash = JSON.parse(JSON.stringify(dash));
tamperedDash.summary.v2_realized_pnl_usd = Number(tamperedDash.summary.v2_realized_pnl_usd) - 25.0;
if (R.reconcileCryptoAccount(tamperedDash, state, trades, report).ok !== false) {
  throw new Error('tampered crypto realized_pnl must flag not-ok');
}
const tamperedStd = JSON.parse(JSON.stringify(defenseDash));
tamperedStd.equity_usd = Number(tamperedStd.equity_usd) + 15.0;
if (R.reconcileStandardAccount(tamperedStd, defenseState).ok !== false) {
  throw new Error('tampered standard strategy equity must flag not-ok');
}
"""

    if is_jsc:
        script = f"""
var window = this;
load({json.dumps(str(ROOT / "assets" / "pnl_reconcile.js"))});
const dash = JSON.parse(read({json.dumps(str(files["v2_dashboard.json"]))}));
const state = JSON.parse(read({json.dumps(str(files["v2_state.json"]))}));
const trades = JSON.parse(read({json.dumps(str(files["archive/v1/trades.json"]))}));
const report = JSON.parse(read({json.dumps(str(files["archive/v1/v1_settlement_report.json"]))}));
const defenseDash = JSON.parse(read({json.dumps(str(files["strategies/defense_first.json"]))}));
const defenseState = JSON.parse(read({json.dumps(str(files["strategies/defense_first_state.json"]))}));
const aistLedger = JSON.parse(read({json.dumps(str(aist_path))}));
{core_assertions}
print('ok');
"""
        proc = subprocess.run([js_bin, "-e", script], cwd=ROOT, capture_output=True, text=True, check=False)
    else:
        script = f"""
const fs = require('fs');
const vm = require('vm');
const ctx = {{ window: {{}} }};
ctx.window = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('assets/pnl_reconcile.js','utf8'), ctx);
const window = ctx;
const dash = JSON.parse(fs.readFileSync({json.dumps(str(files["v2_dashboard.json"]))},'utf8'));
const state = JSON.parse(fs.readFileSync({json.dumps(str(files["v2_state.json"]))},'utf8'));
const trades = JSON.parse(fs.readFileSync({json.dumps(str(files["archive/v1/trades.json"]))},'utf8'));
const report = JSON.parse(fs.readFileSync({json.dumps(str(files["archive/v1/v1_settlement_report.json"]))},'utf8'));
const defenseDash = JSON.parse(fs.readFileSync({json.dumps(str(files["strategies/defense_first.json"]))},'utf8'));
const defenseState = JSON.parse(fs.readFileSync({json.dumps(str(files["strategies/defense_first_state.json"]))},'utf8'));
const aistLedger = JSON.parse(fs.readFileSync({json.dumps(str(aist_path))},'utf8'));
{core_assertions}
console.log('ok');
"""
        proc = subprocess.run([js_bin, "-e", script], cwd=ROOT, capture_output=True, text=True, check=False)

    assert proc.returncode == 0, proc.stderr or proc.stdout
    assert "ok" in proc.stdout
