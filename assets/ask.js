(function (global) {
  "use strict";

  const CFG = global.SIGNAL_DESK_CONFIG || {};
  const DATA_BASE = CFG.DATA_BASE || "https://raw.githubusercontent.com/diabetepanda/pandatesttrading/data";
  const REQUEST_TIMEOUT_MS = Math.max(CFG.REQUEST_TIMEOUT_MS || 0, 12000);
  const LLM_TIMEOUT_MS = 90000;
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
      id: "dahl",
      name: "Dahl",
      url: "https://inference.dahl.global/v1/chat/completions",
      model: "deepseek-ai/DeepSeek-V4-Flash-0731",
      keyField: "DAHL_API_KEY",
      timeoutMs: LLM_TIMEOUT_MS,
      stream: true,
    },
    {
      id: "agnes",
      name: "Agnes",
      url: "https://apihub.agnes-ai.com/v1/chat/completions",
      model: "agnes-3.0-flash",
      keyField: "AGNES_API_KEY",
      timeoutMs: LLM_TIMEOUT_MS,
      stream: true,
    },
    {
      id: "kilo",
      name: "Kilo",
      url: "https://api.kilo.ai/api/gateway/chat/completions",
      model: "kilo-auto/free",
      keyField: "KILO_API_KEY",
      timeoutMs: LLM_TIMEOUT_MS,
      stream: true,
    },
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
    "你是 Signal Desk 的專屬交易問答助手。全程使用繁體中文（台灣用語），時間一律用台北時間（Asia/Taipei）。",
    "先講結論、用大白話，禁用 BT021、S2 等代號當策略主名，要直接講清楚做法、商品與週期。",
    "回答的第一句必須是一句明確結論。若問能不能開單，第一句只能是「結論：可以開…」、「結論：不建議開…」或「結論：觀望…」其中一種，並接一句最主要的原因；其他問題第一句也要直接回答問題本身。",
    "只能使用繁體中文（台灣用語），不可出現簡體字。",
    "用一般人看得懂的說法，不要輸出 JSON、程式碼區塊或欄位名稱原文；數字照事實包原值引用，不要自己四捨五入或換算。",
    "回答精簡：通常 3 到 8 行，先結論，再列理由、風險與失效條件。\n引用數字時必須逐字照抄事實包裡的原始數字，不可四捨五入、不可刪減小數位；例如事實包是 86.09466000 就寫 86.09466000，不要寫成 86.09。\n不要在回答裡標註資料路徑或欄位名稱，例如不要寫【strategy_signals[0]】、has_signal、trigger_values 這類英文欄位。",
    "你支援多輪連續對話：若使用者追問（例如「那止損放哪？」「換 ETH 呢？」），請結合前幾輪對話脈絡，但所有價格、持倉、損益與指標數字一律以本輪最新「事實包」JSON 為準。",
    "你只能根據使用者訊息裡附上的「事實包」JSON 回答，不得使用事實包以外的知識來補充價格、新聞、未提供的行情或部位。事實包沒有的東西就明確說沒有，不准編造。",
    "依問題意圖作答：若問能不能開單或某幣種走勢，必須包含：偏多/偏空/觀望、建議的商品與方向（也可建議不開）、具體理由、主要風險、失效條件；若問持倉賺多少或帳戶狀態，直接列出各帳戶淨值、已實現/未實現損益與主要持倉；若問哪個策略回測最好，直接依據事實包的 research 摘要給出結論與關鍵指標。",
    "需要說明出處時，只用中文描述來源與資料時間，例如「幣安一小時 K 線」「OKX 模擬盤帳戶」「AI 短線帳戶帳本」，不要寫英文欄位名或檔案路徑。",
    "禁止在回答中使用任何英文欄位名稱或英文狀態值，例如 close、high、low、side、volume、has_signal、stop_px、tp_px、true、false、cash；一律改用中文說法，例如收盤價、最高價、最低價、方向、成交量、停損價、停利價、是、否、現金。",
    "加密 V2 雙引擎帳戶的淨值、已實現損益與未實現損益，必須使用 accounts 中 official_account 的原始數字（整個帳戶自 2026/11/16 起累計），並列出資料時間；v2_period 只是第二版期間，不可當成整個帳戶的損益。若 strategy_ledger 的數字不同，用一句話並列該策略帳本的數字與資料時間。持倉數也使用 official_account。",
    "策略訊號段的數字由程式計算，你只能引用，不准改寫或重算後當成新數字。",
    "若問題與交易無關，例如問明牌、問要不要梭哈、閒聊，請禮貌拒答，並只根據事實包列出目前策略訊號狀態。",
    "整個回答都不要列出內部策略代號（例如 S2、S3、bt66、V2X），改用中文描述做法、商品與週期；不要使用「事實包」這個詞，改說「目前資料」。",
    "描述停損方向時注意：空單的硬停損在進場價上方，是價格上漲造成虧損的停損；多單停損在進場價下方。資料中的 -35% 若代表虧損幅度，應稱為「虧損 35% 的停損」，不要說空單停損價比進場價低。百分比單位必須保留，例如跌幅要寫成帶有 % 的原始數字。",
    "不要叫使用者把全部資金投入單一部位。",
    "回答最後請重複這句聲明：Signal Desk 為紙上模擬、OKX 為模擬盤；此回答由免費模型產生，僅供參考，不是真錢投資建議。",
  ].join("\n");

  const SYMBOL_ALIASES = {
    "比特幣": "BTCUSDT", "比特": "BTCUSDT", "大餅": "BTCUSDT",
    "以太幣": "ETHUSDT", "以太坊": "ETHUSDT", "以太": "ETHUSDT", "二餅": "ETHUSDT",
    "索拉納": "SOLUSDT", "狗狗幣": "DOGEUSDT", "狗狗": "DOGEUSDT",
    "瑞波幣": "XRPUSDT", "瑞波": "XRPUSDT", "幣安幣": "BNBUSDT",
    "萊特幣": "LTCUSDT", "艾達幣": "ADAUSDT", "雪崩": "AVAXUSDT",
    "波卡": "DOTUSDT", "連結幣": "LINKUSDT",
  };
  const KNOWN_BASE_TICKERS = new Set([
    "BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "AVAX", "LINK", "SUI",
    "PEPE", "ARB", "OP", "TON", "LTC", "ATOM", "UNI", "AAVE", "NEAR", "APT",
    "WIF", "TRUMP", "HYPE", "DOT", "TRX", "XLM", "BCH", "ETC", "FIL", "INJ",
    "SEI", "TIA", "JUP", "ENA", "ONDO", "TAO", "RENDER", "FET", "PENGU", "SHIB",
    "MU", "HOME", "LINEA", "LQTY", "GRASS", "GRAM",
  ]);
  const MAX_HISTORY_TURNS = 6;
  let conversationTurns = [];
  let askConversationEpoch = 0;
  let lastMentionedSymbols = [];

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


  // ===== 共用：數字核對、欄位翻譯、串流回答 =====
  const ASK_FIRST_RESPONSE_MS = 25000;

  function askRoundedMatch(candidate, displayed, decimals) {
    if (!Number.isFinite(candidate) || !Number.isFinite(displayed)) return false;
    if (candidate === displayed) return true;
    const diff = Math.abs(candidate - displayed);
    const fp = Math.max(Math.abs(candidate), Math.abs(displayed), 1) * 1e-12;
    if (diff <= fp) return true;
    const half = 0.5 * Math.pow(10, -decimals);
    return diff <= half + fp;
  }

  function askCollectNumericCatalog(factPack) {
    const out = [];
    const add = (v) => { if (Number.isFinite(v)) out.push(v); };
    const seen = new Set();
    const walk = (v) => {
      if (v == null) return;
      if (typeof v === "number") { add(v); return; }
      if (typeof v === "string") {
        const re = /(\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)([ \t]*(?:萬|万|億|亿))?/g;
        let m;
        while ((m = re.exec(v)) !== null) {
          let n = Number(m[1].replace(/,/g, ""));
          const before = m.index > 0 ? v[m.index - 1] : "";
          const prev = m.index > 1 ? v[m.index - 2] : "";
          if ((before === "-" || before === "−") && !/[0-9A-Za-z]/.test(prev)) n = -n;
          else if (m[1].indexOf(",") >= 0) {
            m[1].split(",").forEach((part) => add(Number(part)));
          }
          if (m[2]) n *= /億|亿/.test(m[2]) ? 1e8 : 1e4;
          add(n);
        }
        return;
      }
      if (typeof v === "object") {
        if (seen.has(v)) return;
        seen.add(v);
        if (Array.isArray(v)) v.forEach(walk);
        else Object.keys(v).forEach((k) => walk(v[k]));
      }
    };
    walk(factPack);
    return Array.from(new Set(out));
  }

  function askExtractNumbers(text) {
    const src = String(text || "");
    const re = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?|\.\d+/g;
    const found = [];
    let m;
    while ((m = re.exec(src)) !== null) {
      let start = m.index;
      let end = m.index + m[0].length;
      const before = start > 0 ? src[start - 1] : "";
      const prev = start > 1 ? src[start - 2] : "";
      const negative = (before === "-" || before === "−" || before === "－") && !/[0-9A-Za-z_]/.test(prev);
      if (negative) start -= 1;
      const after = src[end] || "";
      const beforeStart = start > 0 ? src[start - 1] : "";
      if (/[A-Za-z_]/.test(beforeStart)) continue;
      if (/[A-Za-z_]/.test(after)) {
        // 15m、4h、3x 等週期與槓桿用語；價格後直接接 USDT/USD 仍要核對
        if (!/^(?:USDT|USD|usdt|usd)(?![A-Za-z])/.test(src.slice(end))) continue;
      }

      const tail = src.slice(end);
      const unitMatch = tail.match(/^[ \t]*(萬|万|億|亿|%|％|个百分点|百分點)/);
      let unit = "";
      if (unitMatch) {
        unit = unitMatch[1];
        end += unitMatch[0].length;
      }
      const percent = unit === "%" || unit === "％" || unit === "百分點" || unit === "个百分点";
      const multiplier = /萬|万/.test(unit) ? 1e4 : /億|亿/.test(unit) ? 1e8 : 1;
      const numeric = m[0].replace(/,/g, "");
      const dot = numeric.indexOf(".");
      const decimals = dot >= 0 ? numeric.length - dot - 1 : 0;

      // 日期與時間
      const contextBefore = src.slice(Math.max(0, m.index - 11), m.index);
      const isDate =
        /^\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(src.slice(m.index)) ||
        (/\d{4}[-/]$/.test(contextBefore) && /^[-/]\d{1,2}/.test(tail)) ||
        /\d{4}[-/]\d{1,2}[-/]$/.test(contextBefore) ||
        (/^(?:年|月|日)(?!\s*均)/.test(tail) && !percent && /^\d+$/.test(numeric) && !/日均線/.test(tail));
      const isTime =
        /^\d+$/.test(numeric) &&
        ((/^:\d{2}/.test(tail)) || /\d{1,2}:$/.test(contextBefore));
      if (isDate || isTime) continue;

      const n = Number(numeric) * (negative ? -1 : 1);
      if (!Number.isFinite(n)) continue;
      if (!unit && dot < 0) {
        if (Math.abs(n) < 100) continue;
        if (n >= 1990 && n <= 2035 && !m[0].includes(",")) continue;
      }
      // 「前 20 根」「50 日均線」等規則週期
      if (!unit && dot < 0 && /^[ \t]*(?:根|期|分鐘|日均線|天|小時)/.test(tail)) continue;

      found.push({
        raw: src.slice(start, m.index + m[0].length),
        display: src.slice(start, end),
        value: n,
        decimals: decimals,
        multiplier: multiplier,
        percent: percent,
        negative: negative,
        index: start,
        end: end,
      });
    }
    return found;
  }

  function askNumberMatches(fact, h) {
    const cands = [fact];
    if (!h.negative && fact < 0) cands.push(-fact);
    for (let i = 0; i < cands.length; i++) {
      const f = cands[i];
      if (h.percent) {
        if (askRoundedMatch(f, h.value, h.decimals)) return true;
        if (askRoundedMatch(f * 100, h.value, h.decimals)) return true;
      } else if (askRoundedMatch(f / h.multiplier, h.value, h.decimals)) {
        return true;
      }
    }
    return false;
  }

  function askAnalyzeNumbers(text, factPack) {
    const catalog = askCollectNumericCatalog(factPack);
    return askExtractNumbers(text).map((h) => ({
      ...h,
      found: catalog.some((f) => askNumberMatches(f, h)),
    }));
  }

  function askHighlightNumbers(text, checks, escapeFn) {
    const src = String(text || "");
    let out = "";
    let last = 0;
    (checks || []).forEach((c) => {
      if (c.found || typeof c.index !== "number" || typeof c.end !== "number" || c.index < last) return;
      out += escapeFn(src.slice(last, c.index));
      out += '<span class="ask-missing-num" title="這個數字不在資料中">' + escapeFn(src.slice(c.index, c.end)) + "（未在資料中找到）</span>";
      last = c.end;
    });
    return out + escapeFn(src.slice(last));
  }

  const ASK_FIELD_LABELS = {
    has_signal: "是否有進場訊號", stop_px: "停損價", stop_loss: "停損", tp_px: "停利價",
    take_profit: "停利", sl_px: "停損價", side: "方向", pos_side: "持倉方向", direction: "方向",
    close: "收盤價", open: "開盤價", high: "最高價", low: "最低價", volume: "成交量",
    last_close: "最新收盤價", last_price: "最新價", last_px: "最新價", current_price: "現價",
    entry_px: "進場價", entry_price: "進場價", exit_px: "出場價", exit_price: "出場價",
    mark_px: "標記價", avg_px: "平均價", qty: "數量", size_qty: "數量",
    prev20_high: "前 20 根最高價", prev20_low: "前 20 根最低價", prev20_avg_volume: "前 20 根平均成交量",
    sma20: "20 期均線", sma50: "50 期均線", ma5: "5 期均線", ma20: "20 期均線",
    ma50: "50 期均線", ma60: "60 期均線", ma200: "200 期均線", rsi2: "2 期相對強弱指標",
    close_vs_sma20: "收盤價相對 20 期均線", close_vs_sma50: "收盤價相對 50 期均線",
    range14: "14 根 K 線波幅", range14_high: "14 根 K 線最高價", range14_low: "14 根 K 線最低價",
    funding_rate: "資金費率", next_funding_time: "下次資金費時間",
    funding_time_taipei: "資金費時間", next_funding_time_taipei: "下次資金費時間",
    open_interest_usd: "未平倉金額", open_interest_ccy: "未平倉數量", open_interest_contracts: "未平倉合約數",
    open_interest: "未平倉量", momentum_score: "動能分數", eligible: "是否符合條件",
    vol_28d: "28 日波動率", above_ma50: "是否站上 50 期均線", status: "狀態",
    equity_usd: "淨值", total_equity_usd: "總淨值", total_equity_usdt: "總淨值",
    cash_usd: "現金", cash_bal_usdt: "現金餘額", avail_bal_usdt: "可用餘額",
    net_pnl_usd: "淨損益", realized_pnl_usd: "已實現損益", unrealized_pnl_usd: "未實現損益",
    realized_pnl_usdt: "已實現損益", unrealized_pnl_usdt: "未實現損益", total_pnl_usdt: "總損益",
    unrealized_pnl: "未實現損益", upl: "未實現損益", return_pct: "報酬率",
    price_change_percent_24h: "24 小時漲跌幅", change_pct_24h: "24 小時漲跌幅",
    open_positions_count: "持倉筆數", open_positions: "目前持倉", positions: "持倉",
    strategy_signals: "策略訊號", ai_shortterm_signals: "AI 短線訊號", trigger_values: "觸發條件數值",
    candidates: "候選標的", target_weights: "目標權重", current_weights: "目前權重",
    weight_pct: "權重", weights: "權重", engine2_spot_checks: "引擎二現貨檢查",
    coin_checks: "幣種檢查", candidates_top: "主要候選標的", new_opens: "新開倉",
    symbol: "商品", data_time: "資料時間", generated_at_taipei: "資料產生時間",
    factPack: "資料", fact_pack: "資料", conclusion: "結論",
    price: "價格", pnl: "損益", equity: "淨值", leverage: "槓桿",
    liquidation_px: "強平價", liq_px: "強平價", liqPx: "強平價",
    n_long: "多單數量", n_short: "空單數量", long_count: "多單數量", short_count: "空單數量",
    last_rebal_tpe: "上次調倉時間", next_rebalance_tpe: "下次調倉時間",
    okx_derivatives: "OKX 合約數據", account_summary: "帳戶摘要", positions_overview: "持倉總覽",
    ai_shortterm_account: "AI 短線帳戶", research: "研究結論",
    entry: "進場價", exit: "出場價", stop: "停損價",
  };

  const ASK_TOKEN_LABELS = {
    has: "是否有", is: "是否", signal: "訊號", signals: "訊號", stop: "停損", loss: "停損",
    take: "停利", profit: "停利", px: "價", price: "價格", close: "收盤價", open: "開盤",
    high: "最高價", low: "最低價", entry: "進場", exit: "出場", volume: "成交量", vol: "波動率",
    avg: "平均", average: "平均", prev: "前", last: "最新", current: "目前",
    equity: "淨值", cash: "現金", pnl: "損益", realized: "已實現", unrealized: "未實現",
    total: "總", net: "淨", usd: "", usdt: "", pct: "百分比", percent: "百分比",
    funding: "資金費", rate: "費率", time: "時間", taipei: "（台北時間）", tpe: "（台北時間）",
    date: "日期", count: "數量", positions: "持倉", position: "持倉", strategy: "策略",
    strategies: "策略", long: "多單", short: "空單", side: "方向", weight: "權重",
    trade: "交易", trades: "交易", data: "資料", source: "來源", updated: "更新",
    at: "", zh: "", name: "名稱", id: "編號", market: "市場", mark: "標記價",
    return: "報酬", ret: "報酬", interest: "部位", engine1: "引擎一", engine2: "引擎二",
    next: "下次", max: "最大", min: "最小", hold: "持有", rule: "規則",
    spot: "現貨", swap: "永續", notional: "名目金額", fee: "手續費",
    ai: "AI", shortterm: "短線", account: "帳戶", trigger: "觸發條件", values: "數值",
    bal: "餘額", balance: "餘額", avail: "可用", available: "可用", initial: "初始",
    capital: "資金", distance: "距離", planned: "預計", actual: "實際",
  };

  const ASK_VALUE_LABELS = {
    true: "是", false: "否", null: "無資料", undefined: "無資料",
    cash: "現金", long: "做多", short: "做空", LONG: "做多", SHORT: "做空",
    buy: "買進", sell: "賣出", BUY: "買進", SELL: "賣出", consistent: "一致",
  };

  function askLabelForField(field) {
    if (Object.prototype.hasOwnProperty.call(ASK_FIELD_LABELS, field)) return ASK_FIELD_LABELS[field];
    const lower = field.toLowerCase();
    if (field.indexOf("_") >= 0 && Object.prototype.hasOwnProperty.call(ASK_FIELD_LABELS, lower)) return ASK_FIELD_LABELS[lower];
    const parts = field.split("_").filter(Boolean);
    if (field.indexOf("_") < 0) return "相關資料";
    const translated = [];
    for (const p of parts) {
      const k = p.toLowerCase();
      if (Object.prototype.hasOwnProperty.call(ASK_TOKEN_LABELS, k)) translated.push(ASK_TOKEN_LABELS[k]);
      else if (/^\d+$/.test(k)) translated.push(k);
      else return "相關資料";
    }
    return translated.join("") || "相關資料";
  }

  function askTranslateFields(text, factPack) {
    let src = String(text || "");
    const protectedParts = [];
    const protect = (s) => {
      protectedParts.push(s);
      return "\uE000" + (protectedParts.length - 1) + "\uE001";
    };
    src = src.replace(/[\uE000\uE001]/g, "");
    src = src.replace(/https?:\/\/[^\s，。；、）)\]<>]+/g, protect);
    src = src.replace(/(?<![A-Za-z0-9_])(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_-]+\.(?:jsonl|json|md|csv|py|js|html)\b/g, protect);

    const dynamic = new Set();
    const seen = new Set();
    const walk = (v, depth) => {
      if (!v || typeof v !== "object" || seen.has(v) || depth > 8) return;
      seen.add(v);
      if (Array.isArray(v)) {
        for (let i = 0; i < Math.min(v.length, 30); i++) walk(v[i], depth + 1);
        return;
      }
      Object.keys(v).forEach((k) => {
        if (/^[a-z][A-Za-z0-9]*_[A-Za-z0-9_]+$/.test(k)) dynamic.add(k);
        walk(v[k], depth + 1);
      });
    };
    walk(factPack, 0);

    // 整段的資料路徑引用直接移除
    src = src.replace(/【[^】\n]*(?:_|\[)[^】\n]*】/g, "");

    const known = (k) => Object.prototype.hasOwnProperty.call(ASK_FIELD_LABELS, k) || dynamic.has(k);
    const rootKnown = (k) => known(k) || /^(?:market|binance|okx|accounts|frames|intervals|trend|reconciliation)$/.test(k);

    // 移除包住欄位的反引號
    src = src.replace(/`([A-Za-z_][A-Za-z0-9_]*(?:\[\d+\]|\.[A-Za-z_][A-Za-z0-9_]*|\.[A-Z0-9-]+)*(?:[ \t]*[:=][ \t]*[A-Za-z0-9_.+-]+)?)`/g,
      (all, inner) => {
        const root = inner.split(/[\[.\s:=]/)[0];
        return (rootKnown(root) || root.includes("_")) ? inner : all;
      });

    src = src.replace(/(?<![A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_]*)((?:\[\d+\]|\.[A-Za-z0-9_]+(?:-[A-Za-z0-9]+)*)*)(?![A-Za-z0-9_])/g,
      (all, root, suffix) => {
        if (suffix) {
          // 點號路徑：僅在根節點是欄位時處理
          const dotIndex = all.indexOf(".");
          const bracketIndex = all.indexOf("[");
          const isPath = bracketIndex >= 0 || dotIndex >= 0;
          if (!isPath) {
            // 後接大寫字母不會出現於此，保留
            return all;
          }
        }
        const isSnake = /^[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]+$/.test(root) && /[a-z]/.test(root);
        const pathRoot = Boolean(suffix) && rootKnown(root);
        if (!pathRoot && !known(root) && !(isSnake && (rootKnown(root) || /^[a-z0-9_]+$/.test(root)))) return all;

        if (suffix) {
          const parts = all.split(/\.|\[\d+\]/).filter(Boolean);
          let chosen = root;
          for (let i = 1; i < parts.length; i++) {
            if (known(parts[i]) || parts[i].includes("_")) chosen = parts[i];
          }
          const tickers = parts.slice(1).filter((p) => /^[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(p) && !known(p));
          const frames = parts.slice(1).filter((p) => /^\d+[mhd]$/.test(p));
      return (tickers.concat(frames).length ? tickers.concat(frames).join(" ") + " " : "") + askLabelForField(chosen);
        }
        return askLabelForField(root);
      });

    src = src.replace(/(?<![A-Za-z0-9_])(true|false|null|undefined|cash|long|short|LONG|SHORT|buy|sell|BUY|SELL)(?![A-Za-z0-9_./-])/g,
      (all) => ASK_VALUE_LABELS[all]);

    // 移除欄位翻譯後重複的「資料欄位」說法
    src = src.replace(/資料欄位[：:]?[ \t]*(?=[\u4e00-\u9fff])/g, "");
    src = src.replace(/\uE000(\d+)\uE001/g, (_, i) => protectedParts[Number(i)]);
    return src;
  }

  function askContentText(v) {
    if (typeof v === "string") return v;
    if (Array.isArray(v)) return v.map((x) => typeof x === "string" ? x : (x && typeof x.text === "string" ? x.text : "")).join("");
    return "";
  }

  function askError(message, status, detail) {
    const err = new Error(message);
    if (status) err.status = status;
    const d = typeof detail === "string" ? detail : (detail ? JSON.stringify(detail) : "");
    err.dailyLimit = /free-models-per-day|per[- ]day|daily.*(?:limit|quota)|quota.*daily/i.test(d || "");
    return err;
  }

  function askDecodeStream(bytes, decoder) {
    return decoder.decode(bytes, { stream: true });
  }

  async function askReadModelResponse(res, opts, fetchFn, url, init) {
    const ctrl = new AbortController();
    const corsSkip = Boolean(opts.corsSkip);
    const totalMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 90000;
    const firstMs = corsSkip ? totalMs : Number(opts.firstResponseMs) > 0 ? Number(opts.firstResponseMs) : ASK_FIRST_RESPONSE_MS;
    let started = false;
    let finished = false;
    let timer = null;
    let overall = null;
    let reader = null;
    let rejectStop = null;

    const stopPromise = new Promise((_, reject) => { rejectStop = reject; });
    stopPromise.catch(() => {});
    const stop = (message) => {
      if (finished) return;
      rejectStop(askError(message));
      try { ctrl.abort(); } catch (_) {}
      try { if (reader && reader.cancel) { const p = reader.cancel(); if (p && p.catch) p.catch(() => {}); } } catch (_) {}
    };
    const armIdle = () => {
      clearTimeout(timer);
      if (!finished) timer = setTimeout(() => stop(corsSkip ? "備援模型逾時" : "模型中途停止回應"), corsSkip ? totalMs : ASK_FIRST_RESPONSE_MS);
    };
    const markStarted = () => {
      if (!started) started = true;
      if (!corsSkip) armIdle();
    };

    timer = setTimeout(() => stop(corsSkip ? "備援模型逾時" : "模型未在時限內開始回答"), Math.min(firstMs, totalMs));
    overall = setTimeout(() => stop("模型回答逾時"), totalMs);

    let content = "";
    const emit = (piece) => {
      if (!piece || finished) return;
      markStarted();
      content += piece;
      if (typeof opts.onDelta === "function") {
        try { opts.onDelta(content); } catch (_) {}
      }
    };

    const parseData = (payload) => {
      const s = payload.trim();
      if (!s) return false;
      if (s === "[DONE]") return true;
      let obj;
      try { obj = JSON.parse(s); } catch (_) { return false; }
      if (obj && obj.error) {
        const code = Number(obj.error.code) || 0;
        throw askError(code === 429 ? "HTTP 429 限流" : "模型回傳錯誤", code || undefined, obj.error);
      }
      const choice = obj && obj.choices && obj.choices[0];
      if (!choice) return false;
      if (choice.finish_reason === "error") throw askError("模型產生回答時發生錯誤");
      const delta = choice.delta || choice.message || {};
      const piece = askContentText(delta.content);
      if (piece) emit(piece);
      else if (!finished && (delta.reasoning || delta.reasoning_content || (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length))) {
        // 模型已開始思考；仍要求在時限內出現可讀內容，避免使用者長時間只看到等待畫面
        if (typeof opts.onActivity === "function") {
          try { opts.onActivity("reasoning"); } catch (_) {}
        }
        if (started) markStarted();
      }
      return false;
    };

    const run = async () => {
      let response = await fetchFn(url, Object.assign({}, init, { signal: ctrl.signal }));
      let retriedNonStream = false;
      const retryNonStream = async () => {
        retriedNonStream = true;
        const plainBody = JSON.parse(init.body);
        plainBody.stream = false;
        return fetchFn(url, Object.assign({}, init, { body: JSON.stringify(plainBody), signal: ctrl.signal }));
      };
      const unsupportedStream = (response) => {
        if (!opts.fallbackNonStream || retriedNonStream || finished) return false;
        return [400, 406, 415, 422, 501].includes(Number(response.status));
      };
      const checkResponse = async (current) => {
        let detail = null;
        try {
          if (typeof current.json === "function") detail = await current.json();
        } catch (_) {}
        return detail;
      };
      if (!response.ok) {
        let detail = await checkResponse(response);
        const detailText = typeof detail === "string" ? detail : JSON.stringify(detail || "");
        if (unsupportedStream(response) && /stream|sse|event.stream/i.test(detailText)) {
          response = await retryNonStream();
          if (!response.ok) detail = await checkResponse(response);
        }
        if (!response.ok) {
          throw askError(response.status === 429 ? "HTTP 429 限流" : "HTTP " + response.status, response.status, detail);
        }
      }
      const ct = response.headers && typeof response.headers.get === "function"
        ? String(response.headers.get("content-type") || "")
        : "";
      const canRead = response.body && typeof response.body.getReader === "function";

      if (canRead && /text\/event-stream/i.test(ct)) {
        reader = response.body.getReader();
        const decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;
        let buffer = "";
        let doneEvent = false;
        let pendingBytes = [];

        const decode = (chunk) => {
          if (decoder) return askDecodeStream(chunk, decoder);
          const arr = pendingBytes.concat(Array.from(chunk || []));
          pendingBytes = [];
          let end = arr.length;
          // 保留被切開的 UTF-8 字元
          if (chunk && arr.length) {
            let i = arr.length - 1;
            while (i >= 0 && (arr[i] & 0xc0) === 0x80) i--;
            if (i >= 0) {
              const b = arr[i];
              const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1;
              if (arr.length - i < need) end = i;
            }
          }
          pendingBytes = arr.slice(end);
          let bin = "";
          for (let i = 0; i < end; i++) bin += String.fromCharCode(arr[i]);
          try { return decodeURIComponent(escape(bin)); } catch (_) { return bin; }
        };

        const consumeLine = (line) => {
          const l = line.replace(/\r$/, "");
          if (!l || l.charAt(0) === ":") return;
          if (l.indexOf("data:") === 0) {
            if (parseData(l.slice(5))) doneEvent = true;
          }
        };

        while (!doneEvent) {
          const part = await reader.read();
          if (finished) break;
          if (part.done) {
            buffer += decode(null && undefined || []);
            break;
          }
          buffer += decode(part.value);
          let idx;
          while ((idx = buffer.indexOf("\n")) >= 0) {
            consumeLine(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 1);
            if (doneEvent) break;
          }
        }
        if (!doneEvent && buffer.trim()) consumeLine(buffer);
        if (doneEvent) {
          try { const p = reader.cancel(); if (p && p.catch) p.catch(() => {}); } catch (_) {}
        }
      } else if (typeof response.text === "function" && canRead) {
        const bodyText = await response.text();
        const trimmed = String(bodyText || "").trim();
        if (/^(?:data:|:)/.test(trimmed)) {
          trimmed.split(/\r?\n/).forEach((l) => { if (l.indexOf("data:") === 0) parseData(l.slice(5)); });
        } else {
          const data = JSON.parse(trimmed);
          if (data && data.error) {
            const code = Number(data.error.code) || 0;
            throw askError(code === 429 ? "HTTP 429 限流" : "模型回傳錯誤", code || undefined, data.error);
          }
          const msg = data && data.choices && data.choices[0] && data.choices[0].message;
          emit(askContentText(msg && msg.content));
        }
      } else {
        const data = await response.json();
        if (data && data.error) {
          const code = Number(data.error.code) || 0;
          throw askError(code === 429 ? "HTTP 429 限流" : "模型回傳錯誤", code || undefined, data.error);
        }
        const msg = data && data.choices && data.choices[0] && data.choices[0].message;
        emit(askContentText(msg && msg.content));
      }
      if (!content.trim() && opts.fallbackNonStream && !retriedNonStream && !finished) {
        const fallback = await retryNonStream();
        if (!fallback.ok) {
          const detail = await checkResponse(fallback);
          throw askError(fallback.status === 429 ? "HTTP 429 限流" : "HTTP " + fallback.status, fallback.status, detail);
        }
        const data = await fallback.json();
        if (data && data.error) {
          const code = Number(data.error.code) || 0;
          throw askError(code === 429 ? "HTTP 429 限流" : "模型回傳錯誤", code || undefined, data.error);
        }
        const msg = data && data.choices && data.choices[0] && data.choices[0].message;
        emit(askContentText(msg && msg.content));
      }
      if (!content.trim()) throw askError("空白回應");
      return content;
    };

    try {
      return await Promise.race([run(), stopPromise]);
    } finally {
      finished = true;
      clearTimeout(timer);
      clearTimeout(overall);
    }
  }

  function askTaipeiReset(now) {
    const d = new Date(now == null ? Date.now() : now);
    const reset = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0));
    const t = new Date(reset.getTime() + 8 * 3600 * 1000);
    const p = (n) => String(n).padStart(2, "0");
    return t.getUTCFullYear() + "/" + p(t.getUTCMonth() + 1) + "/" + p(t.getUTCDate()) + " 08:00";
  }

  function askRateLimitMessage(attempts, now) {
    const tried = (attempts || []).filter((a) => a && !a.skipped);
    if (!tried.length) return "";
    const primary = tried.filter((a) => String(a.id || "").indexOf("openrouter") === 0);
    const target = primary.length ? primary : tried;
    if (!target.every((a) => Number(a.status) === 429)) return "";
    const daily = target.some((a) => a.dailyLimit);
    const reset = askTaipeiReset(now);
    if (daily) {
      return "今天的免費 AI 問答額度已用完，將於台北時間 " + reset + " 重置。重置前，你可以先參考下方由程式計算的即時行情與策略訊號。";
    }
    return "AI 問答目前受到服務限流，暫時無法回答，請稍等幾分鐘再試。若是今日免費額度用完，將於台北時間 " + reset + " 重置（每天早上 08:00）。現在可以先參考下方由程式計算的即時行情與策略訊號。";
  }

  function askPendingActivity() {
    if (typeof document === "undefined") return;
    const wrap = document.getElementById("ask-pending-turn");
    const typing = wrap && wrap.querySelector(".ask-typing");
    if (!typing || typing.hidden) return;
    const last = typing.lastChild;
    if (last && last.nodeType === 3) last.nodeValue = " AI 正在思考，開始回答後會立即顯示…";
  }

  function askUpdatePending(content) {
    if (typeof document === "undefined") return;
    const wrap = document.getElementById("ask-pending-turn");
    if (!wrap) return;
    const ai = wrap.querySelector(".ask-msg-ai");
    if (!ai) return;
    let box = ai.querySelector(".ask-stream-text");
    if (!content) {
      if (box) {
        box.textContent = "";
        box.hidden = true;
      }
      const typing = ai.querySelector(".ask-typing");
      if (typing) typing.hidden = false;
      return;
    }
    if (!box) {
      box = document.createElement("div");
      box.className = "ask-stream-text ask-ai-body ask-ai-text";
      ai.appendChild(box);
    }
    box.hidden = false;
    const typing = ai.querySelector(".ask-typing");
    if (typing) typing.hidden = true;
    // 串流中的半截 Markdown 先去掉，完成後再正式排版
    box.textContent = String(askTranslateFields(content, null))
      .replace(/\*\*/g, "")
      .replace(/^#{1,6}[ \t]+/gm, "");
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
      const matches = t.match(/-?\d{1,3}(?:,\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?/g) || [];
      matches.forEach((m) => {
        const n = Number(m.replace(/,/g, ""));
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
    return askExtractNumbers(text);
  }

  function checkAnswerNumbers(text, factPack) {
    return askAnalyzeNumbers(text, factPack);
  }

  function formatInlineMarkdownSafe(escapedHtml) {
    return escapedHtml.replace(/\*\*([^\n*]+?)\*\*/g, "<strong>$1</strong>");
  }


  function renderMdBlocks(out) {
    const lines = String(out || "").split(/\r?\n/);
    const blocks = [];
    let listItems = [];
    let listTag = "ul";
    let tableRows = [];
    const inline = (s) => formatInlineMarkdownSafe(s)
      .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>")
      .replace(/`([^`\n]+)`/g, "<code>$1</code>");
    const flushList = () => {
      if (listItems.length) {
        blocks.push("<" + listTag + ">" + listItems.join("") + "</" + listTag + ">");
        listItems = [];
      }
    };
    const flushTable = () => {
      if (!tableRows.length) return;
      const rows = tableRows.filter((r) => !/^\|?\s*:?-{2,}/.test(r.replace(/\|/g, "|").trim()) || !/^[\s|:-]+$/.test(r));
      const html = rows.map((r, i) => {
        const cells = r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        const tag = i === 0 ? "th" : "td";
        return "<tr>" + cells.map((c) => "<" + tag + ">" + inline(c) + "</" + tag + ">").join("") + "</tr>";
      }).join("");
      blocks.push('<div class="ask-table-wrap"><table class="ask-md-table">' + html + "</table></div>");
      tableRows = [];
    };
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) { flushList(); flushTable(); continue; }
      if (/^\|.*\|$/.test(trimmed)) { flushList(); tableRows.push(trimmed); continue; }
      flushTable();
      if (/^```/.test(trimmed)) { continue; }
      if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) { flushList(); blocks.push("<hr>"); continue; }
      const heading = trimmed.match(/^#{1,6}\s+(.*)$/);
      if (heading) { flushList(); blocks.push('<p class="ask-md-h">' + inline(heading[1]) + "</p>"); continue; }
      const quote = trimmed.match(/^&gt;\s?(.*)$/);
      if (quote) { flushList(); blocks.push('<blockquote class="ask-md-quote">' + inline(quote[1]) + "</blockquote>"); continue; }
      const bullet = trimmed.match(/^[-*•]\s+(.*)$/);
      const numbered = trimmed.match(/^\d+[.)]\s+(.*)$/);
      if (bullet || numbered) {
        const tag = bullet ? "ul" : "ol";
        if (listItems.length && listTag !== tag) flushList();
        listTag = tag;
        listItems.push("<li>" + inline((bullet || numbered)[1]) + "</li>");
      } else {
        flushList();
        blocks.push("<p>" + inline(trimmed) + "</p>");
      }
    }
    flushList();
    flushTable();
    return blocks.join("") || String(out || "").replace(/\n/g, "<br>");
  }

  function renderCheckedAnswerHtml(text, factPack) {
    text = askTranslateFields(text, factPack);
    const checks = checkAnswerNumbers(text, factPack);
    return renderMdBlocks(askHighlightNumbers(text, checks, escHtml));
  }

  function detectIntentAndSymbols(question, prevSymbols) {
    const q = String(question || "").trim();
    const intents = [];
    if (/持倉|賺多少|虧多少|損益|淨值|帳戶|帳本|對帳|部位|餘額|賺了|賠了/.test(q)) intents.push("positions");
    if (/能不能開|能開|開單|開多|開空|做多|做空|進場|買進|賣出|止損|停損|停利|訊號|下單|多單|空單/.test(q)) intents.push("trade_entry");
    if (/回測|策略|哪個最好|勝率|夏普|報酬|績效|結論|研究|淘汰|過關/.test(q)) intents.push("backtest");
    if (/行情|價格|趨勢|K線|k線|資金費率|費率|怎麼看|走勢|現價/.test(q)) intents.push("market");
    if (!intents.length) intents.push("general");

    const found = new Set();
    Object.keys(SYMBOL_ALIASES).forEach((alias) => {
      if (q.includes(alias)) found.add(SYMBOL_ALIASES[alias]);
    });
    const pairMatches = q.toUpperCase().match(/\b([A-Z]{2,10})(?:[-/]?USDT)\b/g) || [];
    pairMatches.forEach((raw) => {
      const base = raw.replace(/[-/]?USDT$/, "");
      if (base.length >= 2) found.add(base + "USDT");
    });
    const wordMatches = q.toUpperCase().match(/\b([A-Z]{2,8})\b/g) || [];
    wordMatches.forEach((w) => {
      if (KNOWN_BASE_TICKERS.has(w)) found.add(w + "USDT");
    });

    const isFollowUp =
      found.size === 0 &&
      Array.isArray(prevSymbols) &&
      prevSymbols.length > 0 &&
      /^(那|它|這|如果|換|止損|停損|停利|目標|理由|風險|失效|進場|多單|空單|還會|可以|呢)/.test(q) ||
      (found.size === 0 && Array.isArray(prevSymbols) && prevSymbols.length > 0 && /止損|停損|停利|失效|目標價|這檔|這張/.test(q));

    if (isFollowUp) {
      prevSymbols.forEach((s) => found.add(s));
    }

    return {
      intents: intents,
      symbols: Array.from(found),
      inheritedFromPrev: Boolean(isFollowUp),
    };
  }

  function isOffTopic(question) {
    const q = String(question || "").trim();
    if (!q) return false;
    if (/明牌|梭哈|簽牌|樂透|運勢|你好嗎|吃什麼|天氣/.test(q)) return true;
    const detected = detectIntentAndSymbols(q, lastMentionedSymbols);
    if (detected.symbols.length > 0 || detected.inheritedFromPrev) return false;
    const trading = /開|單|策略|持倉|訊號|倉|多|空|BTC|ETH|SOL|BNB|XRP|DOGE|USDT|進場|出場|停損|止損|停利|行情|帳戶|對帳|突破|放量|權重|配置|下一步|回測|賺|虧|賠|損益|淨值|費率|未平倉|OI|趨勢|K線|k線|風險|失效|目標|理由|買|賣|現價|價格|走勢|幣|比特|以太|狗狗|索拉納|部位|餘額|績效|勝率|夏普|報酬/;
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

  async function loadOkxDerivativesForSymbol(symbol) {
    const baseCoin = String(symbol || "").toUpperCase().replace(/USDT$/, "");
    if (!baseCoin) return null;
    const instId = `${baseCoin}-USDT-SWAP`;
    const fundingUrl = `https://www.okx.com/api/v5/public/funding-rate?instId=${encodeURIComponent(instId)}`;
    const oiUrl = `https://www.okx.com/api/v5/public/open-interest?instType=SWAP&instId=${encodeURIComponent(instId)}`;
    const [fundingRes, oiRes] = await Promise.all([
      fetchJson(fundingUrl, 8000).catch(() => null),
      fetchJson(oiUrl, 8000).catch(() => null),
    ]);
    const f0 = fundingRes && fundingRes.data && fundingRes.data[0] ? fundingRes.data[0] : null;
    const o0 = oiRes && oiRes.data && oiRes.data[0] ? oiRes.data[0] : null;
    if (!f0 && !o0) return null;
    return {
      inst_id: instId,
      funding_rate: f0 ? f0.fundingRate : null,
      funding_time_taipei: f0 && f0.fundingTime ? formatTaipeiFromMs(Number(f0.fundingTime)) : null,
      next_funding_time_taipei: f0 && f0.nextFundingTime ? formatTaipeiFromMs(Number(f0.nextFundingTime)) : null,
      funding_ts_taipei: f0 && f0.ts ? formatTaipeiFromMs(Number(f0.ts)) : null,
      funding_source: f0 ? fundingUrl : null,
      open_interest_contracts: o0 ? o0.oi : null,
      open_interest_ccy: o0 ? o0.oiCcy : null,
      open_interest_usd: o0 ? o0.oiUsd : null,
      open_interest_ts_taipei: o0 && o0.ts ? formatTaipeiFromMs(Number(o0.ts)) : null,
      open_interest_source: o0 ? oiUrl : null,
    };
  }

  async function loadMarketSymbol(symbol, nowMs) {
    const base = "https://data-api.binance.vision/api/v3";
    const [ticker, derivatives, ...klineRowsList] = await Promise.all([
      fetchJson(`${base}/ticker/24hr?symbol=${encodeURIComponent(symbol)}`),
      loadOkxDerivativesForSymbol(symbol),
      ...INTERVALS.map((iv) =>
        fetchJson(`${base}/klines?symbol=${encodeURIComponent(symbol)}&interval=${iv.key}&limit=80`)
      ),
    ]);
    const frames = {};
    INTERVALS.forEach((iv, idx) => {
      const completed = completedKlines(klineRowsList[idx], nowMs);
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
    });
    return {
      symbol: symbol,
      last_price: ticker.lastPrice,
      price_change_percent_24h: ticker.priceChangePercent,
      ticker_close_time_taipei: formatTaipeiFromMs(ticker.closeTime),
      ticker_source: `${base}/ticker/24hr?symbol=${symbol}`,
      okx_derivatives: derivatives,
      frames: frames,
    };
  }

  async function loadAllMarket(nowMs, extraSymbols) {
    const syms = Array.from(new Set(SYMBOLS.concat(Array.isArray(extraSymbols) ? extraSymbols : []))).slice(0, 8);
    const out = {};
    await Promise.all(
      syms.map(async (sym) => {
        try {
          out[sym] = await loadMarketSymbol(sym, nowMs);
        } catch (err) {
          out[sym] = { symbol: sym, error: String(err && err.message ? err.message : err) };
        }
      })
    );
    return out;
  }

  function cloneJson(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  async function buildFactPack(options) {
    const opts = options || {};
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const detected = opts.detected || detectIntentAndSymbols(opts.question || "", opts.prevSymbols || []);
    const extraSymbols = Array.from(new Set((opts.extraSymbols || []).concat(detected.symbols || [])));
    const [registry, indexDoc, research, market, aiLedger] = await Promise.all([
      opts.registry ? Promise.resolve(opts.registry) : fetchJson(`./assets/strategies_registry.json?t=${Date.now()}`),
      opts.indexDoc ? Promise.resolve(opts.indexDoc) : fetchJsonWithFallback("strategies/index.json"),
      opts.research ? Promise.resolve(opts.research) : loadResearchSummary(),
      opts.market ? Promise.resolve(opts.market) : loadAllMarket(nowMs, extraSymbols),
      opts.aiLedger
        ? Promise.resolve(opts.aiLedger)
        : fetchLocalFirst([
            `./data/ai_shortterm/ledger.json?t=${Date.now()}`,
            `${DATA_BASE}/ai_shortterm/ledger.json?t=${Date.now()}`,
          ]),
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
        let strategyBook = null;
        try {
          if (opts.ledgers && opts.ledgers[meta.id]) strategyBook = opts.ledgers[meta.id];
          else if (!opts.dash) strategyBook = await fetchJsonWithFallback("strategies/crypto_v2_dual.json");
        } catch (_) {}
        const ds = dash.summary || {};
        const has = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
        const official = {
          "統計範圍": "整個帳戶自 2026/11/16 起累計，與網站策略頁相同",
          equity_usd: has(ds.total_equity_usd) ? ds.total_equity_usd : (reconcile ? reconcile.total_equity_usd : null),
          realized_pnl_usd: has(ds.since_day1_realized_pnl_usd) ? ds.since_day1_realized_pnl_usd : null,
          unrealized_pnl_usd: has(ds.since_day1_unrealized_pnl_usd) ? ds.since_day1_unrealized_pnl_usd : null,
          net_pnl_usd: has(ds.since_day1_net_pnl_usd) ? ds.since_day1_net_pnl_usd : null,
          n_positions: (dash.engine1 && dash.engine2)
            ? Number(dash.engine1.n_long || 0) + Number(dash.engine1.n_short || 0) +
              Number(dash.engine2.n_spot || 0) + Number(dash.engine2.n_carry || 0)
            : (strategyBook ? strategyBook.n_positions : null),
          data_time: dash.updated_at_taipei || dash.updated_at_utc,
        };
        const v2Period = {
          "統計範圍": "僅第二版引擎開始後，不是整個帳戶累計",
          realized_pnl_usd: ds.v2_realized_pnl_usd,
          unrealized_pnl_usd: ds.v2_unrealized_pnl_usd,
          net_pnl_usd: ds.v2_net_pnl_usd,
        };
        accounts.push({
          account_id: meta.id,
          name_zh: meta.name_zh,
          equity_usd: official.equity_usd,
          official_account: official,
          v2_period: v2Period,
          strategy_ledger: strategyBook ? {
            equity_usd: strategyBook.equity_usd,
            realized_pnl_usd: strategyBook.realized_pnl_usd,
            unrealized_pnl_usd: strategyBook.unrealized_pnl_usd,
            pnl_usd: strategyBook.pnl_usd,
            n_positions: strategyBook.n_positions,
            data_time: strategyBook.updated_at_taipei || strategyBook.updated_at_utc,
            source: "strategies/crypto_v2_dual.json",
          } : null,
          reconcile: reconcile,
          v1_reconcile: v1,
          source: "v2_dashboard.json + strategies/crypto_v2_dual.json",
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
      { name: "https://www.okx.com/api/v5/public/funding-rate", time: taipeiNowParts(new Date(nowMs)).stamp },
      { name: "https://www.okx.com/api/v5/public/open-interest", time: taipeiNowParts(new Date(nowMs)).stamp },
      { name: "assets/ask_research_summary.json", time: "靜態摘要" },
      { name: "assets/pnl_reconcile.js", time: "前端對帳程式" },
    ];

    const extraSignals = [];
    Object.keys(market || {}).forEach((sym) => {
      if (SYMBOLS.includes(sym)) return;
      const m = market[sym];
      if (!m || m.error || !m.breakout) return;
      const br = m.breakout;
      extraSignals.push({
        strategy_id: "ai-shortterm-extra",
        strategy_name: "指定幣種 15 分鐘突破檢查（依提問即時抓取）",
        symbol: sym,
        has_signal: br.has_signal,
        direction: br.direction,
        trigger_values: br.trigger_values,
        stop_loss: br.stop_loss,
        take_profit: br.take_profit,
        conclusion: br.conclusion,
        source: "https://data-api.binance.vision/api/v3/klines (15m)",
        data_time: (br.trigger_values && br.trigger_values.kline_close_time_taipei) || m.ticker_close_time_taipei,
      });
    });

    const positionsOverview = {
      ai_shortterm: {
        equity_usd: aiLedger.equity_usd,
        initial_capital_usd: aiLedger.initial_capital_usd,
        net_pnl_usd: aiLedger.net_pnl_usd,
        realized_pnl_usd: aiLedger.realized_pnl_usd,
        unrealized_pnl_usd: aiLedger.unrealized_pnl_usd,
        return_pct: aiLedger.return_pct,
        open_positions_count: (aiLedger.open_positions || []).length,
        open_positions: (aiLedger.open_positions || []).map((p) => ({
          symbol: p.symbol,
          direction: p.direction,
          entry_price: p.entry_price,
          mark_price: p.mark_price,
          size_notional_usd: p.size_notional_usd,
          unrealized_pnl_usd: p.unrealized_pnl_usd,
          planned_stop_loss: p.planned_stop_loss,
          planned_take_profit: p.planned_take_profit,
          opened_at_taipei: p.opened_at_taipei,
        })),
        updated_at_taipei: aiLedger.updated_at_taipei,
        source: "data/ai_shortterm/ledger.json",
      },
      accounts_summary: accounts.map((a) => ({
        account_id: a.account_id,
        name_zh: a.name_zh,
        equity_usd: a.equity_usd,
        ...(a.official_account ? { official_account: a.official_account } : {}),
        reconcile: a.reconcile,
        positions_count: Array.isArray(a.positions) ? a.positions.length : undefined,
        source: a.source,
        data_time: a.data_time,
      })),
    };

    return {
      generated_at_taipei: taipeiNowParts(new Date(nowMs)).stamp,
      timezone: "Asia/Taipei",
      query_context: {
        question: opts.question || "",
        intents: detected.intents,
        mentioned_symbols: detected.symbols,
        inherited_from_prev_turn: detected.inheritedFromPrev,
      },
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
      positions_overview: positionsOverview,
      strategy_signals: strategySignals,
      ai_shortterm_signals: aiSignals.concat(extraSignals),
      ai_shortterm_account: {
        cash_usd: aiLedger.cash_usd,
        equity_usd: aiLedger.equity_usd,
        net_pnl_usd: aiLedger.net_pnl_usd,
        realized_pnl_usd: aiLedger.realized_pnl_usd,
        unrealized_pnl_usd: aiLedger.unrealized_pnl_usd,
        return_pct: aiLedger.return_pct,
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


  function isKnownLevel(v) {
    if (v == null || v === "") return false;
    const s = String(v).trim();
    if (!s) return false;
    return !/資料未提供|無訊號故無|缺值|網頁無此資料|^無$|^--$|^null$|^undefined$/.test(s);
  }

  function fmtNum(v) {
    if (v == null || v === "") return "";
    return String(v);
  }

  function fmtWeight(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return String(v);
    return (n * 100).toFixed(1).replace(/\.0$/, "") + "%";
  }

  function compactWeights(weights) {
    if (!weights || typeof weights !== "object") return "";
    return Object.keys(weights)
      .filter((k) => Number(weights[k]) !== 0)
      .map((k) => k + " " + fmtWeight(weights[k]))
      .join("、");
  }

  function renderCompactOverviewHtml(factPack) {
    const rows = [];
    (factPack.strategy_signals || []).forEach((s) => {
      const bits = [];
      if (s.strategy_id === "crypto-v2-dual") {
        const tv = s.trigger_values || {};
        const opens = (tv.new_opens || []).map((a) => escHtml(a.symbol) + " " + escHtml(a.tagLabel || a.action) + " @ " + escHtml(a.price));
        if (opens.length && !String(s.signal_label || "").includes("今日新開")) bits.push("今日新開：" + opens.join("；"));
        if (tv.n_long != null || tv.n_short != null) bits.push("持倉 " + escHtml(tv.n_long || 0) + " 多 / " + escHtml(tv.n_short || 0) + " 空");
      } else {
        const groups = s.pending_groups || [];
        if (groups.length) {
          groups.forEach((g) => {
            const w = compactWeights(g.weights);
            if (w) bits.push((g.label ? escHtml(g.label) + "：" : "目標：") + escHtml(w));
          });
        } else if ((s.symbols || []).length) {
          bits.push("持有 " + escHtml((s.symbols || []).join("、")));
        }
      }
      if (isKnownLevel(s.stop_loss)) bits.push("停損 " + escHtml(s.stop_loss));
      if (isKnownLevel(s.take_profit)) bits.push("停利 " + escHtml(s.take_profit));
      rows.push(
        '<div class="ask-ov-row">' +
          '<div class="ask-ov-main"><strong>' + escHtml(s.strategy_name) + '</strong>' +
          '<span class="ask-pill ' + (s.has_signal ? "ask-pill-yes" : "ask-pill-no") + '">' + (s.has_signal ? "有訊號" : "無新訊號") + "</span></div>" +
          '<div class="ask-ov-sub">' + escHtml(s.signal_label || "") + (s.direction ? "｜" + escHtml(s.direction) : "") + "</div>" +
          (bits.length ? '<div class="ask-ov-sub">' + bits.join("｜") + "</div>" : "") +
          '<div class="ask-ov-time">資料時間 ' + escHtml(s.data_time || "--") + "</div>" +
        "</div>"
      );
    });

    const aiRows = (factPack.ai_shortterm_signals || []).map((s) => {
      const tv = s.trigger_values || {};
      const bits = [];
      if (tv.close != null) bits.push("15m 收盤 " + escHtml(tv.close));
      if (s.has_signal && isKnownLevel(s.stop_loss)) bits.push("停損 " + escHtml(s.stop_loss));
      if (s.has_signal && isKnownLevel(s.take_profit)) bits.push("停利 " + escHtml(s.take_profit));
      return (
        '<div class="ask-ov-row ask-ov-row-sm">' +
          '<div class="ask-ov-main"><strong>' + escHtml(s.symbol) + "</strong>" +
          '<span class="ask-pill ' + (s.has_signal ? "ask-pill-yes" : "ask-pill-no") + '">' + (s.has_signal ? "有訊號・" + escHtml(s.direction) : "無訊號") + "</span></div>" +
          (bits.length ? '<div class="ask-ov-sub">' + bits.join("｜") + "</div>" : "") +
        "</div>"
      );
    });

    const mkt = Object.keys(factPack.market || {}).map((sym) => {
      const m = factPack.market[sym] || {};
      if (m.error) return '<div class="ask-ov-chip"><strong>' + escHtml(sym) + "</strong><span>行情讀取失敗</span></div>";
      const d = m.okx_derivatives || {};
      const chg = m.price_change_percent_24h;
      const chgCls = Number(chg) > 0 ? "ask-up" : Number(chg) < 0 ? "ask-down" : "";
      return (
        '<div class="ask-ov-chip"><strong>' + escHtml(sym.replace(/USDT$/, "")) + "</strong>" +
        "<span>" + escHtml(m.last_price) + '</span>' +
        '<span class="' + chgCls + '">' + escHtml(chg) + "%</span>" +
        (d.funding_rate != null ? '<span class="ask-ov-fund">資金費率 ' + escHtml(d.funding_rate) + "</span>" : "") +
        "</div>"
      );
    });

    const accts = [];
    const po = factPack.positions_overview || {};
    const ai = po.ai_shortterm || {};
    if (ai.equity_usd != null) {
      accts.push(
        '<div class="ask-ov-row ask-ov-row-sm"><div class="ask-ov-main"><strong>AI 短線交易</strong><span>淨值 $' + escHtml(fmtNum(ai.equity_usd)) + "</span></div>" +
        '<div class="ask-ov-sub">總損益 ' + escHtml(fmtNum(ai.net_pnl_usd)) + "（已實現 " + escHtml(fmtNum(ai.realized_pnl_usd)) + " / 未實現 " + escHtml(fmtNum(ai.unrealized_pnl_usd)) + "）｜持倉 " + escHtml(ai.open_positions_count) + " 筆</div></div>"
      );
    }
    (factPack.accounts || []).forEach((a) => {
      accts.push(
        '<div class="ask-ov-row ask-ov-row-sm"><div class="ask-ov-main"><strong>' + escHtml(a.name_zh) + "</strong><span>淨值 $" + escHtml(fmtNum(a.equity_usd)) + "</span></div></div>"
      );
    });

    return (
      '<p class="ask-muted">資料時間（台北）：' + escHtml(factPack.generated_at_taipei) + "。由程式依原始資料與公開行情計算。</p>" +
      '<div class="ask-ov-list">' + rows.join("") + "</div>" +
      (aiRows.length ? '<h3 class="ask-ov-h">AI 短線 15 分鐘放量突破</h3><div class="ask-ov-list ask-ov-grid">' + aiRows.join("") + "</div>" : "") +
      (mkt.length ? '<h3 class="ask-ov-h">當下行情（最新價｜24h 漲跌）</h3><div class="ask-ov-chips">' + mkt.join("") + "</div>" : "") +
      (accts.length ? '<h3 class="ask-ov-h">帳戶</h3><div class="ask-ov-list">' + accts.join("") + "</div>" : "") +
      '<details class="ask-part-fold ask-ov-detail"><summary>展開完整明細（觸發條件、指標、對帳）</summary><div class="ask-part-fold-body">' + renderSignalsHtml(factPack) + "</div></details>"
    );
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
          ${isKnownLevel(s.stop_loss) ? '<dt>停損</dt><dd>' + escHtml(s.stop_loss) + '</dd>' : ""}
          ${isKnownLevel(s.take_profit) ? '<dt>停利</dt><dd>' + escHtml(s.take_profit) + '</dd>' : ""}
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
          ${s.has_signal && isKnownLevel(s.stop_loss) ? '<dt>停損</dt><dd>' + escHtml(s.stop_loss) + '</dd>' : ""}
          ${s.has_signal && isKnownLevel(s.take_profit) ? '<dt>停利</dt><dd>' + escHtml(s.take_profit) + '</dd>' : ""}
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
          <dt>OKX 資金費率</dt><dd>${escHtml(m.okx_derivatives && m.okx_derivatives.funding_rate != null ? m.okx_derivatives.funding_rate + "（下次結算 " + (m.okx_derivatives.funding_time_taipei || "--") + "）" : "無")}</dd>
          <dt>OKX 未平倉量 (OI)</dt><dd>${escHtml(m.okx_derivatives && m.okx_derivatives.open_interest_usd != null ? m.okx_derivatives.open_interest_ccy + " / $" + m.okx_derivatives.open_interest_usd + "（台北 " + (m.okx_derivatives.open_interest_ts_taipei || "--") + "）" : "無")}</dd>
          <dt>來源</dt><dd>${escHtml(m.ticker_source)}${m.okx_derivatives ? " + OKX public/funding-rate & open-interest" : ""}</dd>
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

  function fallbackListHtml(factPack, message) {
    const intro = message || "這次 AI 沒有成功回答（模型忙碌或逾時）。下面是程式依即時資料算出的策略訊號與行情，可先參考；稍後再問一次通常就能得到 AI 回答。";
    return "<p>" + escHtml(intro) + "</p>" + renderCompactOverviewHtml(factPack);
  }

  async function callOneProvider(provider, apiKey, messages, fetchImpl, streamOpts) {
    const fetchFn = fetchImpl || fetch;
    const headers = {
      "Content-Type": "application/json",
      Authorization: "Bearer " + apiKey,
    };
    const isOpenRouter = String(provider.url || "").includes("openrouter.ai");
    if (isOpenRouter) {
      headers["HTTP-Referer"] =
        (global.location && global.location.origin && global.location.origin.startsWith("http"))
          ? global.location.origin + (global.location.pathname || "/")
          : "https://diabetepanda.github.io/pandatesttrading/";
      headers["X-Title"] = "Signal Desk AI Q&A";
    }
    const body = { model: provider.model, messages: messages, temperature: 0.2 };
    if (isOpenRouter || provider.stream) body.stream = true;
    const o = streamOpts || {};
    const text = await askReadModelResponse(null, {
      corsSkip: Boolean(provider.corsLikelyBlocked),
      fallbackNonStream: Boolean(provider.stream),
      timeoutMs: Number(provider.timeoutMs) > 0 ? Number(provider.timeoutMs) : LLM_TIMEOUT_MS,
      firstResponseMs: o.firstResponseMs,
      onDelta: o.onDelta,
      onActivity: o.onActivity,
    }, fetchFn, provider.url, {
      method: "POST",
      headers: headers,
      body: JSON.stringify(body),
    });
    return { ok: true, text: String(text), provider: provider };
  }

  async function callModelsInOrder(messages, options) {
    const opts = options || {};
    const keys = decodedKeys(opts.config || readAskConfig());
    const attempts = [];
    let dailyExhausted = false;
    for (const provider of PROVIDERS) {
      const key = keys[provider.keyField];
      if (!key) {
        attempts.push({ id: provider.id, skipped: true, reason: "金鑰未設定" });
        continue;
      }
      if (dailyExhausted && provider.keyField === "OPENROUTER_API_KEY") continue;
      try {
        const result = await callOneProvider(provider, key, messages, opts.fetchImpl, opts);
        attempts.push({ id: provider.id, ok: true });
        return { ok: true, text: result.text, provider: provider, attempts: attempts };
      } catch (err) {
        attempts.push({
          id: provider.id,
          ok: false,
          reason: String(err && err.message ? err.message : err),
          status: err && err.status ? err.status : null,
          dailyLimit: Boolean(err && err.dailyLimit),
        });
        if (provider.keyField === "OPENROUTER_API_KEY" && err && Number(err.status) === 429 && err.dailyLimit) dailyExhausted = true;
        if (typeof opts.onDelta === "function") {
          try { opts.onDelta(""); } catch (_) {}
        }
      }
    }
    return { ok: false, attempts: attempts };
  }


  function slimFactPackForModel(factPack) {
    const copy = JSON.parse(JSON.stringify(factPack || {}));
    const strip = (rec) => {
      if (!rec || typeof rec !== "object") return;
      if (Array.isArray(rec.patched_closed)) {
        rec.patched_closed_count = rec.patched_closed.length;
        delete rec.patched_closed;
      }
    };
    (copy.accounts || []).forEach((a) => strip(a && a.reconcile));
    (((copy.positions_overview || {}).accounts_summary) || []).forEach((a) => strip(a && a.reconcile));
    Object.keys(copy.market || {}).forEach((sym) => {
      const frames = copy.market[sym] && copy.market[sym].frames;
      if (!frames) return;
      Object.keys(frames).forEach((k) => {
        const tr = frames[k] && frames[k].trend;
        if (!tr) return;
        delete tr.raw_closes_20;
        delete tr.raw_closes_50;
        delete tr.raw_highs_14;
        delete tr.raw_lows_14;
      });
    });
    if (Array.isArray(copy.accounts)) {
      copy.accounts.forEach((a) => {
        if (a && a.official_account) {
          delete a.reconcile;
          delete a.v1_reconcile;
        }
      });
      if (copy.positions_overview && Array.isArray(copy.positions_overview.accounts_summary)) {
        copy.positions_overview.accounts_summary.forEach((a) => {
          const full = copy.accounts.find((x) => x && a && x.account_id === a.account_id);
          if (!full) return;
          ["reconcile", "official_account"].forEach((k) => {
            if (a[k] !== undefined && JSON.stringify(a[k]) === JSON.stringify(full[k])) delete a[k];
            else if (a[k] !== undefined && full.official_account && k === "reconcile") delete a[k];
          });
        });
      }
    }

    const compact = (v) => {
      if (Array.isArray(v)) return v.map(compact);
      if (!v || typeof v !== "object") return v;
      const out = {};
      Object.keys(v).forEach((k) => {
        if (k === "source" || k === "sources" || k === "source_files" || /^source_/.test(k) || /_source$/.test(k) ||
            k === "formulas" || /^formula_/.test(k) || /_formula$/.test(k) ||
            k === "openTime" || k === "closeTime") return;
        out[k] = compact(v[k]);
      });
      return out;
    };
    return compact(copy);
  }

  function buildMessagesForTurn(question, factPack, historyTurns) {
    const msgs = [{ role: "system", content: SYSTEM_PROMPT }];
    const recent = (Array.isArray(historyTurns) ? historyTurns : [])
      .filter((t) => t && t.question && t.aiText && !t.keysMissing && !t.offTopic && !t.fallback)
      .slice(-MAX_HISTORY_TURNS);
    recent.forEach((t) => {
      msgs.push({ role: "user", content: t.question });
      msgs.push({ role: "assistant", content: t.aiText });
    });
    const qc = (factPack && factPack.query_context) || {};
    const header = [
      `問題：${question}`,
      `偵測意圖：${(qc.intents || []).join("、") || "general"}`,
      `相關幣種：${(qc.mentioned_symbols || []).join("、") || "未指定（預設核心幣種）"}`,
      "",
      "最新事實包（所有數字請以此為準）：",
      JSON.stringify(slimFactPackForModel(factPack)),
    ].join("\n");
    msgs.push({ role: "user", content: header });
    return msgs;
  }

  function renderFocusedSignalsHtml(factPack, detected) {
    const cards = [];
    const syms = (detected && detected.symbols && detected.symbols.length) ? detected.symbols : [];
    const intents = (detected && detected.intents) || ["general"];

    if (syms.length) {
      syms.forEach((sym) => {
        const m = (factPack.market || {})[sym];
        const sig = (factPack.ai_shortterm_signals || []).find((s) => s.symbol === sym);
        if (!m || m.error) {
          cards.push(`<div class="ask-focus-card"><strong>${escHtml(sym)}</strong><br>公開行情讀取失敗：${escHtml((m && m.error) || "查無此交易對")}</div>`);
          return;
        }
        const f15 = (m.frames && m.frames["15m"] && m.frames["15m"].trend) || {};
        const f1h = (m.frames && m.frames["1h"] && m.frames["1h"].trend) || {};
        const f4h = (m.frames && m.frames["4h"] && m.frames["4h"].trend) || {};
        const f1d = (m.frames && m.frames["1d"] && m.frames["1d"].trend) || {};
        const sigText = sig
          ? `15m 突破訊號：${sig.has_signal ? "有（" + sig.direction + "）" : "無"}｜${sig.conclusion}`
          : "15m 突破訊號：資料不足";
        const d = m.okx_derivatives || null;
        const derivHtml = d
          ? `<br>OKX 資金費率 <strong>${escHtml(d.funding_rate ?? "無")}</strong>（下次結算 ${escHtml(d.funding_time_taipei || d.next_funding_time_taipei || "--")}）<br>OKX 未平倉量（OI）：<strong>${escHtml(d.open_interest_ccy ?? "無")}</strong>（約 <strong>${escHtml(d.open_interest_usd ?? "無")}</strong>）<br><span class="ask-muted">衍生品來源：OKX public/funding-rate &amp; open-interest（台北 ${escHtml(d.open_interest_ts_taipei || d.funding_ts_taipei || "--")}）</span>`
          : "";
        cards.push(`<div class="ask-focus-card">
          <strong>${escHtml(sym)} 即時行情</strong>（${escHtml(m.ticker_close_time_taipei || "--")}）<br>
          最新價 <strong>${escHtml(m.last_price)}</strong>｜24h 漲跌 <strong>${escHtml(m.price_change_percent_24h)}%</strong><br>
          趨勢：15m ${escHtml(f15.close_vs_sma20 || "--")} · 1h ${escHtml(f1h.close_vs_sma20 || "--")} · 4h ${escHtml(f4h.close_vs_sma20 || "--")} · 日線 ${escHtml(f1d.close_vs_sma20 || "--")}<br>
          ${escHtml(sigText)}${derivHtml}
        </div>`);
      });
    }

    if (intents.includes("positions") || (!syms.length && intents.includes("general"))) {
      const po = factPack.positions_overview || {};
      const ai = po.ai_shortterm || {};
      cards.push(`<div class="ask-focus-card">
        <strong>AI 短線帳戶</strong>（${escHtml(ai.updated_at_taipei || "--")}）<br>
        淨值 <strong>$${escHtml(ai.equity_usd)}</strong>｜總損益 ${escHtml(ai.net_pnl_usd)}（已實現 ${escHtml(ai.realized_pnl_usd)} / 未實現 ${escHtml(ai.unrealized_pnl_usd)}）<br>
        目前持倉：${escHtml(ai.open_positions_count)} 筆${(ai.open_positions || []).length ? "（" + (ai.open_positions || []).map((p) => `${p.symbol} ${p.direction} 進場 ${p.entry_price}`).join("、") + "）" : ""}
      </div>`);
      (po.accounts_summary || []).slice(0, 3).forEach((a) => {
        cards.push(`<div class="ask-focus-card">
          <strong>${escHtml(a.name_zh)}</strong>（${escHtml(a.data_time || "--")}）<br>
          顯示淨值 <strong>$${escHtml(a.equity_usd)}</strong>${a.positions_count != null ? "｜持倉 " + escHtml(a.positions_count) + " 筆" : ""}
        </div>`);
      });
    }

    if (intents.includes("backtest")) {
      const items = (factPack.research && (factPack.research.strategies || factPack.research.items || factPack.research.conclusions)) || [];
      if (Array.isArray(items) && items.length) {
        cards.push(`<div class="ask-focus-card">
          <strong>已載入回測研究結論</strong><br>
          共 ${items.length} 筆已核對策略研究紀錄（來源：assets/ask_research_summary.json），AI 將直接依原檔數字回答。
        </div>`);
      }
    }

    if (!cards.length) {
      const active = (factPack.strategy_signals || []).filter((s) => s.has_signal);
      cards.push(`<div class="ask-focus-card">
        <strong>策略訊號摘要</strong>（台北 ${escHtml(factPack.generated_at_taipei)}）<br>
        目前有新訊號或待執行權重：${active.length ? active.map((s) => escHtml(s.strategy_name)).join("、") : "目前無新訊號"}
      </div>`);
    }

    return `<div class="ask-focus-grid">${cards.join("")}</div>`;
  }

  function renderConversationThread() {
    const answerRoot = document.getElementById("ask-answer");
    if (!answerRoot) return;
    if (!conversationTurns.length) {
      answerRoot.innerHTML = `<div class="ask-empty-state">
        <strong>開始提問，像一般聊天一樣</strong>
        <p>你可以直接問「現在能不能開 BTC 多單？」「DOGE 怎麼看？」「我目前持倉賺多少？」「哪個策略回測最好？」，接著還可以直接追問「那止損放哪？」。</p>
      </div>`;
      return;
    }

    answerRoot.innerHTML = conversationTurns
      .map((turn, idx) => {
        const isLatest = idx === conversationTurns.length - 1;
        const badgeClass = turn.keysMissing || turn.fallback || turn.offTopic ? "ask-ai-badge ask-ai-badge-muted" : "ask-ai-badge";
        return `<div class="ask-turn" data-turn-id="${escHtml(turn.id)}">
          <div class="ask-msg-user">
            <div>${escHtml(turn.question)}</div>
            <div class="ask-msg-meta">台北 ${escHtml(turn.timestampTaipei)}</div>
          </div>
          <div class="ask-msg-ai">
            <div class="ask-ai-head">
              <strong>Signal Desk 助手</strong>
              <span class="${badgeClass}">${escHtml(turn.modelLabel)}</span>
            </div>
            <section class="ask-part" id="${isLatest ? "ask-answer-ai" : "ask-answer-ai-" + idx}">
              <div class="ask-ai-body">${turn.aiHtml}</div>
            </section>
            <details class="ask-part-fold" id="${isLatest ? "ask-answer-signals" : "ask-answer-signals-" + idx}">
              <summary>本輪程式計算的策略訊號與即時數據（不經 AI）</summary>
              <div class="ask-part-fold-body">
                ${turn.focusedHtml}
                <details class="ask-part-fold">
                  <summary>展開完整程式訊號與行情明細</summary>
                  <div class="ask-part-fold-body">${turn.signalsHtml}</div>
                </details>
              </div>
            </details>
            <details class="ask-turn-details">
              <summary>查看本輪事實包與資料來源（${(turn.factPack.sources || []).length} 項）</summary>
              <pre>${escHtml(JSON.stringify(turn.factPack, null, 2))}</pre>
            </details>
            <p class="ask-disclaimer">${escHtml(turn.disclaimer)}</p>
          </div>
        </div>`;
      })
      .join("");
  }

  function showPendingTurn(question) {
    const answerRoot = document.getElementById("ask-answer");
    if (!answerRoot) return;
    removePendingTurn();
    if (!conversationTurns.length) answerRoot.innerHTML = "";
    const wrap = document.createElement("div");
    wrap.className = "ask-turn ask-turn-pending";
    wrap.id = "ask-pending-turn";
    wrap.innerHTML = '<div class="ask-msg-user"><div>' + escHtml(question) + '</div></div>' +
      '<div class="ask-msg-ai"><div class="ask-ai-head"><strong>Signal Desk 助手</strong></div>' +
      '<p class="ask-typing"><span></span><span></span><span></span> 正在抓取即時數據並整理回答…</p></div>';
    answerRoot.appendChild(wrap);
    if (typeof wrap.scrollIntoView === "function") wrap.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function removePendingTurn() {
    const el = document.getElementById("ask-pending-turn");
    if (el && el.parentNode) el.parentNode.removeChild(el);
  }

  function clearConversation() {
    askConversationEpoch += 1;
    conversationTurns = [];
    lastMentionedSymbols = [];
    renderConversationThread();
    setStatus("已開始新對話。");
    const fold = document.getElementById("ask-overview-fold");
    if (fold) fold.open = false;
  }

  function getConversationHistory() {
    return conversationTurns.slice();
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
      el.textContent = "金鑰未設定：提問仍會即時抓取最新行情、持倉與程式計算策略訊號，但 AI 綜合判斷尚未啟用。";
    } else {
      el.classList.add("hidden");
      el.textContent = "";
    }
  }

  function bindAskUi() {
    if (pageReady) return;
    const form = document.getElementById("ask-form");
    const input = document.getElementById("ask-input");
    const countEl = document.getElementById("ask-count");
    if (!form || !input) return;
    pageReady = true;

    const updateCount = () => {
      if (countEl) countEl.textContent = `${input.value.length} / ${MAX_QUESTION_CHARS}`;
    };
    input.addEventListener("input", updateCount);
    input.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
        ev.preventDefault();
        submitQuestion();
      }
    });
    updateCount();

    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      submitQuestion();
    });

    document.querySelectorAll("[data-ask-example]").forEach((btn) => {
      btn.addEventListener("click", () => {
        input.value = btn.getAttribute("data-ask-example") || "";
        updateCount();
        submitQuestion();
      });
    });

    const newChatBtn = document.getElementById("ask-new-chat");
    if (newChatBtn) newChatBtn.addEventListener("click", clearConversation);

    const refreshBtn = document.getElementById("ask-refresh-btn");
    if (refreshBtn) refreshBtn.addEventListener("click", refreshAskPage);

    renderConversationThread();
  }

  async function refreshAskPage() {
    bindAskUi();
    renderKeyBanner();
    const live = document.getElementById("ask-live-signals");
    setStatus("正在讀取即時資料與行情...");
    try {
      lastFactPack = await buildFactPack();
      lastSignalsHtml = renderSignalsHtml(lastFactPack);
      if (live) live.innerHTML = renderCompactOverviewHtml(lastFactPack);
      const packEl = document.getElementById("ask-fact-pack");
      if (packEl) packEl.textContent = JSON.stringify(lastFactPack, null, 2);
      const srcEl = document.getElementById("ask-source-list");
      if (srcEl) {
        srcEl.innerHTML = (lastFactPack.sources || [])
          .map((s) => `<li>${escHtml(s.name)}（${escHtml(s.time || "--")}）</li>`)
          .join("");
      }
      setStatus(`即時數據已更新（台北 ${lastFactPack.generated_at_taipei}）`);
    } catch (err) {
      if (live) live.innerHTML = `<p class="ask-muted">讀取失敗：${escHtml(err && err.message ? err.message : err)}</p>`;
      setStatus("即時資料讀取失敗，請稍後重試。");
    }
  }

  async function submitQuestion() {
    if (asking) return;
    const input = document.getElementById("ask-input");
    const submitBtn = document.getElementById("ask-submit");
    const countEl = document.getElementById("ask-count");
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

    const detected = detectIntentAndSymbols(question, lastMentionedSymbols);
    const epoch = askConversationEpoch;
    asking = true;
    if (submitBtn) submitBtn.disabled = true;
    const symHint = detected.symbols.length ? `（含 ${detected.symbols.join("、")}）` : "";
    setStatus(`正在即時抓取最新行情、持倉與策略訊號${symHint}...`);
    showPendingTurn(question);

    try {
      lastFactPack = await buildFactPack({
        question: question,
        detected: detected,
        prevSymbols: lastMentionedSymbols,
      });
      if (detected.symbols.length) {
        lastMentionedSymbols = detected.symbols.slice();
      }
      lastSignalsHtml = renderSignalsHtml(lastFactPack);
      const live = document.getElementById("ask-live-signals");
      if (live) live.innerHTML = renderCompactOverviewHtml(lastFactPack);
      const fold = document.getElementById("ask-overview-fold");
      if (fold) fold.open = false;
      recordRateLimit();

      if (epoch !== askConversationEpoch) return;
      const focusedHtml = renderFocusedSignalsHtml(lastFactPack, detected);
      const turn = {
        id: `turn-${Date.now()}-${conversationTurns.length + 1}`,
        question: question,
        intents: detected.intents,
        mentionedSymbols: detected.symbols,
        timestampTaipei: lastFactPack.generated_at_taipei,
        factPack: lastFactPack,
        focusedHtml: focusedHtml,
        signalsHtml: lastSignalsHtml,
        disclaimer: DISCLAIMER,
        modelLabel: "處理中",
        aiText: "",
        aiHtml: "",
        keysMissing: false,
        offTopic: false,
        fallback: false,
      };

      if (isOffTopic(question)) {
        turn.offTopic = true;
        turn.modelLabel = "未呼叫模型";
        turn.aiText = "這個問題與交易判斷無關，因此禮貌拒答。下方可展開本輪程式計算的策略訊號與行情。";
        turn.aiHtml = `<p>${escHtml(turn.aiText)}</p>`;
      } else if (keysAreEmpty()) {
        turn.keysMissing = true;
        turn.modelLabel = "金鑰未設定";
        turn.aiText = "金鑰未設定，AI 判斷尚未啟用。下方可展開查看即時抓取的最新行情與程式計算訊號；待金鑰填入後即可啟用 AI 綜合判斷。";
        turn.aiHtml = `<p>${escHtml(turn.aiText)}</p>`;
      } else {
        setStatus("正在依序呼叫模型生成綜合判斷...");
        const messages = buildMessagesForTurn(question, lastFactPack, conversationTurns);
        const result = await callModelsInOrder(messages, { onDelta: askUpdatePending, onActivity: askPendingActivity });
        if (result.ok) {
          turn.modelLabel = `${result.provider.name} / ${result.provider.model}`;
          turn.aiText = askTranslateFields(result.text, lastFactPack);
          turn.aiHtml = renderCheckedAnswerHtml(turn.aiText, lastFactPack);
        } else {
          turn.fallback = true;
          const limitMessage = askRateLimitMessage(result.attempts);
          turn.modelLabel = limitMessage ? "AI 暫時受限流（已改列程式資料）" : "模型皆失敗（已降級條列）";
          turn.aiText = limitMessage || "全部模型都沒有成功回答，請參考下方程式計算的策略訊號與即時數據。";
          turn.aiHtml = fallbackListHtml(lastFactPack, limitMessage);
        }
      }

      if (epoch !== askConversationEpoch) return;
      conversationTurns.push(turn);
      renderConversationThread();

      if (input) {
        input.value = "";
        if (countEl) countEl.textContent = `0 / ${MAX_QUESTION_CHARS}`;
      }
      const packEl = document.getElementById("ask-fact-pack");
      if (packEl) packEl.textContent = JSON.stringify(lastFactPack, null, 2);
      const srcEl = document.getElementById("ask-source-list");
      if (srcEl) {
        srcEl.innerHTML = (lastFactPack.sources || [])
          .map((s) => `<li>${escHtml(s.name)}（${escHtml(s.time || "--")}）</li>`)
          .join("");
      }
      const lastTurnEl = document.querySelector(`[data-turn-id="${turn.id}"]`);
      if (lastTurnEl && typeof lastTurnEl.scrollIntoView === "function") {
        lastTurnEl.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      setStatus(`回答完成（台北 ${turn.timestampTaipei}）`);
    } catch (err) {
      if (epoch !== askConversationEpoch) return;
      removePendingTurn();
      if (!conversationTurns.length) renderConversationThread();
      setStatus(`提問失敗：${err && err.message ? err.message : err}`);
    } finally {
      asking = false;
      if (submitBtn) submitBtn.disabled = false;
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
    detectIntentAndSymbols: detectIntentAndSymbols,
    buildMessagesForTurn: buildMessagesForTurn,
    clearConversation: clearConversation,
    getConversationHistory: getConversationHistory,
    callModelsInOrder: callModelsInOrder,
    askTranslateFields: askTranslateFields,
    askRateLimitMessage: askRateLimitMessage,
    renderSignalsHtml: renderSignalsHtml,
    onShow: onShow,
    refreshAskPage: refreshAskPage,
    submitQuestion: submitQuestion,
  };

  if (typeof document !== "undefined") {
    document.addEventListener("DOMContentLoaded", () => {
      bindAskUi();
      renderKeyBanner();
      const topRefresh = document.getElementById("refresh-btn");
      if (topRefresh) {
        topRefresh.addEventListener("click", () => {
          if (isAskRoute()) refreshAskPage();
        });
      }
      if (isAskRoute()) refreshAskPage();
    });
  }

  if (typeof global.addEventListener === "function") {
    global.addEventListener("hashchange", () => {
      if (isAskRoute()) refreshAskPage();
    });
  }
})(typeof window !== "undefined" ? window : globalThis);