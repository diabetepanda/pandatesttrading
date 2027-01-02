(function () {
  "use strict";

  const CFG = window.SIGNAL_DESK_CONFIG || {};
  const DATA_BASE = CFG.DATA_BASE || "https://raw.githubusercontent.com/diabetepanda/pandatesttrading/data";
  const REQUEST_TIMEOUT_MS = Math.max(CFG.REQUEST_TIMEOUT_MS || 0, 10000);
  const REFRESH_MS = CFG.DATA_REFRESH_MS || 60000;

  let cachedDash = null;
  let cachedState = null;
  let cachedV1Composition = null;
  let cachedPk = null;
  let cachedV1Report = null;
  let cachedV1Trades = null;
  let cachedRegistry = null;
  let cachedWallStrategies = [];
  let v1ArchiveLoaded = false;
  let v2EquityChart = null;
  let v2PkChart = null;
  let equityChartMode = "total"; // "total" | "engines"
  let pkChartMode = "value";     // "value" | "return"
  let closedEngFilter = "all";   // "all" | "engine1" | "engine2"
  let v1ClosedMode = "settled";  // "settled" | "all"
  let momentumBoardExpanded = false;

  // #/wall 各策略持倉與 K 線狀態
  let wallBookTab = "open";      // "open" | "history" (加密 V2 雙引擎)
  const wallStratTabs = {};      // { [strategyId]: "open" | "history" }
  let wallPosFilter = "all";     // "all" | "long" | "short" | "spot" | "carry"
  let wallPosSort = "upnl";      // "upnl" | "roi" | "value"
  let wallSelectedPosKey = null;
  let wallSelectedStratId = null;
  let wallKlineChart = null;
  let wallKlineReqToken = 0;
  const wallKlineCache = {};
  let wallHistory1dPromise = null;

  const DEFENSIVE_SYMBOLS = new Set(["BIL", "SHY", "TLT", "IEF", "VGIT", "VCSH", "TIP", "BTAL", "UUP", "GLD"]);
  const CRYPTO_SPOT_BASES = new Set(["BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "AVAX", "LINK", "DOT"]);
  const US_STATE_FILES = {
    "us-allweather-dual": "strategies/us_allweather_state.json",
    "us-allweather-v2": "strategies/us_allweather_v2_state.json",
    "cross-market-momentum": "strategies/cross_market_momentum_state.json",
    "defense-first-levered-backup": "strategies/defense_first_state.json",
    "us-macro-dynamic": "strategies/macro_alloc_state.json",
    "us-inflation-gate-lowcorr": "strategies/inflation_gate_lowcorr_state.json",
  };
  const WALL_AVATAR_META = {
    "crypto-v2-dual": { avatar: "加密", avCls: "av-crypto" },
    "us-allweather-dual": { avatar: "全天", avCls: "av-us" },
    "us-allweather-v2": { avatar: "進階", avCls: "av-us" },
    "cross-market-momentum": { avatar: "跨市", avCls: "av-cross" },
    "defense-first-levered-backup": { avatar: "防禦", avCls: "av-us" },
    "us-macro-dynamic": { avatar: "宏觀", avCls: "av-us" },
    "us-inflation-gate-lowcorr": { avatar: "抗通", avCls: "av-us" },
  };
  const WALL_EXIT_RULES = {
    "us-allweather-dual": {
      engine_a: "每日 1/5 平滑調倉，動能轉弱或跌破 60 日均線後逐步減碼",
      engine_b: "收盤站回 5 日均線於次日開盤出場（空手停泊超短債則於出現新抄底訊號時切換）",
    },
    "us-allweather-v2": {
      engine_trend: "每日 1/5 平滑調倉，未入選前 2 名或跌破 60 日均線後逐步減碼",
      engine_crash: "收盤站回 5 日均線於次日開盤出場（空手停泊標的於新訊號出現時切換）",
    },
    "cross-market-momentum": {
      engine_main: "10 批平滑輪動，跌出動能前 4 名或風險開關關閉後逐步減碼",
    },
    "defense-first-levered-backup": {
      engine_main: "21 批平滑調倉，防禦排序下滑或備援條件消失後逐步減碼",
    },
    "us-macro-dynamic": {
      engine_main: "21 批平滑調倉，跌出前 2 名或跌破 126 日均線後改停泊超短債",
    },
    "us-inflation-gate-lowcorr": {
      engine_main: "21 批平滑調倉，抗通膨閘門關閉或跌出低相關三檔後逐步減碼",
    },
  };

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

  function fmtUsd(val, digits = 2) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    const sign = n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  function fmtSignedUsd(val, digits = 2) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  function fmtTwd(val, digits = 0) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    const sign = n < 0 ? "-" : "";
    return `${sign}NT$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  function fmtSignedTwd(val, digits = 0) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return `${sign}NT$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  function fmtPct(val, signed = true) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    const sign = signed && n > 0 ? "+" : "";
    return `${sign}${n.toFixed(2)}%`;
  }

  // 原始檔數值格式化（不四捨五入成另一個數，不自行換算）
  function fmtRawNum(val) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    if (Object.is(n, -0) || n === 0) return "0";
    let s = String(n);
    if (/e/i.test(s)) s = n.toFixed(16).replace(/0+$/, "").replace(/\.$/, "");
    const neg = s.startsWith("-");
    if (neg) s = s.slice(1);
    const parts = s.split(".");
    const grouped = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return (neg ? "-" : "") + grouped + (parts[1] ? `.${parts[1]}` : "");
  }

  function fmtExactUsd(val, signed = false) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    if (Object.is(n, -0) || n === 0) return "$0.00";
    const sign = n < 0 ? "-" : (signed && n > 0 ? "+" : "");
    let s = String(Math.abs(n));
    if (/e/i.test(s)) s = Math.abs(n).toFixed(16).replace(/0+$/, "").replace(/\.$/, "");
    const parts = s.split(".");
    const grouped = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const frac = parts[1] == null ? "00" : (parts[1].length < 2 ? parts[1].padEnd(2, "0") : parts[1]);
    return `${sign}$${grouped}.${frac}`;
  }

  function fmtExactPrice(val) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    if (n === 0) return "0";
    return fmtRawNum(n);
  }

  function fmtExactPct(val, signed = true) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    if (Object.is(n, -0) || n === 0) return "0%";
    const sign = signed && n > 0 ? "+" : "";
    return `${sign}${fmtRawNum(n)}%`;
  }

  function fmtPrice(val) {
    const n = finiteOrNull(val);
    if (n == null || n === 0) return "--";
    const abs = Math.abs(n);
    if (abs >= 1000) return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (abs >= 1) return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    const leadingZeros = Math.max(0, -Math.floor(Math.log10(abs)) - 1);
    const decimals = Math.min(10, Math.max(5, leadingZeros + 4));
    return n.toFixed(decimals).replace(/0+$/, "").replace(/\.$/, "");
  }

  function pricePrecisionForChart(px) {
    const abs = Math.abs(Number(px) || 1);
    if (abs >= 1000) return 2;
    if (abs >= 1) return 2;
    if (abs >= 0.01) return 4;
    if (abs >= 0.0001) return 6;
    return 8;
  }

  function fmtTaipei(iso) {
    if (!iso) return "--";
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return String(iso);
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Taipei",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(dt);
    const m = {};
    for (const p of parts) m[p.type] = p.value;
    const hh = m.hour === "24" ? "00" : (m.hour || "00");
    return `${m.year}/${m.month}/${m.day} ${hh}:${m.minute}`;
  }

  function fmtShortTaipei(str) {
    if (!str) return "--";
    const full = String(str).includes("T") ? fmtTaipei(str) : String(str);
    const m = full.match(/^\d{4}\/(\d{2}\/\d{2})(?:\s+(\d{2}:\d{2}))?/);
    if (!m) return full;
    return m[2] ? `${m[1]} ${m[2]}` : m[1];
  }

  function pnlClass(val) {
    const n = finiteOrNull(val);
    if (n == null || Math.abs(n) < 1e-9) return "muted";
    return n > 0 ? "chg-up" : "chg-down";
  }

  function ctPnlCls(val) {
    const n = finiteOrNull(val);
    if (n == null || Math.abs(n) < 1e-9) return "ct-muted";
    return n > 0 ? "ct-pos" : "ct-neg";
  }

  function taipeiDateStr(isoUtc) {
    if (!isoUtc) return "";
    const dt = new Date(isoUtc);
    if (Number.isNaN(dt.getTime())) return "";
    const tp = new Date(dt.getTime() + 8 * 3600 * 1000);
    return tp.toISOString().slice(0, 10);
  }

  function taipeiHm(isoUtc) {
    if (!isoUtc) return "--";
    const dt = new Date(isoUtc);
    if (Number.isNaN(dt.getTime())) return "--";
    const tp = new Date(dt.getTime() + 8 * 3600 * 1000);
    return `${String(tp.getUTCHours()).padStart(2, "0")}:${String(tp.getUTCMinutes()).padStart(2, "0")}`;
  }

  function rebuildTodayActionsFromState(state, todayTp) {
    if (!state || !todayTp) return [];
    const actions = [];
    const e1Trades = ((state.engine1 || {}).trades || []).filter((t) => taipeiDateStr(t.ts_utc) === todayTp);
    const e2Trades = ((state.engine2 || {}).trades || []).filter((t) => taipeiDateStr(t.ts_utc) === todayTp);
    e1Trades.forEach((t) => {
      const px = t.exec_px != null ? t.exec_px : t.fill_px;
      const turn = Number(t.turnover_usd || 0);
      actions.push({
        ts_utc: t.ts_utc,
        time_taipei: taipeiHm(t.ts_utc),
        engine: "engine1",
        engine_zh: "引擎一（強弱配對）",
        symbol: String(t.symbol || ""),
        action: String(t.action || ""),
        action_zh: actionZh(t.action),
        price: px,
        turnover_usd: turn,
        detail_zh: `成交價 ${px != null ? fmtPrice(px) : "--"}，成交額 $${turn.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      });
    });
    e2Trades.forEach((t) => {
      const px = t.exec_px != null ? t.exec_px : t.spot_px;
      const turn = Number(t.turnover_usd || 0);
      actions.push({
        ts_utc: t.ts_utc,
        time_taipei: taipeiHm(t.ts_utc),
        engine: "engine2",
        engine_zh: "引擎二（現貨＋套利）",
        symbol: String(t.spot_symbol || t.symbol || ""),
        action: String(t.action || ""),
        action_zh: actionZh(t.action),
        price: px,
        turnover_usd: turn,
        detail_zh: `成交價 ${px != null ? fmtPrice(px) : "--"}，成交額 $${turn.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`,
      });
    });
    actions.sort((a, b) => String(b.ts_utc || "").localeCompare(String(a.ts_utc || "")));
    return actions;
  }

  function actionZh(action) {
    const map = {
      OPEN_LONG: "建立多單",
      OPEN_SHORT: "建立空單",
      CLOSE: "跌出榜平滑清倉",
      SMOOTH_ADD_LONG: "每日 1/7 平滑加碼（多）",
      SMOOTH_ADD_SHORT: "每日 1/7 平滑加碼（空）",
      SMOOTH_TRIM: "每日 1/7 平滑減碼",
      SMOOTH_FLIP: "多空反手平倉",
      REBALANCE: "平滑調倉",
      STOP_LOSS_S35: "空單 -35% 硬停損",
      SPOT_MA50_ENTRY: "站上 50 日均線買進",
      SPOT_MA50_EXIT: "跌破 50 日均線賣出",
      SPOT_WEIGHT_ADJ: "現貨權重微調",
      CARRY_ENTRY: "開啟期現套利",
      CARRY_REBAL_DRIFT: "套利雙腿再平衡",
      CARRY_IDLE_SCALE_DOWN: "騰出現金給現貨（縮減套利）",
      CARRY_REBAL_DRIFT_SCALE_DOWN: "再平衡並縮減套利",
      "CARRY_REBAL_DRIFT+SCALE_DOWN": "再平衡並縮減套利",
      CARRY_CLOSE_CB_1H_SETTLE: "熔斷平倉（1 小時結算）",
      CARRY_CLOSE_CB_EXTREME_RATE: "熔斷平倉（極端費率）",
      CARRY_CLOSE_CB_NEG_FUND: "熔斷平倉（費率轉負）",
      CARRY_CLOSE_DEMON_EXIT: "極端幣風控出場",
      CARRY_CLOSE_NEG_FUNDING: "費率轉負平倉",
      CARRY_CLOSE_LOW_AVG_FUNDING: "費率轉弱平倉",
      CARRY_CLOSE_IDLE_CASH_CLOSE: "騰出現金給現貨（全平套利）",
      strategy_retired: "V1 改版市價結清",
      stop_loss: "觸發停損",
      trailing_exit: "移動停利出場",
      time_exit: "持有期滿出場",
      ma_exit: "跌破均線出場",
      rebalance_exit: "換倉出場",
      instrument_disabled: "標的停用平倉",
    };
    return map[action] || String(action || "--");
  }

  function fmtHoldDays(days) {
    const n = finiteOrNull(days);
    if (n == null || n < 0) return "--";
    if (n < 0.05) return "< 0.1 天";
    return `${n.toFixed(1)} 天`;
  }

  function calcHoldingDays(entryIso, exitIso) {
    if (!entryIso || !exitIso) return null;
    const t0 = new Date(entryIso).getTime();
    const t1 = new Date(exitIso).getTime();
    if (!Number.isFinite(t0) || !Number.isFinite(t1) || t1 < t0) return null;
    return (t1 - t0) / 86400000;
  }

  function filterEquityGlitches(pts) {
    if (!Array.isArray(pts) || pts.length < 3) return Array.isArray(pts) ? pts.slice() : [];
    const out = [pts[0]];
    for (let i = 1; i < pts.length - 1; i++) {
      const prevV = Number(out[out.length - 1].total_equity_usd);
      const curV = Number(pts[i].total_equity_usd);
      const nextV = Number(pts[i + 1].total_equity_usd);
      if (
        Math.abs(curV - prevV) > 1000 &&
        Math.abs(curV - nextV) > 1000 &&
        Math.abs(nextV - prevV) < 600
      ) {
        continue;
      }
      out.push(pts[i]);
    }
    out.push(pts[pts.length - 1]);
    return out;
  }

  function prepareCleanCurvePoints(rawPts) {
    const filtered = filterEquityGlitches(rawPts || []);
    const bySec = new Map();
    for (const pt of filtered) {
      const sec = Math.floor(new Date(pt.ts_utc).getTime() / 1000);
      if (!Number.isFinite(sec) || sec <= 0) continue;
      const val = Number(pt.total_equity_usd);
      if (!Number.isFinite(val) || val <= 0) continue;
      const key = bySec.has(sec) ? sec + 1 : sec;
      bySec.set(key, { ...pt, time: key });
    }
    return Array.from(bySec.values()).sort((a, b) => a.time - b.time);
  }

  function calcCurveMaxDrawdownPct(cleanPts) {
    let peak = null;
    let mdd = 0;
    for (const pt of cleanPts || []) {
      const eq = Number(pt.total_equity_usd);
      if (!Number.isFinite(eq) || eq <= 0) continue;
      peak = peak == null ? eq : Math.max(peak, eq);
      mdd = Math.max(mdd, ((peak - eq) / peak) * 100);
    }
    return mdd;
  }

  async function fetchSoft(url, timeoutMs = 8000) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } finally {
      clearTimeout(t);
    }
  }

  async function fetchJsonWithFallback(filename) {
    const bust = `t=${Date.now()}`;
    const urls = [`${DATA_BASE}/${filename}?${bust}`, `data/${filename}?${bust}`];
    for (const url of urls) {
      try {
        const resp = await fetchSoft(url, REQUEST_TIMEOUT_MS);
        return await resp.json();
      } catch (_) {}
    }
    return null;
  }

  async function loadWallRegistry() {
    if (cachedRegistry) return cachedRegistry;
    try {
      const resp = await fetchSoft(`./assets/strategies_registry.json?t=${Date.now()}`, REQUEST_TIMEOUT_MS);
      cachedRegistry = await resp.json();
    } catch (_) {
      cachedRegistry = { strategies: [] };
    }
    return cachedRegistry;
  }

  async function loadUsDividendEvents() {
    try {
      const resp = await fetchSoft(`./assets/us_dividend_events.json?t=${Date.now()}`, REQUEST_TIMEOUT_MS);
      const pack = await resp.json();
      return (pack && pack.events) || [];
    } catch (_) {
      return [];
    }
  }

  /* ==================== 頂部狀態列更新 ==================== */
  function updateTopbarWithV2(dash) {
    if (!dash || !dash.summary) return;
    const s = dash.summary;
    const totalEl = document.getElementById("total-equity");
    const shortEl = document.getElementById("short-equity");
    const longEl = document.getElementById("long-equity");
    const lastUpEl = document.getElementById("last-updated");
    const nextEstEl = document.getElementById("next-scan-est");

    if (totalEl) totalEl.textContent = fmtUsd(s.total_equity_usd);
    if (shortEl) {
      shortEl.textContent = fmtUsd(s.engine1_equity_usd);
      const lbl = shortEl.parentElement?.querySelector(".metric-label");
      if (lbl) lbl.textContent = "引擎一｜加密強弱配對合約（每日 1/7 平滑）";
    }
    if (longEl) {
      longEl.textContent = fmtUsd(s.engine2_equity_usd);
      const lbl = longEl.parentElement?.querySelector(".metric-label");
      if (lbl) lbl.textContent = "引擎二｜加密現貨 50 日均線＋閒錢套利";
    }
    if (lastUpEl && dash.updated_at_taipei) lastUpEl.textContent = dash.updated_at_taipei;
    if (nextEstEl) { nextEstEl.textContent = ""; nextEstEl.classList.add("hidden"); }

    const schedLight = document.getElementById("sched-light");
    const delayBanner = document.getElementById("delay-banner");
    for (const hid of ["risk-light", "data-light", "live-light"]) {
      document.getElementById(hid)?.classList.add("hidden");
    }

    const ageMin = dash.updated_at_utc ? (Date.now() - new Date(dash.updated_at_utc).getTime()) / 60000 : 0;
    if (schedLight) {
      if (ageMin <= 300) {
        schedLight.className = "light light-ok";
        schedLight.textContent = "系統正常";
      } else {
        schedLight.className = "light light-warn";
        schedLight.textContent = `資料更新延遲 (${Math.round(ageMin / 60)}h)`;
      }
    }
    if (delayBanner) {
      if (ageMin <= 300) delayBanner.classList.add("hidden");
      else {
        delayBanner.textContent = `⚠️ V2 資料更新延遲：距離最後更新已超過 ${Math.round(ageMin / 60)} 小時`;
        delayBanner.classList.remove("hidden");
      }
    }
  }

  /* ==================== 舊「現在還可以開的單」保持隱藏，不用舊 V1 訊號充數 ==================== */
  function syncLegacyOpenNowVisibility() {
    const card = document.getElementById("simple-open-now-card");
    if (card) card.classList.add("hidden");
  }

  function observeLegacyOpenNow() {
    const grid = document.getElementById("simple-open-now-grid");
    if (!grid || typeof MutationObserver === "undefined") return;
    const obs = new MutationObserver(() => syncLegacyOpenNowVisibility());
    obs.observe(grid, { childList: true, subtree: true });
    syncLegacyOpenNowVisibility();
  }

  /* ==================== ① 今天可以開什麼單（全部正在追蹤的策略） ==================== */
  function buildSymbolNameMap(ledger) {
    const map = {};
    if (!ledger) return map;
    (ledger.positions || []).forEach((p) => {
      if (p && p.symbol && p.name_zh) map[String(p.symbol).toUpperCase()] = p.name_zh;
    });
    (ledger.engines || []).forEach((e) => {
      const cands = e?.signal?.candidates || [];
      cands.forEach((c) => {
        if (c && c.symbol && c.name_zh) map[String(c.symbol).toUpperCase()] = c.name_zh;
      });
    });
    return map;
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
      const reasonKey = `${prefix}_reason_zh`;
      groups.push({
        label: labelMap[prefix] || engMap[prefix] || engMap[`engine_${prefix}`] || prefix,
        weights: wObj,
        reason: pending[reasonKey] || pending.reason_zh || "",
      });
    });

    return groups;
  }

  function collectCryptoNewOpenActions(dash) {
    const ts = dash?.today_summary;
    const actions = Array.isArray(ts?.actions) ? ts.actions : [];
    const opens = [];
    actions.forEach((a) => {
      const act = String(a.action || "").toUpperCase();
      if (act === "OPEN_LONG") {
        opens.push({ ...a, tagLabel: "新開做多", tagCls: "ct-side-long" });
      } else if (act === "OPEN_SHORT") {
        opens.push({ ...a, tagLabel: "新開做空", tagCls: "ct-side-short" });
      } else if (act === "SPOT_MA50_ENTRY") {
        opens.push({ ...a, tagLabel: "現貨進場", tagCls: "ct-side-spot" });
      } else if (act === "CARRY_ENTRY") {
        opens.push({ ...a, tagLabel: "套利進場", tagCls: "ct-side-carry" });
      }
    });
    return opens;
  }

  function renderCryptoTodayOrderCard(meta, dash) {
    const stratName = meta.name_zh || "加密 V2 雙引擎";
    const ts = dash?.today_summary;
    const newOpens = collectCryptoNewOpenActions(dash);
    const updatedStr = ts?.updated_at_taipei || dash?.updated_at_taipei || "--";

    const badgeHtml = newOpens.length > 0
      ? `<span class="wl-status-pill wl-sp-executed">今日新開 ${newOpens.length} 筆（已成交）</span>`
      : `<span class="wl-status-pill wl-sp-none">目前沒有可開的單</span>`;

    const bodyHtml = newOpens.length > 0
      ? `
        <div class="wl-order-meta-line tabular">
          <span>台北 ${escHtml(ts?.date_taipei || "--")}</span>
          <span>·</span>
          <span>今日已成交之新開部位（減碼／平倉／停損列於下方今日已執行明細）</span>
        </div>
        <div class="wl-ac-items">
          ${newOpens.map((it) => `
            <div class="wl-ac-row wl-ac-row-multi">
              <div class="wl-ac-row-left">
                <span class="wl-strat-chip">${escHtml(stratName)}</span>
                <span class="wl-exec-chip">今日新開</span>
                <span class="ct-side-tag ${it.tagCls}">${escHtml(it.tagLabel)}</span>
                <span class="wl-ac-sym">${escHtml(it.symbol)}</span>
              </div>
              <div class="wl-ac-row-right tabular">
                <span class="wl-ac-px">成交價 ${fmtExactPrice(it.price)}</span>
                ${it.turnover_usd != null ? `<span class="wl-ac-sub">成交額 ${fmtExactUsd(it.turnover_usd)}</span>` : ""}
                ${it.time_taipei ? `<span class="wl-ac-sub">${escHtml(it.time_taipei)}</span>` : ""}
              </div>
            </div>
          `).join("")}
        </div>
      `
      : `<p class="wl-no-order-msg">目前沒有可開的單</p>`;

    return `
      <article class="wl-strat-order-card ${newOpens.length > 0 ? "is-executed" : "is-empty"}" data-order-strat="${escHtml(meta.id)}">
        <div class="wl-soc-head">
          <div class="wl-soc-title-wrap">
            <h2 class="wl-soc-name">${escHtml(stratName)}</h2>
            ${badgeHtml}
          </div>
          <div class="wl-soc-head-right">
            <span class="wl-soc-updated tabular">更新 ${escHtml(updatedStr)}</span>
            <a class="wl-jump-inline" href="#v2-wall-book-section" data-scroll-target="v2-wall-book-section">看持倉 ↓</a>
          </div>
        </div>
        ${bodyHtml}
      </article>
    `;
  }

  function renderStandardTodayOrderCard(meta, ledger, errMsg) {
    const stratName = meta.name_zh || ledger?.name_zh || meta.id;
    const targetId = `wl-strat-book-${meta.id}`;

    if (!ledger) {
      return `
        <article class="wl-strat-order-card is-empty" data-order-strat="${escHtml(meta.id)}">
          <div class="wl-soc-head">
            <div class="wl-soc-title-wrap">
              <h2 class="wl-soc-name">${escHtml(stratName)}</h2>
              <span class="wl-status-pill wl-sp-none">暫時無法讀取</span>
            </div>
          </div>
          <p class="wl-no-order-msg">目前沒有可開的單${errMsg ? `（${escHtml(errMsg)}）` : ""}</p>
        </article>
      `;
    }

    const pending = ledger.pending;
    const groups = extractPendingGroups(ledger);
    const symNames = buildSymbolNameMap(ledger);
    const updatedStr = ledger.updated_at_taipei || fmtTaipei(ledger.updated_at_utc) || "--";

    if (!groups.length) {
      return `
        <article class="wl-strat-order-card is-empty" data-order-strat="${escHtml(meta.id)}">
          <div class="wl-soc-head">
            <div class="wl-soc-title-wrap">
              <h2 class="wl-soc-name">${escHtml(stratName)}</h2>
              <span class="wl-status-pill wl-sp-none">目前沒有可開的單</span>
            </div>
            <div class="wl-soc-head-right">
              <span class="wl-soc-updated tabular">更新 ${escHtml(updatedStr)}</span>
              <a class="wl-jump-inline" href="#${escHtml(targetId)}" data-scroll-target="${escHtml(targetId)}">看持倉 ↓</a>
            </div>
          </div>
          <p class="wl-no-order-msg">目前沒有可開的單</p>
        </article>
      `;
    }

    const signalDate = pending?.signal_date || "--";
    const monthRebalNote = pending?.month_rebalance === true ? " · 月初再平衡" : "";

    const groupsHtml = groups.map((g) => {
      const entries = Object.entries(g.weights);
      const chipsHtml = entries.map(([sym, rawWeight]) => {
        const up = String(sym).toUpperCase();
        const zhName = symNames[up] || sym;
        const isDef = DEFENSIVE_SYMBOLS.has(up);
        return `
          <div class="wl-ac-row wl-ac-row-multi">
            <div class="wl-ac-row-left">
              <span class="wl-strat-chip">${escHtml(stratName)}</span>
              <span class="wl-pending-chip">尚未執行</span>
              <span class="ct-side-tag ${isDef ? "ct-side-defense" : "ct-side-long"}">${isDef ? "避險目標" : "目標權重"}</span>
              <span class="wl-ac-sym">${escHtml(zhName)}</span>
            </div>
            <div class="wl-ac-row-right tabular">
              <span class="wl-ac-px">權重 ${fmtRawNum(rawWeight)}</span>
            </div>
          </div>
        `;
      }).join("");

      return `
        <div class="wl-pending-group">
          ${g.label ? `<div class="wl-pending-eng-label">${escHtml(g.label)}</div>` : ""}
          <div class="wl-ac-items">${chipsHtml}</div>
          ${g.reason ? `<p class="wl-pending-reason"><strong>原因：</strong>${escHtml(g.reason)}</p>` : ""}
        </div>
      `;
    }).join("");

    return `
      <article class="wl-strat-order-card is-pending" data-order-strat="${escHtml(meta.id)}">
        <div class="wl-soc-head">
          <div class="wl-soc-title-wrap">
            <h2 class="wl-soc-name">${escHtml(stratName)}</h2>
            <span class="wl-status-pill wl-sp-pending">尚未執行・目標權重</span>
          </div>
          <div class="wl-soc-head-right">
            <span class="wl-soc-updated tabular">訊號日 ${escHtml(signalDate)}${escHtml(monthRebalNote)} · 更新 ${escHtml(updatedStr)}</span>
            <a class="wl-jump-inline" href="#${escHtml(targetId)}" data-scroll-target="${escHtml(targetId)}">看持倉 ↓</a>
          </div>
        </div>
        ${groupsHtml}
      </article>
    `;
  }

  function renderTodaySummary(dash, wallStrategies = cachedWallStrategies) {
    const ts = dash?.today_summary;
    const badgeEl = document.getElementById("v2-today-badge");
    const headlineEl = document.getElementById("v2-today-headline");
    const dateEl = document.getElementById("v2-today-date");
    const e1El = document.getElementById("v2-today-e1-status");
    const e2El = document.getElementById("v2-today-e2-status");
    const cardsEl = document.getElementById("wl-today-cards");
    const actionsWrap = document.getElementById("v2-today-actions-wrap");
    const foldLabel = document.getElementById("v2-today-fold-label");
    const actionsTbody = document.getElementById("v2-today-actions-tbody");

    syncLegacyOpenNowVisibility();
    if (!headlineEl) return;

    const list = Array.isArray(wallStrategies) && wallStrategies.length
      ? wallStrategies
      : (dash ? [{ meta: { id: "crypto-v2-dual", name_zh: "加密 V2 雙引擎", adapter: "crypto_v2_dashboard" }, data: dash }] : []);

    let pendingStratCount = 0;
    let cryptoNewCount = 0;

    const cardsHtml = list.map((item) => {
      if (item.meta.adapter === "crypto_v2_dashboard") {
        cryptoNewCount += collectCryptoNewOpenActions(item.data).length;
        return renderCryptoTodayOrderCard(item.meta, item.data);
      }
      if (extractPendingGroups(item.data).length > 0) pendingStratCount += 1;
      return renderStandardTodayOrderCard(item.meta, item.data, item.error);
    }).join("");

    if (badgeEl) {
      badgeEl.className = "ct-list-badge";
      badgeEl.textContent = `追蹤 ${list.length} 個策略`;
    }

    headlineEl.textContent =
      `共追蹤 ${list.length} 個策略：${pendingStratCount} 個策略有尚未執行之目標權重，加密 V2 雙引擎今日新開 ${cryptoNewCount} 筆（已成交）。減碼、平倉、停損不列於可開單。`;

    if (dateEl) {
      dateEl.textContent = ts?.date_taipei
        ? `台北 ${ts.date_taipei} · 加密更新 ${fmtShortTaipei(ts.updated_at_taipei || dash?.updated_at_taipei)}`
        : (dash?.updated_at_taipei ? `台北更新 ${dash.updated_at_taipei}` : "--");
    }

    if (cardsEl) {
      cardsEl.innerHTML = cardsHtml || `<div class="ct-empty-state">目前沒有追蹤中的策略。</div>`;
      cardsEl.querySelectorAll("[data-scroll-target]").forEach((a) => {
        a.addEventListener("click", (e) => {
          e.preventDefault();
          const targetId = a.getAttribute("data-scroll-target");
          const target = targetId ? document.getElementById(targetId) : null;
          if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      });
    }

    // 加密 V2 雙引擎今日完整已執行動作明細（收在預設收合的摺疊區）
    const actions = Array.isArray(ts?.actions) ? ts.actions : [];
    if (e1El) e1El.textContent = ts?.engine1_status_zh || "--";
    if (e2El) e2El.textContent = ts?.engine2_status_zh || "--";
    if (actionsWrap && actionsTbody) {
      if (actions.length > 0) {
        actionsWrap.classList.remove("hidden");
        if (foldLabel) foldLabel.textContent = `加密 V2 雙引擎・今日已執行明細（共 ${ts.actions_count || actions.length} 筆，含加碼／減碼／平倉，預設收合）`;
        actionsTbody.innerHTML = actions.map((a) => `
          <tr>
            <td>${escHtml(a.time_taipei || "--")}</td>
            <td><span class="ct-mtag">${escHtml(a.engine_zh || a.engine)}</span></td>
            <td><strong>${escHtml(a.symbol)}</strong></td>
            <td>${escHtml(a.action_zh || actionZh(a.action))}</td>
            <td class="ct-muted">${escHtml(a.price != null ? `成交價 ${fmtExactPrice(a.price)}，成交額 ${fmtExactUsd(a.turnover_usd)}` : (a.detail_zh || "--"))}</td>
          </tr>`).join("");
      } else {
        actionsWrap.classList.add("hidden");
        actionsTbody.innerHTML = "";
      }
    }
  }

  function renderWallJumpBar(wallStrategies = cachedWallStrategies) {
    const bar = document.getElementById("wl-strategy-jumpbar");
    if (!bar) return;
    if (!Array.isArray(wallStrategies) || !wallStrategies.length) {
      bar.innerHTML = "";
      return;
    }
    bar.innerHTML = `<span class="wl-jump-label">各策略開單總覽：</span>` + wallStrategies.map((item) => {
      const targetId = item.meta.adapter === "crypto_v2_dashboard" ? "v2-wall-book-section" : `wl-strat-book-${item.meta.id}`;
      return `<button type="button" class="wl-jump-pill" data-jump-target="${escHtml(targetId)}">${escHtml(item.meta.name_zh || item.meta.id)}</button>`;
    }).join("");
    bar.querySelectorAll("[data-jump-target]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const target = document.getElementById(btn.getAttribute("data-jump-target"));
        if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    });
  }

  function renderCryptoBookHeader(dash, meta) {
    const nameEl = document.getElementById("wl-crypto-book-name");
    const tagsEl = document.getElementById("wl-crypto-book-tags");
    const metricsEl = document.getElementById("wl-crypto-book-metrics");
    if (nameEl && meta?.name_zh) nameEl.textContent = meta.name_zh;
    if (tagsEl && Array.isArray(meta?.market_tags_zh)) {
      tagsEl.innerHTML = meta.market_tags_zh.map((t) => `<span class="ct-mtag">${escHtml(t)}</span>`).join("");
    }
    if (metricsEl && dash?.summary) {
      const s = dash.summary;
      const openCnt = (dash.engine1?.positions || []).length
        + (dash.engine2?.spot_positions || []).length
        + (dash.engine2?.carry_positions || []).length;
      const cleanPts = prepareCleanCurvePoints(dash.equity_curve?.points || []);
      const d1Mdd = cleanPts.length ? calcCurveMaxDrawdownPct(cleanPts) : finiteOrNull(s.v2_max_drawdown_pct);
      const rec = dash._reconcile || (window.SignalDeskReconcile
        ? window.SignalDeskReconcile.reconcileCryptoAccount(dash, cachedState, cachedV1Trades, cachedV1Report)
        : null);
      metricsEl.innerHTML = `
        <div class="wl-bmetric"><span>帳戶淨值</span><strong>${fmtUsd(s.total_equity_usd)}</strong></div>
        <div class="wl-bmetric"><span>累計損益（自 11/16）</span><strong class="${ctPnlCls(s.since_day1_net_pnl_usd)}">${fmtSignedUsd(s.since_day1_net_pnl_usd)}</strong></div>
        <div class="wl-bmetric"><span>報酬率</span><strong class="${ctPnlCls(s.since_day1_return_pct)}">${fmtPct(s.since_day1_return_pct)}</strong></div>
        <div class="wl-bmetric"><span>最大回撤</span><strong>${d1Mdd != null ? `-${Math.abs(d1Mdd).toFixed(2)}%` : "無資料"}</strong></div>
        <div class="wl-bmetric"><span>持倉數</span><strong>${openCnt} 筆</strong></div>
        <div class="wl-bmetric"><span>最後更新（台北）</span><strong>${escHtml(dash.updated_at_taipei || "無資料")}</strong></div>
      `;
      const auditHost = document.getElementById("wl-crypto-audit-strip");
      if (auditHost && window.SignalDeskReconcile) {
        auditHost.innerHTML = window.SignalDeskReconcile.renderAuditStripHtml({
          nature_zh: "紙上模擬，沒有在交易所下單",
          source_branch: "data",
          source_path: "v2_dashboard.json",
          reconcile: rec,
        });
      }
    }
  }

  /* ==================== ② 目前績效（雙起算點並列 ＋ Day 1 連續收益曲線） ==================== */
  function renderPnlHero(dash) {
    const s = dash?.summary;
    const h = dash?.v1_handoff;
    if (!s) return;

    const e1Unreal = (dash.engine1?.positions || []).reduce((acc, p) => acc + (Number(p.unrealized_pnl_usd) || 0), 0);
    const e2SpotUnreal = (dash.engine2?.spot_positions || []).reduce((acc, p) => acc + (Number(p.unrealized_pnl_usd) || 0), 0);
    const e2CarryUnreal = (dash.engine2?.carry_positions || []).reduce((acc, p) => acc + (Number(p.basis_pnl_usd) || 0), 0);
    const fallbackUnreal = Math.round((e1Unreal + e2SpotUnreal + e2CarryUnreal) * 100) / 100;

    const eq = finiteOrNull(s.total_equity_usd);
    const v2Net = finiteOrNull(s.v2_net_pnl_usd);
    const v2Ret = finiteOrNull(s.v2_return_pct);
    const v2Unreal = s.v2_unrealized_pnl_usd != null ? Number(s.v2_unrealized_pnl_usd) : fallbackUnreal;
    const v2Real = s.v2_realized_pnl_usd != null ? Number(s.v2_realized_pnl_usd) : null;
    const v2Mdd = finiteOrNull(s.v2_max_drawdown_pct);

    const v1Init = Number(s.v1_initial_capital_usd ?? h?.v1_initial_capital_usd ?? 100000);
    const d1Net = s.since_day1_net_pnl_usd != null ? Number(s.since_day1_net_pnl_usd) : null;
    const d1Ret = finiteOrNull(s.since_day1_return_pct);
    const d1Unreal = s.since_day1_unrealized_pnl_usd != null ? Number(s.since_day1_unrealized_pnl_usd) : v2Unreal;
    const d1Real = s.since_day1_realized_pnl_usd != null ? Number(s.since_day1_realized_pnl_usd) : null;

    const cleanPts = prepareCleanCurvePoints(dash.equity_curve?.points || []);
    const d1Mdd = calcCurveMaxDrawdownPct(cleanPts);

    const rec = window.SignalDeskReconcile
      ? window.SignalDeskReconcile.reconcileCryptoAccount(dash, cachedState, cachedV1Trades, cachedV1Report)
      : null;
    dash._reconcile = rec;

    const setText = (id, text, cls) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = text;
      if (cls != null) el.className = cls;
    };

    const v2RealBad = rec && !rec.eq1_ok;
    const d1RealBad = rec && (!rec.eq1_ok || (rec.day1_eq1_gap_usd != null && Math.abs(rec.day1_eq1_gap_usd) > 0.05));

    setText("v2-pnl-v2-base", `基準 ${fmtUsd(s.v2_start_equity_usd)}`);
    setText("v2-pnl-v2-ret", fmtPct(v2Ret), `wl-pstat-big ${ctPnlCls(v2Ret)}`);
    setText("v2-pnl-v2-total", fmtSignedUsd(v2Net), ctPnlCls(v2Net));
    setText("v2-pnl-v2-eq", fmtUsd(eq));
    setText("v2-pnl-v2-mdd", v2Mdd != null ? `-${Math.abs(v2Mdd).toFixed(2)}%` : "無資料");
    setText("v2-pnl-v2-realized", v2Real != null ? `${fmtSignedUsd(v2Real)}${v2RealBad ? "（對帳異常）" : ""}` : "無資料", v2RealBad ? "recon-danger" : ctPnlCls(v2Real));
    setText("v2-pnl-v2-unrealized", fmtSignedUsd(v2Unreal), ctPnlCls(v2Unreal));

    setText("v2-pnl-day1-base", `原始 ${fmtUsd(v1Init, 0)}`);
    setText("v2-pnl-day1-ret", fmtPct(d1Ret), `wl-pstat-big ${ctPnlCls(d1Ret)}`);
    setText("v2-pnl-day1-total", fmtSignedUsd(d1Net), ctPnlCls(d1Net));
    setText("v2-pnl-day1-eq", fmtUsd(eq));
    setText("v2-pnl-day1-mdd", `-${Math.abs(d1Mdd).toFixed(2)}%`);
    setText("v2-pnl-day1-realized", d1Real != null ? `${fmtSignedUsd(d1Real)}${d1RealBad ? "（對帳異常）" : ""}` : "無資料", d1RealBad ? "recon-danger" : ctPnlCls(d1Real));
    setText("v2-pnl-day1-unrealized", fmtSignedUsd(d1Unreal), ctPnlCls(d1Unreal));

    const upperAudit = document.getElementById("v2-upper-audit-strip");
    if (upperAudit && window.SignalDeskReconcile) {
      upperAudit.innerHTML = window.SignalDeskReconcile.renderAuditStripHtml({
        nature_zh: "紙上模擬，沒有在交易所下單",
        source_branch: "data",
        source_path: "v2_dashboard.json",
        reconcile: rec,
      });
    }
    renderCryptoBookHeader(dash, (cachedWallStrategies[0] && cachedWallStrategies[0].meta) || null);
  }

  function renderSingleLineEquityChart(boxId, dash, existingChartRef, mode = "total", markerLabelOverride = null) {
    const box = document.getElementById(boxId);
    if (!box || !dash || !dash.equity_curve) return existingChartRef;

    const cleanPts = prepareCleanCurvePoints(dash.equity_curve.points);
    const marker = dash.equity_curve.transition_marker || null;
    if (!cleanPts.length || typeof window.LightweightCharts === "undefined") {
      box.innerHTML = '<div class="ct-empty-state">尚無歷史淨值曲線資料。</div>';
      return null;
    }

    if (existingChartRef) {
      try { existingChartRef.remove(); } catch (_) {}
    }
    box.innerHTML = "";

    const chartWidth = Math.max(280, box.clientWidth || 720);
    const chartHeight = chartWidth < 520 ? 210 : 250;
    const chart = window.LightweightCharts.createChart(box, {
      width: chartWidth,
      height: chartHeight,
      layout: {
        background: { color: "#0b0f16" },
        textColor: "#94a3b8",
        fontFamily: "system-ui, -apple-system, sans-serif",
      },
      grid: {
        vertLines: { color: "rgba(255,255,255,0.04)" },
        horzLines: { color: "rgba(255,255,255,0.05)" },
      },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.1)" },
      timeScale: { borderColor: "rgba(255,255,255,0.1)", timeVisible: true, secondsVisible: false },
      localization: { priceFormatter: (p) => fmtUsd(p, 2) },
    });

    if (mode === "total") {
      const lastEq = Number(cleanPts[cleanPts.length - 1].total_equity_usd);
      const firstEq = Number(cleanPts[0].total_equity_usd);
      const isUp = lastEq >= firstEq;
      const areaSeries = chart.addAreaSeries({
        lineColor: isUp ? "#00c896" : "#ff5263",
        topColor: isUp ? "rgba(0, 200, 150, 0.24)" : "rgba(255, 82, 99, 0.22)",
        bottomColor: isUp ? "rgba(0, 200, 150, 0.0)" : "rgba(255, 82, 99, 0.0)",
        lineWidth: 2,
        title: "總淨值",
      });
      areaSeries.setData(cleanPts.map((p) => ({ time: p.time, value: Number(p.total_equity_usd) })));

      if (marker && marker.ts_utc) {
        const mSec = Math.floor(new Date(marker.ts_utc).getTime() / 1000);
        let closest = cleanPts[cleanPts.length - 1];
        let bestDiff = Infinity;
        for (const p of cleanPts) {
          const d = Math.abs(p.time - mSec);
          if (d < bestDiff) { bestDiff = d; closest = p; }
        }
        const mText = markerLabelOverride || marker.label || "V1 → V2";
        if (closest) {
          areaSeries.setMarkers([
            {
              time: closest.time,
              position: "aboveBar",
              color: "#f5b942",
              shape: "arrowDown",
              text: "V1→V2 (12/19)",
            },
          ]);
        }
        areaSeries.createPriceLine({
          price: Number(marker.v1_final_equity_usd),
          color: "rgba(245, 185, 66, 0.65)",
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: mText,
        });
      }
    } else {
      const v2Only = cleanPts.filter((p) => p.phase === "v2" && p.engine1_equity_usd != null);
      const s1 = chart.addLineSeries({ color: "#38bdf8", lineWidth: 2, title: "引擎一｜強弱配對" });
      const s2 = chart.addLineSeries({ color: "#00c896", lineWidth: 2, title: "引擎二｜現貨＋套利" });
      const initPt = marker && marker.ts_utc ? Math.floor(new Date(marker.ts_utc).getTime() / 1000) : null;
      const halfStart = marker ? Number(marker.v1_final_equity_usd) / 2.0 : null;
      const d1 = [];
      const d2 = [];
      if (initPt && halfStart && (!v2Only.length || v2Only[0].time > initPt)) {
        d1.push({ time: initPt, value: halfStart });
        d2.push({ time: initPt, value: halfStart });
      }
      for (const p of v2Only) {
        d1.push({ time: p.time, value: Number(p.engine1_equity_usd) });
        d2.push({ time: p.time, value: Number(p.engine2_equity_usd) });
      }
      s1.setData(d1);
      s2.setData(d2);
    }

    chart.timeScale().fitContent();
    return chart;
  }

  function renderV2EquityChart(dash) {
    v2EquityChart = renderSingleLineEquityChart("v2-equity-chart-box", dash, v2EquityChart, equityChartMode, "V1 → V2 策略改版分界線");
    const noteEl = document.getElementById("v2-equity-chart-note");
    if (noteEl && dash && dash.v1_handoff) {
      const h = dash.v1_handoff;
      noteEl.textContent = `11/16 起連續 · 12/19 轉雙引擎 (${fmtUsd(h.v1_final_equity_usd)})`;
    }
  }

  /* ==================== ③ 主打雙引擎：合約目前持倉 ＋ 點擊展開日線 K 線 ==================== */
  function collectWallOpenPositions(dash) {
    const e1 = dash?.engine1 || {};
    const e2 = dash?.engine2 || {};
    const list = [];

    (e1.positions || []).forEach((p, idx) => {
      const isShort = p.side === "SHORT";
      list.push({
        key: `wl-e1-${p.symbol}-${p.side}-${idx}`,
        strategyId: "crypto-v2-dual",
        engine: "engine1",
        engine_zh: "強弱配對合約",
        symbol: p.symbol,
        name_zh: p.symbol,
        side: p.side,
        sideKey: isShort ? "short" : "long",
        sideLabel: isShort ? "做空" : "做多",
        tagCls: isShort ? "ct-side-short" : "ct-side-long",
        wrapCls: isShort ? "is-short" : "is-long",
        quote_kind: "perp",
        avg_px: finiteOrNull(p.entry_px),
        last_px: finiteOrNull(p.mark_px),
        notional_usd: finiteOrNull(p.notional_usd),
        weight_pct: finiteOrNull(p.weight_of_equity_pct),
        unrealized_pnl_usd: finiteOrNull(p.unrealized_pnl_usd),
        unrealized_ret_pct: finiteOrNull(p.unrealized_ret_pct),
        stop_px: finiteOrNull(p.stop_px),
        dist_to_sl_pct: finiteOrNull(p.dist_to_sl_pct),
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        why: isShort ? "強弱配對合約挑出的弱勢幣，因此做空放空" : "強弱配對合約挑出的強勢幣，因此做多買進",
        exitRule: isShort ? "跌出強弱榜後分批平滑出場" : "跌出強弱榜後每日 1/7 平滑減碼出場",
      });
    });

    (e2.spot_positions || []).forEach((p, idx) => {
      const sym = p.spot_symbol || p.symbol;
      const ma50 = finiteOrNull(p.ma50);
      list.push({
        key: `wl-e2s-${sym}-${idx}`,
        strategyId: "crypto-v2-dual",
        engine: "engine2_spot",
        engine_zh: "現貨 50 日均線",
        symbol: sym,
        name_zh: sym,
        side: "SPOT",
        sideKey: "spot",
        sideLabel: "現貨",
        tagCls: "ct-side-spot",
        wrapCls: "is-spot",
        quote_kind: "spot",
        avg_px: finiteOrNull(p.entry_px),
        last_px: finiteOrNull(p.mark_px),
        notional_usd: finiteOrNull(p.notional_usd),
        weight_pct: finiteOrNull(p.weight_of_equity_pct),
        unrealized_pnl_usd: finiteOrNull(p.unrealized_pnl_usd),
        unrealized_ret_pct: finiteOrNull(p.unrealized_ret_pct),
        stop_px: null,
        dist_to_sl_pct: null,
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        why: "現貨 50 日均線引擎判定站上 50 日均線，買進現貨",
        exitRule: ma50 != null ? `收盤跌破 50 日均線（${fmtExactPrice(ma50)}）即賣出轉現金` : "收盤跌破 50 日均線即賣出轉現金",
      });
    });

    (e2.carry_positions || []).forEach((p, idx) => {
      list.push({
        key: `wl-e2c-${p.symbol}-${idx}`,
        strategyId: "crypto-v2-dual",
        engine: "engine2_carry",
        engine_zh: "閒錢套利收息",
        symbol: p.symbol,
        name_zh: p.symbol,
        side: "CARRY",
        sideKey: "carry",
        sideLabel: "套利收息",
        tagCls: "ct-side-carry",
        wrapCls: "is-carry",
        quote_kind: "spot",
        avg_px: finiteOrNull(p.entry_spot_px),
        last_px: finiteOrNull(p.last_spot_px),
        notional_usd: finiteOrNull(p.notional_usd),
        weight_pct: finiteOrNull(p.weight_of_equity_pct),
        unrealized_pnl_usd: finiteOrNull(p.basis_pnl_usd),
        unrealized_ret_pct: finiteOrNull(p.basis_pct),
        stop_px: null,
        dist_to_sl_pct: null,
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        why: "現貨引擎空手閒置資金投入正資金費率老幣，做期現套利收息",
        exitRule: "資金費率轉負、極端費率或熔斷條件觸發時平倉",
      });
    });

    return list;
  }

  function tpSlHtmlForPos(p) {
    if (p.stop_px != null) {
      const distTxt = p.dist_to_sl_pct != null ? `（距現價 ${fmtExactPct(p.dist_to_sl_pct, false)}）` : "";
      return `<span class="ct-reason-sl tabular">止損價 ${fmtExactPrice(p.stop_px)}${distTxt}</span>；無固定止盈價，${escHtml(p.exitRule)}`;
    }
    return `沒有固定止盈／止損；${escHtml(p.exitRule)}`;
  }

  /* ---------- 日線 K 線抓取與 LightweightCharts 繪製（支援加密與美股 ETF） ---------- */
  function epochMsToYmd(ms) {
    const d = new Date(ms);
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
  }

  function dedupSortCandles(rows) {
    const byDay = {};
    (rows || []).forEach((r) => {
      if (!r || !r.time) return;
      const o = Number(r.open), h = Number(r.high), l = Number(r.low), c = Number(r.close);
      if (![o, h, l, c].every((x) => Number.isFinite(x) && x > 0)) return;
      byDay[r.time] = { time: r.time, open: o, high: h, low: l, close: c };
    });
    return Object.keys(byDay).sort().map((k) => byDay[k]);
  }

  async function fetchBinanceDaily(url, label) {
    const res = await fetchSoft(url, 7000);
    const arr = await res.json();
    if (!Array.isArray(arr) || !arr.length) return null;
    const candles = dedupSortCandles(arr.map((r) => ({
      time: epochMsToYmd(Number(r[0])),
      open: Number(r[1]), high: Number(r[2]), low: Number(r[3]), close: Number(r[4]),
    })));
    return candles.length >= 2 ? { candles, source: label } : null;
  }

  async function fetchOkxDaily(instId, label, scale = 1) {
    const res = await fetchSoft(`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=1D&limit=120`, 7000);
    const json = await res.json();
    if (!json || json.code !== "0" || !Array.isArray(json.data) || !json.data.length) return null;
    const candles = dedupSortCandles(json.data.map((r) => ({
      time: epochMsToYmd(Number(r[0])),
      open: Number(r[1]) * scale, high: Number(r[2]) * scale, low: Number(r[3]) * scale, close: Number(r[4]) * scale,
    })));
    return candles.length >= 2 ? { candles, source: label } : null;
  }

  async function fetchCnbcDailyKlines(symbol) {
    const now = new Date();
    const start = new Date(now.getTime() - 200 * 86400000);
    const fmtYmd = (d) => `${d.getUTCFullYear()}${String(d.getUTCMonth() + 1).padStart(2, "0")}${String(d.getUTCDate()).padStart(2, "0")}`;
    const startStr = `${fmtYmd(start)}000000`;
    const endStr = `${fmtYmd(new Date(now.getTime() + 2 * 86400000))}000000`;
    const urls = [
      `https://ts-api.cnbc.com/harmony/app/bars/${encodeURIComponent(symbol)}/1D/${startStr}/${endStr}/adjusted/EST5EDT.json`,
      `https://ts-api.cnbc.com/harmony/app/charts/1Y.json?symbol=${encodeURIComponent(symbol)}`,
      `https://ts-api.cnbc.com/harmony/app/charts/1Y.json?symbol=${encodeURIComponent(symbol)}-US`,
    ];
    for (const u of urls) {
      try {
        const res = await fetchSoft(u, 7000);
        const d = await res.json();
        const bars = (d && d.barData && Array.isArray(d.barData.priceBars)) ? d.barData.priceBars : [];
        if (!bars.length) continue;
        const candles = dedupSortCandles(bars.slice(-140).map((b) => {
          const tt = String(b.tradeTime || "");
          const ymd = tt.length >= 8
            ? `${tt.slice(0, 4)}-${tt.slice(4, 6)}-${tt.slice(6, 8)}`
            : (b.tradeTimeinMills ? epochMsToYmd(Number(b.tradeTimeinMills)) : null);
          return { time: ymd, open: Number(b.open), high: Number(b.high), low: Number(b.low), close: Number(b.close) };
        }));
        if (candles.length >= 2) {
          const lastDate = candles[candles.length - 1].time.replace(/-/g, "/");
          return { candles, source: `美股公開日線（CNBC）· 資料至 ${lastDate}` };
        }
      } catch (_) {}
    }
    return null;
  }

  async function fetchHistory1dDaily(symbol) {
    try {
      if (!wallHistory1dPromise) {
        wallHistory1dPromise = (async () => {
          if (typeof DecompressionStream === "undefined") return null;
          const res = await fetchSoft(`${DATA_BASE}/history_1d.json.gz`, 10000);
          const ds = new DecompressionStream("gzip");
          return JSON.parse(await new Response(res.body.pipeThrough(ds)).text());
        })().catch(() => null);
      }
      const arc = await wallHistory1dPromise;
      if (!arc || !arc.symbols) return null;
      const raw = String(symbol || "").toUpperCase();
      for (const k of [raw, raw.replace(/^1000/, ""), `${raw}USDT`]) {
        const entry = arc.symbols[k];
        if (!entry) continue;
        const arr = Array.isArray(entry) ? entry : (Array.isArray(entry.bars) ? entry.bars : []);
        const candles = dedupSortCandles(arr.slice(-140).map((b) => Array.isArray(b)
          ? { time: typeof b[0] === "number" ? epochMsToYmd(b[0]) : String(b[0]).slice(0, 10), open: b[1], high: b[2], low: b[3], close: b[4] }
          : { time: b.date || String(b.ts_utc || b.t || "").slice(0, 10), open: b.open ?? b.o, high: b.high ?? b.h, low: b.low ?? b.l, close: b.close ?? b.c }
        ));
        if (candles.length >= 2) {
          return { candles, source: `站內日線快取 · 資料至 ${candles[candles.length - 1].time.replace(/-/g, "/")}` };
        }
      }
    } catch (_) {}
    return null;
  }

  function isCryptoWallPos(p) {
    if (p.strategyId === "crypto-v2-dual") return true;
    const sym = String(p.symbol || "").toUpperCase();
    return sym.endsWith("USDT") || CRYPTO_SPOT_BASES.has(sym);
  }

  async function loadWallDailyKlines(p) {
    const rawSym = String(p.symbol || "").toUpperCase();
    const qKind = p.quote_kind || (isCryptoWallPos(p) ? "spot" : "us");
    const cacheKey = `${rawSym}|${qKind}`;
    if (wallKlineCache[cacheKey]) return wallKlineCache[cacheKey];

    if (isCryptoWallPos(p)) {
      const sym = rawSym.endsWith("USDT") ? rawSym : `${rawSym}USDT`;
      const base = sym.replace(/USDT$/, "");
      const unscaled = base.replace(/^1000/, "");
      const is1000 = base.startsWith("1000");

      const tries = qKind === "perp"
        ? [
            () => fetchBinanceDaily(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(sym)}&interval=1d&limit=120`, "Binance 永續日線"),
            () => fetchOkxDaily(`${base}-USDT-SWAP`, "OKX 永續日線", 1),
            ...(is1000 ? [() => fetchOkxDaily(`${unscaled}-USDT-SWAP`, "OKX 永續日線（換算 1000x）", 1000)] : []),
            () => fetchBinanceDaily(`https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=1d&limit=120`, "Binance 現貨日線"),
            () => fetchHistory1dDaily(sym),
          ]
        : [
            () => fetchBinanceDaily(`https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(sym)}&interval=1d&limit=120`, "Binance 現貨日線"),
            () => fetchOkxDaily(`${base}-USDT`, "OKX 現貨日線", 1),
            () => fetchBinanceDaily(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(sym)}&interval=1d&limit=120`, "Binance 永續日線"),
            () => fetchHistory1dDaily(sym),
          ];

      for (const fn of tries) {
        try {
          const res = await fn();
          if (res && res.candles && res.candles.length >= 2) {
            wallKlineCache[cacheKey] = res;
            return res;
          }
        } catch (_) {}
      }
      return null;
    }

    let res = await fetchCnbcDailyKlines(rawSym);
    if (!res) res = await fetchHistory1dDaily(rawSym);
    if (res && res.candles && res.candles.length >= 2) {
      wallKlineCache[cacheKey] = res;
      return res;
    }
    return null;
  }

  function destroyWallKline() {
    if (wallKlineChart) {
      try { wallKlineChart.remove(); } catch (_) {}
      wallKlineChart = null;
    }
  }

  function entryYmdOf(p) {
    if (p.entry_date && /^\d{4}-\d{2}-\d{2}/.test(String(p.entry_date))) return String(p.entry_date).slice(0, 10);
    if (p.entry_utc && /^\d{4}-\d{2}-\d{2}/.test(String(p.entry_utc))) return String(p.entry_utc).slice(0, 10);
    if (p.entry_taipei) {
      const m = String(p.entry_taipei).match(/^(\d{4})\/(\d{2})\/(\d{2})/);
      if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    }
    return null;
  }

  function klineFooterHtml(p) {
    const openDisplay = p.entry_taipei || (p.entry_date ? String(p.entry_date).replace(/-/g, "/") : fmtTaipei(p.entry_utc));
    return `
      <div>
        <span><i class="ct-kline-legend-line ct-ll-entry"></i>開倉均價 <strong>${fmtExactPrice(p.avg_px)}</strong></span>
        <span style="margin-left:14px;">最新價 <strong>${fmtExactPrice(p.last_px)}</strong></span>
        ${p.stop_px != null
          ? `<span style="margin-left:14px;"><i class="ct-kline-legend-line ct-ll-sl"></i>止損價 <strong class="ct-neg">${fmtExactPrice(p.stop_px)}</strong></span>`
          : `<span style="margin-left:14px;color:#64748b;">沒有固定止盈／止損價</span>`}
      </div>
      <span>開倉時間：<strong>${escHtml(openDisplay)}</strong></span>
    `;
  }

  function mountWallKline(hostEl, data, p) {
    destroyWallKline();
    if (!hostEl) return;
    if (!data || !data.candles || data.candles.length < 2 || typeof window.LightweightCharts === "undefined") {
      hostEl.innerHTML = `<div class="ct-kline-msg">暫時無法載入 K 線</div>`;
      return;
    }
    hostEl.innerHTML = "";
    const chart = window.LightweightCharts.createChart(hostEl, {
      width: hostEl.clientWidth || 600,
      height: hostEl.clientHeight || 310,
      layout: { background: { color: "#090d13" }, textColor: "#94a3b8" },
      grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.05)" } },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.1)" },
      timeScale: { borderColor: "rgba(255,255,255,0.1)", timeVisible: false, rightOffset: 10 },
      crosshair: { mode: 0 },
    });
    wallKlineChart = chart;

    const prec = pricePrecisionForChart(p.last_px || data.candles[data.candles.length - 1].close);
    const series = chart.addCandlestickSeries({
      upColor: "#00c896",
      downColor: "#ff5263",
      borderVisible: false,
      wickUpColor: "#00c896",
      wickDownColor: "#ff5263",
      priceFormat: { type: "price", precision: prec, minMove: Math.pow(10, -prec) },
    });
    series.setData(data.candles);

    if (p.avg_px != null && p.avg_px > 0) {
      series.createPriceLine({
        price: p.avg_px,
        color: "#38bdf8",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: `開倉均價 ${fmtExactPrice(p.avg_px)}`,
      });
    }
    if (p.stop_px != null && p.stop_px > 0) {
      series.createPriceLine({
        price: p.stop_px,
        color: "#ff5263",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: `停損價 ${fmtExactPrice(p.stop_px)}`,
      });
    }
    if (p.tp_px != null && p.tp_px > 0) {
      series.createPriceLine({
        price: p.tp_px,
        color: "#00c896",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: `停利價 ${fmtExactPrice(p.tp_px)}`,
      });
    }

    const openYmd = entryYmdOf(p);
    if (openYmd) {
      const target = data.candles.find((c) => c.time === openYmd) || data.candles.find((c) => c.time >= openYmd) || data.candles[data.candles.length - 1];
      if (target) {
        const isShort = p.sideKey === "short";
        series.setMarkers([{
          time: target.time,
          position: isShort ? "aboveBar" : "belowBar",
          color: "#38bdf8",
          shape: isShort ? "arrowDown" : "arrowUp",
          text: `開倉 ${openYmd.slice(5).replace("-", "/")}`,
        }]);
      }
    }
    chart.timeScale().fitContent();
  }

  async function openWallPositionKline(p) {
    const isMobile = window.innerWidth <= 720;
    const reqId = ++wallKlineReqToken;

    if (isMobile) {
      const modal = document.getElementById("ct-kline-mobile-modal");
      const titleEl = document.getElementById("ct-kline-mobile-title");
      const subEl = document.getElementById("ct-kline-mobile-sub");
      const hostEl = document.getElementById("ct-kline-mobile-host");
      const footEl = document.getElementById("ct-kline-mobile-footer");
      if (!modal || !hostEl) return;

      if (titleEl) titleEl.textContent = `${p.name_zh || p.symbol}（${p.sideLabel}）· 日線 K 線`;
      if (subEl) subEl.textContent = "載入日線行情中...";
      if (footEl) footEl.innerHTML = klineFooterHtml(p);
      hostEl.innerHTML = `<div class="ct-kline-msg">載入日線 K 線中...</div>`;
      modal.hidden = false;
      document.body.style.overflow = "hidden";

      const data = await loadWallDailyKlines(p);
      if (reqId !== wallKlineReqToken || modal.hidden) return;
      if (data) {
        if (subEl) subEl.textContent = `日線（1D）· ${data.source}`;
        mountWallKline(hostEl, data, p);
      } else {
        if (subEl) subEl.textContent = "日線（1D）";
        hostEl.innerHTML = `<div class="ct-kline-msg">暫時無法載入 K 線</div>`;
      }
      return;
    }

    const hostEl = document.getElementById(`wl-kline-host-${CSS.escape(p.key)}`);
    const srcEl = document.getElementById(`wl-kline-src-${CSS.escape(p.key)}`);
    if (!hostEl) return;
    hostEl.innerHTML = `<div class="ct-kline-msg">載入日線 K 線中...</div>`;
    if (srcEl) srcEl.textContent = "讀取公開日線行情中...";

    const data = await loadWallDailyKlines(p);
    if (reqId !== wallKlineReqToken || wallSelectedPosKey !== p.key) return;
    const liveHost = document.getElementById(`wl-kline-host-${CSS.escape(p.key)}`);
    const liveSrc = document.getElementById(`wl-kline-src-${CSS.escape(p.key)}`);
    if (!liveHost) return;
    if (data) {
      if (liveSrc) liveSrc.textContent = `日線（1D）· ${data.source}`;
      mountWallKline(liveHost, data, p);
    } else {
      if (liveSrc) liveSrc.textContent = "日線（1D）";
      liveHost.innerHTML = `<div class="ct-kline-msg">暫時無法載入 K 線</div>`;
    }
  }

  function renderWallOpenPositions(dash) {
    const root = document.getElementById("wl-open-positions-root");
    const countEl = document.getElementById("wl-open-count");
    if (!root || !dash) return;

    const all = collectWallOpenPositions(dash);
    if (countEl) countEl.textContent = String(all.length);

    const counts = { all: all.length, long: 0, short: 0, spot: 0, carry: 0 };
    all.forEach((p) => { counts[p.sideKey] = (counts[p.sideKey] || 0) + 1; });

    const filterDefs = [{ key: "all", label: "全部" }];
    if (counts.long > 0) filterDefs.push({ key: "long", label: "做多" });
    if (counts.short > 0) filterDefs.push({ key: "short", label: "做空" });
    if (counts.spot > 0) filterDefs.push({ key: "spot", label: "現貨" });
    if (counts.carry > 0) filterDefs.push({ key: "carry", label: "套利收息" });
    if (!filterDefs.some((f) => f.key === wallPosFilter)) wallPosFilter = "all";

    let items = wallPosFilter === "all" ? all.slice() : all.filter((p) => p.sideKey === wallPosFilter);
    items.sort((a, b) => {
      if (wallPosSort === "roi") return (b.unrealized_ret_pct ?? -Infinity) - (a.unrealized_ret_pct ?? -Infinity);
      if (wallPosSort === "value") return (b.notional_usd ?? -Infinity) - (a.notional_usd ?? -Infinity);
      return (b.unrealized_pnl_usd ?? -Infinity) - (a.unrealized_pnl_usd ?? -Infinity);
    });

    const isMobile = window.innerWidth <= 720;
    const filterHtml = filterDefs.map((f) => `
      <button type="button" class="ct-fpill${wallPosFilter === f.key ? " is-active" : ""}" data-wl-filter="${f.key}">
        ${escHtml(f.label)} <span class="tabular">${counts[f.key] || 0}</span>
      </button>
    `).join("");

    const listHtml = items.length ? items.map((p) => {
      const selected = !isMobile && wallSelectedPosKey === p.key;
      const inlineKline = selected ? `
        <div class="ct-kline-inline">
          <div class="ct-kline-bar">
            <div class="ct-kline-meta">
              <strong>${escHtml(p.symbol)} 日線 K 線</strong>
              <span class="ct-kline-src tabular" id="wl-kline-src-${escHtml(p.key)}">讀取中...</span>
            </div>
            <button type="button" class="ct-kline-close-btn" data-wl-kline-close="${escHtml(p.key)}">收合 K 線 ✕</button>
          </div>
          <div class="ct-kline-chart-host" id="wl-kline-host-${escHtml(p.key)}"><div class="ct-kline-msg">載入日線 K 線中...</div></div>
          <div class="ct-kline-footer tabular">${klineFooterHtml(p)}</div>
        </div>` : "";

      return `
        <div class="ct-pos-wrap ${p.wrapCls}${selected ? " is-selected" : ""}" data-wl-pos-wrap="${escHtml(p.key)}">
          <button type="button" class="ct-pos-card" data-wl-pos-key="${escHtml(p.key)}" aria-expanded="${selected ? "true" : "false"}">
            <div class="ct-pos-top">
              <div class="ct-pos-id">
                <span class="ct-pos-symbol">${escHtml(p.symbol)}</span>
                <span class="ct-side-tag ${p.tagCls}">${escHtml(p.sideLabel)}</span>
                <span class="ct-eng-chip">${escHtml(p.engine_zh)}</span>
                <span class="ct-kline-pill">${selected ? "收合 K 線" : "📈 K 線"}</span>
              </div>
              <div class="ct-pos-pnl tabular">
                <span class="ct-pos-pnl-usd ${ctPnlCls(p.unrealized_pnl_usd)}">${fmtExactUsd(p.unrealized_pnl_usd, true)}</span>
                <span class="ct-pos-pnl-pct ${ctPnlCls(p.unrealized_ret_pct)}">${fmtExactPct(p.unrealized_ret_pct)}</span>
              </div>
            </div>

            <div class="ct-pos-fields ct-pos-fields-wide tabular">
              <div class="ct-pfield"><span>進場時間（台北）</span><strong>${escHtml(fmtShortTaipei(p.entry_taipei || p.entry_utc) || "無資料")}</strong></div>
              <div class="ct-pfield"><span>進場價</span><strong>${fmtExactPrice(p.avg_px)}</strong></div>
              <div class="ct-pfield"><span>標記價</span><strong>${fmtExactPrice(p.last_px)}</strong></div>
              <div class="ct-pfield"><span>停損</span><strong class="${p.stop_px != null ? "ct-neg" : "ct-muted"}">${p.stop_px != null ? fmtExactPrice(p.stop_px) : "無固定停損"}</strong></div>
              <div class="ct-pfield"><span>停利</span><strong class="${p.tp_px != null ? "ct-pos" : "ct-muted"}">${p.tp_px != null ? fmtExactPrice(p.tp_px) : "無固定停利"}</strong></div>
              <div class="ct-pfield"><span>預計出場時間</span><strong>${escHtml(p.exit_rule_zh || "每日 12:00 依規則檢核")}</strong></div>
            </div>

            <div class="ct-pos-reasons">
              <div class="ct-reason-row">
                <span class="ct-reason-k">開倉原因：</span>
                <span class="ct-reason-v">${escHtml(p.why || "無資料")}</span>
              </div>
              <div class="ct-reason-row">
                <span class="ct-reason-k">持倉價值／佔比：</span>
                <span class="ct-reason-v tabular">${fmtExactUsd(p.notional_usd)}（${fmtExactPct(p.weight_pct, false)}）｜${tpSlHtmlForPos(p)}</span>
              </div>
            </div>
          </button>
          ${inlineKline}
        </div>
      `;
    }).join("") : `<div class="ct-empty-state">目前沒有符合條件的持倉。</div>`;

    root.innerHTML = `
      <div class="ct-toolbar">
        <div class="ct-filter-pills" role="group" aria-label="方向篩選">${filterHtml}</div>
        <div class="ct-toolbar-right">
          <span class="ct-kline-hint">點擊任一倉位展開日線 K 線</span>
          <select id="wl-pos-sort" class="ct-select" aria-label="持倉排序">
            <option value="upnl"${wallPosSort === "upnl" ? " selected" : ""}>依未實現盈虧</option>
            <option value="roi"${wallPosSort === "roi" ? " selected" : ""}>依收益率 %</option>
            <option value="value"${wallPosSort === "value" ? " selected" : ""}>依持倉價值</option>
          </select>
        </div>
      </div>
      <div class="ct-pos-list">${listHtml}</div>
    `;

    root.querySelectorAll("[data-wl-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        wallPosFilter = btn.getAttribute("data-wl-filter") || "all";
        wallSelectedPosKey = null;
        wallSelectedStratId = null;
        destroyWallKline();
        renderWallOpenPositions(dash);
        renderOtherStrategyBooks(cachedWallStrategies);
      });
    });

    document.getElementById("wl-pos-sort")?.addEventListener("change", (e) => {
      wallPosSort = e.target.value || "upnl";
      renderWallOpenPositions(dash);
    });

    const byKey = {};
    all.forEach((p) => { byKey[p.key] = p; });

    root.querySelectorAll("[data-wl-pos-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-wl-pos-key");
        const p = byKey[key];
        if (!p) return;
        const mobileNow = window.innerWidth <= 720;
        if (mobileNow) {
          wallSelectedPosKey = key;
          wallSelectedStratId = "crypto-v2-dual";
          openWallPositionKline(p);
          return;
        }
        if (wallSelectedPosKey === key) {
          wallSelectedPosKey = null;
          wallSelectedStratId = null;
          destroyWallKline();
          renderWallOpenPositions(dash);
          return;
        }
        const prevStrat = wallSelectedStratId;
        wallSelectedPosKey = key;
        wallSelectedStratId = "crypto-v2-dual";
        destroyWallKline();
        renderWallOpenPositions(dash);
        if (prevStrat && prevStrat !== "crypto-v2-dual") renderOtherStrategyBooks(cachedWallStrategies);
        openWallPositionKline(p);
      });
    });

    root.querySelectorAll("[data-wl-kline-close]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        wallSelectedPosKey = null;
        wallSelectedStratId = null;
        destroyWallKline();
        renderWallOpenPositions(dash);
      });
    });
  }

  /* ==================== 其餘策略獨立開單總覽（目前持倉 ＋ 歷史倉位 ＋ 點擊看 K 線） ==================== */
  function wallStdWhyOpened(ledger, p) {
    const id = ledger.id;
    const sym = String(p.symbol || "").toUpperCase();
    const eng = (ledger.engines || []).find((e) => e.id === p.engine) || null;
    const sigReason = String(eng?.signal?.reason_zh || "");

    if (id === "us-allweather-dual") {
      if (p.engine === "engine_a") {
        return sym === "BIL"
          ? "5 檔跨資產動能配置引擎目前無合格標的，依規則停泊超短債"
          : "5 檔跨資產動能配置引擎挑出站上 60 日均線的最強 1 檔";
      }
      if (p.engine === "engine_b") {
        return sym === "BIL"
          ? "多指數短期超跌反彈引擎目前無抄底訊號，空手資金停泊超短債"
          : "多指數短期超跌反彈引擎出現急跌抄底訊號買進";
      }
    }
    if (id === "us-allweather-v2") {
      if (p.engine === "engine_trend") {
        return sym === "BIL"
          ? "趨勢引擎合格標的不足，剩餘資金依規則停泊超短債"
          : "趨勢引擎挑出站上 60 日均線的前 2 名";
      }
      if (p.engine === "engine_crash") {
        return (sym === "BIL" || sym === "GLD")
          ? "急跌抄底引擎目前無抄底訊號，空手資金依規則停泊避險"
          : "急跌抄底引擎觸發急跌抄底訊號買進";
      }
    }
    if (id === "cross-market-momentum") {
      if (sym === "BIL") return "跨市場動能主帳目前依風險開關與輪動規則，將閒置額度停泊超短債";
      if (["TLT", "GLD", "DBC"].includes(sym)) return "跨市場動能主帳依風險開關與動能規則入選的防禦／輪動標的";
      return "風險開關開啟，跨市場動能主帳從大池挑出的強勢前 4 名";
    }
    if (id === "defense-first-levered-backup") {
      if (sym === "QLD" || sym === "BTAL") return "防禦優先主帳有防禦標的動能弱於超短債，空出份額依規則轉入備援標的";
      if (sym === "BIL") return "防禦優先主帳依規則停泊超短債";
      return "防禦優先主帳從五大防禦標的排序入選";
    }
    if (id === "us-macro-dynamic") {
      if (sym === "BIL") return "動態宏觀配置主帳中入選標的跌破 126 日均線，該份額依規則改放超短債";
      return "動態宏觀配置主帳從七檔宏觀池挑出的動能前 2 名且站上 126 日均線";
    }
    if (id === "us-inflation-gate-lowcorr") {
      if ((sym === "BIL" || sym === "IEF") && sigReason.includes("閘門關閉")) {
        return "抗通膨債動能未達正值（閘門關閉），依規則轉入避險短債";
      }
      if (sym === "BIL") return "抗通膨閘門主帳合格標的不足 3 檔，剩餘份額依規則停泊超短債";
      return "抗通膨閘門開啟，從合格池挑出的低相關三檔標的";
    }
    if (sigReason) return sigReason;
    return `${p.engine_zh || "策略主帳"}依既有規則持有之部位`;
  }

  function wallStdExitRule(ledger, p) {
    if (p.exit_rule_zh) return p.exit_rule_zh;
    const byEng = (WALL_EXIT_RULES[ledger.id] || {})[p.engine];
    if (byEng) return byEng;
    return "依策略調倉與風控規則自動出場";
  }

  function wallStdBadge(p) {
    const side = String(p.side || "").toUpperCase();
    const sym = String(p.symbol || "").toUpperCase();
    if (side === "SHORT") return { key: "short", label: "做空", tagCls: "ct-side-short", wrapCls: "is-short" };
    if (side === "SPOT") return { key: "spot", label: "現貨", tagCls: "ct-side-spot", wrapCls: "is-spot" };
    if (DEFENSIVE_SYMBOLS.has(sym)) return { key: "defense", label: "避險", tagCls: "ct-side-defense", wrapCls: "is-defense" };
    return { key: "long", label: "做多", tagCls: "ct-side-long", wrapCls: "is-long" };
  }

  function normalizeStdWallPositions(meta, ledger) {
    const rawPos = (ledger.positions || []).filter((p) => String(p.side || "").toUpperCase() !== "CASH" && p.symbol !== "CASH");
    return rawPos.map((p, idx) => {
      const badge = wallStdBadge(p);
      const isCrypto = String(p.symbol || "").toUpperCase().endsWith("USDT") || CRYPTO_SPOT_BASES.has(String(p.symbol || "").toUpperCase());
      return {
        key: `wl-std-${meta.id}-${p.engine || "m"}-${p.symbol}-${idx}`,
        strategyId: meta.id,
        engine: p.engine || "engine_main",
        engine_zh: p.engine_zh || "策略主帳",
        symbol: p.symbol,
        name_zh: p.name_zh || p.symbol,
        side: p.side || "LONG",
        sideKey: badge.key,
        sideLabel: badge.label,
        tagCls: badge.tagCls,
        wrapCls: badge.wrapCls,
        quote_kind: isCrypto ? "spot" : "us",
        avg_px: finiteOrNull(p.avg_px),
        last_px: finiteOrNull(p.last_px),
        notional_usd: finiteOrNull(p.market_value_usd != null ? p.market_value_usd : p.notional_usd),
        weight_pct: finiteOrNull(p.weight_pct),
        unrealized_pnl_usd: finiteOrNull(p.unrealized_pnl_usd),
        unrealized_ret_pct: finiteOrNull(p.unrealized_ret_pct),
        stop_px: finiteOrNull(p.stop_px),
        dist_to_sl_pct: finiteOrNull(p.dist_to_sl_pct),
        entry_date: p.entry_date,
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        why: wallStdWhyOpened(ledger, p),
        exitRule: wallStdExitRule(ledger, p),
      };
    });
  }

  function renderStdStrategyHistoryHtml(ledger) {
    const closedRows = Array.isArray(ledger.closed_positions) ? ledger.closed_positions : [];
    const trades = Array.isArray(ledger.trade_history)
      ? ledger.trade_history
      : (Array.isArray(ledger.trades) ? ledger.trades : []);

    const closedHtml = closedRows.length > 0
      ? `
        <div class="wl-hist-bar">
          <div class="ct-muted" style="font-size:0.82rem;">共 <strong>${closedRows.length}</strong> 筆歷史倉位（直接讀取原始檔；點擊每筆可展開證據）</div>
        </div>
        <div class="ct-hist-list">
          ${closedRows.map((r, idx) => {
            const badge = wallStdBadge(r);
            const isPartial = r.close_type === "PARTIAL";
            const isStop = String(r.close_reason || "").toUpperCase().includes("STOP") || String(r.close_reason_zh || "").includes("停損");
            const closeLabel = isPartial ? "部分平倉" : (isStop ? "全部平倉・停損" : "全部平倉");
            const closeCls = isStop ? "ct-close-stop" : (isPartial ? "ct-close-partial" : "ct-close-full");
            const tid = r.trade_id || `${String(ledger.id || "STRAT").toUpperCase().slice(0, 6)}-${String(closedRows.length - idx).padStart(3, "0")}`;
            const pnlVal = finiteOrNull(r.realized_pnl_usd);
            return `
              <div class="ct-hist-card">
                <div class="ct-hist-row">
                  <div class="ct-hist-cell ct-h-coin">
                    <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                      <span class="aist-id-chip tabular">${escHtml(tid)}</span>
                      <strong class="ct-hist-main">${escHtml(r.name_zh || r.symbol)}</strong>
                      <span class="ct-side-tag ${badge.tagCls}">${escHtml(badge.label)}</span>
                    </div>
                    <span class="ct-hist-sub">${escHtml(r.engine_zh || r.engine || "無資料")}</span>
                  </div>
                  <div class="ct-hist-cell ct-h-type">
                    <span class="ct-close-pill ${closeCls}">${escHtml(closeLabel)}</span>
                    <span class="ct-hist-sub">${escHtml(r.close_reason_zh || r.close_reason || "無資料")}</span>
                  </div>
                  <div class="ct-hist-cell ct-h-px tabular">
                    <span class="ct-hist-main">${fmtExactPrice(r.entry_px)} → ${fmtExactPrice(r.exit_px)}</span>
                    <span class="ct-hist-sub">進場價 → 出場價</span>
                  </div>
                  <div class="ct-hist-cell ct-h-pnl is-right tabular">
                    <span class="ct-hist-main ${pnlVal == null ? "recon-danger" : ctPnlCls(pnlVal)}">${pnlVal == null ? "無資料" : fmtExactUsd(pnlVal, true)}</span>
                    <span class="ct-hist-sub ${ctPnlCls(r.realized_ret_pct)}">${r.realized_ret_pct != null ? fmtExactPct(r.realized_ret_pct) : "無資料"}</span>
                  </div>
                  <div class="ct-hist-cell ct-h-time is-right tabular">
                    <span class="ct-hist-main">${escHtml(r.exit_taipei || fmtShortTaipei(r.exit_utc) || "無資料")}</span>
                    <span class="ct-hist-sub">出場時間（進場：${escHtml(r.entry_taipei || fmtShortTaipei(r.entry_utc) || "無資料")}）</span>
                  </div>
                </div>
                <details class="ct-evidence-fold">
                  <summary>展開交易證據與原始欄位</summary>
                  <div class="ct-evidence-grid tabular">
                    <div><span>平倉數量</span><strong>${fmtRawNum(r.closed_qty != null ? r.closed_qty : r.qty)}</strong></div>
                    <div><span>進場名目</span><strong>${r.entry_notional_usd != null ? fmtExactUsd(r.entry_notional_usd) : "無資料"}</strong></div>
                    <div><span>平倉名目</span><strong>${r.closed_notional_usd != null ? fmtExactUsd(r.closed_notional_usd) : "無資料"}</strong></div>
                    <div><span>賣出成本</span><strong>${r.fee_usd != null ? fmtExactUsd(r.fee_usd) : "無資料"}</strong></div>
                    <div><span>進場時間</span><strong>${escHtml(r.entry_taipei || fmtShortTaipei(r.entry_utc) || "無資料")}</strong></div>
                    <div><span>出場時間</span><strong>${escHtml(r.exit_taipei || fmtShortTaipei(r.exit_utc) || "無資料")}</strong></div>
                  </div>
                </details>
              </div>
            `;
          }).join("")}
        </div>
      `
      : `<div class="ct-empty-state">無資料（目前沒有歷史倉位）</div>`;

    const tradesFoldHtml = trades.length > 0
      ? `
        <details class="ct-adv-fold wl-trades-fold" style="margin-top:14px;">
          <summary>
            <span>查看全部成交紀錄（${trades.length} 筆）</span>
            <span style="font-size:0.76rem;color:#38bdf8;">展開 / 收合</span>
          </summary>
          <div class="table-wrap" style="margin-top:10px;">
            <table class="ct-adv-table">
              <thead>
                <tr>
                  <th>日期</th>
                  <th>引擎</th>
                  <th>標的</th>
                  <th>方向</th>
                  <th>數量</th>
                  <th>成交價</th>
                  <th>成交額</th>
                  <th>已實現損益</th>
                  <th>原因</th>
                </tr>
              </thead>
              <tbody>
                ${trades.map((t) => `
                  <tr>
                    <td>${escHtml(t.date || fmtShortTaipei(t.ts_utc))}</td>
                    <td>${escHtml(t.engine_zh || t.engine || "--")}</td>
                    <td><strong>${escHtml(t.name_zh || t.symbol || "--")}</strong></td>
                    <td>${escHtml(t.side_zh || t.side || "--")}</td>
                    <td>${fmtRawNum(t.qty)}</td>
                    <td>${fmtExactPrice(t.price)}</td>
                    <td>${fmtExactUsd(t.notional_usd)}</td>
                    <td class="${ctPnlCls(t.realized_pnl_usd)}">${fmtExactUsd(t.realized_pnl_usd, true)}</td>
                    <td class="wrap">${escHtml(t.reason_zh || "--")}</td>
                  </tr>
                `).join("")}
              </tbody>
            </table>
          </div>
        </details>
      `
      : "";

    return `${closedHtml}${tradesFoldHtml}`;
  }

  function renderOtherStrategyBooks(wallStrategies = cachedWallStrategies) {
    const root = document.getElementById("wl-other-strategies-root");
    if (!root) return;

    const others = (wallStrategies || []).filter((item) => item.meta && item.meta.adapter !== "crypto_v2_dashboard");
    if (!others.length) {
      root.innerHTML = "";
      return;
    }

    const isMobile = window.innerWidth <= 720;
    const allPosByKey = {};

    root.innerHTML = others.map((item) => {
      const meta = item.meta;
      const ledger = item.data;
      const stratName = meta.name_zh || ledger?.name_zh || meta.id;
      const av = WALL_AVATAR_META[meta.id] || { avatar: "策略", avCls: "av-us" };
      const tags = (meta.market_tags_zh || ledger?.market_tags_zh || []).map((t) => `<span class="ct-mtag">${escHtml(t)}</span>`).join("");

      if (!ledger) {
        return `
          <section class="ct-book-card wl-strat-book" id="wl-strat-book-${escHtml(meta.id)}" data-strategy-id="${escHtml(meta.id)}">
            <div class="wl-book-header">
              <div class="wl-book-head-left">
                <span class="ct-trader-avatar ${av.avCls}" aria-hidden="true">${escHtml(av.avatar)}</span>
                <div class="wl-book-title-wrap">
                  <h2 class="wl-book-name">${escHtml(stratName)}</h2>
                  <div class="ct-market-tags">${tags}</div>
                </div>
              </div>
              <div class="wl-book-head-right">
                <a class="ct-back-btn" href="#/strategies/${encodeURIComponent(meta.id)}">策略詳情 →</a>
              </div>
            </div>
            <div class="ct-book-body">
              <div class="ct-empty-state">資料暫時無法讀取${item.error ? `（${escHtml(item.error)}）` : ""}</div>
            </div>
          </section>
        `;
      }

      const activeTab = wallStratTabs[meta.id] || "open";
      const opens = normalizeStdWallPositions(meta, ledger);
      opens.forEach((p) => { allPosByKey[p.key] = p; });
      const closedCount = Array.isArray(ledger.closed_positions) ? ledger.closed_positions.length : 0;
      const updatedStr = ledger.updated_at_taipei || fmtTaipei(ledger.updated_at_utc) || "--";

      const openCardsHtml = opens.length ? opens.map((p) => {
        const selected = !isMobile && wallSelectedPosKey === p.key;
        const inlineKline = selected ? `
          <div class="ct-kline-inline">
            <div class="ct-kline-bar">
              <div class="ct-kline-meta">
                <strong>${escHtml(p.name_zh || p.symbol)} 日線 K 線</strong>
                <span class="ct-kline-src tabular" id="wl-kline-src-${escHtml(p.key)}">讀取中...</span>
              </div>
              <button type="button" class="ct-kline-close-btn" data-wl-std-kline-close="${escHtml(p.key)}">收合 K 線 ✕</button>
            </div>
            <div class="ct-kline-chart-host" id="wl-kline-host-${escHtml(p.key)}"><div class="ct-kline-msg">載入日線 K 線中...</div></div>
            <div class="ct-kline-footer tabular">${klineFooterHtml(p)}</div>
          </div>` : "";

        const openTimeDisplay = p.entry_taipei || (p.entry_date ? String(p.entry_date).replace(/-/g, "/") : fmtShortTaipei(p.entry_utc));
        return `
          <div class="ct-pos-wrap ${p.wrapCls}${selected ? " is-selected" : ""}" data-wl-pos-wrap="${escHtml(p.key)}">
            <button type="button" class="ct-pos-card" data-wl-std-pos-key="${escHtml(p.key)}" aria-expanded="${selected ? "true" : "false"}">
              <div class="ct-pos-top">
                <div class="ct-pos-id">
                  <span class="ct-pos-symbol">${escHtml(p.name_zh || p.symbol)}</span>
                  <span class="ct-side-tag ${p.tagCls}">${escHtml(p.sideLabel)}</span>
                  <span class="ct-eng-chip">${escHtml(p.engine_zh)}</span>
                  <span class="ct-kline-pill">${selected ? "收合 K 線" : "📈 K 線"}</span>
                </div>
                <div class="ct-pos-pnl tabular">
                  <span class="ct-pos-pnl-usd ${ctPnlCls(p.unrealized_pnl_usd)}">${fmtExactUsd(p.unrealized_pnl_usd, true)}</span>
                  <span class="ct-pos-pnl-pct ${ctPnlCls(p.unrealized_ret_pct)}">${fmtExactPct(p.unrealized_ret_pct)}</span>
                </div>
              </div>

              <div class="ct-pos-fields ct-pos-fields-wide tabular">
                <div class="ct-pfield"><span>進場時間</span><strong>${escHtml(openTimeDisplay || "無資料")}</strong></div>
                <div class="ct-pfield"><span>進場價</span><strong>${fmtExactPrice(p.avg_px)}</strong></div>
                <div class="ct-pfield"><span>標記價</span><strong>${fmtExactPrice(p.last_px)}</strong></div>
                <div class="ct-pfield"><span>停損</span><strong class="${p.stop_px != null ? "ct-neg" : "ct-muted"}">${p.stop_px != null ? fmtExactPrice(p.stop_px) : "無固定停損"}</strong></div>
                <div class="ct-pfield"><span>停利</span><strong class="${p.tp_px != null ? "ct-pos" : "ct-muted"}">${p.tp_px != null ? fmtExactPrice(p.tp_px) : "無固定停利"}</strong></div>
                <div class="ct-pfield"><span>預計出場時間</span><strong>${escHtml(p.exit_rule_zh || "美股收盤依規則換倉")}</strong></div>
              </div>

              <div class="ct-pos-reasons">
                <div class="ct-reason-row">
                  <span class="ct-reason-k">開倉原因：</span>
                  <span class="ct-reason-v">${escHtml(p.why || "無資料")}</span>
                </div>
                <div class="ct-reason-row">
                  <span class="ct-reason-k">持倉價值／佔比：</span>
                  <span class="ct-reason-v tabular">${fmtExactUsd(p.notional_usd)}（${fmtExactPct(p.weight_pct, false)}）｜${tpSlHtmlForPos(p)}</span>
                </div>
              </div>
            </button>
            ${inlineKline}
          </div>
        `;
      }).join("") : `<div class="ct-empty-state">無資料（目前沒有持倉）</div>`;

      const stdAuditHtml = window.SignalDeskReconcile
        ? window.SignalDeskReconcile.renderAuditStripHtml({
            nature_zh: "紙上模擬，沒有在交易所下單",
            source_branch: "data",
            source_path: meta.source_file || `strategies/${meta.id}.json`,
            reconcile: ledger._reconcile || window.SignalDeskReconcile.reconcileStandardAccount(ledger, null),
          })
        : "";

      return `
        <section class="ct-book-card wl-strat-book" id="wl-strat-book-${escHtml(meta.id)}" data-strategy-id="${escHtml(meta.id)}" aria-label="${escHtml(stratName)}目前持倉與歷史倉位">
          <div class="wl-book-header">
            <div class="wl-book-head-left">
              <span class="ct-trader-avatar ${av.avCls}" aria-hidden="true">${escHtml(av.avatar)}</span>
              <div class="wl-book-title-wrap">
                <div class="wl-book-title-row">
                  <h2 class="wl-book-name">${escHtml(stratName)}</h2>
                  <span class="ct-status-dot-pill"><span class="ct-dot"></span>紙上模擬</span>
                </div>
                <div class="ct-market-tags">${tags}</div>
              </div>
            </div>
            <div class="wl-book-head-right">
              <div class="wl-book-metrics tabular">
                <div class="wl-bmetric"><span>帳戶淨值</span><strong>${fmtUsd(ledger.equity_usd, 2)}</strong></div>
                <div class="wl-bmetric"><span>累計損益</span><strong class="${ctPnlCls(ledger.pnl_usd)}">${fmtSignedUsd(ledger.pnl_usd, 2)}</strong></div>
                <div class="wl-bmetric"><span>報酬率</span><strong class="${ctPnlCls(ledger.return_pct)}">${fmtPct(ledger.return_pct)}</strong></div>
                <div class="wl-bmetric"><span>最大回撤</span><strong>${ledger.max_drawdown_pct != null ? (Number(Math.abs(Number(ledger.max_drawdown_pct)).toFixed(2)) === 0 ? "0.00%" : `-${Math.abs(Number(ledger.max_drawdown_pct)).toFixed(2)}%`) : "無資料"}</strong></div>
                <div class="wl-bmetric"><span>持倉數</span><strong>${opens.length} 筆</strong></div>
                <div class="wl-bmetric"><span>最後更新（台北）</span><strong>${escHtml(updatedStr)}</strong></div>
              </div>
              <a class="ct-back-btn" href="#/strategies/${encodeURIComponent(meta.id)}">策略詳情 →</a>
            </div>
          </div>
          <div class="wl-book-audit-pad">${stdAuditHtml}</div>

          <div class="ct-book-tabs">
            <div class="ct-book-tab-group" role="tablist">
              <button type="button" class="ct-tab-btn${activeTab === "open" ? " is-active" : ""}" data-wl-std-tab="open" data-strat-id="${escHtml(meta.id)}" role="tab" aria-selected="${activeTab === "open" ? "true" : "false"}">
                目前持倉 <span class="ct-tab-num tabular">${opens.length}</span>
              </button>
              <button type="button" class="ct-tab-btn${activeTab === "history" ? " is-active" : ""}" data-wl-std-tab="history" data-strat-id="${escHtml(meta.id)}" role="tab" aria-selected="${activeTab === "history" ? "true" : "false"}">
                歷史倉位 <span class="ct-tab-num tabular">${closedCount}</span>
              </button>
            </div>
            <span class="ct-book-quote-note tabular">點擊任一倉位展開日線 K 線</span>
          </div>

          <div class="ct-book-body${activeTab !== "open" ? " hidden" : ""}">
            <div class="ct-pos-list">${openCardsHtml}</div>
          </div>

          <div class="ct-book-body${activeTab !== "history" ? " hidden" : ""}">
            ${renderStdStrategyHistoryHtml(ledger)}
          </div>
        </section>
      `;
    }).join("");

    // 綁定各策略頁籤切換
    root.querySelectorAll("[data-wl-std-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sid = btn.getAttribute("data-strat-id");
        const nextTab = btn.getAttribute("data-wl-std-tab") || "open";
        if (!sid || wallStratTabs[sid] === nextTab) return;
        wallStratTabs[sid] = nextTab;
        if (nextTab !== "open" && wallSelectedStratId === sid) {
          wallSelectedPosKey = null;
          wallSelectedStratId = null;
          destroyWallKline();
        }
        renderOtherStrategyBooks(cachedWallStrategies);
      });
    });

    // 綁定點擊持倉展開 K 線
    root.querySelectorAll("[data-wl-std-pos-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-wl-std-pos-key");
        const p = allPosByKey[key];
        if (!p) return;
        const mobileNow = window.innerWidth <= 720;
        if (mobileNow) {
          wallSelectedPosKey = key;
          wallSelectedStratId = p.strategyId;
          openWallPositionKline(p);
          return;
        }
        if (wallSelectedPosKey === key) {
          wallSelectedPosKey = null;
          wallSelectedStratId = null;
          destroyWallKline();
          renderOtherStrategyBooks(cachedWallStrategies);
          return;
        }
        const prevStrat = wallSelectedStratId;
        wallSelectedPosKey = key;
        wallSelectedStratId = p.strategyId;
        destroyWallKline();
        if (prevStrat === "crypto-v2-dual" && cachedDash) renderWallOpenPositions(cachedDash);
        renderOtherStrategyBooks(cachedWallStrategies);
        openWallPositionKline(p);
      });
    });

    root.querySelectorAll("[data-wl-std-kline-close]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        wallSelectedPosKey = null;
        wallSelectedStratId = null;
        destroyWallKline();
        renderOtherStrategyBooks(cachedWallStrategies);
      });
    });
  }

  /* ==================== 歷史倉位（含 V2 已平倉卡片 ＋ V1 封存摺疊區） ==================== */
  function renderV2ClosedPositions(dash) {
    const cardsBox = document.getElementById("v2-closed-positions-cards");
    const tbody = document.getElementById("v2-closed-positions-tbody");
    const badgeEl = document.getElementById("v2-closed-count-badge");
    const tabCountEl = document.getElementById("wl-closed-count");
    const summaryBar = document.getElementById("v2-closed-summary-bar");
    if (!cardsBox && !tbody) return;

    const allRows = Array.isArray(dash?.closed_positions) ? dash.closed_positions : [];
    const filtered = allRows.filter((r) => {
      if (closedEngFilter === "engine1") return r.engine === "engine1";
      if (closedEngFilter === "engine2") return String(r.engine || "").startsWith("engine2");
      return true;
    });

    if (tabCountEl) tabCountEl.textContent = String(allRows.length);
    if (badgeEl) badgeEl.textContent = `12/19 起已平倉 ${allRows.length} 筆`;

    if (summaryBar) {
      if (allRows.length === 0) {
        summaryBar.innerHTML = "V2 自 <strong>2026/12/19</strong> 啟動，目前尚無已平倉倉位。";
      } else {
        const wins = filtered.filter((r) => finiteOrNull(r.realized_pnl_usd) != null && Number(r.realized_pnl_usd) > 0).length;
        const losses = filtered.filter((r) => finiteOrNull(r.realized_pnl_usd) != null && Number(r.realized_pnl_usd) < 0).length;
        const nullCnt = filtered.filter((r) => finiteOrNull(r.realized_pnl_usd) == null).length;
        const validCnt = filtered.length - nullCnt;
        const winRate = validCnt ? ((wins / validCnt) * 100).toFixed(1) : "0.0";
        const netPnl = filtered.reduce((acc, r) => acc + (finiteOrNull(r.realized_pnl_usd) || 0), 0);
        const day1Real = dash?.summary?.since_day1_realized_pnl_usd;
        const rec = dash?._reconcile;
        const bad = rec && !rec.ok;
        summaryBar.innerHTML =
          `<strong>12/19 起平倉列表</strong>共 <strong>${filtered.length}</strong> 筆（獲利 ${wins} ／ 虧損 ${losses}${nullCnt ? ` ／ <span class="recon-danger">無資料 ${nullCnt}</span>` : ""}，勝率 ${winRate}%，列表加總 <strong class="${ctPnlCls(netPnl)}">${fmtSignedUsd(netPnl)}</strong>；11/16 至 12/19 紀錄見下方摺疊區）｜` +
          `<strong>帳戶自 11/16 起已實現收益</strong>：<strong class="${bad ? "recon-danger" : ctPnlCls(day1Real)}">${fmtSignedUsd(day1Real)}${bad ? "（與逐筆加總對帳異常）" : ""}</strong>`;
      }
    }

    if (cardsBox) {
      if (!filtered.length) {
        cardsBox.innerHTML = `<div class="ct-empty-state">${allRows.length === 0 ? "無資料（目前尚無已平倉紀錄）" : "此篩選條件下尚無已平倉紀錄。"}</div>`;
      } else {
        cardsBox.innerHTML = filtered.map((r, idx) => {
          const isShort = r.side === "SHORT";
          const isSpot = r.side === "SPOT" || String(r.side_zh || "").includes("現貨");
          const isCarry = r.side === "CARRY" || String(r.side_zh || "").includes("套利");
          const sideCls = isShort ? "ct-side-short" : (isCarry ? "ct-side-carry" : (isSpot ? "ct-side-spot" : "ct-side-long"));
          const sideLabel = isShort ? "做空" : (isCarry ? "套利收息" : (isSpot ? "現貨" : "做多"));
          const isPartial = r.close_type === "PARTIAL" || String(r.close_reason || "").includes("TRIM");
          const isStop = String(r.close_reason || "").includes("STOP") || String(r.close_reason_zh || "").includes("停損");
          const closeLabel = isPartial ? "部分平倉" : (isStop ? "全部平倉・停損" : "全部平倉");
          const closeCls = isStop ? "ct-close-stop" : (isPartial ? "ct-close-partial" : "ct-close-full");
          const engPrefix = r.engine === "engine1" ? "V2-E1" : (r.engine === "engine2_carry" ? "V2-CA" : "V2-E2");
          const tid = r.trade_id || `${engPrefix}-${String(filtered.length - idx).padStart(3, "0")}`;
          const pnlVal = finiteOrNull(r.realized_pnl_usd);

          return `
            <div class="ct-hist-card${pnlVal == null ? " is-recon-fail" : ""}">
              <div class="ct-hist-row">
                <div class="ct-hist-cell ct-h-coin">
                  <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
                    <span class="aist-id-chip tabular">${escHtml(tid)}</span>
                    <strong class="ct-hist-main">${escHtml(r.symbol)}</strong>
                    <span class="ct-side-tag ${sideCls}">${escHtml(sideLabel)}</span>
                  </div>
                  <span class="ct-hist-sub">${escHtml(r.engine_zh || r.engine)}</span>
                </div>

                <div class="ct-hist-cell ct-h-type">
                  <span class="ct-close-pill ${closeCls}">${escHtml(closeLabel)}</span>
                  <span class="ct-hist-sub">${escHtml(r.close_reason_zh || actionZh(r.close_reason))}</span>
                </div>

                <div class="ct-hist-cell ct-h-px tabular">
                  <span class="ct-hist-main">${fmtPrice(r.entry_px)} → ${fmtPrice(r.exit_px)}</span>
                  <span class="ct-hist-sub">進場價 → 出場價</span>
                </div>

                <div class="ct-hist-cell ct-h-pnl is-right tabular">
                  <span class="ct-hist-main ${pnlVal == null ? "recon-danger" : ctPnlCls(pnlVal)}">${pnlVal == null ? "無資料（原檔缺值）" : fmtSignedUsd(pnlVal)}</span>
                  <span class="ct-hist-sub ${ctPnlCls(r.realized_ret_pct)}">${r.realized_ret_pct != null ? fmtPct(r.realized_ret_pct) : "無資料"}</span>
                </div>

                <div class="ct-hist-cell ct-h-time is-right tabular">
                  <span class="ct-hist-main">${escHtml(fmtShortTaipei(r.exit_taipei || r.exit_utc))}</span>
                  <span class="ct-hist-sub">進場 ${escHtml(fmtShortTaipei(r.entry_taipei || r.entry_utc) || "無資料")}</span>
                </div>
              </div>
              <details class="ct-evidence-fold">
                <summary>展開交易證據與原始欄位</summary>
                <div class="ct-evidence-grid tabular">
                  <div><span>進場時間（台北）</span><strong>${escHtml(r.entry_taipei || fmtTaipei(r.entry_utc) || "無資料")}</strong></div>
                  <div><span>出場時間（台北）</span><strong>${escHtml(r.exit_taipei || fmtTaipei(r.exit_utc) || "無資料")}</strong></div>
                  <div><span>平倉數量</span><strong>${fmtRawNum(r.closed_qty != null ? r.closed_qty : r.qty)}</strong></div>
                  <div><span>持倉天數</span><strong>${r.holding_days != null ? `${r.holding_days} 天` : "無資料"}</strong></div>
                  <div><span>累計資金費</span><strong>${r.funding_pnl_usd != null ? fmtSignedUsd(r.funding_pnl_usd) : "無資料"}</strong></div>
                  <div><span>手續費＋滑價（原檔）</span><strong>${r.total_cost_usd != null ? fmtUsd(r.total_cost_usd, 4) : (r.fee_usd != null ? fmtUsd((Number(r.fee_usd) || 0) + (Number(r.slip_usd) || 0), 4) : "無資料")}</strong></div>
                </div>
              </details>
            </div>
          `;
        }).join("");
      }
    }

    if (tbody) {
      tbody.innerHTML = filtered.map((r) => `
        <tr>
          <td>${escHtml(r.symbol)}</td>
          <td>${escHtml(r.engine_zh || r.engine)}</td>
          <td>${escHtml(r.side_zh || r.side)}</td>
          <td>${fmtPrice(r.entry_px)}</td>
          <td>${fmtPrice(r.exit_px)}</td>
          <td>${fmtHoldDays(r.holding_days)}</td>
          <td>${escHtml(r.close_reason_zh || actionZh(r.close_reason))}</td>
          <td>${fmtSignedUsd(r.realized_pnl_usd)} (${fmtPct(r.realized_ret_pct)})</td>
        </tr>`).join("");
    }
  }

  /* ==================== 進階資料：引擎一／引擎二詳細面板（收在頁底摺疊區） ==================== */
  function renderMomentumBoardRows(board) {
    if (!Array.isArray(board) || !board.length) {
      return { html: '<tr><td colspan="9" class="muted center">尚未產生前 40 大漲跌幅與選幣榜資料。</td></tr>', hiddenCount: 0, total: 0 };
    }
    const total = board.length;
    let displayRows = [];
    let hiddenCount = 0;

    if (momentumBoardExpanded || total <= 16) {
      displayRows = board.map((r) => ({ type: "row", data: r }));
    } else {
      const topRows = board.filter((r) => r.selection_tag === "LONG_TOP8");
      const botRows = board.filter((r) => r.selection_tag === "SHORT_BOTTOM8");
      if (topRows.length > 0 && botRows.length > 0) {
        const pickedSyms = new Set([...topRows.map((r) => r.symbol), ...botRows.map((r) => r.symbol)]);
        hiddenCount = Math.max(0, total - pickedSyms.size);
        displayRows = [
          ...topRows.map((r) => ({ type: "row", data: r })),
          ...(hiddenCount > 0 ? [{ type: "divider", count: hiddenCount }] : []),
          ...botRows.map((r) => ({ type: "row", data: r })),
        ];
      } else {
        displayRows = board.slice(0, 16).map((r) => ({ type: "row", data: r }));
        hiddenCount = Math.max(0, total - 16);
      }
    }

    const html = displayRows.map((item) => {
      if (item.type === "divider") {
        return `<tr class="v2-board-divider"><td colspan="9" class="muted center">⋯ 中間觀望／排除共 ${item.count} 檔已收合 ⋯</td></tr>`;
      }
      const r = item.data;
      const rowCls =
        r.selection_tag === "LONG_TOP8" ? "v2-row-long" :
        r.selection_tag === "SHORT_BOTTOM8" ? "v2-row-short" :
        r.selection_tag === "EXCLUDED" ? "v2-row-excluded" : "";
      const tagPill =
        r.selection_tag === "LONG_TOP8" ? '<span class="pill pill-ok">前 8 強做多</span>' :
        r.selection_tag === "SHORT_BOTTOM8" ? '<span class="pill pill-fail">後 8 弱放空</span>' :
        r.selection_tag === "EXCLUDED" ? `<span class="pill pill-warn">${escHtml(r.selection_tag_zh || "排除")}</span>` :
        '<span class="pill pill-neutral">觀望</span>';
      const heldTag = r.held_side === "LONG"
        ? '<span class="v2-held-tag v2-held-long">持多</span>'
        : r.held_side === "SHORT"
        ? '<span class="v2-held-tag v2-held-short">持空</span>'
        : "";
      const zStr = r.momentum_z != null ? `${Number(r.momentum_z) >= 0 ? "+" : ""}${Number(r.momentum_z).toFixed(2)}` : "--";
      const sqCls = r.squeeze_status === "pass" ? "muted" : "chg-down";

      return `
        <tr class="${rowCls}">
          <td><strong>#${r.rank}</strong></td>
          <td><strong>${escHtml(r.symbol)}</strong> ${heldTag}<div class="muted" style="font-size:11px;">${fmtPrice(r.price)}</div></td>
          <td class="${pnlClass(r.change_24h_pct)}">${fmtPct(r.change_24h_pct)}</td>
          <td class="${pnlClass(r.ret_14d_pct)}">${fmtPct(r.ret_14d_pct)}</td>
          <td class="${pnlClass(r.ret_28d_pct)}">${fmtPct(r.ret_28d_pct)}</td>
          <td class="${pnlClass(r.ret_60d_pct)}">${fmtPct(r.ret_60d_pct)}</td>
          <td class="${pnlClass(r.momentum_z)}"><strong>${zStr}</strong></td>
          <td class="${sqCls}" style="font-size:0.82rem;">${escHtml(r.squeeze_status_zh || "通過")}</td>
          <td>${tagPill}</td>
        </tr>`;
    }).join("");

    return { html, hiddenCount, total };
  }

  function renderEngine1Panel(e1, momentumBoard) {
    const root = document.getElementById("v2-engine1-detail");
    if (!root || !e1) return;

    const volDesc = e1.ref_vol_28d_pct != null
      ? `${e1.week_leverage.toFixed(2)}x（過去 28 日年化波動 ${e1.ref_vol_28d_pct.toFixed(1)}%，目標 20%）`
      : `${e1.week_leverage.toFixed(2)}x（28 日暖身期第 ${e1.vol_warmup_days} 天）`;

    const boardRes = renderMomentumBoardRows(momentumBoard);
    const toggleBtnHtml = boardRes.total > 16
      ? `<button id="v2-momentum-toggle-btn" class="btn btn-sm" type="button">${momentumBoardExpanded ? "收合為前 8 強＋後 8 弱（16 檔）" : `展開全部 ${boardRes.total} 檔`}</button>`
      : "";

    const tradeRows = (e1.recent_trades || []).slice(0, 20).map((t) => `
      <tr>
        <td>${escHtml(fmtTaipei(t.ts_utc))}</td>
        <td><strong>${escHtml(t.symbol)}</strong></td>
        <td>${escHtml(actionZh(t.action))}</td>
        <td>${fmtPrice(t.exec_px || t.fill_px)}</td>
        <td>${fmtUsd(t.turnover_usd)}</td>
        <td class="muted">${fmtUsd((Number(t.fee_usd) || 0) + (Number(t.slip_usd) || 0), 4)}</td>
      </tr>`).join("") || '<tr><td colspan="6" class="muted center">尚無交易紀錄。</td></tr>';

    const fundRows = (e1.recent_funding || []).slice(0, 15).map((f) => `
      <tr>
        <td>${escHtml(fmtTaipei(f.ts_utc))}</td>
        <td><strong>${escHtml(f.symbol)}</strong> (${f.side === "LONG" ? "多" : "空"})</td>
        <td>${(Number(f.funding_rate) * 100).toFixed(4)}%</td>
        <td class="${pnlClass(f.funding_pnl_usd)}">${fmtSignedUsd(f.funding_pnl_usd, 4)}</td>
      </tr>`).join("") || '<tr><td colspan="4" class="muted center">尚無資金費率紀錄。</td></tr>';

    root.innerHTML = `
      <div class="v2-kv-grid">
        <div class="v2-kv"><span>目前動態倍數</span><strong>${escHtml(volDesc)}</strong></div>
        <div class="v2-kv"><span>多單 / 空單名目</span><strong>${fmtUsd(e1.long_notional_usd)} / ${fmtUsd(e1.short_notional_usd)}（${e1.n_long} 多 / ${e1.n_short} 空）</strong></div>
        <div class="v2-kv"><span>累計資費損益</span><strong class="${pnlClass(e1.cum_funding_pnl_usd)}">${fmtSignedUsd(e1.cum_funding_pnl_usd, 4)}</strong></div>
        <div class="v2-kv"><span>累計手續費 / 滑價</span><strong>${fmtUsd(e1.cum_fee_usd, 2)} / ${fmtUsd(e1.cum_slip_usd, 2)}</strong></div>
        <div class="v2-kv"><span>上次每日平滑調倉（台北）</span><strong>${escHtml(e1.last_rebal_taipei)}</strong></div>
        <div class="v2-kv"><span>最大回撤（MDD）</span><strong>${e1.max_drawdown_pct.toFixed(2)}%</strong></div>
      </div>

      <div class="v2-chart-header" style="margin-top:16px;">
        <h4 class="v2-subhead" style="margin:0;">前 40 大 USDT 永續合約漲跌幅與選幣排行榜</h4>
        ${toggleBtnHtml}
      </div>
      <div class="table-wrap">
        <table class="data-table mobile-cards" id="v2-momentum-board-table">
          <thead>
            <tr><th>排名</th><th>幣種 / 現價</th><th>24h</th><th>14d</th><th>28d</th><th>60d</th><th>綜合動能 Z</th><th>軋空過濾</th><th>入選標記</th></tr>
          </thead>
          <tbody>${boardRes.html}</tbody>
        </table>
      </div>

      <details class="v2-holdings-fold" style="margin-top:14px;">
        <summary>檢視引擎一最近交易與資金費率明細</summary>
        <div class="v2-two-col" style="margin-top:10px;">
          <div class="table-wrap"><table class="data-table"><thead><tr><th>台北時間</th><th>標的</th><th>動作</th><th>成交價</th><th>成交額</th><th>成本</th></tr></thead><tbody>${tradeRows}</tbody></table></div>
          <div class="table-wrap"><table class="data-table"><thead><tr><th>台北時間</th><th>標的</th><th>結算費率</th><th>資費損益</th></tr></thead><tbody>${fundRows}</tbody></table></div>
        </div>
      </details>
    `;

    document.getElementById("v2-momentum-toggle-btn")?.addEventListener("click", () => {
      momentumBoardExpanded = !momentumBoardExpanded;
      if (cachedDash) renderEngine1Panel(cachedDash.engine1, cachedDash.engine1_momentum_board);
    });
  }

  function renderEngine2Panel(e2, ma50Board) {
    const root = document.getElementById("v2-engine2-detail");
    if (!root || !e2) return;

    const boardList = Array.isArray(ma50Board) && ma50Board.length
      ? ma50Board
      : (e2.spot_checks || []).map((c, idx) => {
          const px = c.close != null ? Number(c.close) : null;
          const ma = c.ma50 != null ? Number(c.ma50) : null;
          const dist = (px != null && ma != null && ma > 0) ? ((px / ma) - 1) * 100 : null;
          return {
            rank: idx + 1,
            symbol: c.symbol,
            spot_symbol: c.spot_symbol || c.symbol,
            price: px,
            ma50: ma,
            dist_ma50_pct: dist,
            change_24h_pct: null,
            status: c.status === "hold" ? "above_ma50_hold" : c.status === "cash" ? "below_ma50_cash" : "excluded",
            status_zh: c.status === "hold" ? "站上持有" : c.status === "cash" ? "跌破空手" : "風控排除",
            is_held: false,
          };
        });

    const ma50Rows = boardList.length
      ? boardList.map((r) => {
          const stBadge =
            r.status === "above_ma50_hold" ? '<span class="pill pill-ok">站上持有</span>' :
            r.status === "below_ma50_cash" ? '<span class="pill pill-neutral">跌破空手</span>' :
            `<span class="pill pill-warn">${escHtml(r.status_zh || "風控排除")}</span>`;
          const heldTag = r.is_held ? '<span class="v2-held-tag v2-held-long">持有中</span>' : "";
          return `
            <tr>
              <td><strong>#${r.rank}</strong></td>
              <td><strong>${escHtml(r.spot_symbol || r.symbol)}</strong> ${heldTag}</td>
              <td>${r.price != null ? fmtPrice(r.price) : "--"}</td>
              <td class="${pnlClass(r.change_24h_pct)}">${fmtPct(r.change_24h_pct)}</td>
              <td>${r.ma50 != null ? fmtPrice(r.ma50) : "--"}</td>
              <td class="${pnlClass(r.dist_ma50_pct)}"><strong>${fmtPct(r.dist_ma50_pct)}</strong></td>
              <td>${stBadge}</td>
            </tr>`;
        }).join("")
      : '<tr><td colspan="7" class="muted center">尚無前 10 大現貨 50 日均線資料。</td></tr>';

    const spotPct = Math.max(0, Math.min(100, Number(e2.spot_pct_equity || 0)));
    const carryPct = Math.max(0, Math.min(100 - spotPct, Number(e2.carry_pct_equity || 0)));
    const cashPct = Math.max(0, 100 - spotPct - carryPct);

    root.innerHTML = `
      <div class="v2-alloc-bar-wrap">
        <div class="v2-alloc-bar">
          <div class="v2-alloc-seg v2-alloc-spot" style="width:${spotPct.toFixed(1)}%"></div>
          <div class="v2-alloc-seg v2-alloc-carry" style="width:${carryPct.toFixed(1)}%"></div>
          <div class="v2-alloc-seg v2-alloc-cash" style="width:${cashPct.toFixed(1)}%"></div>
        </div>
        <div class="v2-alloc-legend">
          <span><i class="v2-dot" style="background:#34d399;"></i> 現貨：<strong>${spotPct.toFixed(1)}%</strong>（${fmtUsd(e2.spot_notional_usd)}）</span>
          <span><i class="v2-dot" style="background:#38bdf8;"></i> 套利：<strong>${carryPct.toFixed(1)}%</strong>（${fmtUsd(e2.carry_notional_usd)}）</span>
          <span><i class="v2-dot" style="background:#64748b;"></i> 現金：<strong>${cashPct.toFixed(1)}%</strong>（${fmtUsd(e2.free_cash_usd)}）</span>
        </div>
      </div>

      <h4 class="v2-subhead" style="margin-top:14px;">前 10 大主流現貨 vs 50 日均線狀態表</h4>
      <div class="table-wrap">
        <table class="data-table mobile-cards" id="v2-ma50-board-table">
          <thead><tr><th>排名</th><th>幣種</th><th>現價</th><th>24h</th><th>50 日均線</th><th>距離 50MA %</th><th>狀態</th></tr></thead>
          <tbody>${ma50Rows}</tbody>
        </table>
      </div>
    `;
  }

  /* ==================== V1 封存歷史已平倉明細（保留在歷史倉位摺疊區） ==================== */
  function renderV1ArchivedClosedPositions() {
    const tbody = document.getElementById("v1-closed-positions-tbody");
    const summaryBar = document.getElementById("v1-closed-summary-bar");
    const foldSummary = document.getElementById("v1-closed-history-summary");
    if (!tbody) return;

    const report = cachedV1Report;
    const allTrades = Array.isArray(cachedV1Trades) ? cachedV1Trades : [];
    const bySig = new Map();
    for (const tr of allTrades) {
      if (tr && tr.signal_id) bySig.set(tr.signal_id, tr);
    }

    const settledList = Array.isArray(report?.settled_trades) ? report.settled_trades : [];
    const settledCnt = settledList.length || Number(cachedDash?.v1_handoff?.v1_settled_positions_count || 33);
    if (foldSummary) foldSummary.textContent = `查看 11/16 至 12/19 已平倉紀錄（${settledCnt} 筆結算明細）`;

    if (!report && !allTrades.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="ct-muted center">暫時無法讀取舊版封存檔案，請稍後重新整理。</td></tr>';
      return;
    }

    let rows = [];
    if (v1ClosedMode === "settled" && settledList.length) {
      rows = settledList.map((st) => {
        const orig = bySig.get(st.signal_id) || {};
        const entryUtc = orig.entered_at_utc || orig.published_at_utc || null;
        const exitUtc = st.closed_at_utc || report?.settled_at_utc || null;
        const entryPx = Number(st.avg_entry_price || orig.avg_entry_price || 0);
        const exitPx = Number(st.exec_exit_price || st.market_price || orig.exit_price || 0);
        const qty = Number(st.qty || orig.initial_filled_qty || 0);
        const pnl = Number(st.total_trade_realized_pnl_usd ?? orig.realized_pnl_usd ?? 0);
        const notl = Number(orig.planned_notional_usd || (qty * entryPx));
        return {
          strategy: st.strategy || orig.strategy || "--",
          symbol: st.symbol || orig.symbol || "--",
          direction: String(st.direction || orig.direction || "").toLowerCase(),
          entryUtc, entryPx, exitUtc, exitPx,
          holdDays: calcHoldingDays(entryUtc, exitUtc),
          reason: st.exit_reason || orig.exit_reason || "strategy_retired",
          pnl, retPct: notl > 1e-9 ? (pnl / notl * 100.0) : null,
        };
      });
    } else {
      rows = allTrades
        .filter((tr) => tr && String(tr.state || "").toLowerCase() === "closed")
        .map((tr) => {
          const entryUtc = tr.entered_at_utc || tr.published_at_utc || null;
          const exitUtc = tr.closed_at_utc || null;
          const entryPx = Number(tr.avg_entry_price || tr.entry_price || 0);
          const exitPx = Number(tr.exit_price || 0);
          const qty = Number(tr.initial_filled_qty || 0);
          const pnl = Number(tr.realized_pnl_usd ?? 0);
          const notl = Number(tr.planned_notional_usd || (qty * entryPx));
          return {
            strategy: tr.strategy || "--",
            symbol: tr.symbol || "--",
            direction: String(tr.direction || "").toLowerCase(),
            entryUtc, entryPx, exitUtc, exitPx,
            holdDays: calcHoldingDays(entryUtc, exitUtc),
            reason: tr.exit_reason || "closed",
            pnl, retPct: notl > 1e-9 ? (pnl / notl * 100.0) : null,
          };
        })
        .sort((a, b) => String(b.exitUtc || "").localeCompare(String(a.exitUtc || "")));
    }

    if (summaryBar) {
      const sumPnl = window.SignalDeskReconcile
        ? window.SignalDeskReconcile.decAdd("0", rows.reduce((acc, r) => window.SignalDeskReconcile.decAdd(acc, r.pnl || 0), "0"))
        : rows.reduce((acc, r) => acc + (Number(r.pnl) || 0), 0);
      const wins = rows.filter((r) => Number(r.pnl) > 0).length;
      const losses = rows.filter((r) => Number(r.pnl) < 0).length;
      const v1 = cachedV1Composition || (window.SignalDeskReconcile ? window.SignalDeskReconcile.v1Composition(allTrades, report) : null);
      const v1Tot = v1 && v1ClosedMode === "all"
        ? `｜舊版已實現 <strong class="${ctPnlCls(v1.trade_sum_usd)}">${fmtSignedUsd(v1.trade_sum_usd)}</strong>`
        : "";
      summaryBar.innerHTML = `顯示 <strong>${rows.length}</strong> 筆（獲利 ${wins} / 虧損 ${losses}，合計 <strong class="${ctPnlCls(sumPnl)}">${fmtSignedUsd(sumPnl)}</strong>）${v1Tot}`;
    }

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="ct-muted center">舊版封存中尚無可顯示的已平倉紀錄。</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map((r) => {
      const isLong = r.direction === "long";
      return `
        <tr>
          <td><span class="ct-mtag">${escHtml(r.strategy)}</span></td>
          <td><strong>${escHtml(r.symbol)}</strong></td>
          <td><span class="ct-side-tag ${isLong ? "ct-side-long" : "ct-side-short"}">${isLong ? "做多" : "做空"}</span></td>
          <td><div>${escHtml(fmtShortTaipei(r.entryUtc))}</div><div class="ct-muted">${fmtPrice(r.entryPx)}</div></td>
          <td><div>${escHtml(fmtShortTaipei(r.exitUtc))}</div><div class="ct-muted">${fmtPrice(r.exitPx)}</div></td>
          <td>${r.holdDays != null ? fmtHoldDays(r.holdDays) : "--"}</td>
          <td>${escHtml(actionZh(r.reason))}</td>
          <td class="${ctPnlCls(r.pnl)}"><strong>${fmtSignedUsd(r.pnl)}</strong>${r.retPct != null ? ` (${fmtPct(r.retPct)})` : ""}</td>
        </tr>`;
    }).join("");
  }

  async function loadV1ArchiveIfNeeded() {
    if (v1ArchiveLoaded) { renderV1ArchivedClosedPositions(); return; }
    const tbody = document.getElementById("v1-closed-positions-tbody");
    if (tbody) tbody.innerHTML = '<tr><td colspan="8" class="ct-muted center">正在讀取舊版封存歷史已平倉紀錄...</td></tr>';
    const [report, trades] = await Promise.all([
      fetchJsonWithFallback("archive/v1/v1_settlement_report.json"),
      fetchJsonWithFallback("archive/v1/trades.json"),
    ]);
    cachedV1Report = report;
    cachedV1Trades = trades;
    cachedV1Composition = window.SignalDeskReconcile ? window.SignalDeskReconcile.v1Composition(trades, report) : null;
    v1ArchiveLoaded = Boolean(report || trades);
    renderV1ArchivedClosedPositions();
    if (cachedDash) renderPnlHero(cachedDash);
  }

  /* ==================== 主儀表板彙總渲染 ==================== */
  function renderUpperDashboard(dash) {
    if (!dash) return;
    renderTodaySummary(dash);
    renderPnlHero(dash);

    const s = dash.summary;
    const e1 = dash.engine1;
    const e2 = dash.engine2;
    const h = dash.v1_handoff;

    const elMap = {
      "v2-total-eq": fmtUsd(s.total_equity_usd),
      "v2-total-ret": `V2 起 ${fmtSignedUsd(s.v2_net_pnl_usd)} (${fmtPct(s.v2_return_pct)})｜Day 1 起 ${fmtPct(s.since_day1_return_pct)}`,
      "v2-e1-eq": fmtUsd(e1.equity_usd),
      "v2-e1-sub": `初始 ${fmtUsd(e1.initial_equity_usd)}｜損益 ${fmtSignedUsd(e1.net_pnl_usd)} (${fmtPct(e1.return_pct)})｜MDD ${e1.max_drawdown_pct.toFixed(2)}%`,
      "v2-e2-eq": fmtUsd(e2.equity_usd),
      "v2-e2-sub": `初始 ${fmtUsd(e2.initial_equity_usd)}｜損益 ${fmtSignedUsd(e2.net_pnl_usd)} (${fmtPct(e2.return_pct)})｜MDD ${e2.max_drawdown_pct.toFixed(2)}%`,
      "v2-cost-fund": `資費 ${fmtSignedUsd(s.total_funding_pnl_usd, 2)}｜成本 ${fmtUsd(Number(s.total_fee_usd) + Number(s.total_slip_usd), 2)}`,
      "v2-updated-badge": `台北更新 ${dash.updated_at_taipei}`,
    };
    for (const [id, text] of Object.entries(elMap)) {
      const node = document.getElementById(id);
      if (node) node.textContent = text;
    }

    const retEl = document.getElementById("v2-total-ret");
    if (retEl) retEl.className = `v2-card-sub ${pnlClass(s.v2_net_pnl_usd)}`;

    const v1SummaryEl = document.getElementById("v1-handoff-banner");
    if (v1SummaryEl && h) {
      v1SummaryEl.innerHTML =
        `V1 舊策略已於 <strong>${escHtml(h.v1_settled_taipei)}</strong> 依真實市價結清全部 ${h.v1_settled_positions_count} 筆部位，` +
        `以真實結算淨值 <strong>${fmtUsd(h.v1_final_equity_usd)}</strong> 延續啟動 V2 雙引擎（各 50%：${fmtUsd(e1.initial_equity_usd)}）。` +
        (cachedV1Composition
          ? ` 舊版已實現 <strong>${fmtSignedUsd(cachedV1Composition.trade_sum_usd)}</strong>。`
          : "");
      const foldSummary = document.getElementById("v1-closed-history-summary");
      if (foldSummary && h.v1_settled_positions_count) {
        foldSummary.textContent = `查看 11/16 至 12/19 已平倉紀錄（${h.v1_settled_positions_count} 筆結算明細）`;
      }
    }

    const wallBox = document.getElementById("v2-equity-chart-box");
    if (wallBox && wallBox.clientWidth > 0) renderV2EquityChart(dash);

    const cryptoMeta = (cachedWallStrategies || []).find((x) => x.meta?.adapter === "crypto_v2_dashboard")?.meta
      || { id: "crypto-v2-dual", name_zh: "加密 V2 雙引擎", market_tags_zh: ["加密貨幣", "永續合約", "現貨"] };
    renderCryptoBookHeader(dash, cryptoMeta);
    renderWallJumpBar(cachedWallStrategies);
    renderWallOpenPositions(dash);
    renderV2ClosedPositions(dash);
    renderOtherStrategyBooks(cachedWallStrategies);
    renderEngine1Panel(e1, dash.engine1_momentum_board);
    renderEngine2Panel(e2, dash.engine2_ma50_board);
  }

  /* ==================== #/account 主動 vs 理財 PK（維持原樣不變） ==================== */
  function renderPkChart(pk) {
    const box = document.getElementById("v2-pk-chart-box");
    if (!box || !pk || !Array.isArray(pk.daily_series) || box.clientWidth <= 0) return;
    if (!pk.daily_series.length || typeof window.LightweightCharts === "undefined") {
      box.innerHTML = '<div class="empty-state">尚無定期定額 PK 走勢資料。</div>';
      return;
    }

    if (v2PkChart) { try { v2PkChart.remove(); } catch (_) {} v2PkChart = null; }
    box.innerHTML = "";

    const chart = window.LightweightCharts.createChart(box, {
      width: Math.max(300, box.clientWidth || 760),
      height: 340,
      layout: { background: { color: "#0f172a" }, textColor: "#cbd5e1", fontFamily: "system-ui, -apple-system, sans-serif" },
      grid: { vertLines: { color: "rgba(148,163,184,0.12)" }, horzLines: { color: "rgba(148,163,184,0.12)" } },
      rightPriceScale: { borderColor: "rgba(148,163,184,0.25)" },
      timeScale: { borderColor: "rgba(148,163,184,0.25)" },
      localization: { priceFormatter: (p) => (pkChartMode === "value" ? fmtTwd(p, 0) : `${Number(p).toFixed(2)}%`) },
    });
    v2PkChart = chart;

    const rows = pk.daily_series;
    if (pkChartMode === "value") {
      const invLine = chart.addLineSeries({ color: "#94a3b8", lineWidth: 1, lineStyle: 2, title: "累計投入本金 (TWD)" });
      invLine.setData(rows.map((r) => ({ time: r.date, value: Number(r.invested_twd) })));
    }

    for (const c of pk.contestants || []) {
      const line = chart.addLineSeries({
        color: c.color || "#38bdf8",
        lineWidth: 2,
        lineStyle: c.is_reference ? 1 : 0,
        title: c.short_name_zh || c.name_zh,
      });
      const dataPts = rows
        .map((r) => {
          const val = pkChartMode === "value" ? r.values?.[c.id] : r.returns_pct?.[c.id];
          return val != null ? { time: r.date, value: Number(val) } : null;
        })
        .filter(Boolean);
      line.setData(dataPts);
    }
    chart.timeScale().fitContent();
  }

  function renderPkBoard(pk) {
    if (!pk) return;
    const metaEl = document.getElementById("v2-pk-meta");
    const tbody = document.getElementById("v2-pk-tbody");
    const legendEl = document.getElementById("v2-pk-legend");
    if (!tbody) return;

    const q = pk.latest_quotes || {};
    const fx = q["TWD=X"]?.close;
    const p50 = q["0050.TW"]?.close;
    const p631 = q["00631L.TW"]?.close;

    if (metaEl) {
      metaEl.innerHTML =
        `起跑日期：<strong>${escHtml(pk.started_date_taipei || "--")}</strong>｜` +
        `已投入期數：<strong>${pk.months_count || 0} 期</strong>（累計本金 ${fmtTwd((pk.months_count || 0) * (pk.monthly_amount_twd || 10000))}）｜` +
        `參考匯率 USD/TWD：<strong>${fx ? Number(fx).toFixed(2) : "--"}</strong>｜` +
        `0050：<strong>${p50 ? Number(p50).toFixed(2) : "--"}</strong>｜` +
        `00631L：<strong>${p631 ? Number(p631).toFixed(2) : "--"}</strong>｜` +
        `最後更新：${escHtml(pk.updated_at_taipei || "--")}`;
    }

    if (legendEl) {
      const items = (pk.contestants || []).map((c) =>
        `<span class="v2-legend-item"><i class="v2-dot" style="background:${escHtml(c.color)};"></i>${escHtml(c.rank_label)}｜${escHtml(c.short_name_zh)}</span>`
      );
      items.push('<span class="v2-legend-item"><i class="v2-dot v2-dot-dashed"></i>累計投入本金</span>');
      legendEl.innerHTML = items.join("");
    }

    tbody.innerHTML = (pk.contestants || []).map((c) => {
      const rowCls = c.is_reference ? "v2-pk-ref-row" : "";
      const xirrText = c.xirr_pct != null ? fmtPct(c.xirr_pct) : '<span class="muted">起跑未滿 7 日</span>';
      const lastC = c.last_contribution;
      let detailText = "--";
      if (lastC) {
        if (c.id === "p3_0050") detailText = `${lastC.date} 買進 ${Number(lastC.shares_added).toFixed(2)} 股 @ ${lastC.price_0050}（費 ${fmtTwd(lastC.fee_twd, 1)}）`;
        else if (c.id === "p4_7030") detailText = `${lastC.date} 買 0050 ${Number(lastC.shares_0050_added).toFixed(2)} 股 + 00631L ${Number(lastC.shares_00631L_added).toFixed(2)} 股`;
        else if (c.id === "ref_dual_5050") detailText = `${lastC.date} 各投 NT$5,000（匯率 ${lastC.fx_usdtwd}）`;
        else detailText = `${lastC.date} 投入 ${fmtUsd(lastC.usd_amount)}（匯率 ${lastC.fx_usdtwd}）`;
      }
      return `
        <tr class="${rowCls}">
          <td>
            <div class="v2-pk-name">
              <span class="v2-dot" style="background:${escHtml(c.color)};"></span>
              <div>
                <strong>${escHtml(c.rank_label)}｜${escHtml(c.name_zh)}</strong>
                <div class="muted" style="font-size:12px;">${escHtml(c.description_zh)}</div>
              </div>
            </div>
          </td>
          <td><strong>${fmtTwd(c.cumulative_invested_twd, 0)}</strong></td>
          <td><strong>${fmtTwd(c.market_value_twd, 0)}</strong></td>
          <td class="${pnlClass(c.net_pnl_twd)}"><strong>${fmtSignedTwd(c.net_pnl_twd, 0)}</strong> (${fmtPct(c.return_on_cost_pct)})</td>
          <td class="${c.xirr_pct != null ? pnlClass(c.xirr_pct) : "muted"}">${xirrText}</td>
          <td>${Number(c.max_drawdown_pct || 0).toFixed(2)}%</td>
          <td class="muted" style="font-size:12px;">${escHtml(detailText)}</td>
        </tr>`;
    }).join("");

    renderPkChart(pk);
  }

  function rerenderVisibleCharts() {
    if (cachedDash) {
      const wallBox = document.getElementById("v2-equity-chart-box");
      if (wallBox && wallBox.clientWidth > 0) renderV2EquityChart(cachedDash);
    }
    if (cachedPk) {
      const pkBox = document.getElementById("v2-pk-chart-box");
      if (pkBox && pkBox.clientWidth > 0) renderPkChart(cachedPk);
    }
  }

  async function refreshV2(isBackground = false) {
    // 若使用者正在 #/wall 檢視 K 線且為背景排程刷新，不重繪整塊持倉以免打斷看圖
    const [dash, pk, state, reg, divEvents] = await Promise.all([
      fetchJsonWithFallback("v2_dashboard.json"),
      fetchJsonWithFallback("v2_pk_twd.json"),
      fetchJsonWithFallback("v2_state.json"),
      loadWallRegistry(),
      loadUsDividendEvents(),
    ]);

    if (dash) {
      const ts = dash.today_summary;
      if (ts && Array.isArray(ts.actions) && Number(ts.actions_count) > ts.actions.length && state) {
        const rebuilt = rebuildTodayActionsFromState(state, ts.date_taipei);
        if (rebuilt.length >= Number(ts.actions_count)) ts.actions = rebuilt;
      }
      if (dash.engine1 && dash.engine1.subtitle_zh) {
        dash.engine1.subtitle_zh = String(dash.engine1.subtitle_zh).replace(/幣安永續/g, "Gate.io 永續");
      }
      cachedDash = dash;
      cachedState = state;
      if (!cachedV1Composition) {
        Promise.all([
          fetchJsonWithFallback("archive/v1/trades.json"),
          fetchJsonWithFallback("archive/v1/v1_settlement_report.json"),
        ]).then(([trades, report]) => {
          cachedV1Trades = trades;
          cachedV1Report = report;
          cachedV1Composition = window.SignalDeskReconcile ? window.SignalDeskReconcile.v1Composition(trades, report) : null;
          v1ArchiveLoaded = Boolean(report || trades);
          if (cachedDash) {
            if (window.SignalDeskReconcile) {
              cachedDash._reconcile = window.SignalDeskReconcile.reconcileCryptoAccount(cachedDash, cachedState, cachedV1Trades, cachedV1Report);
            }
            renderPnlHero(cachedDash);
            renderV2ClosedPositions(cachedDash);
            renderV1ArchivedClosedPositions();
          }
        }).catch(() => {});
      }
      // 嚴格保持 v2_dashboard.json 原始數值，不以 v2_state.json 覆寫 summary；改執行唯讀對帳檢核並紅字揭露異常
      if (window.SignalDeskReconcile) {
        dash._reconcile = window.SignalDeskReconcile.reconcileCryptoAccount(dash, state, cachedV1Trades, cachedV1Report);
      }
    }

    const metas = Array.isArray(reg?.strategies) && reg.strategies.length
      ? reg.strategies
      : [{ id: "crypto-v2-dual", name_zh: "加密 V2 雙引擎", adapter: "crypto_v2_dashboard", source_file: "v2_dashboard.json" }];

    cachedWallStrategies = await Promise.all(metas.map(async (meta) => {
      if (meta.adapter === "crypto_v2_dashboard") {
        return { meta, data: dash || cachedDash, error: dash || cachedDash ? null : "無法讀取資料" };
      }
      try {
        const data = await fetchJsonWithFallback(meta.source_file);
        const stateFile = US_STATE_FILES[meta.id];
        if (data && window.SignalDeskReconcile) {
          let stratState = null;
          if (stateFile) {
            try {
              stratState = await fetchJsonWithFallback(stateFile);
            } catch (_) {}
          }
          // 嚴格顯示原始 strategies/*.json 數值，不再疊加靜態除息覆寫淨值；僅做唯讀對帳檢核
          data._reconcile = window.SignalDeskReconcile.reconcileStandardAccount(data, stratState);
        }
        return { meta, data, error: data ? null : "無法讀取策略檔" };
      } catch (err) {
        return { meta, data: null, error: err?.message || "讀取失敗" };
      }
    }));

    if (dash) {
      updateTopbarWithV2(dash);
      if (isBackground && wallSelectedPosKey) {
        renderTodaySummary(dash, cachedWallStrategies);
        renderPnlHero(dash);
      } else {
        renderUpperDashboard(dash);
      }
    } else if (cachedWallStrategies.length) {
      renderTodaySummary(cachedDash, cachedWallStrategies);
      renderWallJumpBar(cachedWallStrategies);
      renderOtherStrategyBooks(cachedWallStrategies);
    }

    if (pk) {
      cachedPk = pk;
      renderPkBoard(pk);
    }
  }

  function bindEvents() {
    // 頁籤切換：目前持倉 / 歷史倉位
    document.getElementById("wl-book-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-wl-tab]");
      if (!btn) return;
      const next = btn.getAttribute("data-wl-tab") || "open";
      if (next === wallBookTab) return;
      wallBookTab = next;
      document.querySelectorAll("#wl-book-tabs [data-wl-tab]").forEach((b) => {
        const active = b.getAttribute("data-wl-tab") === wallBookTab;
        b.classList.toggle("is-active", active);
        b.setAttribute("aria-selected", active ? "true" : "false");
      });
      document.getElementById("wl-panel-open")?.classList.toggle("hidden", wallBookTab !== "open");
      document.getElementById("v2-closed-history-section")?.classList.toggle("hidden", wallBookTab !== "history");
      if (wallBookTab !== "open" && wallSelectedStratId === "crypto-v2-dual") {
        destroyWallKline();
        wallSelectedPosKey = null;
        wallSelectedStratId = null;
      }
    });

    // 手機版 K 線抽屜關閉時一併清理 wallKlineChart
    const mClose = document.getElementById("ct-kline-mobile-close");
    const mModal = document.getElementById("ct-kline-mobile-modal");
    const clearMobileWallKline = () => {
      destroyWallKline();
      wallSelectedPosKey = null;
      wallSelectedStratId = null;
    };
    mClose?.addEventListener("click", clearMobileWallKline);
    mModal?.addEventListener("click", (e) => { if (e.target === mModal) clearMobileWallKline(); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape") clearMobileWallKline(); });

    document.getElementById("v2-eq-mode-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (!btn || !btn.dataset.eqMode) return;
      equityChartMode = btn.dataset.eqMode;
      document.querySelectorAll("#v2-eq-mode-tabs .tab").forEach((b) => {
        const active = b.dataset.eqMode === equityChartMode;
        b.classList.toggle("active", active);
        b.classList.toggle("is-active", active);
      });
      if (cachedDash) renderV2EquityChart(cachedDash);
    });

    document.getElementById("v2-pk-mode-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (!btn || !btn.dataset.pkMode) return;
      pkChartMode = btn.dataset.pkMode;
      document.querySelectorAll("#v2-pk-mode-tabs .tab").forEach((b) =>
        b.classList.toggle("active", b.dataset.pkMode === pkChartMode)
      );
      if (cachedPk) renderPkChart(cachedPk);
    });

    document.getElementById("v2-closed-filter-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (!btn || !btn.dataset.closedEng) return;
      closedEngFilter = btn.dataset.closedEng;
      document.querySelectorAll("#v2-closed-filter-tabs .tab").forEach((b) => {
        const active = b.dataset.closedEng === closedEngFilter;
        b.classList.toggle("active", active);
        b.classList.toggle("is-active", active);
      });
      if (cachedDash) renderV2ClosedPositions(cachedDash);
    });

    document.getElementById("v1-closed-history-fold")?.addEventListener("toggle", (e) => {
      if (e.currentTarget.open) loadV1ArchiveIfNeeded();
    });

    document.getElementById("v1-closed-mode-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (!btn || !btn.dataset.v1Mode) return;
      v1ClosedMode = btn.dataset.v1Mode;
      document.querySelectorAll("#v1-closed-mode-tabs .tab").forEach((b) => {
        const active = b.dataset.v1Mode === v1ClosedMode;
        b.classList.toggle("active", active);
        b.classList.toggle("is-active", active);
      });
      renderV1ArchivedClosedPositions();
    });

    document.getElementById("refresh-btn")?.addEventListener("click", () => {
      refreshV2(false);
      if (document.getElementById("v1-closed-history-fold")?.open) {
        v1ArchiveLoaded = false;
        loadV1ArchiveIfNeeded();
      }
    });

    window.addEventListener("hashchange", () => {
      setTimeout(() => { rerenderVisibleCharts(); }, 40);
      setTimeout(() => { rerenderVisibleCharts(); }, 180);
    });

    window.addEventListener("resize", () => {
      if (v2EquityChart) {
        const box = document.getElementById("v2-equity-chart-box");
        if (box && box.clientWidth > 0) v2EquityChart.applyOptions({ width: box.clientWidth, height: box.clientWidth < 520 ? 210 : 250 });
      }
      if (v2PkChart) {
        const box = document.getElementById("v2-pk-chart-box");
        if (box && box.clientWidth > 0) v2PkChart.applyOptions({ width: box.clientWidth, height: 340 });
      }
      if (wallKlineChart) {
        const host = window.innerWidth <= 720
          ? document.getElementById("ct-kline-mobile-host")
          : (wallSelectedPosKey ? document.getElementById(`wl-kline-host-${CSS.escape(wallSelectedPosKey)}`) : null);
        if (host && host.clientWidth > 0) wallKlineChart.applyOptions({ width: host.clientWidth, height: host.clientHeight || 310 });
      }
    });
  }

  window.__SIGNAL_DESK_V2__ = {
    refreshV2,
    renderTodaySummary,
    renderPnlHero,
    renderV2ClosedPositions,
    renderOtherStrategyBooks,
    rerenderVisibleCharts,
    loadV1ArchiveIfNeeded,
    renderUpperDashboard,
    renderPkBoard,
    filterEquityGlitches,
  };

  // 讓預設 active tab 與 ct-sort-btn 樣式同步
  document.querySelectorAll("#v2-eq-mode-tabs .tab.active, #v2-closed-filter-tabs .tab.active, #v1-closed-mode-tabs .tab.active").forEach((b) => b.classList.add("is-active"));

  observeLegacyOpenNow();
  bindEvents();
  refreshV2(false);
  setInterval(() => refreshV2(true), REFRESH_MS);
})();
