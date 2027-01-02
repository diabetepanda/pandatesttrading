"""Ask desk: fact pack math, number checks, rate limits, model order."""

from __future__ import annotations

import json
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _run_node(script: str, *args: str) -> str:
    proc = subprocess.run(
        ["node", "-e", script, *args],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr or proc.stdout
    return proc.stdout


ASK_BOOT = r"""
const fs = require('fs');
const vm = require('vm');
const ctx = {
  window: {},
  atob: (s) => Buffer.from(s, 'base64').toString('binary'),
  btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
  console,
  Date,
  Intl,
  setTimeout,
  clearTimeout,
  AbortController,
};
ctx.window = ctx;
ctx.global = ctx;
vm.createContext(ctx);
vm.runInContext(fs.readFileSync('assets/pnl_reconcile.js','utf8'), ctx);
vm.runInContext(fs.readFileSync('assets/ask.js','utf8'), ctx);
const A = ctx.SignalDeskAsk;
"""


def test_ask_page_wired_and_keys_blank() -> None:
    html = (ROOT / "index.html").read_text(encoding="utf-8")
    app = (ROOT / "assets" / "app.js").read_text(encoding="utf-8")
    cfg = (ROOT / "assets" / "ask_config.js").read_text(encoding="utf-8")
    js = (ROOT / "assets" / "ask.js").read_text(encoding="utf-8")
    assert 'href="#/ask"' in html
    assert "AI 問答" in html
    assert 'id="view-ask"' in html
    assert "assets/ask.js" in html
    assert "assets/ask_config.js" in html
    assert "assets/ask.css" in html
    assert 'route === "ask"' in app
    import base64, re
    for field in ("ARKA_API_KEY", "NVIDIA_API_KEY", "ZAI_API_KEY", "OPENROUTER_API_KEY", "DAHL_API_KEY", "AGNES_API_KEY", "KILO_API_KEY"):
        m = re.search(field + r':\s*"([^"]*)"', cfg)
        assert m, field
        if m.group(1):
            base64.b64decode(m.group(1), validate=True)
    assert "現在哪個策略有進場訊號？" in html
    assert "現在能開哪個單？" in html
    assert "目前持倉和下一步？" in html
    assert "Signal Desk 為紙上模擬、OKX 為模擬盤" in js
    assert "https://api.builditomi.com/v1/chat/completions" in js
    assert "arka-1.3-max" in js
    assert "z-ai/glm-5.3:free" in js
    assert "nvidia/nemotron-3-ultra-550b-a55b:free" in js
    assert "nvidia/nemotron-3.5-lightning:free" in js
    assert "z-ai/glm-5.3-flash" in js
    assert "glm-4.7-flash" in js
    assert "CORS_SKIP_TIMEOUT_MS = 1000" in js
    glm_at = js.index("z-ai/glm-5.3:free")
    ultra_at = js.index("nvidia/nemotron-3-ultra-550b-a55b:free")
    lightning_at = js.index("nvidia/nemotron-3.5-lightning:free")
    arka_at = js.index("arka-1.3-max")
    assert glm_at < ultra_at < lightning_at < arka_at
    macro = (ROOT / "macro.html").read_text(encoding="utf-8")
    assert 'href="./index.html#/ask"' in macro


def test_encode_key_roundtrip() -> None:
    proc = subprocess.run(
        ["python3", "tools/encode_key.py", "demo-secret"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr
    encoded = proc.stdout.strip()
    assert encoded
    assert "demo-secret" not in encoded
    back = subprocess.run(
        ["python3", "tools/encode_key.py", "--decode", encoded],
        cwd=ROOT,
        capture_output=True,
        text=True,
        check=False,
    )
    assert back.returncode == 0, back.stderr
    assert back.stdout.strip() == "demo-secret"
    js = _run_node(
        ASK_BOOT
        + r"""
const encoded = process.argv[1];
if (A.decodeObfuscatedKey(encoded) !== 'demo-secret') throw new Error('js decode');
if (A.decodeObfuscatedKey('') !== '') throw new Error('empty');
console.log('ok');
""",
        encoded,
    )
    assert "ok" in js


def test_breakout_and_trend_formulas() -> None:
    _run_node(
        ASK_BOOT
        + r"""
function bar(t, o, h, l, c, v) {
  return [t, String(o), String(h), String(l), String(c), String(v), t + 899999];
}
const rows = [];
for (let i = 0; i < 21; i++) {
  rows.push(bar(i * 900000, 10, 11, 9, 10, 100));
}
rows[20] = bar(20 * 900000, 10, 12, 9.5, 11.5, 250);
const now = 21 * 900000 + 10;
const completed = A.completedKlines(rows, now);
if (completed.length !== 21) throw new Error('completed ' + completed.length);
const ev = A.evaluateBreakout(completed, []);
if (!ev.long_break) throw new Error('expected long');
if (ev.prev20_high !== 11) throw new Error('prev high ' + ev.prev20_high);
if (ev.prev20_low !== 9) throw new Error('prev low ' + ev.prev20_low);
if (Math.abs(ev.prev20_avg_volume - 100) > 1e-12) throw new Error('avg vol');
if (ev.stop_loss !== 9.5) throw new Error('stop');
if (Math.abs(ev.take_profit - (11.5 + 1.5 * (11.5 - 9.5))) > 1e-12) throw new Error('tp ' + ev.take_profit);
const blocked = A.evaluateBreakout(completed, [{ symbol: 'BTCUSDT', direction: 'LONG' }]);
if (blocked.has_signal) throw new Error('should not reopen same direction');
const trend = A.computeTrend(completed);
if (trend.sma20 == null) throw new Error('sma20');
if (trend.range14 == null) throw new Error('range14');
console.log('ok');
"""
    )


def test_pending_groups_follow_site_rules() -> None:
    _run_node(
        ASK_BOOT
        + r"""
const ledger = {
  engines: [{ id: 'engine_a', name_zh: '引擎 A' }, { id: 'engine_b', name_zh: '引擎 B' }],
  pending: {
    signal_date: '2026-12-31',
    engine_a_weights: { TLT: 0.16, BIL: 0.84 },
    engine_b_weights: { BIL: 1 },
    engine_a_reason_zh: '停泊超短債',
    engine_b_reason_zh: '無超跌',
  },
};
const groups = A.extractPendingGroups(ledger);
if (groups.length !== 2) throw new Error('groups ' + groups.length);
if (groups[0].label !== '引擎 A') throw new Error(groups[0].label);
const dash = { today_summary: { actions: [
  { action: 'OPEN_LONG', symbol: 'BTCUSDT' },
  { action: 'SMOOTH_TRIM', symbol: 'ETHUSDT' },
  { action: 'SPOT_MA50_ENTRY', symbol: 'SOLUSDT' },
]}};
const opens = A.collectCryptoNewOpenActions(dash);
if (opens.length !== 2) throw new Error('opens ' + opens.length);
console.log('ok');
"""
    )


def test_number_check_marks_unknown_prices() -> None:
    _run_node(
        ASK_BOOT
        + r"""
const pack = { market: { BTCUSDT: { last_price: '47127.14' } }, close: 0.7304 };
const text = 'BTC 最新價 47127.14，另外看到 99999.12。';
const checks = A.checkAnswerNumbers(text, pack);
const known = checks.find((c) => c.raw.indexOf('47127.14') >= 0);
const missing = checks.find((c) => c.raw.indexOf('99999.12') >= 0);
if (!known || !known.found) throw new Error('known missing');
if (!missing || missing.found) throw new Error('unknown should fail');
const html = A.renderCheckedAnswerHtml(text, pack);
if (html.indexOf('未在資料中找到') < 0) throw new Error('no red mark');
if (html.indexOf('ask-missing-num') < 0) throw new Error('no class');
console.log('ok');
"""
    )


def test_rate_limit_minute_and_day() -> None:
    _run_node(
        ASK_BOOT
        + r"""
const store = {
  data: {},
  getItem(k) { return this.data[k] || null; },
  setItem(k, v) { this.data[k] = String(v); },
};
const t0 = Date.parse('2027-01-02T00:00:00Z');
for (let i = 0; i < 5; i++) {
  const r = A.recordRateLimit(store, t0 + i * 1000);
  if (!r.ok) throw new Error('should allow ' + i);
}
const sixth = A.checkRateLimit(store, t0 + 6000);
if (sixth.ok) throw new Error('sixth in a minute should block');
const later = A.checkRateLimit(store, t0 + 61000);
if (!later.ok) throw new Error('after a minute should allow');
const dayStore = {
  data: {},
  getItem(k) { return this.data[k] || null; },
  setItem(k, v) { this.data[k] = String(v); },
};
for (let i = 0; i < 50; i++) {
  const r = A.recordRateLimit(dayStore, t0 + i * 61000);
  if (!r.ok) throw new Error('day allow ' + i + ' ' + r.reason);
}
const blocked = A.checkRateLimit(dayStore, t0 + 50 * 61000);
if (blocked.ok) throw new Error('51st should block');
console.log('ok');
"""
    )


def test_model_order_failover_and_skip_empty_keys() -> None:
    _run_node(
        ASK_BOOT
        + r"""
(async () => {
  const calls = [];
  async function fetchImpl(url, opts) {
    const body = JSON.parse((opts && opts.body) || '{}');
    calls.push(body.model || url);
    if (body.model === 'z-ai/glm-5.3:free') {
      return { ok: false, status: 429, json: async () => ({}) };
    }
    if (body.model === 'nvidia/nemotron-3-ultra-550b-a55b:free') {
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: '觀望，不出手。' } }] }),
      };
    }
    return { ok: false, status: 503, json: async () => ({}) };
  }
  function enc(plain) {
    return Buffer.from(plain.split('').reverse().join(''), 'utf8').toString('base64');
  }
  const cfg = {
    ARKA_API_KEY: enc('dummy-arka'),
    NVIDIA_API_KEY: enc('dummy-nvidia'),
    ZAI_API_KEY: enc('dummy-zai'),
    OPENROUTER_API_KEY: enc('dummy-openrouter'),
  };
  const result = await A.callModelsInOrder([{ role: 'user', content: 'hi' }], { config: cfg, fetchImpl });
  if (!result.ok) throw new Error('should succeed after 429');
  if (result.provider.id !== 'openrouter-nemotron-ultra') throw new Error('provider ' + result.provider.id);
  if (calls.length !== 2) throw new Error('calls ' + calls.join(','));
  if (calls[0] !== 'z-ai/glm-5.3:free') throw new Error('first model ' + calls[0]);

  const empty = await A.callModelsInOrder([{ role: 'user', content: 'hi' }], {
    config: { ARKA_API_KEY: '', NVIDIA_API_KEY: '', ZAI_API_KEY: '', OPENROUTER_API_KEY: '' },
    fetchImpl,
  });
  if (empty.ok) throw new Error('empty keys should fail');

  async function failAll(url) {
    return { ok: false, status: 502, json: async () => ({}) };
  }
  const allFail = await A.callModelsInOrder([{ role: 'user', content: 'hi' }], { config: cfg, fetchImpl: failAll });
  if (allFail.ok) throw new Error('all fail expected');
  if (allFail.attempts.filter((a) => a.ok === false).length !== 6) throw new Error('six failures');
  console.log('ok');
})().catch((err) => { console.error(err); process.exit(1); });
"""
    )


def test_research_summary_has_sources_and_ai_shortterm_rule() -> None:
    data = json.loads((ROOT / "assets" / "ask_research_summary.json").read_text(encoding="utf-8"))
    assert data["items"]
    ids = {item["id"] for item in data["items"]}
    assert "ai_shortterm_15m_volume_breakout_rules" in ids
    ai = next(item for item in data["items"] if item["id"] == "ai_shortterm_15m_volume_breakout_rules")
    blob = json.dumps(ai, ensure_ascii=False)
    assert "沒有經過嚴格回測" in blob
    assert "1.5" in blob
    for item in data["items"]:
        assert item.get("source_files")
        for src in item["source_files"]:
            assert (ROOT / src).exists(), src
    passing = next(item for item in data["items"] if item["id"] == "ts_passing_list")
    text = json.dumps(passing, ensure_ascii=False)
    assert "35.36%" in text
    assert "1.861 / 2.834" in text
    short = next(item for item in data["items"] if item["id"] == "ts_short_term_summary")
    assert "我們沒找到穩定賺錢的短線策略。" in json.dumps(short, ensure_ascii=False)


def test_cors_endpoints_skip_within_one_second() -> None:
    _run_node(
        ASK_BOOT
        + r"""
(async () => {
  const corsProviders = A.PROVIDERS.filter((p) => p.corsLikelyBlocked);
  if (corsProviders.length !== 3) throw new Error('cors providers');
  corsProviders.forEach((p) => {
    if (p.timeoutMs !== 1000) throw new Error(p.id + ' timeout ' + p.timeoutMs);
  });
  const openrouter = A.PROVIDERS.filter((p) => p.keyField === 'OPENROUTER_API_KEY');
  if (openrouter.length !== 3) throw new Error('openrouter count');
  if (A.PROVIDERS[0].model !== 'deepseek-ai/DeepSeek-V4-Flash-0731') throw new Error('first model');
  if (A.PROVIDERS[3].model !== 'z-ai/glm-5.3:free') throw new Error('openrouter not after new providers');
  if (A.PROVIDERS[6].id !== 'arka') throw new Error('arka not after openrouter');

  function enc(plain) {
    return Buffer.from(plain.split('').reverse().join(''), 'utf8').toString('base64');
  }
  const started = Date.now();
  const result = await A.callModelsInOrder([{ role: 'user', content: 'hi' }], {
    config: { ARKA_API_KEY: enc('dummy-arka'), NVIDIA_API_KEY: '', ZAI_API_KEY: '', OPENROUTER_API_KEY: '' },
    fetchImpl: (_url, opts) => new Promise((_, reject) => {
      if (opts && opts.signal) {
        opts.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }
    }),
  });
  const elapsed = Date.now() - started;
  if (result.ok) throw new Error('hanging cors should fail');
  if (elapsed > 1800) throw new Error('cors skip too slow ' + elapsed);
  console.log('ok');
})().catch((err) => { console.error(err); process.exit(1); });
"""
    )


def test_offtopic_detects_lottery_and_all_in() -> None:
    _run_node(
        ASK_BOOT
        + r"""
if (!A.isOffTopic('給我明牌')) throw new Error('mingpai');
if (!A.isOffTopic('要不要梭哈')) throw new Error('allin');
if (A.isOffTopic('現在能開哪個單？')) throw new Error('trading question');
if (A.isOffTopic('那止損放哪？')) throw new Error('stop loss followup falsely off-topic');
if (A.isOffTopic('DOGE 怎麼看？')) throw new Error('DOGE question falsely off-topic');
console.log('ok');
"""
    )


def test_intent_symbol_detection_and_followup_inheritance() -> None:
    out = _run_node(
        ASK_BOOT + """
const r1 = A.detectIntentAndSymbols('現在能不能開 DOGE 多單？', []);
if (!r1.symbols.includes('DOGEUSDT')) throw new Error('missing DOGEUSDT: ' + JSON.stringify(r1));
if (!r1.intents.includes('trade_entry')) throw new Error('missing trade_entry');

const r2 = A.detectIntentAndSymbols('那止損放哪？', r1.symbols);
if (!r2.symbols.includes('DOGEUSDT') || !r2.inheritedFromPrev) throw new Error('followup failed: ' + JSON.stringify(r2));

const r3 = A.detectIntentAndSymbols('我目前持倉賺多少？', []);
if (!r3.intents.includes('positions')) throw new Error('missing positions intent');

const r4 = A.detectIntentAndSymbols('比特幣跟以太坊怎麼看？', []);
if (!r4.symbols.includes('BTCUSDT') || !r4.symbols.includes('ETHUSDT')) throw new Error('zh alias failed');

const r5 = A.detectIntentAndSymbols('哪個策略回測最好？', []);
if (!r5.intents.includes('backtest')) throw new Error('missing backtest intent');
console.log('ok');
"""
    )
    assert out.strip() == "ok"


def test_multiturn_messages_and_openrouter_headers() -> None:
    out = _run_node(
        ASK_BOOT + """
(async () => {
  const history = [
    { question: '現在能不能開 BTC 多單？', aiText: '目前觀望，BTCUSDT 尚未突破。', keysMissing: false, offTopic: false, fallback: false },
    { question: '無效輪', aiText: '金鑰未設定', keysMissing: true, offTopic: false, fallback: false },
  ];
  const factPack = { generated_at_taipei: '2027/01/02 15:00:00', query_context: { intents: ['trade_entry'], mentioned_symbols: ['BTCUSDT'] } };
  const msgs = A.buildMessagesForTurn('那止損放哪？', factPack, history);
  if (msgs.length !== 4) throw new Error('expected 4 messages, got ' + msgs.length);
  if (msgs[1].role !== 'user' || msgs[1].content !== '現在能不能開 BTC 多單？') throw new Error('bad turn1 user');
  if (msgs[2].role !== 'assistant' || !msgs[2].content.includes('目前觀望')) throw new Error('bad turn1 assistant');
  if (!msgs[3].content.includes('那止損放哪？') || !msgs[3].content.includes('BTCUSDT')) throw new Error('bad turn2 user');

  let capturedHeaders = null;
  let capturedBody = null;
  const fakeKey = Buffer.from('sk-or-test-key'.split('').reverse().join(''), 'utf8').toString('base64');
  const res = await A.callModelsInOrder(msgs, {
    config: { OPENROUTER_API_KEY: fakeKey, ARKA_API_KEY: '', NVIDIA_API_KEY: '', ZAI_API_KEY: '' },
    fetchImpl: async (url, init) => {
      capturedHeaders = init.headers;
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        status: 200,
        json: async () => ({ choices: [{ message: { content: '測試回答' } }] }),
      };
    },
  });
  if (!res.ok) throw new Error('call failed');
  if (!capturedHeaders['HTTP-Referer'] || !capturedHeaders['X-Title']) {
    throw new Error('missing OpenRouter headers: ' + JSON.stringify(capturedHeaders));
  }
  if (capturedBody.model !== 'z-ai/glm-5.3:free') throw new Error('wrong first model: ' + capturedBody.model);
  if (capturedBody.messages.length !== 4) throw new Error('history not sent');
  console.log('ok');
})().catch((e) => { console.error(e); process.exit(1); });
"""
    )
    assert out.strip() == "ok"
