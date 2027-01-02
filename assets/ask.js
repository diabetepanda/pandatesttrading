(function (global) {
  "use strict";

  const CFG = global.SIGNAL_DESK_CONFIG || {};
  const DATA_BASE = CFG.DATA_BASE || "https://raw.githubusercontent.com/diabetepanda/pandatesttrading/data";
  const REQUEST_TIMEOUT_MS = Math.max(CFG.REQUEST_TIMEOUT_MS || 0, 12000);
  const LLM_TIMEOUT_MS = 20000;
  const CORS_SKIP_TIMEOUT_MS = 1000;
  const MAX_QUESTION_CHARS = 500;
  const RATE_PER_MINUTE = 5;
  const RATE_PER_DAY = 50;
  const RATE_KEY = "signal_desk_ask_quota_v1";
  const DISCLAIMER = "Signal Desk 為紙上模擬、OKX 為模擬盤；此回答由免費模型產生，僅供參考，不是真錢投資建議。";
  const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT"];
  const INTERVALS = [
    { key: "15m", label: "15 分鐘" },
    { key: "1h", label: "1 小時" },
    { key: "4h", label: "4 小時" },
    { key: "1d", label: "日線" },
  ];
  const US_STATE_FILES = {
    "us-allweather-dual": "strategies/us_allweather_state.json",
    "us-allweather-v2": "strategies/us_allweather_v2_state.json",
    "cross-market-momentum": "strategies/cross_market_momentum_state.json",
    "defense-first-levered-backup": "strategies/defense_first_state.json",
    "us-macro-dynamic": "strategies/macro_alloc_state.json",
    "us-inflation-gate-lowcorr": "strategies/inflation_gate_lowcorr_state.json",
  };
  const PROVIDERS = [
    {
      id: "openrouter-glm",
      name: "OpenRouter",
      url: "https://openrouter.ai/api/v1/chat/completions",
      model: "z-ai/glm-5.3:free",
      keyField: "OPENROUTER_API_KEY",
      timeoutMs: LLM_TIMEOUT_MS,
    },
    {
      id: "openrouter-nemotron-ultra",
      name: "OpenRouter",
      url: "https://openrouter.ai/api/v1/chat/completions",
      model: "nvidia/nemotron-3-ultra-550b-a55b:free",
      keyField: "OPENROUTER_API_KEY",
      timeoutMs: LLM_TIMEOUT_MS,
    },
    {
      id: "openrouter-nemotron-lightning",
      name: "OpenRouter",
      url: "https://openrouter.ai/api/v1/chat/completions",
      model: "nvidia/nemotron-3.5-lightning:free",
      keyField: "OPENROUTER_API_KEY",
      timeoutMs: LLM_TIMEOUT_MS,
    },
    {
      id: "arka",
      name: "Arka",
      url: "https://api.builditomi.com/v1/chat/completions",
      model: "arka-1.3-max",
      keyField: "ARKA_API_KEY",
      timeoutMs: CORS_SKIP_TIMEOUT_MS,
      corsLikelyBlocked: true,
    },
    {
      id: "nvidia",
      name: "NVIDIA",
      url: "https://integrate.api.nvidia.com/v1/chat/completions",
      model: "z-ai/glm-5.3-flash",
      keyField: "NVIDIA_API_KEY",
      timeoutMs: CORS_SKIP_TIMEOUT_MS,
      corsLikelyBlocked: true,
    },
    {
      id: "zai",
      name: "Z.ai",
      url: "https://api.z.ai/api/paas/v4/chat/completions",
      model: "glm-4.7-flash",
      keyField: "ZAI_API_KEY",
      timeoutMs: CORS_SKIP_TIMEOUT_MS,
      corsLikelyBlocked: true,
    },
  ];

  const SYSTEM_PROMPT = [
    "你是 Signal Desk 的問答助手。全程使用繁體中文（台灣用語），時間一律用台北時間（Asia/Taipei）。",
    "你只能根據使用者訊息裡附上的「事實包」JSON 回答，不得使用事實包以外的知識來補充價格、新聞、未提供的行情或部位。",
    "事實包沒有的東西就明確說沒有，不准編造。",
    "回答必須包含：偏多、偏空或觀望；建議的商品和方向（也可以建議不開）；理由；主要風險；看法在什麼情況下失效。",
    "每一個數字和理由都要標出處：事實包裡的哪個欄位、來自哪個檔案或 API、資料時間。",
    "策略訊號段的數字由程式計算，你只能引用，不准改寫或重算後當成新數字。",
    "若問題與交易無關，例如問明牌、問要不要梭哈、閒聊，請禮貌拒答，並只根據事實包列出目前策略訊號狀態。",
    "不要叫使用者把全部資金投入單一部位。",
    "回答最後請重複這句聲明：Signal Desk 為紙上模擬、OKX 為模擬盤；此回答由免費模型產生，僅供參考，不是真錢投資建議。",
  ].join("\n");

  let lastFactPack = null;
  let lastSignalsHtml = "";
  let pageReady = false;
  let asking = false;

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function finiteOrNull(val) {
    if (val == null || val === "") return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function taipeiNowParts(date) {
    const dt = date instanceof Date ? date : new Date();
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(dt);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const hh = map.hour === "24" ? "00" : (map.hour || "00");
    return {
      date: `${map.year}-${map.month}-${map.day}`,
      stamp: `${map.year}/${map.month}/${map.day} ${hh}:${map.minute}:${map.second}`,
    };
  }

  function formatTaipeiFromMs(ms) {
    if (!Number.isFinite(Number(ms))) return "--";
    return taipeiNowParts(new Date(Number(ms))).stamp;
  }

  function decodeObfuscatedKey(value) {
    const raw = String(value == null ? "" : value).trim();
    if (!raw) return "";
    try {
      const bin = global.atob(raw);
      return bin.split("").reverse().join("");
    } catch (_) {
      return "";
    }
  }

  function readAskConfig() {
    return global.SIGNAL_DESK_ASK_CONFIG || {};
  }

  function decodedKeys(cfg) {
    const src = cfg || readAskConfig();
    const out = {};
    PROVIDERS.forEach((p) => {
      out[p.keyField] = decodeObfuscatedKey(src[p.keyField]);
    });
    return out;
  }

  function keysAreEmpty(cfg) {
    const keys = decodedKeys(cfg);
    return PROVIDERS.every((p) => !keys[p.keyField]);
  }

  function memoryStorage() {
    const map = {};
    return {
      getItem(k) { return Object.prototype.hasOwnProperty.call(map, k) ? map[k] : null; },
      setItem(k, v) { map[k] = String(v); },
    };
  }

  function getStorage(storage) {
    if (storage) return storage;
    try {
      if (global.localStorage) return global.localStorage;
    } catch (_) {}
    return memoryStorage();
  }

  function checkRateLimit(storage, nowMs) {
    const store = getStorage(storage);
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const day = taipeiNowParts(new Date(now)).date;
    let state = { minute: [], day: day, dayCount: 0 };
    try {
      const parsed = JSON.parse(store.getItem(RATE_KEY) || "null");
      if (parsed && typeof parsed === "object") state = parsed;
    } catch (_) {}
    const minute = (Array.isArray(state.minute) ? state.minute : []).filter((t) => now - Number(t) < 60000);
    const dayCount = state.day === day ? Number(state.dayCount || 0) : 0;
    if (minute.length >= RATE_PER_MINUTE) {
      return { ok: false, reason: "每個瀏覽器每分鐘最多 5 問，請稍後再試。", minuteCount: minute.length, dayCount: dayCount };
    }
    if (dayCount >= RATE_PER_DAY) {
      return { ok: false, reason: "每個瀏覽器每天最多 50 問，請明天再試。", minuteCount: minute.length, dayCount: dayCount };
    }
    return { ok: true, minuteCount: minute.length, dayCount: dayCount, minute: minute, day: day };
  }

  function recordRateLimit(storage, nowMs) {
    const store = getStorage(storage);
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    const preview = checkRateLimit(store, now);
    if (!preview.ok) return preview;
    const minute = (preview.minute || []).concat([now]);
    store.setItem(RATE_KEY, JSON.stringify({
      minute: minute,
      day: preview.day,
      dayCount: preview.dayCount + 1,
    }));
    return { ok: true, minuteCount: minute.length, dayCount: preview.dayCount + 1 };
  }

  function parseKlines(rows) {
    return (Array.isArray(rows) ? rows : []).map((r) => ({
      openTime: Number(r[0]),
      open: String(r[1]),
      high: String(r[2]),
      low: String(r[3]),
      close: String(r[4]),
      volume: String(r[5]),
      closeTime: Number(r[6]),
    }));
  }

  function completedKlines(rows, nowMs) {
    const now = Number.isFinite(nowMs) ? nowMs : Date.now();
    return parseKlines(rows).filter((k) => Number.isFinite(k.closeTime) && k.closeTime < now);
  }

  function mean(nums) {
    if (!nums.length) return null;
    let s = 0;
    for (const n of nums) s += n;
    return s / nums.length;
  }

  function maxNum(nums) {
    return nums.reduce((a, b) => (b > a ? b : a), nums[0]);
  }

  function minNum(nums) {
    return nums.reduce((a, b) => (b < a ? b : a), nums[0]);
  }

  function sma(closes, n) {
    if (closes.length < n) return null;
    const slice = closes.slice(-n).map(Number);
    return mean(slice);
  }

  function computeTrend(completed) {
    const closes = completed.map((k) => Number(k.close));
    const last = completed[completed.length - 1] || null;
    const lastClose = last ? Number(last.close) : null;
    const sma20 = sma(closes, 20);
    const sma50 = sma(closes, 50);
    const window14 = completed.slice(-14);
    const high14 = window14.length ? maxNum(window14.map((k) => Number(k.high))) : null;
    const low14 = window14.length ? minNum(window14.map((k) => Number(k.low))) : null;
    const range14 = high14 != null && low14 != null ? high14 - low14 : null;
    return {
      last_close: last ? last.close : null,
      last_close_time_taipei: last ? formatTaipeiFromMs(last.closeTime) : null,
      sma20: sma20,
      sma50: sma50,
      sma20_formula: "SMA20 = 最近 20 根已收盤收盤價加總 ÷ 20",
      sma50_formula: "SMA50 = 最近 50 根已收盤收盤價加總 ÷ 50",
      close_vs_sma20: lastClose != null && sma20 != null ? (lastClose > sma20 ? "收盤高於 SMA20" : (lastClose < sma20 ? "收盤低於 SMA20" : "收盤等於 SMA20")) : null,
      close_vs_sma50: lastClose != null && sma50 != null ? (lastClose > sma50 ? "收盤高於 SMA50" : (lastClose < sma50 ? "收盤低於 SMA50" : "收盤等於 SMA50")) : null,
      range14_high: high14,
      range14_low: low14,
      range14: range14,
      range14_formula: "近 14 期波動範圍 = 最近 14 根已收盤 K 線最高價最大值 − 最低價最小值",
      raw_closes_20: completed.slice(-20).map((k) => k.close),
      raw_closes_50: completed.slice(-50).map((k) => k.close),
      raw_highs_14: window14.map((k) => k.high),
      raw_lows_14: window14.map((k) => k.low),
    };
  }

  function evaluateBreakout(completed, openPositions) {
    if (!completed || completed.length < 21) {
      return {
        has_signal: false,
        direction: "無",
        conclusion: "已收盤 15 分鐘 K 線不足 21 根，無法判斷。",
      };
    }
    const last = completed[completed.length - 1];
    const prev = completed.slice(-21, -1);
    const prevHigh = maxNum(prev.map((k) => Number(k.high)));
    const prevLow = minNum(prev.map((k) => Number(k.low)));
    const prevVols = prev.map((k) => Number(k.volume));
    const avgVol = mean(prevVols);
    const close = Number(last.close);
    const volume = Number(last.volume);
    const high = Number(last.high);
    const low = Number(last.low);
    const longBreak = close > prevHigh && volume > avgVol;
    const shortBreak = close < prevLow && volume > avgVol;
    let direction = "無";
    if (longBreak) direction = "做多";
    else if (shortBreak) direction = "做空";
    const heldSame = (openPositions || []).some((p) => {
      const dir = String(p.direction || "").toUpperCase();
      if (direction === "做多") return dir === "LONG";
      if (direction === "做空") return dir === "SHORT";
      return false;
    });
    let stop = null;
    let take = null;
    let stopDist = null;
    if (direction === "做多") {
      stop = low;
      stopDist = close - low;
      take = close + 1.5 * stopDist;
    } else if (direction === "做空") {
      stop = high;
      stopDist = high - close;
      take = close - 1.5 * stopDist;
    }
    let conclusion;
    if (direction === "無") {
      conclusion = "沒有訊號：收盤未同時滿足突破前 20 根高低點與放量條件。";
    } else if (heldSame) {
      conclusion = `規則出現${direction}條件，但同一商品已有同方向持倉，不重複開。`;
    } else {
      conclusion = `出現${direction}訊號，可以依規則評估開倉。`;
    }
    return {
      candle_close_time_utc_ms: last.closeTime,
      candle_close_time_taipei: formatTaipeiFromMs(last.closeTime),
      close: last.close,
      high: last.high,
      low: last.low,
      volume: last.volume,
      prev20_high: prevHigh,
      prev20_low: prevLow,
      prev20_avg_volume: avgVol,
      prev20_high_formula: "前 20 根最高價 = 最近一根已收盤 K 線之前 20 根最高價的最大值",
      prev20_low_formula: "前 20 根最低價 = 最近一根已收盤 K 線之前 20 根最低價的最小值",
      prev20_avg_volume_formula: "前 20 根平均量 = 前 20 根成交量加總 ÷ 20",
      long_rule: "收盤價高於前 20 根的最高價，而且成交量高於前 20 根的平均量",
      short_rule: "收盤價低於前 20 根的最低價，而且成交量高於前 20 根的平均量",
      long_break: longBreak,
      short_break: shortBreak,
      has_signal: direction !== "無" && !heldSame,
      raw_direction: direction,
      direction: direction === "無" ? "無" : direction,
      blocked_same_direction: heldSame,
      stop_loss: stop,
      take_profit: take,
      stop_distance: stopDist,
      take_profit_formula: "停利 = 收盤價 ± 1.5 × 停損距離；多單停損距離 = 收盤 − 低點，空單停損距離 = 高點 − 收盤",
      max_hold: "4 小時",
      conclusion: conclusion,
    };
  }

  function extractPendingGroups(ledger) {
    const pending = ledger && ledger.pending;
    if (!pending || typeof pending !== "object") return [];
    const groups = [];
    const engMap = {};
    (ledger.engines || []).forEach((e) => {
      if (e && e.id) engMap[e.id] = e.name_zh || e.id;
    });
    if (pending.weights && typeof pending.weights === "object" && Object.keys(pending.weights).length > 0) {
      groups.push({
        label: null,
        weights: pending.weights,
        reason: pending.reason_zh || "",
      });
    }
    const labelMap = {
      engine_a: engMap.engine_a || "引擎 A",
      engine_b: engMap.engine_b || "引擎 B",
      trend: engMap.engine_trend || "趨勢引擎",
      crash: engMap.engine_crash || "急跌抄底引擎",
    };
    Object.keys(pending).forEach((k) => {
      if (k === "weights" || !k.endsWith("_weights")) return;
      const wObj = pending[k];
      if (!wObj || typeof wObj !== "object" || Object.keys(wObj).length === 0) return;
      const prefix = k.slice(0, -"_weights".length);
      groups.push({
        label: labelMap[prefix] || engMap[prefix] || engMap[`engine_${prefix}`] || prefix,
        weights: wObj,
        reason: pending[`${prefix}_reason_zh`] || pending.reason_zh || "",
      });
    });
    return groups;
  }

  function collectCryptoNewOpenActions(dash) {
    const ts = dash && dash.today_summary;
    const actions = Array.isArray(ts && ts.actions) ? ts.actions : [];
    const opens = [];
    actions.forEach((a) => {
      const act = String(a.action || "").toUpperCase();
      if (act === "OPEN_LONG") opens.push({ ...a, tagLabel: "新開做多" });
      else if (act === "OPEN_SHORT") opens.push({ ...a, tagLabel: "新開做空" });
      else if (act === "SPOT_MA50_ENTRY") opens.push({ ...a, tagLabel: "現貨進場" });
      else if (act === "CARRY_ENTRY") opens.push({ ...a, tagLabel: "套利進場" });
    });
    return opens;
  }

  function weightsText(weights) {
    if (!weights || typeof weights !== "object") return "無";
    return Object.keys(weights).map((k) => `${k} ${weights[k]}`).join("、") || "無";
  }

  function buildStandardStrategySignal(meta, ledger) {
    const pendingGroups = extractPendingGroups(ledger);
    const engines = (ledger.engines || []).map((e) => {
      const sig = e.signal || {};
      return {
        engine_id: e.id,
        engine_name: e.name_zh || e.id,
        asof_date: sig.asof_date || ledger.last_bar_date || null,
        reason_zh: sig.reason_zh || "",
        pick: sig.pick || null,
        eligible_symbols: sig.eligible_symbols || null,
        entry_symbols: sig.entry_symbols || null,
        exit_symbols: sig.exit_symbols || null,
        target_weights: e.target_weights || sig.target_weights || null,
        current_weights: e.weights || null,
        candidates: (sig.candidates || []).map((c) => ({
          symbol: c.symbol,
          name_zh: c.name_zh,
          close: c.close,
          ma60: c.ma60,
          ma200: c.ma200,
          ma5: c.ma5,
          rsi2: c.rsi2,
          ret_20: c.ret_20,
          momentum_score: c.momentum_score,
          eligible: c.eligible,
          held: c.held,
          entry_signal: c.entry_signal,
          exit_signal: c.exit_signal,
        })),
      };
    });
    const positions = (ledger.positions || []).map((p) => ({
      symbol: p.symbol,
      name_zh: p.name_zh,
      side: p.side,
      side_zh: p.side_zh,
      engine: p.engine,
      qty: p.qty,
      avg_px: p.avg_px,
      last_px: p.last_px,
      stop_px: p.stop_px == null ? null : p.stop_px,
      weight_pct: p.weight_pct,
    }));
    const hasPending = pendingGroups.length > 0;
    const entryHits = [];
    engines.forEach((e) => {
      (e.candidates || []).forEach((c) => {
        if (c.entry_signal) entryHits.push(`${e.engine_name} ${c.symbol}`);
      });
    });
    const pendingSymbols = [];
    pendingGroups.forEach((g) => {
      Object.keys(g.weights || {}).forEach((sym) => {
        if (pendingSymbols.indexOf(sym) < 0) pendingSymbols.push(sym);
      });
    });
    return {
      strategy_id: meta.id,
      strategy_name: meta.name_zh || ledger.name_zh,
      status_zh: ledger.status_zh || meta.status_zh,
      has_signal: hasPending || entryHits.length > 0,
      signal_label: hasPending ? "有尚未執行之目標權重" : (entryHits.length ? "有進場訊號" : "目前沒有新的待執行目標"),
      direction: positions.some((p) => String(p.side || "").toUpperCase() === "SHORT") ? "含空單" : "做多／持有",
      symbols: hasPending ? pendingSymbols : positions.map((p) => p.symbol),
      trigger_values: engines,
      pending_groups: pendingGroups,
      pending_signal_date: ledger.pending && ledger.pending.signal_date,
      stop_loss: "資料未提供停損價",
      take_profit: "資料未提供停利價",
      positions: positions,
      equity_usd: ledger.equity_usd,
      cash_usd: ledger.cash_usd,
      source: meta.source_file,
      data_time: ledger.updated_at_taipei || ledger.updated_at_utc,
      interpretation: "依網站策略專區：pending 目標權重視為尚未執行訊號；engine.signal.reason_zh、candidates.entry_signal／eligible 依原始欄位呈現，不另作解讀。",
    };
  }

  function buildCryptoStrategySignal(dash) {
    const opens = collectCryptoNewOpenActions(dash);
    const e1 = (dash && dash.engine1) || {};
    const e2 = (dash && dash.engine2) || {};
    const ts = (dash && dash.today_summary) || {};
    const positions = [];
    (e1.positions || []).forEach((p) => {
      positions.push({
        engine: "engine1",
        symbol: p.symbol,
        side: p.side,
        side_zh: p.side_zh,
        qty: p.qty,
        entry_px: p.entry_px,
        mark_px: p.mark_px,
        stop_px: p.stop_px,
      });
    });
    (e2.spot_positions || []).forEach((p) => {
      positions.push({
        engine: "engine2_spot",
        symbol: p.spot_symbol || p.symbol,
        side: "SPOT",
        qty: p.qty,
        entry_px: p.entry_px,
        last_px: p.last_px,
        stop_px: p.stop_px == null ? null : p.stop_px,
      });
    });
    (e2.carry_positions || []).forEach((p) => {
      positions.push({
        engine: "engine2_carry",
        symbol: p.spot_symbol || p.symbol,
        side: "CARRY",
        qty: p.qty,
      });
    });
    return {
      strategy_id: "crypto-v2-dual",
      strategy_name: "加密 V2 雙引擎",
      status_zh: "模擬實盤追蹤中",
      has_signal: opens.length > 0,
      signal_label: opens.length > 0 ? `今日新開 ${opens.length} 筆（已成交）` : "目前沒有可開的單",
      direction: opens.map((a) => a.tagLabel).join("、") || "無新開",
      symbols: opens.map((a) => a.symbol),
      trigger_values: {
        headline_zh: ts.headline_zh || "",
        engine1_status_zh: ts.engine1_status_zh || "",
        engine2_status_zh: ts.engine2_status_zh || "",
        new_opens: opens,
        n_long: e1.n_long,
        n_short: e1.n_short,
        n_spot: e2.n_spot,
        n_carry: e2.n_carry,
        engine2_spot_checks: e2.spot_checks || [],
      },
      stop_loss: "引擎一空單規則為 -35% 硬停損；實際停損價以持倉 stop_px 為準，缺值則資料未提供",
      take_profit: "資料未提供停利價",
      positions: positions,
      source: "v2_dashboard.json",
      data_time: ts.updated_at_taipei || dash.updated_at_taipei || dash.updated_at_utc,
      interpretation: "依網站首頁：今日可開單只列 OPEN_LONG、OPEN_SHORT、SPOT_MA50_ENTRY、CARRY_ENTRY；減碼、平倉、停損不列於可開單。",
    };
  }

  function buildAiShorttermSignals(ledger, marketBySymbol) {
    const opens = (ledger && ledger.open_positions) || [];
    return SYMBOLS.map((sym) => {
      const m = (marketBySymbol && marketBySymbol[sym]) || {};
      const held = opens.filter((p) => p.symbol === sym);
      const evaled = m.breakout || { conclusion: "行情尚未取得", has_signal: false, direction: "無" };
      return {
        strategy_id: "ai-shortterm-desk",
        strategy_name: "AI 短線交易（15 分鐘放量突破）",
        symbol: sym,
        has_signal: !!evaled.has_signal,
        direction: evaled.direction || "無",
        trigger_values: {
          close: evaled.close,
          prev20_high: evaled.prev20_high,
          prev20_low: evaled.prev20_low,
          volume: evaled.volume,
          prev20_avg_volume: evaled.prev20_avg_volume,
          high: evaled.high,
          low: evaled.low,
        },
        stop_loss: evaled.stop_loss,
        take_profit: evaled.take_profit,
        max_hold: "4 小時",
        open_positions_same_symbol: held.map((p) => ({
          direction: p.direction,
          entry_price: p.entry_price,
          planned_stop_loss: p.planned_stop_loss,
          planned_take_profit: p.planned_take_profit,
          opened_at_taipei: p.opened_at_taipei,
        })),
        conclusion: evaled.conclusion,
        source: "https://data-api.binance.vision/api/v3/klines 與 data/ai_shortterm/ledger.json",
        data_time: evaled.candle_close_time_taipei || (ledger && ledger.updated_at_taipei),
        formulas: {
          long_rule: evaled.long_rule,
          short_rule: evaled.short_rule,
          prev20_high_formula: evaled.prev20_high_formula,
          prev20_low_formula: evaled.prev20_low_formula,
          prev20_avg_volume_formula: evaled.prev20_avg_volume_formula,
          take_profit_formula: evaled.take_profit_formula,
        },
      };
    });
  }

  function collectNumbers(node, bag) {
    if (node == null) return;
    if (typeof node === "number" && Number.isFinite(node)) {
      bag.push(node);
      return;
    }
    if (typeof node === "string") {
      const t = node.trim();
      if (/^-?\d+(\.\d+)?$/.test(t)) bag.push(Number(t));
      const matches = t.match(/-?\d+(?:\.\d+)?/g) || [];
      matches.forEach((m) => {
        const n = Number(m);
        if (Number.isFinite(n)) bag.push(n);
      });
      return;
    }
    if (Array.isArray(node)) {
      node.forEach((x) => collectNumbers(x, bag));
      return;
    }
    if (typeof node === "object") {
      Object.keys(node).forEach((k) => collectNumbers(node[k], bag));
    }
  }

  function numbersClose(a, b) {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    if (a === b) return true;
    const scale = Math.max(1, Math.abs(a), Math.abs(b));
    return Math.abs(a - b) <= 1e-8 * scale || Math.abs(a - b) < 1e-10;
  }

  function factNumberList(factPack) {
    const bag = [];
    collectNumbers(factPack, bag);
    return bag;
  }

  function extractAnswerNumbers(text) {
    const src = String(text || "");
    const re = /-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+\.\d+|-?\d{3,}/g;
    const found = [];
    let m;
    while ((m = re.exec(src))) {
      const raw = m[0];
      const after = src.slice(m.index + raw.length, m.index + raw.length + 1);
      if (after === "%") continue;
      const n = Number(raw.replace(/,/g, ""));
      if (!Number.isFinite(n)) continue;
      if (Number.isInteger(n) && n >= 1990 && n <= 2035) continue;
      found.push({ raw: raw, value: n, index: m.index });
    }
    return found;
  }

  function checkAnswerNumbers(text, factPack) {
    const allowed = factNumberList(factPack);
    const hits = extractAnswerNumbers(text);
    return hits.map((h) => ({
      ...h,
      found: allowed.some((n) => numbersClose(n, h.value)),
    }));
  }

  function renderCheckedAnswerHtml(text, factPack) {
    const checks = checkAnswerNumbers(text, factPack);
    if (!checks.length) return escHtml(text).replace(/\n/g, "<br>");
    let html = "";
    let cursor = 0;
    const src = String(text || "");
    checks.forEach((c) => {
      html += escHtml(src.slice(cursor, c.index));
      if (c.found) html += escHtml(c.raw);
      else html += `<span class="ask-missing-num" title="未在資料中找到">${escHtml(c.raw)}（未在資料中找到）</span>`;
      cursor = c.index + c.raw.length;
    });
    html += escHtml(src.slice(cursor));
    return html.replace(/\n/g, "<br>");
  }

  function isOffTopic(question) {
    const q = String(question || "").trim();
    if (!q) return false;
    if (/明牌|梭哈|簽牌|樂透|運勢|你好嗎|吃什麼|天氣/.test(q)) return true;
    const trading = /開|單|策略|持倉|訊號|倉|多|空|BTC|ETH|SOL|BNB|XRP|進場|出場|停損|停利|行情|帳戶|對帳|突破|放量|權重|配置|下一步/;
    if (!trading.test(q) && q.length <= 40) return true;
    return false;
  }

  async function fetchJson(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchJsonWithFallback(filename) {
    const bust = `t=${Date.now()}`;
    const urls = [`${DATA_BASE}/${filename}?${bust}`, `data/${filename}?${bust}`];
    let lastErr = null;
    for (const url of urls) {
      try { return await fetchJson(url); } catch (err) { lastErr = err; }
    }
    throw lastErr || new Error(`無法讀取 ${filename}`);
  }

  async function fetchLocalFirst(paths) {
    let lastErr = null;
    for (const url of paths) {
      try { return await fetchJson(url); } catch (err) { lastErr = err; }
    }
    throw lastErr || new Error("讀取失敗");
  }

  async function loadResearchSummary() {
    return fetchJson(`./assets/ask_research_summary.json?t=${Date.now()}`);
  }

  async function loadMarketSymbol(symbol, nowMs) {
    const base = "https://data-api.binance.vision/api/v3";
    const ticker = await fetchJson(`${base}/ticker/24hr?symbol=${encodeURIComponent(symbol)}`);
    const frames = {};
    for (const iv of INTERVALS) {
      const limit = iv.key === "15m" ? 80 : 80;
      const rows = await fetchJson(`${base}/klines?symbol=${encodeURIComponent(symbol)}&interval=${iv.key}&limit=${limit}`);
      const completed = completedKlines(rows, nowMs);
      frames[iv.key] = {
        interval: iv.key,
        interval_zh: iv.label,
        completed_count: completed.length,
        last_completed: completed[completed.length - 1] || null,
        trend: computeTrend(completed),
        source: `${base}/klines?symbol=${symbol}&interval=${iv.key}`,
      };
      if (iv.key === "15m") {
        frames[iv.key]._completed = completed;
      }
    }
    return {
      symbol: symbol,
      last_price: ticker.lastPrice,
      price_change_percent_24h: ticker.priceChangePercent,
      ticker_close_time_taipei: formatTaipeiFromMs(ticker.closeTime),
      ticker_source: `${base}/ticker/24hr?symbol=${symbol}`,
      frames: frames,
    };
  }

  async function loadAllMarket(nowMs) {
    const out = {};
    for (const sym of SYMBOLS) {
      try {
        out[sym] = await loadMarketSymbol(sym, nowMs);
      } catch (err) {
        out[sym] = { symbol: sym, error: String(err && err.message ? err.message : err) };
      }
    }
    return out;
  }

  function cloneJson(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  async function buildFactPack(options) {
    const opts = options || {};
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const registry = opts.registry || await fetchJson(`./assets/strategies_registry.json?t=${Date.now()}`);
    const indexDoc = opts.indexDoc || await fetchJsonWithFallback("strategies/index.json");
    const research = opts.research || await loadResearchSummary();
    const market = opts.market || await loadAllMarket(nowMs);
    const aiLedger = opts.aiLedger || await fetchLocalFirst([
      `${DATA_BASE}/ai_shortterm/ledger.json?t=${Date.now()}`,
      `./data/ai_shortterm/ledger.json?t=${Date.now()}`,
    ]);

    Object.keys(market).forEach((sym) => {
      const m = market[sym];
      if (!m || !m.frames || !m.frames["15m"] || !m.frames["15m"]._completed) return;
      const held = ((aiLedger && aiLedger.open_positions) || []).filter((p) => p.symbol === sym);
      m.breakout = evaluateBreakout(m.frames["15m"]._completed, held);
      delete m.frames["15m"]._completed;
    });

    const strategySignals = [];
    const accounts = [];
    let dash = opts.dash || null;
    let v2State = opts.v2State || null;

    for (const meta of registry.strategies || []) {
      if (meta.adapter === "crypto_v2_dashboard") {
        dash = dash || await fetchJsonWithFallback(meta.source_file || "v2_dashboard.json");
        try { v2State = v2State || await fetchJsonWithFallback("v2_state.json"); } catch (_) {}
        strategySignals.push(buildCryptoStrategySignal(dash));
        let reconcile = null;
        if (global.SignalDeskReconcile && v2State) {
          reconcile = global.SignalDeskReconcile.cryptoComposition(v2State, dash);
        }
        let v1 = null;
        try {
          const trades = await fetchJsonWithFallback("archive/v1/trades.json");
          const report = await fetchJsonWithFallback("archive/v1/v1_settlement_report.json");
          if (global.SignalDeskReconcile) v1 = global.SignalDeskReconcile.v1Composition(trades, report);
        } catch (_) {}
        accounts.push({
          account_id: meta.id,
          name_zh: meta.name_zh,
          equity_usd: reconcile ? reconcile.total_equity_usd : (dash.summary && dash.summary.total_equity_usd),
          reconcile: reconcile,
          v1_reconcile: v1,
          source: "v2_dashboard.json + v2_state.json + assets/pnl_reconcile.js",
          data_time: dash.updated_at_taipei || dash.updated_at_utc,
        });
      } else {
        const ledger = opts.ledgers && opts.ledgers[meta.id]
          ? cloneJson(opts.ledgers[meta.id])
          : await fetchJsonWithFallback(meta.source_file);
        const stateFile = US_STATE_FILES[meta.id];
        let reconcileNote = null;
        if (stateFile && global.SignalDeskReconcile) {
          try {
            const state = opts.states && opts.states[meta.id]
              ? opts.states[meta.id]
              : await fetchJsonWithFallback(stateFile);
            const divPack = opts.dividends || await fetchJson(`./assets/us_dividend_events.json?t=${Date.now()}`);
            global.SignalDeskReconcile.applyDividendsToLedger(ledger, state, (divPack && divPack.events) || []);
            reconcileNote = {
              book_equity_usd: ledger.book_equity_usd,
              dividend_cash_usd: ledger.dividend_cash_usd,
              display_equity_usd: ledger.equity_usd,
              dividend_rows: ledger.dividend_rows,
            };
          } catch (err) {
            reconcileNote = { error: String(err && err.message ? err.message : err) };
          }
        }
        strategySignals.push(buildStandardStrategySignal(meta, ledger));
        accounts.push({
          account_id: meta.id,
          name_zh: meta.name_zh,
          equity_usd: ledger.equity_usd,
          cash_usd: ledger.cash_usd,
          positions: ledger.positions,
          reconcile: reconcileNote,
          source: meta.source_file,
          data_time: ledger.updated_at_taipei || ledger.updated_at_utc,
        });
      }
    }

    const aiSignals = buildAiShorttermSignals(aiLedger, market);
    const sources = [
      { name: "strategies/index.json", time: indexDoc.updated_at_utc },
      { name: "assets/strategies_registry.json", time: "靜態清單" },
      { name: "v2_dashboard.json", time: dash && (dash.updated_at_taipei || dash.updated_at_utc) },
      { name: "data/ai_shortterm/ledger.json", time: aiLedger.updated_at_taipei || aiLedger.updated_at_utc },
      { name: "https://data-api.binance.vision/api/v3/klines", time: taipeiNowParts(new Date(nowMs)).stamp },
      { name: "https://data-api.binance.vision/api/v3/ticker/24hr", time: taipeiNowParts(new Date(nowMs)).stamp },
      { name: "assets/ask_research_summary.json", time: "靜態摘要" },
      { name: "assets/pnl_reconcile.js", time: "前端對帳程式" },
    ];

    return {
      generated_at_taipei: taipeiNowParts(new Date(nowMs)).stamp,
      timezone: "Asia/Taipei",
      index: {
        updated_at_utc: indexDoc.updated_at_utc,
        strategies: (indexDoc.strategies || []).map((s) => ({
          id: s.id,
          name_zh: s.name_zh,
          status_zh: s.status_zh,
          equity_usd: s.equity_usd,
          n_positions: s.n_positions,
          updated_at_taipei: s.updated_at_taipei,
        })),
      },
      strategy_signals: strategySignals,
      ai_shortterm_signals: aiSignals,
      ai_shortterm_account: {
        cash_usd: aiLedger.cash_usd,
        equity_usd: aiLedger.equity_usd,
        open_positions: aiLedger.open_positions || [],
        recent_closed_trades: (aiLedger.closed_trades || []).slice(0, 8),
        updated_at_taipei: aiLedger.updated_at_taipei,
        rules_note: "現在能不能開，依最近一根已收完的 15 分鐘 K 線與前 20 根高低點、均量即時計算。此規則在開始模擬前沒有經過嚴格回測。",
      },
      accounts: accounts,
      market: market,
      research: research,
      sources: sources,
    };
  }

  function formatTriggerHtml(signal) {
    const tv = signal && signal.trigger_values;
    if (!tv) return "無";
    if (signal.strategy_id === "crypto-v2-dual") {
      const opens = (tv.new_opens || []).map((a) => `${a.symbol} ${a.tagLabel || a.action} 價格 ${a.price}`).join("；") || "無";
      return [
        `今日摘要：${tv.headline_zh || "無"}`,
        `引擎一：${tv.engine1_status_zh || "無"}`,
        `引擎二：${tv.engine2_status_zh || "無"}`,
        `新開明細：${opens}`,
        `目前持倉：${tv.n_long || 0} 多 / ${tv.n_short || 0} 空，現貨 ${tv.n_spot || 0}、套利 ${tv.n_carry || 0}`,
      ].map((line) => escHtml(line)).join("<br>");
    }
    const pendingLines = (signal.pending_groups || []).map((g) => {
      const label = g.label || "目標權重";
      return `${label}（尚未執行，訊號日 ${signal.pending_signal_date || "--"}）：目標權重 ${weightsText(g.weights)}。原因：${g.reason || "無"}`;
    });
    const engines = Array.isArray(tv) ? tv : [];
    if (!engines.length && !pendingLines.length) return escHtml(JSON.stringify(tv));
    const engineLines = engines.map((e) => {
      const cand = (e.candidates || []).map((c) => {
        const bits = [`${c.symbol} 收盤 ${c.close}`];
        if (c.ma60 != null) bits.push(`MA60 ${c.ma60}`);
        if (c.ma200 != null) bits.push(`MA200 ${c.ma200}`);
        if (c.ma5 != null) bits.push(`MA5 ${c.ma5}`);
        if (c.rsi2 != null) bits.push(`RSI2 ${c.rsi2}`);
        if (c.momentum_score != null) bits.push(`動能 ${c.momentum_score}`);
        if (c.eligible != null) bits.push(c.eligible ? "合格" : "不合格");
        if (c.entry_signal) bits.push("進場訊號");
        if (c.exit_signal) bits.push("出場訊號");
        if (c.held) bits.push("持有中");
        return bits.join("，");
      }).join("；");
      return escHtml(`${e.engine_name}（資料日 ${e.asof_date || "--"}）：${e.reason_zh || "無"}。引擎目標權重 ${weightsText(e.target_weights)}。候選：${cand || "無"}`);
    });
    return pendingLines.map((line) => escHtml(line)).concat(engineLines).join("<br>");
  }

  function formatReconcileHtml(account) {
    const r = account && account.reconcile;
    if (!r) return "無";
    if (r.error) return escHtml(r.error);
    const lines = [];
    if (r.total_equity_usd != null) {
      lines.push(`合計淨值 ${r.total_equity_usd}`);
      lines.push(`自第一日起淨損益 ${r.since_day1_net_pnl_usd}`);
      lines.push(`V2 起始淨值 ${r.v2_start_equity_usd}，V2 淨損益 ${r.v2_net_pnl_usd}`);
      lines.push(`V2 已實現 ${r.v2_realized_pnl_usd}，未實現 ${r.v2_unrealized_pnl_usd}`);
      lines.push(`引擎一淨損益 ${r.engine1_net_pnl_usd}（已實現 ${r.engine1_realized_pnl_usd}，未實現 ${r.engine1_unrealized_pnl_usd}）`);
      lines.push(`引擎二淨損益 ${r.engine2_net_pnl_usd}（已實現 ${r.engine2_realized_pnl_usd}，未實現 ${r.engine2_unrealized_pnl_usd}）`);
      const v1 = account.v1_reconcile;
      if (v1) {
        lines.push(`V1 成交 ${v1.trade_count} 筆（已平倉 ${v1.closed_count}），成交加總 ${v1.trade_sum_usd}，結算淨值 ${v1.final_settled_equity_usd}，未清差額 ${v1.uncleared_gap_usd}`);
      }
    } else {
      lines.push(`帳面淨值 ${r.book_equity_usd}`);
      lines.push(`股息現金 ${r.dividend_cash_usd}`);
      lines.push(`顯示淨值 ${r.display_equity_usd}`);
      const rows = Array.isArray(r.dividend_rows) ? r.dividend_rows : [];
      if (!rows.length) {
        lines.push("股息列：無");
      } else {
        lines.push("股息列：" + rows.map((d) => `${d.symbol} 除息日 ${d.ex_date} 每股 ${d.amount_usd}，持有 ${d.qty}，入帳 ${d.cash_usd}`).join("；"));
      }
    }
    return lines.map((line) => escHtml(line)).join("<br>");
  }

  function renderSignalsHtml(factPack) {
    const parts = [];
    parts.push(`<p class="ask-muted">資料時間（台北）：${escHtml(factPack.generated_at_taipei)}。本段由程式計算，不經過語言模型。</p>`);
    (factPack.strategy_signals || []).forEach((s) => {
      parts.push(`<article class="ask-signal-card">
        <div class="ask-kicker">
          <strong>${escHtml(s.strategy_name)}</strong>
          <span class="ask-pill ${s.has_signal ? "ask-pill-yes" : "ask-pill-no"}">${s.has_signal ? "有訊號" : "無新訊號"}</span>
        </div>
        <dl class="ask-dl">
          <dt>有沒有訊號</dt><dd>${escHtml(s.signal_label)}</dd>
          <dt>方向</dt><dd>${escHtml(s.direction)}</dd>
          <dt>商品</dt><dd>${escHtml((s.symbols || []).join("、") || "無")}</dd>
          <dt>觸發條件實際數值</dt><dd>${formatTriggerHtml(s)}</dd>
          <dt>停損</dt><dd>${escHtml(s.stop_loss)}</dd>
          <dt>停利</dt><dd>${escHtml(s.take_profit)}</dd>
          <dt>資料來源</dt><dd>${escHtml(s.source)}</dd>
          <dt>資料時間</dt><dd>${escHtml(s.data_time || "--")}</dd>
        </dl>
      </article>`);
    });
    (factPack.ai_shortterm_signals || []).forEach((s) => {
      const tv = s.trigger_values || {};
      parts.push(`<article class="ask-signal-card">
        <div class="ask-kicker">
          <strong>${escHtml(s.strategy_name)}｜${escHtml(s.symbol)}</strong>
          <span class="ask-pill ${s.has_signal ? "ask-pill-yes" : "ask-pill-no"}">${s.has_signal ? "有訊號" : "無訊號"}</span>
        </div>
        <dl class="ask-dl">
          <dt>有沒有訊號</dt><dd>${s.has_signal ? "有" : "沒有"}</dd>
          <dt>方向</dt><dd>${escHtml(s.direction)}</dd>
          <dt>商品</dt><dd>${escHtml(s.symbol)}</dd>
          <dt>收盤價</dt><dd>${escHtml(tv.close)}</dd>
          <dt>前 20 根最高</dt><dd>${escHtml(tv.prev20_high)}</dd>
          <dt>前 20 根最低</dt><dd>${escHtml(tv.prev20_low)}</dd>
          <dt>成交量</dt><dd>${escHtml(tv.volume)}</dd>
          <dt>平均量</dt><dd>${escHtml(tv.prev20_avg_volume)}</dd>
          <dt>停損</dt><dd>${escHtml(s.stop_loss == null ? "無訊號故無新建停損" : s.stop_loss)}</dd>
          <dt>停利</dt><dd>${escHtml(s.take_profit == null ? "無訊號故無新建停利" : s.take_profit)}</dd>
          <dt>結論</dt><dd>${escHtml(s.conclusion)}</dd>
          <dt>資料來源</dt><dd>${escHtml(s.source)}</dd>
          <dt>資料時間</dt><dd>${escHtml(s.data_time || "--")}</dd>
        </dl>
      </article>`);
    });
    parts.push("<h3>當下行情</h3>");
    SYMBOLS.forEach((sym) => {
      const m = (factPack.market || {})[sym] || {};
      if (m.error) {
        parts.push(`<article class="ask-market-card"><strong>${escHtml(sym)}</strong><p>行情讀取失敗：${escHtml(m.error)}</p></article>`);
        return;
      }
      const rows = INTERVALS.map((iv) => {
        const fr = (m.frames || {})[iv.key] || {};
        const tr = fr.trend || {};
        return `${iv.label}：最近收盤 ${tr.last_close}（${tr.last_close_time_taipei || "--"}）；SMA20=${tr.sma20}（${tr.close_vs_sma20 || "--"}）；SMA50=${tr.sma50}（${tr.close_vs_sma50 || "--"}）；近 14 期高 ${tr.range14_high}、低 ${tr.range14_low}、範圍 ${tr.range14}。公式：${tr.sma20_formula}；${tr.range14_formula}。`;
      }).join("<br>");
      parts.push(`<article class="ask-market-card">
        <div class="ask-kicker"><strong>${escHtml(sym)}</strong></div>
        <dl class="ask-dl">
          <dt>最新價</dt><dd>${escHtml(m.last_price)}</dd>
          <dt>24 小時漲跌幅</dt><dd>${escHtml(m.price_change_percent_24h)}%</dd>
          <dt>行情時間</dt><dd>${escHtml(m.ticker_close_time_taipei)}</dd>
          <dt>來源</dt><dd>${escHtml(m.ticker_source)}</dd>
        </dl>
        <p>${rows}</p>
      </article>`);
    });
    parts.push("<h3>帳戶對帳</h3>");
    (factPack.accounts || []).forEach((a) => {
      parts.push(`<article class="ask-signal-card">
        <div class="ask-kicker"><strong>${escHtml(a.name_zh)}</strong></div>
        <dl class="ask-dl">
          <dt>顯示淨值</dt><dd>${escHtml(a.equity_usd)}</dd>
          <dt>對帳摘要</dt><dd>${formatReconcileHtml(a)}</dd>
          <dt>資料來源</dt><dd>${escHtml(a.source)}</dd>
          <dt>資料時間</dt><dd>${escHtml(a.data_time || "--")}</dd>
        </dl>
      </article>`);
    });
    return parts.join("");
  }

  function fallbackListHtml(factPack) {
    return `<p>全部模型都沒有成功回答。以下改以程式條列策略訊號與行情數據：</p>${renderSignalsHtml(factPack)}`;
  }

  async function callOneProvider(provider, apiKey, messages, fetchImpl) {
    const fetchFn = fetchImpl || fetch;
    const ctrl = new AbortController();
    const timeoutMs = Number(provider.timeoutMs) > 0 ? Number(provider.timeoutMs) : LLM_TIMEOUT_MS;
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetchFn(provider.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: provider.model,
          messages: messages,
          temperature: 0.2,
        }),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const err = new Error(res.status === 429 ? "HTTP 429 限流" : `HTTP ${res.status}`);
        err.status = res.status;
        throw err;
      }
      const data = await res.json();
      const text = data && data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : "";
      if (!text) throw new Error("空白回應");
      return { ok: true, text: String(text), provider: provider };
    } finally {
      clearTimeout(timer);
    }
  }

  async function callModelsInOrder(messages, options) {
    const opts = options || {};
    const keys = decodedKeys(opts.config || readAskConfig());
    const attempts = [];
    for (const provider of PROVIDERS) {
      const key = keys[provider.keyField];
      if (!key) {
        attempts.push({ id: provider.id, skipped: true, reason: "金鑰未設定" });
        continue;
      }
      try {
        const result = await callOneProvider(provider, key, messages, opts.fetchImpl);
        attempts.push({ id: provider.id, ok: true });
        return { ok: true, text: result.text, provider: provider, attempts: attempts };
      } catch (err) {
        attempts.push({
          id: provider.id,
          ok: false,
          reason: String(err && err.message ? err.message : err),
        });
      }
    }
    return { ok: false, attempts: attempts };
  }

  function setStatus(text) {
    const el = document.getElementById("ask-status");
    if (el) el.textContent = text || "";
  }

  function renderKeyBanner() {
    const el = document.getElementById("ask-key-banner");
    if (!el) return;
    if (keysAreEmpty()) {
      el.classList.remove("hidden");
      el.textContent = "金鑰未設定：策略訊號和行情仍會顯示，AI 判斷尚未啟用。";
    } else {
      el.classList.add("hidden");
      el.textContent = "";
    }
  }

  function bindAskUi() {
    const form = document.getElementById("ask-form");
    const input = document.getElementById("ask-input");
    const count = document.getElementById("ask-count");
    if (!form || form._askBound) return;
    form._askBound = true;
    const syncCount = () => {
      if (count && input) count.textContent = `${String(input.value || "").length} / ${MAX_QUESTION_CHARS}`;
    };
    if (input) {
      input.addEventListener("input", syncCount);
      syncCount();
    }
    document.querySelectorAll("[data-ask-example]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!input) return;
        input.value = btn.getAttribute("data-ask-example") || "";
        syncCount();
        input.focus();
      });
    });
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      submitQuestion();
    });
  }

  async function refreshAskPage() {
    const rootSignals = document.getElementById("ask-live-signals");
    renderKeyBanner();
    bindAskUi();
    if (rootSignals) rootSignals.innerHTML = `<p class="ask-muted">正在讀取策略訊號與公開行情...</p>`;
    try {
      lastFactPack = await buildFactPack();
      lastSignalsHtml = renderSignalsHtml(lastFactPack);
      if (rootSignals) rootSignals.innerHTML = lastSignalsHtml;
      const packEl = document.getElementById("ask-fact-pack");
      if (packEl) packEl.textContent = JSON.stringify(lastFactPack, null, 2);
      const srcEl = document.getElementById("ask-source-list");
      if (srcEl) {
        srcEl.innerHTML = (lastFactPack.sources || []).map((s) => `<li>${escHtml(s.name)}｜${escHtml(s.time || "--")}</li>`).join("");
      }
      setStatus(`已更新（台北 ${lastFactPack.generated_at_taipei}）`);
    } catch (err) {
      if (rootSignals) rootSignals.innerHTML = `<p class="error-box">無法完成策略訊號計算：${escHtml(err && err.message ? err.message : err)}</p>`;
    }
  }

  async function submitQuestion() {
    if (asking) return;
    const input = document.getElementById("ask-input");
    const answerRoot = document.getElementById("ask-answer");
    const question = String((input && input.value) || "").trim();
    if (!question) {
      setStatus("請先輸入問題。");
      return;
    }
    if (question.length > MAX_QUESTION_CHARS) {
      setStatus("每題最多 500 字。");
      return;
    }
    const rate = checkRateLimit();
    if (!rate.ok) {
      setStatus(rate.reason);
      return;
    }
    asking = true;
    setStatus("正在重算策略訊號與行情...");
    try {
      lastFactPack = await buildFactPack();
      lastSignalsHtml = renderSignalsHtml(lastFactPack);
      const live = document.getElementById("ask-live-signals");
      if (live) live.innerHTML = lastSignalsHtml;
      recordRateLimit();

      const signalsBlock = `<section class="ask-section" id="ask-answer-signals"><h2>策略訊號（程式計算，不經過 LLM）</h2>${lastSignalsHtml}</section>`;
      let aiBlock = "";
      if (isOffTopic(question)) {
        aiBlock = `<section class="ask-section" id="ask-answer-ai"><h2>AI 綜合判斷（LLM）</h2><p>這個問題與交易判斷無關，因此禮貌拒答。下面只列出目前的策略訊號狀態，請看上方「策略訊號」段。</p></section>`;
      } else if (keysAreEmpty()) {
        aiBlock = `<section class="ask-section" id="ask-answer-ai"><h2>AI 綜合判斷（LLM）</h2><p>金鑰未設定，AI 判斷尚未啟用。策略訊號與行情已列於上一段。</p></section>`;
      } else {
        setStatus("正在依序呼叫模型...");
        const messages = [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: `問題：${question}\n\n事實包：\n${JSON.stringify(lastFactPack)}` },
        ];
        const result = await callModelsInOrder(messages);
        if (result.ok) {
          aiBlock = `<section class="ask-section" id="ask-answer-ai"><h2>AI 綜合判斷（LLM）</h2><p class="ask-muted">本段由 ${escHtml(result.provider.name)}（${escHtml(result.provider.model)}）回答。</p><div class="ask-ai-body">${renderCheckedAnswerHtml(result.text, lastFactPack)}</div></section>`;
        } else {
          aiBlock = `<section class="ask-section" id="ask-answer-ai"><h2>AI 綜合判斷（LLM）</h2>${fallbackListHtml(lastFactPack)}</section>`;
        }
      }
      if (answerRoot) {
        answerRoot.innerHTML = `${signalsBlock}${aiBlock}<p class="ask-disclaimer">${escHtml(DISCLAIMER)}</p>`;
      }
      const packEl = document.getElementById("ask-fact-pack");
      if (packEl) packEl.textContent = JSON.stringify(lastFactPack, null, 2);
      setStatus("回答完成。");
    } catch (err) {
      setStatus(`提問失敗：${err && err.message ? err.message : err}`);
    } finally {
      asking = false;
    }
  }

  function isAskRoute() {
    const raw = (global.location && global.location.hash) || "";
    const parts = raw.replace(/^#\/?/, "").split("?")[0].split("/").filter(Boolean);
    return parts[0] === "ask";
  }

  function onShow() {
    refreshAskPage();
  }

  global.SignalDeskAsk = {
    PROVIDERS: PROVIDERS,
    DISCLAIMER: DISCLAIMER,
    SYSTEM_PROMPT: SYSTEM_PROMPT,
    decodeObfuscatedKey: decodeObfuscatedKey,
    keysAreEmpty: keysAreEmpty,
    checkRateLimit: checkRateLimit,
    recordRateLimit: recordRateLimit,
    completedKlines: completedKlines,
    computeTrend: computeTrend,
    evaluateBreakout: evaluateBreakout,
    extractPendingGroups: extractPendingGroups,
    collectCryptoNewOpenActions: collectCryptoNewOpenActions,
    buildStandardStrategySignal: buildStandardStrategySignal,
    buildCryptoStrategySignal: buildCryptoStrategySignal,
    buildAiShorttermSignals: buildAiShorttermSignals,
    buildFactPack: buildFactPack,
    checkAnswerNumbers: checkAnswerNumbers,
    renderCheckedAnswerHtml: renderCheckedAnswerHtml,
    isOffTopic: isOffTopic,
    callModelsInOrder: callModelsInOrder,
    renderSignalsHtml: renderSignalsHtml,
    onShow: onShow,
    refreshAskPage: refreshAskPage,
    submitQuestion: submitQuestion,
  };

  if (typeof document !== "undefined") {
    global.addEventListener("hashchange", () => {
      if (isAskRoute()) onShow();
    });
    const refreshBtn = document.getElementById("refresh-btn");
    if (refreshBtn) {
      refreshBtn.addEventListener("click", () => {
        if (isAskRoute()) refreshAskPage();
      });
    }
    if (isAskRoute()) onShow();
    pageReady = true;
  }
})(typeof window !== "undefined" ? window : global);
