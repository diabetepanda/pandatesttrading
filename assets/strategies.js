(function () {
  "use strict";

  const CFG = window.SIGNAL_DESK_CONFIG || {};
  const DATA_BASE = CFG.DATA_BASE || "https://raw.githubusercontent.com/diabetepanda/pandatesttrading/data";
  const REQUEST_TIMEOUT_MS = Math.max(CFG.REQUEST_TIMEOUT_MS || 0, 12000);
  const REFRESH_MS = CFG.DATA_REFRESH_MS || 60000;

  /* ==================== 白話名詞小抄（保留供點擊查閱，不搶版面） ==================== */
  const SZ_GLOSSARY_ENTRIES = [
    { key: "hedge_ls", tag: "策略核心", tagCls: "sz-gtag-cyan", term: "對沖／買強空弱", desc: "同時買最強的、放空最弱的；就算大盤一起跌，空單賺的錢能幫多單擋子彈，賺的是強弱差距而不是賭漲跌。" },
    { key: "carry", tag: "穩健收息", tagCls: "sz-gtag-violet", term: "套利收息（資金費率）", desc: "同時買進現貨＋放空等值合約，漲跌互抵，專門穩穩領交易所發的資金費率利息。" },
    { key: "short", tag: "下跌獲利", tagCls: "sz-gtag-red", term: "做空（看跌放空）", desc: "看壞某個標的先借來賣、跌低再買回，跌越多賺越多；系統會自動掛停損防止硬扛。" },
    { key: "max_dd", tag: "風險指標", tagCls: "sz-gtag-amber", term: "最大回撤", desc: "從帳戶最高點往下最慘曾回吐的幅度；數字越小代表越抗跌。" },
    { key: "leverage", tag: "風險控管", tagCls: "sz-gtag-cyan", term: "零槓桿 vs 槓桿", desc: "零槓桿是有多少本金買多少、不借錢也不會爆倉；有槓桿會放大漲跌，須配合停損與控倉。" },
    { key: "defense_gate", tag: "避險防禦", tagCls: "sz-gtag-blue", term: "防禦輪動／抗通膨閘門", desc: "市場轉弱或通膨升溫時，自動撤出高風險股票，改停泊黃金、公債、抗通膨債或短債避險。" },
    { key: "partial_vs_full", tag: "平倉分辨", tagCls: "sz-gtag-amber", term: "部分平倉 vs 全部平倉", desc: "部分平倉是先賣掉一部分落袋、剩下的繼續抱；全部平倉是整筆賣完結案。" },
  ];
  const SZ_GLOSSARY_MAP = Object.fromEntries(SZ_GLOSSARY_ENTRIES.map((g) => [g.key, g]));

  /* ==================== 7 支策略交易員基本資料（不含任何內部代號） ==================== */
  const TRADER_META = {
    "crypto-v2-dual": {
      name: "加密雙引擎策略",
      avatar: "加密",
      avCls: "av-crypto",
      tags: ["加密", "永續合約", "現貨"],
      oneLineRule: "50% 強弱配對合約（多強空弱、空單 -35% 硬停損）＋ 50% 主流現貨 50 日均線與閒錢套利收息。",
    },
    "us-allweather-dual": {
      name: "美股 5 檔全天候雙引擎",
      avatar: "全天",
      avCls: "av-us",
      tags: ["美股", "跨資產", "零槓桿"],
      oneLineRule: "50% 跨資產動能輪動（美股／台股／黃金／商品／長債）＋ 50% 多指數急跌抄底，空手停泊超短債。",
    },
    "us-allweather-v2": {
      name: "美股 8 檔全天候進階版",
      avatar: "進階",
      avCls: "av-us",
      tags: ["美股", "跨資產", "零槓桿"],
      oneLineRule: "70% 八大資產趨勢前 2 名分散配置 ＋ 30% 急跌抄底，無訊號資金停泊黃金或超短債。",
    },
    "cross-market-momentum": {
      name: "跨市場動能輪動",
      avatar: "跨市",
      avCls: "av-cross",
      tags: ["跨資產", "美股", "黃金", "加密"],
      oneLineRule: "先看債市信用與公用事業風險開關，順風挑美股／黃金／加密現貨前 4 名，逆風轉避險資產。",
    },
    "defense-first-levered-backup": {
      name: "美股防禦優先＋成長備援",
      avatar: "防禦",
      avCls: "av-us",
      tags: ["美股", "防禦資產", "含 2x ETF"],
      oneLineRule: "優先配置黃金、美債、能源、商品與美元五大防禦資產；轉弱份額自動切進科技成長或低波動避險。",
    },
    "us-macro-dynamic": {
      name: "美股動態宏觀配置",
      avatar: "宏觀",
      avCls: "av-us",
      tags: ["美股", "跨資產", "零槓桿"],
      oneLineRule: "從七檔股債商品池挑動能前 2 名，入選標的若跌破 126 日均線則該份額改停泊超短債。",
    },
    "us-inflation-gate-lowcorr": {
      name: "美股抗通膨閘門三檔",
      avatar: "抗通",
      avCls: "av-us",
      tags: ["美股", "抗通膨", "零槓桿"],
      oneLineRule: "抗通膨債動能為正才進場、挑彼此最不相關的 3 檔分散；閘門關閉則全數轉停短債避險。",
    },
  };

  const DEFENSIVE_SYMBOLS = new Set(["BIL", "SHY", "TLT", "IEF", "VGIT", "VCSH", "TIP", "BTAL", "UUP", "GLD"]);
  const CRYPTO_SPOT_BASES = new Set(["BTC", "ETH", "SOL", "BNB", "XRP", "DOGE", "ADA", "AVAX", "LINK", "DOT"]);

  /* ==================== 狀態 ==================== */
  let registry = null;
  let cards = [];
  const ledgerCache = {};
  const klineCache = {};
  let history1dPromise = null;
  let detailLedger = null;
  let lastStrategyId = null;

  let overviewSort = "return"; // "return" | "pnl" | "mdd" | "default"
  let activeDetailTab = "open"; // "open" | "history"
  let chartRange = "all"; // "7d" | "30d" | "all"
  let posSideFilter = "all";
  let posSortKey = "upnl";
  let selectedPosKey = null;
  let activeKlineChart = null;
  let klineReqToken = 0;

  let liveMarks = {};
  let liveQuoteLabel = "帳本標記價";
  let liveQuoteShort = "帳本標記價";
  let liveTimer = null;
  let liveBusy = false;
  let glossaryReady = false;

  /* ==================== 格式化工具 ==================== */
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

  function fmtPct(val, signed = true, digits = 2) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    const sign = signed && n > 0 ? "+" : "";
    return `${sign}${n.toFixed(digits)}%`;
  }

  function fmtPrice(val) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    if (n === 0) return "0";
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

  function fmtMaybeUsd(val, signed) {
    if (finiteOrNull(val) == null) return "--";
    return signed ? fmtSignedUsd(val) : fmtUsd(val);
  }

  function fmtMaybePct(val, signed) {
    if (finiteOrNull(val) == null) return "--";
    return fmtPct(val, signed !== false);
  }

  function fmtTaipei(iso) {
    if (!iso) return "--";
    const raw = String(iso);
    if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw.replace(/-/g, "/");
    if (/^\d{4}\/\d{2}\/\d{2}/.test(raw)) return raw;
    const dt = new Date(raw);
    if (Number.isNaN(dt.getTime())) return raw;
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

  function fmtShortTaipei(iso) {
    const full = fmtTaipei(iso);
    const m = full.match(/^\d{4}\/(\d{2}\/\d{2})(?:\s+(\d{2}:\d{2}))?/);
    if (!m) return full;
    return m[2] ? `${m[1]} ${m[2]}` : m[1];
  }

  function ctPnlCls(val) {
    const n = finiteOrNull(val);
    if (n == null || Math.abs(n) < 1e-9) return "ct-muted";
    return n > 0 ? "ct-pos" : "ct-neg";
  }

  const ACTION_ZH = {
    OPEN_LONG: "建立多單",
    OPEN_SHORT: "建立空單",
    CLOSE: "跌出榜平滑清倉",
    SMOOTH_ADD_LONG: "分批加碼（多）",
    SMOOTH_ADD_SHORT: "分批加碼（空）",
    SMOOTH_TRIM: "分批平滑減碼",
    SMOOTH_FLIP: "多空反手平倉",
    REBALANCE: "平滑調倉",
    STOP_LOSS_S35: "空單 -35% 硬停損",
    SPOT_MA50_ENTRY: "站上 50 日均線買進",
    SPOT_MA50_EXIT: "跌破 50 日均線賣出",
    SPOT_WEIGHT_ADJ: "現貨權重微調",
    CARRY_ENTRY: "開啟套利收息",
    CARRY_REBAL_DRIFT: "套利雙邊再平衡",
    CARRY_IDLE_SCALE_DOWN: "縮減套利騰出現金",
    "CARRY_REBAL_DRIFT+SCALE_DOWN": "再平衡並縮減套利",
    CARRY_CLOSE_CB_1H_SETTLE: "熔斷平倉（結算變動）",
    CARRY_CLOSE_CB_EXTREME_RATE: "熔斷平倉（極端費率）",
    CARRY_CLOSE_CB_NEG_FUND: "熔斷平倉（費率轉負）",
    CARRY_CLOSE_DEMON_EXIT: "極端波動風控出場",
    CARRY_CLOSE_NEG_FUNDING: "費率轉負平倉",
    CARRY_CLOSE_LOW_AVG_FUNDING: "費率偏低平倉",
    CARRY_CLOSE_IDLE_CASH_CLOSE: "全平套利騰出現金",
    BUY: "買進",
    SELL: "賣出",
  };

  function actionZh(action) {
    if (!action) return "--";
    return ACTION_ZH[action] || String(action);
  }

  /* ==================== 名詞小抄互動（保留低調使用） ==================== */
  function setupGlossaryUI() {
    if (glossaryReady || typeof document === "undefined") return;
    glossaryReady = true;

    const modal = document.getElementById("sz-glossary-modal");
    const closeBtn = document.getElementById("close-sz-glossary-btn");
    const itemsEl = document.getElementById("sz-glossary-items");
    const popover = document.getElementById("sz-term-popover");

    if (itemsEl) {
      itemsEl.innerHTML = SZ_GLOSSARY_ENTRIES.map((g) => `
        <article class="sz-glossary-item">
          <div class="sz-glossary-item-head">
            <span class="sz-glossary-tag ${g.tagCls}">${escHtml(g.tag)}</span>
            <span class="sz-glossary-term">${escHtml(g.term)}</span>
          </div>
          <p class="sz-glossary-desc">${escHtml(g.desc)}</p>
        </article>
      `).join("");
    }

    let activeTrigger = null;
    let popoverPinned = false;
    let lastOpenTrigger = null;

    function hidePopover() {
      if (!popover) return;
      popover.hidden = true;
      activeTrigger = null;
      popoverPinned = false;
    }

    function showPopover(el, pin) {
      if (!popover || !el) return;
      const key = el.getAttribute("data-sz-glossary");
      const entry = SZ_GLOSSARY_MAP[key];
      if (!entry) return;
      popover.innerHTML = `<div class="sz-term-pop-title">💡 ${escHtml(entry.term)}</div><div class="sz-term-pop-body">${escHtml(entry.desc)}</div>`;
      popover.hidden = false;
      activeTrigger = el;
      if (pin) popoverPinned = true;
      const rect = el.getBoundingClientRect();
      const popW = popover.offsetWidth || 300;
      const popH = popover.offsetHeight || 86;
      let left = rect.left + rect.width / 2 - popW / 2;
      if (left + popW > window.innerWidth - 12) left = window.innerWidth - popW - 12;
      if (left < 12) left = 12;
      let top = rect.bottom + 8;
      if (top + popH > window.innerHeight - 12) top = Math.max(12, rect.top - popH - 8);
      popover.style.left = `${Math.round(left)}px`;
      popover.style.top = `${Math.round(top)}px`;
    }

    function openModal(trigger) {
      if (!modal) return;
      hidePopover();
      lastOpenTrigger = trigger || null;
      modal.hidden = false;
      document.body.style.overflow = "hidden";
      if (closeBtn) closeBtn.focus();
    }

    function closeModal() {
      if (!modal || modal.hidden) return;
      modal.hidden = true;
      document.body.style.overflow = "";
      if (lastOpenTrigger && typeof lastOpenTrigger.focus === "function") lastOpenTrigger.focus();
    }

    document.addEventListener("mouseover", (e) => {
      if (popoverPinned) return;
      const target = e.target && e.target.closest ? e.target.closest("[data-sz-glossary]") : null;
      if (target) showPopover(target, false);
    });
    document.addEventListener("mouseout", (e) => {
      if (popoverPinned) return;
      const target = e.target && e.target.closest ? e.target.closest("[data-sz-glossary]") : null;
      if (!target) return;
      const next = e.relatedTarget;
      if (next && (target.contains(next) || (popover && popover.contains(next)))) return;
      hidePopover();
    });
    if (popover) popover.addEventListener("mouseleave", () => { if (!popoverPinned) hidePopover(); });
    document.addEventListener("click", (e) => {
      const openBtn = e.target && e.target.closest ? e.target.closest("#open-sz-glossary-btn, [data-open-sz-glossary]") : null;
      if (openBtn) { e.preventDefault(); openModal(openBtn); return; }
      const tip = e.target && e.target.closest ? e.target.closest("[data-sz-glossary]") : null;
      if (tip) {
        e.preventDefault();
        e.stopPropagation();
        if (popoverPinned && activeTrigger === tip && popover && !popover.hidden) hidePopover();
        else showPopover(tip, true);
        return;
      }
      if (popover && !popover.hidden && !popover.contains(e.target)) hidePopover();
    });
    window.addEventListener("scroll", hidePopover, { passive: true });
    if (closeBtn) closeBtn.addEventListener("click", closeModal);
    if (modal) modal.addEventListener("click", (e) => { if (e.target === modal) closeModal(); });

    // 手機版 K 線全螢幕抽屜關閉事件
    const mModal = document.getElementById("ct-kline-mobile-modal");
    const mClose = document.getElementById("ct-kline-mobile-close");
    if (mClose) mClose.addEventListener("click", closeMobileKlineDrawer);
    if (mModal) mModal.addEventListener("click", (e) => { if (e.target === mModal) closeMobileKlineDrawer(); });

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        closeModal();
        hidePopover();
        closeMobileKlineDrawer();
      }
    });
  }

  /* ==================== 資料讀取 ==================== */
  async function fetchJson(url) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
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

  const US_STATE_FILES = {
    "us-allweather-dual": "strategies/us_allweather_state.json",
    "us-allweather-v2": "strategies/us_allweather_v2_state.json",
    "cross-market-momentum": "strategies/cross_market_momentum_state.json",
    "defense-first-levered-backup": "strategies/defense_first_state.json",
    "us-macro-dynamic": "strategies/macro_alloc_state.json",
    "us-inflation-gate-lowcorr": "strategies/inflation_gate_lowcorr_state.json",
  };

  async function loadRegistry() {
    if (registry) return registry;
    registry = await fetchJson(`./assets/strategies_registry.json?t=${Date.now()}`);
    return registry;
  }

  function mddFromCurve(points) {
    let peak = null;
    let mdd = 0;
    (points || []).forEach((p) => {
      const eq = Number(p.total_equity_usd != null ? p.total_equity_usd : p.equity_usd);
      if (!Number.isFinite(eq) || eq <= 0) return;
      peak = peak == null ? eq : Math.max(peak, eq);
      mdd = Math.max(mdd, ((peak - eq) / peak) * 100);
    });
    return mdd;
  }

  function adaptCryptoDashboard(dash, meta) {
    const summary = dash.summary || {};
    const points = ((dash.equity_curve || {}).points) || [];
    const initCap = Number(summary.v1_initial_capital_usd || meta.initial_capital_usd || 100000);
    const equity = Number(summary.total_equity_usd || 0);
    const pnl = summary.since_day1_net_pnl_usd != null ? Number(summary.since_day1_net_pnl_usd) : equity - initCap;
    const ret = summary.since_day1_return_pct != null ? Number(summary.since_day1_return_pct) : (initCap ? (equity / initCap - 1) * 100 : 0);
    const e1 = dash.engine1 || {};
    const e2 = dash.engine2 || {};
    const positions = [];

    (e1.positions || []).forEach((p) => {
      positions.push({
        engine: "engine1",
        engine_zh: "強弱配對合約",
        symbol: p.symbol,
        name_zh: p.symbol,
        side: p.side,
        side_zh: p.side_zh || (p.side === "LONG" ? "做多" : "做空"),
        qty: p.qty,
        avg_px: p.entry_px,
        last_px: p.mark_px,
        json_last_px: p.mark_px,
        notional_usd: p.notional_usd,
        market_value_usd: p.notional_usd,
        weight_pct: equity ? (Number(p.notional_usd || 0) / equity) * 100 : 0,
        unrealized_pnl_usd: p.unrealized_pnl_usd,
        unrealized_ret_pct: p.unrealized_ret_pct,
        stop_px: finiteOrNull(p.stop_px),
        dist_to_sl_pct: finiteOrNull(p.dist_to_sl_pct),
        acc_funding_usd: finiteOrNull(p.acc_funding_usd),
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        quote_kind: "perp",
        exit_rule_zh: p.side === "SHORT" && finiteOrNull(p.stop_px) != null
          ? "跌出強弱榜後分批平滑出場"
          : "跌出強弱榜後每日 1/7 平滑減碼出場",
      });
    });

    (e2.spot_positions || []).forEach((p) => {
      positions.push({
        engine: "engine2_spot",
        engine_zh: "現貨 50 日均線",
        symbol: p.symbol,
        name_zh: p.symbol,
        side: "SPOT",
        side_zh: "現貨",
        qty: p.qty,
        avg_px: p.entry_px,
        last_px: p.mark_px,
        json_last_px: p.mark_px,
        notional_usd: p.notional_usd,
        market_value_usd: p.notional_usd,
        weight_pct: equity ? (Number(p.notional_usd || 0) / equity) * 100 : 0,
        unrealized_pnl_usd: p.unrealized_pnl_usd,
        unrealized_ret_pct: p.unrealized_ret_pct,
        stop_px: null,
        ma50: finiteOrNull(p.ma50),
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        quote_kind: "spot",
        exit_rule_zh: finiteOrNull(p.ma50) != null
          ? `收盤跌破 50 日均線（${fmtPrice(p.ma50)}）即賣出轉現金`
          : "收盤跌破 50 日均線即賣出轉現金",
      });
    });

    (e2.carry_positions || []).forEach((p) => {
      positions.push({
        engine: "engine2_carry",
        engine_zh: "閒錢套利收息",
        symbol: p.symbol,
        name_zh: p.symbol,
        side: "CARRY",
        side_zh: "套利收息",
        qty: p.qty,
        avg_px: p.entry_spot_px,
        last_px: p.last_spot_px,
        json_last_px: p.last_spot_px,
        last_perp_px: p.last_perp_px,
        notional_usd: p.notional_usd,
        market_value_usd: p.notional_usd,
        weight_pct: p.weight_of_equity_pct,
        unrealized_pnl_usd: p.basis_pnl_usd,
        unrealized_ret_pct: p.basis_pct,
        stop_px: null,
        acc_funding_usd: finiteOrNull(p.acc_funding_usd),
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        quote_kind: "spot",
        exit_rule_zh: "資金費率轉負、極端費率或熔斷條件觸發時平倉",
      });
    });

    const trades = [];
    (e1.trade_history || e1.recent_trades || []).forEach((t) => {
      trades.push({
        ...t,
        ts_utc: t.ts_utc,
        engine: "engine1",
        engine_zh: "引擎一",
        symbol: t.symbol,
        action: t.action,
        side_zh: actionZh(t.action),
        qty: t.qty || t.delta_qty || t.closed_qty,
        price: t.exec_px || t.fill_px || t.exit_px,
        reason_zh: actionZh(t.action),
        notional_usd: t.turnover_usd || t.closed_notional_usd,
      });
    });
    (e2.trade_history || e2.recent_trades || []).forEach((t) => {
      trades.push({
        ...t,
        ts_utc: t.ts_utc,
        engine: String(t.module || "").includes("CARRY") ? "engine2_carry" : "engine2_spot",
        engine_zh: "引擎二",
        symbol: t.spot_symbol || t.symbol,
        action: t.action,
        side_zh: actionZh(t.action),
        qty: t.qty || t.closed_qty || (t.old_qty != null && t.new_qty != null ? Math.abs(Number(t.old_qty) - Number(t.new_qty)) : null),
        price: t.exec_px || t.spot_px || t.exit_px,
        reason_zh: actionZh(t.action),
        notional_usd: t.turnover_usd || t.closed_notional_usd,
      });
    });
    trades.sort((a, b) => String(b.ts_utc || "").localeCompare(String(a.ts_utc || "")));

    const nPos = Number(e1.n_long || 0) + Number(e1.n_short || 0) + Number(e2.n_spot || 0) + Number(e2.n_carry || 0);
    const jsonUnrealized = finiteOrNull(summary.since_day1_unrealized_pnl_usd) != null
      ? Number(summary.since_day1_unrealized_pnl_usd)
      : positions.reduce((s, p) => s + (finiteOrNull(p.unrealized_pnl_usd) || 0), 0);

    return {
      id: meta.id,
      name_zh: meta.name_zh,
      subtitle_zh: meta.subtitle_zh,
      style_badge_zh: meta.style_badge_zh,
      market_tags_zh: meta.market_tags_zh || [],
      status_zh: meta.status_zh,
      started_date: (dash.v1_handoff && dash.v1_handoff.v1_start_ts_utc) ? String(dash.v1_handoff.v1_start_ts_utc).slice(0, 10) : "2026-11-16",
      initial_capital_usd: initCap,
      equity_usd: equity,
      base_equity_usd: equity,
      pnl_usd: pnl,
      base_pnl_usd: pnl,
      return_pct: ret,
      base_return_pct: ret,
      unrealized_pnl_usd: jsonUnrealized,
      base_unrealized_pnl_usd: jsonUnrealized,
      max_drawdown_pct: mddFromCurve(points),
      n_positions: nPos,
      cash_usd: e2.free_cash_usd,
      updated_at_utc: dash.updated_at_utc,
      updated_at_taipei: dash.updated_at_taipei,
      sparkline: points.map((p) => ({ t: p.ts_utc, equity: p.total_equity_usd })),
      equity_curve: points,
      positions,
      engines: [
        {
          id: "engine1",
          name_zh: e1.name_zh || "加密強弱配對合約",
          allocation_pct: 50,
          equity_usd: e1.equity_usd,
          signal_zh: (dash.today_summary || {}).engine1_status_zh,
          extra_zh: `目前 ${e1.n_long || 0} 多 / ${e1.n_short || 0} 空`,
        },
        {
          id: "engine2",
          name_zh: e2.name_zh || "加密現貨 50 日均線＋閒錢套利",
          allocation_pct: 50,
          equity_usd: e2.equity_usd,
          signal_zh: (dash.today_summary || {}).engine2_status_zh,
          extra_zh: `現貨 ${e2.n_spot || 0} 檔、套利 ${e2.n_carry || 0} 檔`,
        },
      ],
      trades,
      trade_history: trades,
      closed_positions: (window.SignalDeskReconcile && dash.v2_state)
        ? window.SignalDeskReconcile.patchEngine2ClosedRows(dash.closed_positions || [], (dash.v2_state.engine2 || {}).trades || [])
        : (dash.closed_positions || []),
      raw_dashboard: dash,
      pnl_composition: (window.SignalDeskReconcile && dash.v2_state)
        ? window.SignalDeskReconcile.cryptoComposition(dash.v2_state, dash)
        : null,
      rules: {
        summary_zh: "一半資金做加密強弱配對合約（多強空弱、每日平滑調倉），一半資金做主流現貨 50 日均線趨勢與閒錢套利收息。",
        engine_a_zh: String(e1.subtitle_zh || "50% 本金｜Gate.io 永續前 40 大、多 8 強空 8 弱、每日 12:00（台北時間）平滑調倉、空單 -35% 硬停損。").replace(/幣安永續/g, "Gate.io 永續"),
        engine_b_zh: e2.subtitle_zh || "50% 本金｜主流現貨站上 50 日均線持有、跌破賣出轉現金，空手閒錢做老幣套利收息。",
        execution_zh: "直接讀取既有連續淨值帳本與倉位，不改寫原始資料。",
      },
      started_label_zh: meta.started_label_zh,
    };
  }

  async function loadStrategyLedger(meta) {
    if (meta.adapter === "crypto_v2_dashboard") {
      const dash = await fetchJsonWithFallback(meta.source_file || "v2_dashboard.json");
      try {
        const st = await fetchJsonWithFallback("v2_state.json");
        if (st && st.engine1) {
          dash.engine1 = dash.engine1 || {};
          dash.engine2 = dash.engine2 || {};
          dash.engine1.trade_history = dash.engine1.trade_history || st.engine1.trades || dash.engine1.recent_trades;
          dash.engine1.funding_history = dash.engine1.funding_history || st.engine1.funding_events || [];
          dash.engine2.trade_history = dash.engine2.trade_history || st.engine2.trades || dash.engine2.recent_trades;
        }
      } catch (_) {}
      try {
        dash.v2_state = await fetchJsonWithFallback("v2_state.json");
      } catch (_) {}
      const ledger = adaptCryptoDashboard(dash, meta);
      if (ledger.pnl_composition) {
        const c = ledger.pnl_composition;
        ledger.equity_usd = c.total_equity_usd;
        ledger.base_equity_usd = c.total_equity_usd;
        ledger.pnl_usd = c.since_day1_net_pnl_usd;
        ledger.base_pnl_usd = c.since_day1_net_pnl_usd;
        ledger.return_pct = c.v1_initial_capital_usd > 0 ? (c.since_day1_net_pnl_usd / c.v1_initial_capital_usd) * 100 : ledger.return_pct;
        ledger.base_return_pct = ledger.return_pct;
        ledger.unrealized_pnl_usd = c.v2_unrealized_pnl_usd;
        ledger.base_unrealized_pnl_usd = c.v2_unrealized_pnl_usd;
      }
      try {
        const [trades, report] = await Promise.all([
          fetchJsonWithFallback("archive/v1/trades.json"),
          fetchJsonWithFallback("archive/v1/v1_settlement_report.json"),
        ]);
        ledger.v1_composition = window.SignalDeskReconcile
          ? window.SignalDeskReconcile.v1Composition(trades, report)
          : null;
      } catch (_) {}
      return ledger;
    }
    const ledger = await fetchJsonWithFallback(meta.source_file);
    ledger.style_badge_zh = ledger.style_badge_zh || meta.style_badge_zh;
    ledger.market_tags_zh = ledger.market_tags_zh || meta.market_tags_zh;
    ledger.status_zh = ledger.status_zh || meta.status_zh;
    ledger.started_label_zh = meta.started_label_zh;
    ledger.positions = (ledger.positions || []).map((p) => ({
      ...p,
      notional_usd: p.notional_usd != null ? p.notional_usd : p.market_value_usd,
      json_last_px: p.last_px,
      stop_px: finiteOrNull(p.stop_px),
      side: p.side || (String(p.side_zh || "").includes("現貨") ? "SPOT" : "LONG"),
    }));
    if (!ledger.closed_positions) ledger.closed_positions = [];
    if (!ledger.trade_history) ledger.trade_history = ledger.trades || [];
    const stateFile = US_STATE_FILES[meta.id];
    if (stateFile && window.SignalDeskReconcile) {
      try {
        const [state, divPack] = await Promise.all([
          fetchJsonWithFallback(stateFile),
          fetchJson(`./assets/us_dividend_events.json?t=${Date.now()}`),
        ]);
        window.SignalDeskReconcile.applyDividendsToLedger(ledger, state, (divPack && divPack.events) || []);
      } catch (_) {}
    }
    return ledger;
  }

  /* ==================== 倉位方向、為什麼開、預計止盈／止損（100% 依真實資料與既有規則） ==================== */
  function sideKind(p) {
    const side = String(p.side || "").toUpperCase();
    const zh = String(p.side_zh || "");
    if (side === "CASH" || p.symbol === "CASH") return "cash";
    if (side === "SHORT" || zh.includes("做空")) return "short";
    if (side === "CARRY" || zh.includes("套利")) return "carry";
    if (side === "SPOT" || zh.includes("現貨")) return "spot";
    return "long";
  }

  function isDefensiveHolding(ledger, p) {
    if (!ledger || ledger.id === "crypto-v2-dual") return false;
    return DEFENSIVE_SYMBOLS.has(String(p.symbol || "").toUpperCase());
  }

  function positionBadgeInfo(ledger, p) {
    const k = sideKind(p);
    if (k === "short") return { key: "short", label: "做空", tagCls: "ct-side-short", wrapCls: "is-short" };
    if (k === "carry") return { key: "carry", label: "套利收息", tagCls: "ct-side-carry", wrapCls: "is-carry" };
    if (k === "spot") return { key: "spot", label: "現貨", tagCls: "ct-side-spot", wrapCls: "is-spot" };
    if (isDefensiveHolding(ledger, p)) return { key: "defense", label: "避險", tagCls: "ct-side-defense", wrapCls: "is-defense" };
    return { key: "long", label: "做多", tagCls: "ct-side-long", wrapCls: "is-long" };
  }

  function findEngineObj(ledger, engId) {
    return (ledger.engines || []).find((e) => e.id === engId) || null;
  }

  // 「為什麼開」：只根據 engine_zh、方向、標的在該策略 rules 裡的角色與當日訊號 reason，絕不編造
  function whyOpenedText(ledger, p) {
    const id = ledger.id;
    const sym = String(p.symbol || "").toUpperCase();
    const k = sideKind(p);
    const eng = findEngineObj(ledger, p.engine);
    const sigReason = String((eng && eng.signal && eng.signal.reason_zh) || "");

    if (id === "crypto-v2-dual") {
      if (p.engine === "engine1" && k === "long") return "強弱配對合約挑出的強勢幣，因此做多買進";
      if (p.engine === "engine1" && k === "short") return "強弱配對合約挑出的弱勢幣，因此做空放空";
      if (k === "spot") return "現貨 50 日均線引擎判定站上 50 日均線，買進現貨";
      if (k === "carry") return "現貨引擎空手閒置資金投入正資金費率老幣，做期現套利收息";
    }

    if (id === "us-allweather-dual") {
      if (p.engine === "engine_a") {
        if (sym === "BIL") return "5 檔跨資產動能輪動引擎目前無合格標的，依規則停泊超短債";
        return "5 檔跨資產動能輪動引擎挑出站上 60 日均線的最強 1 檔";
      }
      if (p.engine === "engine_b") {
        if (sym === "BIL") return "多指數短期超跌反彈引擎目前無抄底訊號，空手資金停泊超短債";
        return "多指數短期超跌反彈引擎出現急跌抄底訊號買進";
      }
    }

    if (id === "us-allweather-v2") {
      if (p.engine === "engine_trend") {
        if (sym === "BIL") return "趨勢引擎合格標的不足，剩餘資金依規則停泊超短債";
        return "趨勢引擎挑出站上 60 日均線的前 2 名";
      }
      if (p.engine === "engine_crash") {
        if (sym === "BIL" || sym === "GLD") return "急跌抄底引擎目前無抄底訊號，空手資金依規則停泊避險";
        return "急跌抄底引擎觸發急跌抄底訊號買進";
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

    return `${p.engine_zh || "策略主帳"}依既有規則開立之${p.side_zh || "持倉"}`;
  }

  // 依各策略 rules 既有出場條件轉成白話（絕不捏造止盈／止損價）
  const ENGINE_EXIT_RULES_PLAIN = {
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

  function exitRulePlain(ledger, p) {
    if (p.exit_rule_zh) return p.exit_rule_zh;
    const byEng = (ENGINE_EXIT_RULES_PLAIN[ledger.id] || {})[p.engine];
    if (byEng) return byEng;
    return "依策略調倉與風控規則自動出場";
  }

  function tpSlHtml(ledger, p) {
    const stopPx = finiteOrNull(p.stop_px);
    if (stopPx != null) {
      const dist = finiteOrNull(p.dist_to_sl_pct);
      const distTxt = dist != null ? `（距現價 ${fmtPct(dist, false, 1)}）` : "";
      return `<span class="ct-reason-sl tabular">止損價 ${fmtPrice(stopPx)}${distTxt}</span>；無固定止盈價，${escHtml(exitRulePlain(ledger, p))}`;
    }
    return `沒有固定止盈／止損；${escHtml(exitRulePlain(ledger, p))}`;
  }

  function openPositions(ledger) {
    return (ledger.positions || []).filter((p) => sideKind(p) !== "cash");
  }

  function fmtOpenTime(p) {
    if (p.entry_taipei) return p.entry_taipei;
    if (p.entry_utc) {
      const t = fmtTaipei(p.entry_utc);
      if (t && t !== "--") return t;
    }
    if (p.entry_date) return String(p.entry_date).replace(/-/g, "/");
    return "--";
  }

  function entryDateYmd(p) {
    if (p.entry_date && /^\d{4}-\d{2}-\d{2}/.test(String(p.entry_date))) return String(p.entry_date).slice(0, 10);
    if (p.entry_utc) {
      const s = String(p.entry_utc);
      if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
    }
    if (p.entry_taipei) {
      const m = String(p.entry_taipei).match(/^(\d{4})\/(\d{2})\/(\d{2})/);
      if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    }
    return null;
  }

  function holdingDays(p) {
    const raw = p.entry_utc || p.entry_date;
    if (!raw) return null;
    const dt = new Date(String(raw).length <= 10 ? `${raw}T00:00:00+08:00` : raw);
    if (Number.isNaN(dt.getTime())) return null;
    return Math.max(0, (Date.now() - dt.getTime()) / 86400000);
  }

  function runningDaysCount(ledger) {
    const pts = ledger.equity_curve || [];
    let startMs = null;
    let endMs = null;
    if (pts.length >= 2) {
      const f = pts[0].ts_utc || pts[0].date || pts[0].t;
      const l = pts[pts.length - 1].ts_utc || pts[pts.length - 1].date || pts[pts.length - 1].t;
      if (f) startMs = Date.parse(String(f).length <= 10 ? `${f}T00:00:00Z` : f);
      if (l) endMs = Date.parse(String(l).length <= 10 ? `${l}T00:00:00Z` : l);
    }
    if (!Number.isFinite(startMs) && ledger.started_date) startMs = Date.parse(`${ledger.started_date}T00:00:00+08:00`);
    if (!Number.isFinite(endMs) && ledger.updated_at_utc) endMs = Date.parse(ledger.updated_at_utc);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      return Math.max(1, Math.round((endMs - startMs) / 86400000));
    }
    return 1;
  }

  function closedNotional(r) {
    const existing = finiteOrNull(r.closed_notional_usd);
    if (existing != null) return existing;
    const q = finiteOrNull(r.closed_qty != null ? r.closed_qty : r.qty);
    const px = finiteOrNull(r.exit_px);
    if (q == null || px == null) return null;
    return Math.abs(q * px);
  }

  /* ==================== 即時報價更新（加密雙引擎每 8 秒） ==================== */
  function applyLiveMarks(ledger) {
    if (!ledger || ledger.id !== "crypto-v2-dual") return ledger;
    const baseEquity = Number(ledger.base_equity_usd != null ? ledger.base_equity_usd : ledger.equity_usd) || 0;
    let sumOpenUpnl = 0;
    (ledger.positions || []).forEach((p) => {
      const live = liveMarks[p.symbol];
      const jsonPx = finiteOrNull(p.json_last_px != null ? p.json_last_px : p.last_px);
      let mark = jsonPx;
      if (live && Number.isFinite(live.price) && live.price > 0 && jsonPx && Math.abs(live.price / jsonPx - 1) < 0.25) {
        mark = live.price;
      }
      if (mark != null) {
        p.last_px = mark;
        const qty = Number(p.qty);
        const avg = Number(p.avg_px);
        if (Number.isFinite(qty) && Number.isFinite(avg) && avg > 0 && sideKind(p) !== "carry") {
          const signedQty = sideKind(p) === "short" ? -Math.abs(qty) : Math.abs(qty);
          const upnl = signedQty * (mark - avg);
          const ret = sideKind(p) === "short" ? (1 - mark / avg) * 100 : (mark / avg - 1) * 100;
          p.unrealized_pnl_usd = upnl;
          p.unrealized_ret_pct = ret;
          p.notional_usd = Math.abs(qty * mark);
          p.market_value_usd = p.notional_usd;
          if (baseEquity > 0) p.weight_pct = (p.notional_usd / baseEquity) * 100;
          if (sideKind(p) === "short" && finiteOrNull(p.stop_px) != null && mark > 0) {
            p.dist_to_sl_pct = (Number(p.stop_px) / mark - 1) * 100;
          }
        }
      }
      if (sideKind(p) !== "cash") sumOpenUpnl += (finiteOrNull(p.unrealized_pnl_usd) || 0);
    });
    if (Object.keys(liveMarks).length > 0) {
      const baseU = finiteOrNull(ledger.base_unrealized_pnl_usd) || 0;
      const delta = sumOpenUpnl - baseU;
      ledger.unrealized_pnl_usd = sumOpenUpnl;
      ledger.equity_usd = baseEquity + delta;
      ledger.pnl_usd = (finiteOrNull(ledger.base_pnl_usd) || 0) + delta;
      const initCap = finiteOrNull(ledger.initial_capital_usd) || 100000;
      ledger.return_pct = initCap > 0 ? (ledger.pnl_usd / initCap) * 100 : ledger.return_pct;
    }
    return ledger;
  }

  /* ==================== 已結算平倉紀錄彙整 ==================== */
  function closeTypeOf(row) {
    if (row.close_type === "PARTIAL" || row.close_type === "FULL") return row.close_type;
    const act = String(row.action || row.close_reason || row.side || "").toUpperCase();
    if (act.includes("TRIM") || act.includes("REDUCE") || act.includes("SCALE_DOWN") || act === "SPOT_WEIGHT_ADJ" || act === "PARTIAL_CLOSE") return "PARTIAL";
    return "FULL";
  }

  function isCloseTrade(t) {
    if (t.close_type === "PARTIAL" || t.close_type === "FULL") return true;
    const act = String(t.action || "").toUpperCase();
    const side = String(t.side || "").toUpperCase();
    if (side === "SELL") return true;
    if (["CLOSE", "REDUCE", "EXIT", "STOP_LOSS", "STOP_LOSS_S35", "SMOOTH_TRIM", "SMOOTH_FLIP", "SPOT_MA50_EXIT", "PARTIAL_CLOSE"].includes(act)) return true;
    if (act.startsWith("CARRY_CLOSE_")) return true;
    if (act === "SPOT_WEIGHT_ADJ" || act.includes("SCALE_DOWN")) {
      const oldQ = finiteOrNull(t.old_qty);
      const newQ = finiteOrNull(t.new_qty);
      return oldQ != null && newQ != null && Math.abs(newQ) + 1e-12 < Math.abs(oldQ);
    }
    return false;
  }

  function reconstructEngine1Settlements(trades, funding) {
    const chrono = [...(trades || [])].sort((a, b) => String(a.ts_utc || "").localeCompare(String(b.ts_utc || "")));
    const funds = [...(funding || [])].sort((a, b) => String(a.ts_utc || "").localeCompare(String(b.ts_utc || "")));
    const events = [];
    funds.forEach((f, i) => events.push({ ts: String(f.ts_utc || ""), ord: i, kind: "funding", row: f }));
    chrono.forEach((t, i) => events.push({ ts: String(t.ts_utc || t.exec_utc || ""), ord: 10000 + i, kind: "trade", row: t }));
    events.sort((a, b) => a.ts.localeCompare(b.ts) || a.ord - b.ord);
    const book = {};
    const rows = [];
    const settle = (pos, closedSigned, px, ts, fee, slip, reason, reasonZh, closeType) => {
      const oldAbs = Math.abs(Number(pos.qty));
      const frac = Math.abs(closedSigned) / Math.max(1e-15, oldAbs);
      const entry = Number(pos.entry_px);
      const pricePnl = closedSigned * (px - entry);
      const fundingPnl = Number(pos.acc_funding_usd || 0) * frac;
      const entryCost = Number(pos.entry_cost_usd || 0) * frac;
      const net = pricePnl + fundingPnl - entryCost - fee - slip;
      const notl = Math.abs(closedSigned) * entry;
      rows.push({
        engine: "engine1",
        engine_zh: "強弱配對合約",
        symbol: pos.symbol,
        side: pos.side,
        side_zh: pos.side === "SHORT" ? "做空" : "做多",
        close_type: closeType,
        close_reason: reason,
        close_reason_zh: reasonZh,
        qty: closedSigned,
        closed_qty: Math.abs(closedSigned),
        entry_px: entry,
        exit_px: px,
        exit_utc: ts,
        fee_usd: fee,
        slip_usd: slip,
        closed_notional_usd: Math.abs(closedSigned) * px,
        realized_pnl_usd: net,
        realized_ret_pct: notl > 1e-9 ? (net / notl) * 100 : null,
      });
    };
    events.forEach((ev) => {
      if (ev.kind === "funding") {
        const pos = book[ev.row.symbol];
        if (pos) pos.acc_funding_usd = Number(pos.acc_funding_usd || 0) + Number(ev.row.funding_pnl_usd || 0);
        return;
      }
      const t = ev.row;
      const act = String(t.action || "");
      const sym = t.symbol;
      const px = finiteOrNull(t.exec_px != null ? t.exec_px : t.fill_px);
      const fee = Number(t.fee_usd || 0);
      const slip = Number(t.slip_usd || 0);
      if (act === "STOP_LOSS_S35") {
        const pos = book[sym];
        if (pos && px != null) settle(pos, Number(pos.qty), px, ev.ts, fee, slip, act, "空單 -35% 硬停損", "FULL");
        delete book[sym];
        return;
      }
      const oldQ = finiteOrNull(t.old_qty);
      const newQ = finiteOrNull(t.new_qty);
      if (px == null || oldQ == null || newQ == null) return;
      if (Math.abs(oldQ) <= 1e-15 && Math.abs(newQ) > 1e-15) {
        book[sym] = { symbol: sym, qty: newQ, entry_px: px, entry_cost_usd: fee + slip, acc_funding_usd: 0, side: newQ > 0 ? "LONG" : "SHORT" };
        return;
      }
      const pos = book[sym];
      if (!pos) return;
      if (oldQ * newQ < 0) {
        settle(pos, Number(pos.qty), px, ev.ts, fee, slip, "SMOOTH_FLIP", "多空反手平倉", "FULL");
        book[sym] = { symbol: sym, qty: newQ, entry_px: px, entry_cost_usd: fee + slip, acc_funding_usd: 0, side: newQ > 0 ? "LONG" : "SHORT" };
        return;
      }
      if (Math.abs(newQ) <= 1e-15) {
        settle(pos, Number(pos.qty), px, ev.ts, fee, slip, "CLOSE", "跌出榜平滑清倉", "FULL");
        delete book[sym];
        return;
      }
      if (Math.abs(newQ) > Math.abs(oldQ) + 1e-15) {
        const add = Math.abs(newQ) - Math.abs(oldQ);
        pos.entry_px = (Math.abs(oldQ) * Number(pos.entry_px) + add * px) / Math.abs(newQ);
        pos.entry_cost_usd = Number(pos.entry_cost_usd || 0) + fee + slip;
        pos.qty = newQ;
        return;
      }
      if (Math.abs(newQ) + 1e-15 < Math.abs(oldQ)) {
        settle(pos, oldQ - newQ, px, ev.ts, fee, slip, "SMOOTH_TRIM", "分批平滑減碼", "PARTIAL");
        const keep = Math.abs(newQ) / Math.max(1e-15, Math.abs(oldQ));
        pos.qty = newQ;
        pos.acc_funding_usd = Number(pos.acc_funding_usd || 0) * keep;
        pos.entry_cost_usd = Number(pos.entry_cost_usd || 0) * keep;
      }
    });
    return rows;
  }

  function collectSettled(ledger) {
    const seen = new Set();
    const rows = [];
    const push = (r) => {
      const key = `${r.engine || r.engine_zh || ""}|${r.symbol || ""}|${r.exit_utc || r.ts_utc || ""}`;
      if (seen.has(key)) return;
      seen.add(key);
      rows.push(r);
    };
    (ledger.closed_positions || []).forEach((r) => push({ ...r, close_type: r.close_type || "FULL" }));
    if (ledger.id === "crypto-v2-dual") {
      const dash = ledger.raw_dashboard || {};
      const e1 = dash.engine1 || {};
      reconstructEngine1Settlements(e1.trade_history || e1.recent_trades || [], e1.funding_history || []).forEach(push);
    }
    (ledger.trade_history || ledger.trades || []).forEach((t) => {
      if (!isCloseTrade(t)) return;
      const closeType = closeTypeOf(t);
      let entry = finiteOrNull(t.entry_px);
      let realized = finiteOrNull(t.realized_pnl_usd);
      const exitPx = finiteOrNull(t.exit_px != null ? t.exit_px : (t.price != null ? t.price : t.exec_px));
      const qty = finiteOrNull(t.closed_qty != null ? t.closed_qty : t.qty);
      const cost = finiteOrNull(t.fee_usd != null ? t.fee_usd : t.cost_usd);
      if (entry == null && realized != null && qty && exitPx != null && cost != null && String(t.side || "").toUpperCase() === "SELL") {
        entry = exitPx - ((realized + cost) / qty);
      }
      let ret = finiteOrNull(t.realized_ret_pct);
      if (ret == null && realized != null && entry && qty) ret = (realized / Math.abs(qty * entry)) * 100;
      push({
        engine: t.engine,
        engine_zh: t.engine_zh,
        symbol: t.symbol,
        name_zh: t.name_zh || t.symbol,
        side: t.side,
        side_zh: t.side_zh,
        close_type: closeType,
        close_reason: t.action || t.reason_zh,
        close_reason_zh: t.reason_zh || t.close_reason_zh || actionZh(t.action),
        qty,
        closed_qty: qty,
        entry_px: entry,
        exit_px: exitPx,
        exit_utc: t.ts_utc || t.exit_utc,
        fee_usd: t.fee_usd != null ? t.fee_usd : t.cost_usd,
        slip_usd: t.slip_usd,
        closed_notional_usd: t.closed_notional_usd != null ? t.closed_notional_usd : (qty != null && exitPx != null ? Math.abs(qty * exitPx) : null),
        realized_pnl_usd: realized,
        realized_ret_pct: ret,
      });
    });
    rows.sort((a, b) => String(b.exit_utc || "").localeCompare(String(a.exit_utc || "")));
    return rows;
  }

  /* ==================== 一、策略專區總覽 (#/strategies) — 跟單交易員列表 ==================== */
  function traderSparkSvg(ledger) {
    const initCap = finiteOrNull(ledger.initial_capital_usd) || 50000;
    const raw = (ledger.sparkline || ledger.equity_curve || []).map((p) =>
      finiteOrNull(p.equity != null ? p.equity : (p.equity_usd != null ? p.equity_usd : p.total_equity_usd))
    ).filter((n) => n != null);

    let vals = raw.slice();
    if (vals.length === 1) vals.unshift(initCap);
    if (vals.length === 0 && finiteOrNull(ledger.equity_usd) != null) vals = [initCap, Number(ledger.equity_usd)];
    if (vals.length < 2) {
      return `<svg class="ct-spark-svg" viewBox="0 0 124 44" aria-hidden="true"><line x1="2" y1="22" x2="122" y2="22" stroke="#475569" stroke-width="1.5" stroke-dasharray="3 3" /></svg>`;
    }
    // 抽樣避免過多節點
    if (vals.length > 48) {
      const ds = [vals[0]];
      const step = (vals.length - 2) / 46;
      for (let i = 1; i < 47; i++) ds.push(vals[Math.round(i * step)]);
      ds.push(vals[vals.length - 1]);
      vals = ds;
    }
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = Math.max(max - min, Math.max(1e-6, Math.abs(initCap) * 0.002));
    const w = 124;
    const h = 44;
    const pts = vals.map((v, i) => {
      const x = 2 + (i / (vals.length - 1)) * (w - 4);
      const y = h - 5 - ((v - min) / span) * (h - 10);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const up = (finiteOrNull(ledger.return_pct) != null ? Number(ledger.return_pct) : (vals[vals.length - 1] - vals[0])) >= 0;
    const stroke = up ? "#00c896" : "#ff5263";
    const fill = up ? "rgba(0, 200, 150, 0.14)" : "rgba(255, 82, 99, 0.14)";
    const areaPts = `2,${h - 2} ${pts.join(" ")} ${w - 2},${h - 2}`;
    return `<svg class="ct-spark-svg" viewBox="0 0 ${w} ${h}" aria-hidden="true">
      <polygon points="${areaPts}" fill="${fill}" />
      <polyline fill="none" stroke="${stroke}" stroke-width="2" stroke-linejoin="round" stroke-linecap="round" points="${pts.join(" ")}" />
    </svg>`;
  }

  function renderOverview() {
    const root = document.getElementById("strategy-cards");
    const status = document.getElementById("strategy-zone-status");
    if (!root) return;
    if (!cards.length) {
      root.innerHTML = `<div class="ct-empty-state">策略資料載入中...</div>`;
      return;
    }
    if (status) {
      const latest = cards.map((c) => c.updated_at_taipei).filter(Boolean).sort().slice(-1)[0];
      status.textContent = latest ? `台北更新 ${latest}` : "資料已更新";
    }

    const sorted = cards.slice();
    if (overviewSort === "return") {
      sorted.sort((a, b) => (finiteOrNull(b.return_pct) ?? -Infinity) - (finiteOrNull(a.return_pct) ?? -Infinity));
    } else if (overviewSort === "pnl") {
      sorted.sort((a, b) => (finiteOrNull(b.pnl_usd) ?? -Infinity) - (finiteOrNull(a.pnl_usd) ?? -Infinity));
    } else if (overviewSort === "mdd") {
      sorted.sort((a, b) => Math.abs(finiteOrNull(a.max_drawdown_pct) ?? Infinity) - Math.abs(finiteOrNull(b.max_drawdown_pct) ?? Infinity));
    }

    root.innerHTML = sorted.map((c) => {
      const tm = TRADER_META[c.id] || { name: c.name_zh || c.id, avatar: "策略", avCls: "av-us", tags: c.market_tags_zh || [] };
      if (c.error) {
        return `<article class="ct-trader-card">
          <div class="ct-trader-head">
            <span class="ct-trader-avatar ${tm.avCls}">${escHtml(tm.avatar)}</span>
            <div class="ct-trader-id"><h2 class="ct-trader-name">${escHtml(tm.name)}</h2></div>
          </div>
          <p class="error-box" style="margin:0;">資料暫時無法讀取：${escHtml(c.error)}</p>
        </article>`;
      }

      const ret = finiteOrNull(c.return_pct) || 0;
      const mdd = Math.abs(finiteOrNull(c.max_drawdown_pct) || 0);
      const nPos = finiteOrNull(c.n_positions);
      const days = runningDaysCount(c);
      const tagHtml = (tm.tags || []).map((t) => `<span class="ct-mtag">${escHtml(t)}</span>`).join("");

      return `<a class="ct-trader-card" href="#/strategies/${encodeURIComponent(c.id)}">
        <div class="ct-trader-head">
          <span class="ct-trader-avatar ${tm.avCls}" aria-hidden="true">${escHtml(tm.avatar)}</span>
          <div class="ct-trader-id">
            <h2 class="ct-trader-name">${escHtml(tm.name)}</h2>
            <div class="ct-market-tags">${tagHtml}</div>
          </div>
        </div>

        <div class="ct-trader-perf">
          <div class="ct-trader-roi-col">
            <span class="ct-trader-roi-lbl">累計收益率</span>
            <span class="ct-trader-roi-val tabular ${ctPnlCls(ret)}">${fmtPct(ret, true, 2)}</span>
          </div>
          <div class="ct-spark-box">${traderSparkSvg(c)}</div>
        </div>

        <div class="ct-trader-stats tabular">
          <div class="ct-tstat"><span>累計收益</span><strong class="${ctPnlCls(c.pnl_usd)}">${fmtSignedUsd(c.pnl_usd, 0)}</strong></div>
          <div class="ct-tstat"><span>帳戶總值</span><strong>${fmtUsd(c.equity_usd, 0)}</strong></div>
          <div class="ct-tstat"><span>最大回撤</span><strong>-${mdd.toFixed(2)}%</strong></div>
          <div class="ct-tstat"><span>目前持倉</span><strong>${nPos != null ? `${nPos} 筆` : "--"}</strong></div>
        </div>

        <div class="ct-trader-foot">
          <span class="ct-trader-days tabular">運行 ${days} 天</span>
          <span class="ct-view-btn">查看</span>
        </div>
      </a>`;
    }).join("");
  }

  /* ==================== 二、詳情頁收益走勢圖（精簡平滑面積圖） ==================== */
  function buildNormalizedCurve(ledger) {
    const raw = ledger.equity_curve || ledger.sparkline || [];
    const initCap = finiteOrNull(ledger.initial_capital_usd) || 50000;
    const pts = [];
    raw.forEach((p) => {
      const eq = finiteOrNull(p.equity_usd != null ? p.equity_usd : (p.total_equity_usd != null ? p.total_equity_usd : p.equity));
      const tsStr = p.ts_utc || p.t || p.date;
      if (eq == null || !tsStr) return;
      const ms = Date.parse(String(tsStr).length <= 10 ? `${tsStr}T12:00:00+08:00` : tsStr);
      if (!Number.isFinite(ms)) return;
      pts.push({ ms, tsStr: String(tsStr), equity: eq });
    });
    pts.sort((a, b) => a.ms - b.ms);
    if (pts.length === 1) {
      pts.unshift({ ms: pts[0].ms - 86400000, tsStr: ledger.started_date || "啟動日", equity: initCap, isStartAnchor: true });
    } else if (pts.length === 0 && finiteOrNull(ledger.equity_usd) != null) {
      const now = Date.now();
      pts.push({ ms: now - 86400000, tsStr: ledger.started_date || "啟動日", equity: initCap, isStartAnchor: true });
      pts.push({ ms: now, tsStr: ledger.updated_at_utc || new Date(now).toISOString(), equity: Number(ledger.equity_usd) });
    }
    return { pts, initCap };
  }

  function sliceCurveByRange(pts, range) {
    if (!pts.length || range === "all") return pts;
    const lastMs = pts[pts.length - 1].ms;
    const days = range === "7d" ? 7 : 30;
    const cutoff = lastMs - days * 86400000;
    let idx = pts.findIndex((p) => p.ms >= cutoff);
    if (idx < 0) idx = 0;
    if (idx > 0) idx -= 1;
    const sliced = pts.slice(idx);
    return sliced.length >= 2 ? sliced : pts;
  }

  function downsamplePoints(arr, maxPoints = 220) {
    if (arr.length <= maxPoints) return arr;
    const out = [arr[0]];
    const step = (arr.length - 2) / (maxPoints - 2);
    for (let i = 1; i < maxPoints - 1; i++) out.push(arr[Math.round(i * step)]);
    out.push(arr[arr.length - 1]);
    return out;
  }

  function chooseTickIndices(count, maxTicks = 5) {
    if (count <= 1) return [0];
    if (count <= maxTicks) return Array.from({ length: count }, (_, i) => i);
    const out = [];
    for (let i = 0; i < maxTicks; i++) out.push(Math.round((i * (count - 1)) / (maxTicks - 1)));
    return Array.from(new Set(out));
  }

  function formatAxisLabel(pt, includeHour) {
    if (pt.isStartAnchor) return "啟動";
    const full = fmtTaipei(pt.tsStr);
    const m = full.match(/^\d{4}\/(\d{2}\/\d{2})(?:\s+(\d{2}:\d{2}))?/);
    if (!m) return full;
    return includeHour && m[2] ? `${m[1]} ${m[2]}` : m[1];
  }

  function drawEquityChart(ledger) {
    const canvas = document.getElementById("ct-perf-canvas");
    const tooltip = document.getElementById("ct-perf-tooltip");
    const statEl = document.getElementById("ct-chart-stat");
    if (!canvas || !canvas.parentElement) return;

    const { pts: allPts, initCap } = buildNormalizedCurve(ledger);
    const sampled = downsamplePoints(sliceCurveByRange(allPts, chartRange), 220);

    const dpr = window.devicePixelRatio || 1;
    const width = canvas.parentElement.clientWidth || 720;
    const isMobile = width < 520;
    const height = isMobile ? 175 : 205;
    const padL = isMobile ? 46 : 54;
    const padR = 14;
    const padT = 14;
    const padB = 26;
    const plotW = Math.max(40, width - padL - padR);
    const plotH = Math.max(40, height - padT - padB);

    if (!sampled.length) return;

    const isRebased = chartRange !== "all";
    const baseEq = isRebased ? sampled[0].equity : initCap;
    const vals = sampled.map((p) => (baseEq > 0 ? ((p.equity - baseEq) / baseEq) * 100 : 0));
    const endVal = vals[vals.length - 1];
    const isPositive = endVal >= 0;
    const lineColor = isPositive ? "#00c896" : "#ff5263";
    const rangeLabel = chartRange === "7d" ? "近 7 天" : chartRange === "30d" ? "近 30 天" : "全部";
    if (statEl) statEl.innerHTML = `${rangeLabel} <strong class="${ctPnlCls(endVal)}">${fmtPct(endVal, true, 2)}</strong>`;

    let minV = Math.min(...vals, 0);
    let maxV = Math.max(...vals, 0);
    const span = maxV - minV;
    if (span < 0.6) { minV -= 0.5; maxV += 0.5; }
    else { const pad = span * 0.16; minV -= pad; maxV += pad; }

    const coords = sampled.map((pt, idx) => {
      const x = sampled.length === 1 ? padL + plotW / 2 : padL + (plotW * idx) / (sampled.length - 1);
      const val = vals[idx];
      const y = padT + plotH * (1 - (val - minV) / (maxV - minV));
      return { x, y, val, pt };
    });
    const zeroY = padT + plotH * (1 - (0 - minV) / (maxV - minV));

    function render(highlightIdx) {
      const ctx = canvas.getContext("2d");
      canvas.width = width * dpr;
      canvas.height = height * dpr;
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.scale(dpr, dpr);
      ctx.clearRect(0, 0, width, height);

      ctx.font = isMobile ? "10px -apple-system, sans-serif" : "11px -apple-system, sans-serif";
      for (let i = 0; i <= 3; i++) {
        const y = padT + (plotH * i) / 3;
        const val = maxV - ((maxV - minV) * i) / 3;
        ctx.strokeStyle = "rgba(255, 255, 255, 0.055)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(width - padR, y);
        ctx.stroke();

        const digits = Math.abs(maxV - minV) <= 4 ? 1 : 0;
        const sign = val > 0 ? "+" : "";
        ctx.fillStyle = "#64748b";
        ctx.textAlign = "right";
        ctx.fillText(`${sign}${val.toFixed(digits)}%`, padL - 7, y + 3.5);
      }
      ctx.textAlign = "left";

      if (zeroY >= padT && zeroY <= padT + plotH) {
        ctx.save();
        ctx.setLineDash([4, 4]);
        ctx.strokeStyle = "rgba(148, 163, 184, 0.28)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(padL, zeroY);
        ctx.lineTo(width - padR, zeroY);
        ctx.stroke();
        ctx.restore();
      }

      if (coords.length > 1) {
        const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
        grad.addColorStop(0, isPositive ? "rgba(0, 200, 150, 0.24)" : "rgba(255, 82, 99, 0.22)");
        grad.addColorStop(1, isPositive ? "rgba(0, 200, 150, 0.0)" : "rgba(255, 82, 99, 0.0)");

        ctx.beginPath();
        ctx.moveTo(coords[0].x, padT + plotH);
        coords.forEach((c) => ctx.lineTo(c.x, c.y));
        ctx.lineTo(coords[coords.length - 1].x, padT + plotH);
        ctx.closePath();
        ctx.fillStyle = grad;
        ctx.fill();

        ctx.strokeStyle = lineColor;
        ctx.lineWidth = 2.2;
        ctx.lineJoin = "round";
        ctx.beginPath();
        coords.forEach((c, i) => { if (i === 0) ctx.moveTo(c.x, c.y); else ctx.lineTo(c.x, c.y); });
        ctx.stroke();

        const last = coords[coords.length - 1];
        ctx.fillStyle = lineColor;
        ctx.beginPath();
        ctx.arc(last.x, last.y, 3.2, 0, Math.PI * 2);
        ctx.fill();
      }

      const includeHour = chartRange === "7d" && ledger.id === "crypto-v2-dual";
      const tickIndices = chooseTickIndices(coords.length, isMobile ? 4 : 6);
      ctx.fillStyle = "#64748b";
      let lastRight = -Infinity;
      tickIndices.forEach((idx, posIdx) => {
        const label = formatAxisLabel(coords[idx].pt, includeHour);
        const tw = ctx.measureText(label).width;
        let tx = coords[idx].x - tw / 2;
        if (posIdx === 0) tx = Math.max(padL, coords[idx].x);
        if (posIdx === tickIndices.length - 1) tx = Math.min(width - padR - tw, coords[idx].x - tw);
        if (tx >= lastRight + 10) {
          ctx.fillText(label, tx, height - 7);
          lastRight = tx + tw;
        }
      });

      if (highlightIdx !== null && coords[highlightIdx]) {
        const c = coords[highlightIdx];
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.strokeStyle = "rgba(243, 246, 250, 0.28)";
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(c.x, padT);
        ctx.lineTo(c.x, padT + plotH);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = lineColor;
        ctx.strokeStyle = "#0b0f16";
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(c.x, c.y, 4.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
    }

    render(null);

    if (tooltip) {
      function showAt(clientX) {
        if (!coords.length) return;
        const rect = canvas.getBoundingClientRect();
        const relX = clientX - rect.left;
        let bestIdx = 0;
        let bestDist = Infinity;
        for (let i = 0; i < coords.length; i++) {
          const d = Math.abs(coords[i].x - relX);
          if (d < bestDist) { bestDist = d; bestIdx = i; }
        }
        const c = coords[bestIdx];
        render(bestIdx);
        const dateLbl = c.pt.isStartAnchor ? `${c.pt.tsStr}（啟動）` : `${fmtTaipei(c.pt.tsStr)}（台北）`;
        tooltip.innerHTML = `
          <div class="ct-tt-date tabular">${escHtml(dateLbl)}</div>
          <div class="ct-tt-row"><span class="ct-tt-lbl">${isRebased ? `${rangeLabel}收益率` : "累計收益率"}</span><strong class="tabular ${ctPnlCls(c.val)}">${fmtPct(c.val, true, 2)}</strong></div>
          <div class="ct-tt-row"><span class="ct-tt-lbl">帳戶總值</span><strong class="tabular">${fmtUsd(c.pt.equity, 2)}</strong></div>
        `;
        tooltip.style.display = "block";
        const tipW = tooltip.offsetWidth || 180;
        const tipH = tooltip.offsetHeight || 66;
        let left = c.x + 12;
        if (left + tipW > rect.width - 8) left = c.x - tipW - 12;
        if (left < 8) left = 8;
        let top = c.y - tipH - 10;
        if (top < 8) top = c.y + 12;
        tooltip.style.left = `${left}px`;
        tooltip.style.top = `${top}px`;
      }
      function hide() { tooltip.style.display = "none"; render(null); }
      canvas.onmousemove = (e) => showAt(e.clientX);
      canvas.onmouseleave = hide;
      canvas.ontouchstart = (e) => { if (e.touches && e.touches[0]) showAt(e.touches[0].clientX); };
      canvas.ontouchmove = (e) => { if (e.touches && e.touches[0]) showAt(e.touches[0].clientX); };
      canvas.ontouchend = hide;
    }
  }

  /* ==================== 三、K 線圖資料擷取與繪製（加密公開 API + 美股公開日線 + 站內快取降級） ==================== */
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

  function epochMsToYmd(ms) {
    const d = new Date(ms);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function dedupSortCandles(rows) {
    const byDay = {};
    (rows || []).forEach((r) => {
      if (!r || !r.time) return;
      const o = Number(r.open);
      const h = Number(r.high);
      const l = Number(r.low);
      const c = Number(r.close);
      if (![o, h, l, c].every((x) => Number.isFinite(x) && x > 0)) return;
      byDay[r.time] = { time: r.time, open: o, high: h, low: l, close: c };
    });
    return Object.keys(byDay).sort().map((k) => byDay[k]);
  }

  async function fetchBinanceKlines(url, label) {
    const res = await fetchSoft(url, 7000);
    const arr = await res.json();
    if (!Array.isArray(arr) || !arr.length) return null;
    const candles = dedupSortCandles(arr.map((r) => ({
      time: epochMsToYmd(Number(r[0])),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
    })));
    return candles.length >= 2 ? { candles, source: label } : null;
  }

  async function fetchOkxKlines(instId, label, scaleFactor = 1) {
    const res = await fetchSoft(`https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=1D&limit=120`, 7000);
    const json = await res.json();
    if (!json || json.code !== "0" || !Array.isArray(json.data) || !json.data.length) return null;
    const candles = dedupSortCandles(json.data.map((r) => ({
      time: epochMsToYmd(Number(r[0])),
      open: Number(r[1]) * scaleFactor,
      high: Number(r[2]) * scaleFactor,
      low: Number(r[3]) * scaleFactor,
      close: Number(r[4]) * scaleFactor,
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
          const ymd = tt.length >= 8 ? `${tt.slice(0, 4)}-${tt.slice(4, 6)}-${tt.slice(6, 8)}` : (b.tradeTimeinMills ? epochMsToYmd(Number(b.tradeTimeinMills)) : null);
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

  async function loadHistory1dArchive() {
    if (history1dPromise) return history1dPromise;
    history1dPromise = (async () => {
      try {
        if (typeof DecompressionStream === "undefined") return null;
        const res = await fetchSoft(`${DATA_BASE}/history_1d.json.gz`, 10000);
        const ds = new DecompressionStream("gzip");
        const text = await new Response(res.body.pipeThrough(ds)).text();
        return JSON.parse(text);
      } catch (_) {
        return null;
      }
    })();
    return history1dPromise;
  }

  async function fetchFromHistory1d(symbol) {
    const archive = await loadHistory1dArchive();
    if (!archive || !archive.symbols) return null;
    const rawSym = String(symbol || "").toUpperCase();
    const candidates = [rawSym, rawSym.replace(/^1000/, ""), `${rawSym}USDT`];
    for (const key of candidates) {
      const entry = archive.symbols[key];
      if (!entry) continue;
      const arr = Array.isArray(entry) ? entry : (Array.isArray(entry.bars) ? entry.bars : []);
      if (!arr.length) continue;
      const candles = dedupSortCandles(arr.slice(-140).map((b) => {
        if (Array.isArray(b)) {
          return { time: typeof b[0] === "number" ? epochMsToYmd(b[0]) : String(b[0]).slice(0, 10), open: b[1], high: b[2], low: b[3], close: b[4] };
        }
        const t = b.date || (b.ts_utc ? String(b.ts_utc).slice(0, 10) : (b.t ? String(b.t).slice(0, 10) : null));
        return { time: t, open: b.open ?? b.o, high: b.high ?? b.h, low: b.low ?? b.l, close: b.close ?? b.c };
      }));
      if (candles.length >= 2) {
        const lastDate = candles[candles.length - 1].time.replace(/-/g, "/");
        return { candles, source: `站內日線資料快取 · 資料至 ${lastDate}` };
      }
    }
    return null;
  }

  function isCryptoPosition(ledger, p) {
    if (ledger.id === "crypto-v2-dual") return true;
    const sym = String(p.symbol || "").toUpperCase();
    return sym.endsWith("USDT") || CRYPTO_SPOT_BASES.has(sym);
  }

  async function loadDailyKlinesForPosition(ledger, p) {
    const rawSym = String(p.symbol || "").toUpperCase();
    const cacheKey = `${ledger.id}|${rawSym}|${p.quote_kind || "us"}`;
    if (klineCache[cacheKey]) return klineCache[cacheKey];

    let result = null;
    if (isCryptoPosition(ledger, p)) {
      const pairSym = rawSym.endsWith("USDT") ? rawSym : `${rawSym}USDT`;
      const base = pairSym.replace(/USDT$/, "");
      const unscaledBase = base.replace(/^1000/, "");
      const is1000 = base.startsWith("1000");

      const tries = p.quote_kind === "perp"
        ? [
            () => fetchBinanceKlines(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(pairSym)}&interval=1d&limit=120`, "Binance 永續日線"),
            () => fetchOkxKlines(`${base}-USDT-SWAP`, "OKX 永續日線", 1),
            ...(is1000 ? [() => fetchOkxKlines(`${unscaledBase}-USDT-SWAP`, "OKX 永續日線（換算 1000x）", 1000)] : []),
            () => fetchBinanceKlines(`https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(pairSym)}&interval=1d&limit=120`, "Binance 現貨日線"),
            () => fetchFromHistory1d(pairSym),
          ]
        : [
            () => fetchBinanceKlines(`https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(pairSym)}&interval=1d&limit=120`, "Binance 現貨日線"),
            () => fetchOkxKlines(`${base}-USDT`, "OKX 現貨日線", 1),
            () => fetchBinanceKlines(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(pairSym)}&interval=1d&limit=120`, "Binance 永續日線"),
            () => fetchFromHistory1d(pairSym),
          ];

      for (const fn of tries) {
        try {
          result = await fn();
          if (result && result.candles && result.candles.length >= 2) break;
        } catch (_) {}
      }
    } else {
      result = await fetchCnbcDailyKlines(rawSym);
      if (!result) result = await fetchFromHistory1d(rawSym);
    }

    if (result) klineCache[cacheKey] = result;
    return result;
  }

  function destroyActiveKline() {
    if (activeKlineChart) {
      try { activeKlineChart.remove(); } catch (_) {}
      activeKlineChart = null;
    }
  }

  function closeMobileKlineDrawer() {
    const modal = document.getElementById("ct-kline-mobile-modal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.style.overflow = "";
    destroyActiveKline();
    selectedPosKey = null;
    document.querySelectorAll(".ct-pos-wrap.is-selected").forEach((el) => el.classList.remove("is-selected"));
  }

  function findNearestCandleTime(candles, targetYmd) {
    if (!candles || !candles.length || !targetYmd) return null;
    const exact = candles.find((c) => c.time === targetYmd);
    if (exact) return exact.time;
    const after = candles.find((c) => c.time >= targetYmd);
    if (after) return after.time;
    return candles[candles.length - 1].time;
  }

  function mountKlineIntoHost(hostEl, data, ledger, p) {
    destroyActiveKline();
    if (!hostEl) return;
    if (!data || !Array.isArray(data.candles) || data.candles.length < 2 || typeof LightweightCharts === "undefined") {
      hostEl.innerHTML = `<div class="ct-kline-msg">暫時無法載入 K 線</div>`;
      return;
    }
    hostEl.innerHTML = "";
    const w = hostEl.clientWidth || 600;
    const h = hostEl.clientHeight || 310;
    const chart = LightweightCharts.createChart(hostEl, {
      width: w,
      height: h,
      layout: { background: { color: "#090d13" }, textColor: "#94a3b8" },
      grid: { vertLines: { color: "rgba(255,255,255,0.04)" }, horzLines: { color: "rgba(255,255,255,0.05)" } },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.1)" },
      timeScale: { borderColor: "rgba(255,255,255,0.1)", timeVisible: false, rightOffset: 10 },
      crosshair: { mode: 0 },
    });
    activeKlineChart = chart;

    const samplePx = finiteOrNull(p.last_px) || data.candles[data.candles.length - 1].close;
    const prec = pricePrecisionForChart(samplePx);
    const series = chart.addCandlestickSeries({
      upColor: "#00c896",
      downColor: "#ff5263",
      borderVisible: false,
      wickUpColor: "#00c896",
      wickDownColor: "#ff5263",
      priceFormat: { type: "price", precision: prec, minMove: Math.pow(10, -prec) },
    });

    series.setData(data.candles);

    const avgPx = finiteOrNull(p.avg_px);
    if (avgPx != null && avgPx > 0) {
      series.createPriceLine({
        price: avgPx,
        color: "#38bdf8",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: `開倉均價 ${fmtPrice(avgPx)}`,
      });
    }

    // 只在有真實 stop_px 時才畫止損線，絕不自行算出或捏造
    const stopPx = finiteOrNull(p.stop_px);
    if (stopPx != null && stopPx > 0) {
      series.createPriceLine({
        price: stopPx,
        color: "#ff5263",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: `止損價 ${fmtPrice(stopPx)}`,
      });
    }

    const openYmd = entryDateYmd(p);
    const markerTime = findNearestCandleTime(data.candles, openYmd);
    if (markerTime) {
      const isShort = sideKind(p) === "short";
      series.setMarkers([
        {
          time: markerTime,
          position: isShort ? "aboveBar" : "belowBar",
          color: "#38bdf8",
          shape: isShort ? "arrowDown" : "arrowUp",
          text: `開倉 ${openYmd ? openYmd.slice(5).replace("-", "/") : ""}`,
        },
      ]);
    }

    chart.timeScale().fitContent();
  }

  function klineFooterHtml(p) {
    const stopPx = finiteOrNull(p.stop_px);
    return `
      <div>
        <span><i class="ct-kline-legend-line ct-ll-entry"></i>開倉均價 <strong>${fmtPrice(p.avg_px)}</strong></span>
        <span style="margin-left:14px;">最新價 <strong>${fmtPrice(p.last_px)}</strong></span>
        ${stopPx != null
          ? `<span style="margin-left:14px;"><i class="ct-kline-legend-line ct-ll-sl"></i>止損價 <strong class="ct-neg">${fmtPrice(stopPx)}</strong></span>`
          : `<span style="margin-left:14px;color:#64748b;">沒有固定止盈／止損價</span>`}
      </div>
      <span>開倉日期：<strong>${escHtml(fmtOpenTime(p))}</strong></span>
    `;
  }

  async function openPositionKline(ledger, p, posKey) {
    const isMobile = window.innerWidth <= 720;
    const reqId = ++klineReqToken;

    if (isMobile) {
      const modal = document.getElementById("ct-kline-mobile-modal");
      const titleEl = document.getElementById("ct-kline-mobile-title");
      const subEl = document.getElementById("ct-kline-mobile-sub");
      const hostEl = document.getElementById("ct-kline-mobile-host");
      const footEl = document.getElementById("ct-kline-mobile-footer");
      if (!modal || !hostEl) return;

      const badge = positionBadgeInfo(ledger, p);
      if (titleEl) titleEl.textContent = `${p.name_zh || p.symbol}（${badge.label}）· 日線 K 線`;
      if (subEl) subEl.textContent = "載入日線行情中...";
      if (footEl) footEl.innerHTML = klineFooterHtml(p);
      hostEl.innerHTML = `<div class="ct-kline-msg">載入日線 K 線中...</div>`;
      modal.hidden = false;
      document.body.style.overflow = "hidden";

      const data = await loadDailyKlinesForPosition(ledger, p);
      if (reqId !== klineReqToken || modal.hidden) return;
      if (data) {
        if (subEl) subEl.textContent = `日線（1D）· ${data.source}`;
        mountKlineIntoHost(hostEl, data, ledger, p);
      } else {
        if (subEl) subEl.textContent = "日線（1D）";
        hostEl.innerHTML = `<div class="ct-kline-msg">暫時無法載入 K 線</div>`;
      }
      return;
    }

    // 桌面版：在該倉位下方展開內嵌 K 線面板
    const hostEl = document.getElementById(`ct-kline-host-${CSS.escape(posKey)}`);
    const srcEl = document.getElementById(`ct-kline-src-${CSS.escape(posKey)}`);
    if (!hostEl) return;
    hostEl.innerHTML = `<div class="ct-kline-msg">載入日線 K 線中...</div>`;
    if (srcEl) srcEl.textContent = "讀取公開日線行情中...";

    const data = await loadDailyKlinesForPosition(ledger, p);
    if (reqId !== klineReqToken || selectedPosKey !== posKey) return;
    const liveHost = document.getElementById(`ct-kline-host-${CSS.escape(posKey)}`);
    const liveSrc = document.getElementById(`ct-kline-src-${CSS.escape(posKey)}`);
    if (!liveHost) return;
    if (data) {
      if (liveSrc) liveSrc.textContent = `日線（1D）· ${data.source}`;
      mountKlineIntoHost(liveHost, data, ledger, p);
    } else {
      if (liveSrc) liveSrc.textContent = "日線（1D）";
      liveHost.innerHTML = `<div class="ct-kline-msg">暫時無法載入 K 線</div>`;
    }
  }

  /* ==================== 四、頁籤內容渲染（目前持倉 / 歷史倉位） ==================== */
  function positionKeyOf(p, idx) {
    return `${p.engine || "m"}-${p.symbol || idx}-${p.side || "L"}-${idx}`;
  }

  function renderOpenTabHtml(ledger) {
    const opens = openPositions(ledger);
    const enriched = opens.map((p, idx) => {
      const badge = positionBadgeInfo(ledger, p);
      const valUsd = finiteOrNull(p.notional_usd != null ? p.notional_usd : p.market_value_usd) || 0;
      const upnl = finiteOrNull(p.unrealized_pnl_usd);
      const ret = finiteOrNull(p.unrealized_ret_pct);
      return {
        key: positionKeyOf(p, idx),
        p,
        badge,
        valUsd,
        upnlSort: upnl != null ? upnl : -Infinity,
        retSort: ret != null ? ret : -Infinity,
      };
    });

    const counts = { all: enriched.length, long: 0, short: 0, spot: 0, carry: 0, defense: 0 };
    enriched.forEach((x) => { counts[x.badge.key] = (counts[x.badge.key] || 0) + 1; });

    const filterDefs = [{ key: "all", label: "全部" }];
    if (counts.long > 0) filterDefs.push({ key: "long", label: "做多" });
    if (counts.short > 0) filterDefs.push({ key: "short", label: "做空" });
    if (counts.spot > 0) filterDefs.push({ key: "spot", label: "現貨" });
    if (counts.carry > 0) filterDefs.push({ key: "carry", label: "套利收息" });
    if (counts.defense > 0) filterDefs.push({ key: "defense", label: "避險" });
    if (!filterDefs.some((f) => f.key === posSideFilter)) posSideFilter = "all";

    let items = posSideFilter === "all" ? enriched.slice() : enriched.filter((x) => x.badge.key === posSideFilter);
    items.sort((a, b) => {
      if (posSortKey === "roi") return b.retSort - a.retSort;
      if (posSortKey === "value") return b.valUsd - a.valUsd;
      return b.upnlSort - a.upnlSort;
    });

    const filterHtml = filterDefs.map((f) => `
      <button type="button" class="ct-fpill${posSideFilter === f.key ? " is-active" : ""}" data-ct-filter="${f.key}">
        ${escHtml(f.label)} <span class="tabular">${counts[f.key] || 0}</span>
      </button>
    `).join("");

    const isMobile = window.innerWidth <= 720;
    const listHtml = items.length ? items.map(({ key, p, badge, valUsd }) => {
      const selected = !isMobile && selectedPosKey === key;
      const weight = finiteOrNull(p.weight_pct);
      const inlineKline = selected ? `
        <div class="ct-kline-inline">
          <div class="ct-kline-bar">
            <div class="ct-kline-meta">
              <strong>${escHtml(p.name_zh || p.symbol)} 日線 K 線</strong>
              <span class="ct-kline-src tabular" id="ct-kline-src-${escHtml(key)}">讀取中...</span>
            </div>
            <button type="button" class="ct-kline-close-btn" data-ct-kline-close="${escHtml(key)}">收合 K 線 ✕</button>
          </div>
          <div class="ct-kline-chart-host" id="ct-kline-host-${escHtml(key)}"><div class="ct-kline-msg">載入日線 K 線中...</div></div>
          <div class="ct-kline-footer tabular">${klineFooterHtml(p)}</div>
        </div>` : "";

      return `
        <div class="ct-pos-wrap ${badge.wrapCls}${selected ? " is-selected" : ""}" data-pos-wrap="${escHtml(key)}">
          <button type="button" class="ct-pos-card" data-pos-key="${escHtml(key)}" aria-expanded="${selected ? "true" : "false"}">
            <div class="ct-pos-top">
              <div class="ct-pos-id">
                <span class="ct-pos-symbol">${escHtml(p.name_zh || p.symbol)}</span>
                <span class="ct-side-tag ${badge.tagCls}">${escHtml(badge.label)}</span>
                <span class="ct-eng-chip">${escHtml(p.engine_zh || "策略主帳")}</span>
                <span class="ct-kline-pill">${selected ? "收合 K 線" : "📈 K 線"}</span>
              </div>
              <div class="ct-pos-pnl tabular">
                <span class="ct-pos-pnl-usd ${ctPnlCls(p.unrealized_pnl_usd)}">${fmtMaybeUsd(p.unrealized_pnl_usd, true)}</span>
                <span class="ct-pos-pnl-pct ${ctPnlCls(p.unrealized_ret_pct)}">${fmtMaybePct(p.unrealized_ret_pct)}</span>
              </div>
            </div>

            <div class="ct-pos-fields tabular">
              <div class="ct-pfield"><span>開倉均價</span><strong>${fmtPrice(p.avg_px)}</strong></div>
              <div class="ct-pfield"><span>最新價</span><strong>${fmtPrice(p.last_px)}</strong></div>
              <div class="ct-pfield"><span>持倉價值</span><strong>${fmtUsd(valUsd, 0)}</strong></div>
              <div class="ct-pfield"><span>佔比</span><strong>${weight != null ? `${weight.toFixed(1)}%` : "--"}</strong></div>
              <div class="ct-pfield"><span>開倉時間</span><strong>${escHtml(fmtShortTaipei(fmtOpenTime(p)))}</strong></div>
            </div>

            <div class="ct-pos-reasons">
              <div class="ct-reason-row">
                <span class="ct-reason-k">為什麼開：</span>
                <span class="ct-reason-v">${escHtml(whyOpenedText(ledger, p))}</span>
              </div>
              <div class="ct-reason-row">
                <span class="ct-reason-k">預計止盈／止損：</span>
                <span class="ct-reason-v">${tpSlHtml(ledger, p)}</span>
              </div>
            </div>
          </button>
          ${inlineKline}
        </div>
      `;
    }).join("") : `<div class="ct-empty-state">此分類目前沒有持倉。</div>`;

    return `
      <div class="ct-toolbar">
        <div class="ct-filter-pills" role="group" aria-label="倉位篩選">${filterHtml}</div>
        <div class="ct-toolbar-right">
          <span class="ct-kline-hint">點擊任一倉位展開日線 K 線</span>
          <select id="ct-pos-sort" class="ct-select" aria-label="排序方式">
            <option value="upnl"${posSortKey === "upnl" ? " selected" : ""}>依未實現盈虧</option>
            <option value="roi"${posSortKey === "roi" ? " selected" : ""}>依收益率 %</option>
            <option value="value"${posSortKey === "value" ? " selected" : ""}>依持倉價值</option>
          </select>
        </div>
      </div>
      <div class="ct-pos-list" id="ct-pos-list">${listHtml}</div>
    `;
  }

  function fmtRawSignedUsd(val) {
    if (window.SignalDeskReconcile) return window.SignalDeskReconcile.rawSigned(val);
    const n = finiteOrNull(val);
    if (n == null) return "--";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n)}`;
  }

  function cryptoBridgeText(ledger) {
    const c = ledger.pnl_composition;
    const v1 = ledger.v1_composition;
    if (!c) return "";
    const lines = [];
    if (v1) {
      lines.push(`自 11/16 目前帳本累計 ${fmtRawSignedUsd(c.since_day1_net_pnl_usd)} ＝ 舊版已實現 ${fmtRawSignedUsd(v1.trade_sum_usd)} ＋ V2 淨損益 ${fmtRawSignedUsd(c.v2_net_pnl_usd)} − 清帳未回到結算淨值的 ${fmtRawSignedUsd(v1.uncleared_gap_usd)}。`);
      lines.push(`舊版已實現以封存 ${v1.trade_count} 筆加總 ${fmtRawSignedUsd(v1.trade_sum_usd)} 為準。其中 ${v1.closed_count} 筆已平倉、${v1.trade_count - v1.closed_count} 筆取消。12/19 結算淨值 $${v1.final_settled_equity_usd} 只比起始資金多 ${fmtRawSignedUsd(v1.equity_realized_usd)}，少掉的就是 2026-12-18 22:36 UTC 清成 0 之後沒有回到結算淨值的已平倉損益。`);
    } else {
      lines.push(`自 11/16 目前帳本累計 ${fmtRawSignedUsd(c.since_day1_net_pnl_usd)}。`);
    }
    lines.push(`V2 已實現 ${fmtRawSignedUsd(c.v2_realized_pnl_usd)} ＝ 引擎一帳戶 ${fmtRawSignedUsd(c.engine1_realized_pnl_usd)} ＋ 引擎二帳戶 ${fmtRawSignedUsd(c.engine2_realized_pnl_usd)}。`);
    lines.push(`歷史倉位 ${fmtRawSignedUsd(c.closed_sum_usd)} ＝ 引擎一逐筆 ${fmtRawSignedUsd(c.engine1_closed_sum_usd)} ＋ 引擎二已平倉 ${fmtRawSignedUsd(c.engine2_closed_sum_usd)}。引擎二帳戶已實現還要再扣仍持有進場成本 ${fmtRawSignedUsd(c.open_entry_cost_usd)}。引擎一逐筆與帳戶相差 ${fmtRawSignedUsd(c.engine1_realized_pnl_usd - c.engine1_closed_sum_usd)}。`);
    return lines.join(" ");
  }

  function cryptoPnlScopeHtml(ledger) {
    const c = ledger.pnl_composition;
    const dash = ledger.raw_dashboard || {};
    const s = dash.summary || {};
    const unreal = c ? c.v2_unrealized_pnl_usd : (s.since_day1_unrealized_pnl_usd != null ? s.since_day1_unrealized_pnl_usd : s.v2_unrealized_pnl_usd);
    const v2Net = c ? c.v2_net_pnl_usd : s.v2_net_pnl_usd;
    const v2Real = c ? c.v2_realized_pnl_usd : s.v2_realized_pnl_usd;
    const closedSum = c ? c.closed_sum_usd : 0;
    const closedN = c ? (c.patched_closed || []).length : 0;
    return `
      <div class="ct-pstat">
        <span class="ct-pstat-lbl">未實現總損益</span>
        <strong class="ct-pstat-val tabular ${ctPnlCls(unreal)}">${fmtRawSignedUsd(unreal)}</strong>
        <small>目前持倉依帳本標記價格計算</small>
      </div>
      <div class="ct-pstat">
        <span class="ct-pstat-lbl">V2 淨損益</span>
        <strong class="ct-pstat-val tabular ${ctPnlCls(v2Net)}">${fmtRawSignedUsd(v2Net)}</strong>
        <small>目前總淨值減去 12/19 啟動淨值</small>
      </div>
      <div class="ct-pstat">
        <span class="ct-pstat-lbl">V2 已實現</span>
        <strong class="ct-pstat-val tabular ${ctPnlCls(v2Real)}">${fmtRawSignedUsd(v2Real)}</strong>
        <small>V2 淨損益減未實現</small>
      </div>
      <div class="ct-pstat">
        <span class="ct-pstat-lbl">歷史倉位合計</span>
        <strong class="ct-pstat-val tabular ${ctPnlCls(closedSum)}">${fmtRawSignedUsd(closedSum)}</strong>
        <small>${closedN} 筆平倉與減碼，已含進出場成本</small>
      </div>
      ${c ? `<div class="ct-pstat" style="grid-column:1/-1;">
        <span class="ct-pstat-lbl">損益怎麼加總</span>
        <small>${cryptoBridgeText(ledger)}</small>
      </div>` : ""}
    `;
  }

  function historyCostNote(ledger, settled, realizedSum) {
    if (ledger && ledger.id === "crypto-v2-dual") {
      const c = ledger.pnl_composition;
      if (!c) return "僅 V2 平倉與減碼，已含進出場成本";
      return `歷史倉位 ${fmtRawSignedUsd(c.closed_sum_usd)} ＝ 引擎一逐筆 ${fmtRawSignedUsd(c.engine1_closed_sum_usd)} ＋ 引擎二已平倉 ${fmtRawSignedUsd(c.engine2_closed_sum_usd)}。引擎二已實現 ${fmtRawSignedUsd(c.engine2_realized_pnl_usd)} ＝ 已平倉 ${fmtRawSignedUsd(c.engine2_closed_sum_usd)} − 仍持有進場成本 ${fmtRawSignedUsd(c.open_entry_cost_usd)}。引擎一帳戶已實現 ${fmtRawSignedUsd(c.engine1_realized_pnl_usd)}，與逐筆加總相差 ${fmtRawSignedUsd(c.engine1_realized_pnl_usd - c.engine1_closed_sum_usd)}。V2 已實現 ${fmtRawSignedUsd(c.v2_realized_pnl_usd)} ＝ 引擎一帳戶已實現 ＋ 引擎二已實現。`;
    }
    if (ledger && Number(ledger.dividend_cash_usd) > 0) {
      return `合計只含平倉與減碼的已實現損益。持有期間應入帳配息 ${fmtRawSignedUsd(ledger.dividend_cash_usd)} 已計入上方累計收益，沒有改動持倉。`;
    }
    const tags = (ledger && ledger.market_tags_zh) || [];
    const isUs = tags.some((t) => String(t).includes("美股")) || String((ledger && ledger.id) || "").startsWith("us-");
    if (isUs) {
      return "合計只含平倉與減碼的已實現損益，已扣賣出成本；買進成本未計入此合計";
    }
    return "合計只含平倉與減碼的已實現損益；買進成本未計入此合計";
  }

  function renderHistoryTabHtml(ledger, settled) {
    const known = settled.filter((r) => finiteOrNull(r.realized_pnl_usd) != null);
    const realizedSum = known.reduce((s, r) => s + Number(r.realized_pnl_usd), 0);
    const nFull = settled.filter((r) => closeTypeOf(r) === "FULL").length;
    const nPartial = settled.filter((r) => closeTypeOf(r) === "PARTIAL").length;
    const wins = known.filter((r) => Number(r.realized_pnl_usd) > 0).length;
    const winRate = known.length ? (wins / known.length) * 100 : null;

    const statsBar = `
      <div class="ct-hist-stats tabular">
        <div class="ct-hstat">
          <span>已平倉筆數</span>
          <strong>${settled.length} 筆</strong>
          <small>全部平倉 ${nFull} ／ 部分平倉 ${nPartial}</small>
        </div>
        <div class="ct-hstat">
          <span>勝率</span>
          <strong class="${winRate != null && winRate >= 50 ? "ct-pos" : ""}">${winRate == null ? "—" : `${winRate.toFixed(1)}%`}</strong>
          <small>${known.length ? `獲利 ${wins} ／ 共 ${known.length} 筆` : "等待首筆平倉"}</small>
        </div>
        <div class="ct-hstat">
          <span>累計已實現收益</span>
          <strong class="${ctPnlCls(known.length ? realizedSum : null)}">${known.length ? (ledger.id === "crypto-v2-dual" ? fmtRawSignedUsd(realizedSum) : fmtSignedUsd(realizedSum, 2)) : "$0.00"}</strong>
          <small>${historyCostNote(ledger, settled, realizedSum)}</small>
        </div>
      </div>
    `;

    const rowsHtml = settled.length ? settled.map((r) => {
      const badge = positionBadgeInfo(ledger, r);
      const isStop = String(r.close_reason || "").includes("STOP") || String(r.close_reason_zh || "").includes("停損");
      const isPartial = closeTypeOf(r) === "PARTIAL";
      const typeLabel = isPartial ? "部分平倉" : (isStop ? "全部平倉・停損" : "全部平倉");
      const typeCls = isStop ? "ct-close-stop" : (isPartial ? "ct-close-partial" : "ct-close-full");

      return `
        <div class="ct-hist-row">
          <div class="ct-hist-cell ct-h-coin">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong class="ct-hist-main">${escHtml(r.name_zh || r.symbol)}</strong>
              <span class="ct-side-tag ${badge.tagCls}">${escHtml(badge.label)}</span>
            </div>
            <span class="ct-hist-sub">${escHtml(r.engine_zh || "--")}</span>
          </div>

          <div class="ct-hist-cell ct-h-type">
            <span class="ct-close-pill ${typeCls}">${escHtml(typeLabel)}</span>
            <span class="ct-hist-sub">${escHtml(r.close_reason_zh || actionZh(r.close_reason))}</span>
          </div>

          <div class="ct-hist-cell ct-h-px tabular">
            <span class="ct-hist-main">${fmtPrice(r.entry_px)} → ${fmtPrice(r.exit_px)}</span>
            <span class="ct-hist-sub">開倉價 → 平倉價</span>
          </div>

          <div class="ct-hist-cell ct-h-pnl is-right tabular">
            <span class="ct-hist-main ${ctPnlCls(r.realized_pnl_usd)}">${fmtMaybeUsd(r.realized_pnl_usd, true)}</span>
            <span class="ct-hist-sub ${ctPnlCls(r.realized_ret_pct)}">${fmtMaybePct(r.realized_ret_pct)}</span>
          </div>

          <div class="ct-hist-cell ct-h-time is-right tabular">
            <span class="ct-hist-main">${escHtml(fmtShortTaipei(r.exit_taipei || r.exit_utc))}</span>
            <span class="ct-hist-sub">平倉時間（台北）</span>
          </div>
        </div>
      `;
    }).join("") : `<div class="ct-empty-state">目前尚無已平倉歷史倉位。</div>`;

    return `${statsBar}<div class="ct-hist-list">${rowsHtml}</div>`;
  }

  /* ==================== 五、最底下「進階資料」摺疊區（完整保留工程明細與回測對照） ==================== */
  function renderAdvancedFoldHtml(ledger, settled) {
    const opens = openPositions(ledger);
    const trades = ledger.trade_history || ledger.trades || [];
    const rules = ledger.rules || {};
    const bt = rules.backtest_reference || {};
    const dash = ledger.raw_dashboard || {};
    const summary = dash.summary || {};

    let btHtml = "";
    if (bt.summary_zh) {
      btHtml = `<p class="ct-muted" style="margin:8px 0 0;font-size:0.8rem;"><strong>${escHtml(bt.label_zh || "歷史回測對照")}：</strong>${escHtml(bt.summary_zh)}（${escHtml(bt.note_zh || "歷史回測參考，非模擬實盤績效")}）</p>`;
    } else if (bt.label_zh) {
      btHtml = `<p class="ct-muted tabular" style="margin:8px 0 0;font-size:0.8rem;"><strong>${escHtml(bt.label_zh)}：</strong>樣本內 ${escHtml(bt.is_period || "")} 年化 ${fmtPct(bt.is_cagr_pct)}／回撤 ${fmtPct(bt.is_mdd_pct)}；樣本外 ${escHtml(bt.oos_period || "")} 年化 ${fmtPct(bt.oos_cagr_pct)}／回撤 ${fmtPct(bt.oos_mdd_pct)}；全期最大回撤 ${fmtPct(bt.full_mdd_pct)}</p>`;
    }

    const candBlocks = (ledger.engines || []).map((eng) => {
      const sig = eng.signal || {};
      const tw = eng.target_weights || {};
      const twKeys = Object.keys(tw);
      const hasCand = Array.isArray(sig.candidates) && sig.candidates.length > 0;
      if (!hasCand && !sig.reason_zh && !twKeys.length) return "";
      const rows = hasCand ? sig.candidates.map((c) => {
        const bits = [];
        if (c.momentum_score != null) bits.push(`動能 ${Number(c.momentum_score).toFixed(3)}`);
        if (c.rsi2 != null) bits.push(`RSI(2) ${Number(c.rsi2).toFixed(2)}`);
        if (c.ma50 != null) bits.push(`50MA ${fmtPrice(c.ma50)}`);
        if (c.ma60 != null) bits.push(`60MA ${fmtPrice(c.ma60)}`);
        if (c.ma126 != null) bits.push(`126MA ${fmtPrice(c.ma126)}`);
        if (c.ma200 != null) bits.push(`200MA ${fmtPrice(c.ma200)}`);
        if (c.vol_20 != null) bits.push(`20日波動 ${Number(c.vol_20).toFixed(3)}`);
        if (c.vol_60 != null) bits.push(`60日波動 ${Number(c.vol_60).toFixed(3)}`);
        const st = c.eligible ? "合格" : (c.entry_signal ? "可進場" : (c.exit_signal ? "可出場" : (c.held ? "持有中" : "觀望")));
        return `<tr><td><strong>${escHtml(c.name_zh || c.symbol)}</strong></td><td>${fmtPrice(c.close)}</td><td class="wrap">${escHtml(bits.join("｜") || "--")}</td><td>${escHtml(st)}</td></tr>`;
      }).join("") : "";
      return `
        <div class="ct-adv-block">
          <h3>${escHtml(eng.name_zh || eng.id || "引擎訊號")}（配置 ${eng.allocation_pct || 100}%｜子淨值 ${fmtUsd(eng.equity_usd)}）</h3>
          ${sig.reason_zh ? `<p class="ct-muted" style="margin:0 0 8px;font-size:0.8rem;">${escHtml(sig.reason_zh)}</p>` : ""}
          ${twKeys.length ? `<p class="ct-muted tabular" style="margin:0 0 8px;font-size:0.8rem;">即時目標權重：${twKeys.map((k) => `${escHtml(k)} ${(Number(tw[k]) * 100).toFixed(1)}%`).join("、")}</p>` : ""}
          ${hasCand ? `<div class="table-wrap"><table class="ct-adv-table"><thead><tr><th>標的</th><th>收盤</th><th>關鍵指標</th><th>狀態</th></tr></thead><tbody>${rows}</tbody></table></div>` : ""}
        </div>`;
    }).join("");

    const rawOpenRows = opens.length ? opens.map((p) => {
      const hold = holdingDays(p);
      const fund = finiteOrNull(p.acc_funding_usd);
      return `<tr>
        <td><strong>${escHtml(p.name_zh || p.symbol)}</strong></td>
        <td>${escHtml(p.engine_zh || "--")}</td>
        <td>${escHtml(p.side_zh || p.side || "--")}</td>
        <td>${fmtUsd(p.notional_usd || p.market_value_usd)}</td>
        <td>${fmtPct(p.weight_pct, false)}</td>
        <td>${p.qty == null ? "--" : Number(p.qty).toLocaleString("en-US", { maximumFractionDigits: 8 })}</td>
        <td>${fmtPrice(p.avg_px)} / ${fmtPrice(p.last_px)}</td>
        <td class="${ctPnlCls(p.unrealized_pnl_usd)}">${fmtMaybeUsd(p.unrealized_pnl_usd, true)} (${fmtMaybePct(p.unrealized_ret_pct)})</td>
        <td>${fund == null ? "--" : fmtSignedUsd(fund, 4)}</td>
        <td>${escHtml(fmtOpenTime(p))}${hold != null ? ` (${hold.toFixed(1)}d)` : ""}</td>
      </tr>`;
    }).join("") : `<tr><td colspan="10" class="ct-muted">目前無持倉</td></tr>`;

    const rawSettledRows = settled.length ? settled.map((r) => `<tr>
      <td>${escHtml(r.exit_taipei || fmtTaipei(r.exit_utc))}</td>
      <td><strong>${escHtml(r.name_zh || r.symbol)}</strong></td>
      <td>${closeTypeOf(r) === "PARTIAL" ? "部分平倉" : "全部平倉"}</td>
      <td>${fmtPrice(r.entry_px)} → ${fmtPrice(r.exit_px)}</td>
      <td>${r.closed_qty == null && r.qty == null ? "--" : Number(r.closed_qty != null ? r.closed_qty : r.qty).toLocaleString("en-US", { maximumFractionDigits: 8 })}</td>
      <td>${fmtMaybeUsd(closedNotional(r))}</td>
      <td>${finiteOrNull(r.fee_usd) == null && finiteOrNull(r.slip_usd) == null ? "--" : `${fmtMaybeUsd(r.fee_usd)} / ${fmtMaybeUsd(r.slip_usd)}`}</td>
      <td class="${ctPnlCls(r.realized_pnl_usd)}">${fmtMaybeUsd(r.realized_pnl_usd, true)} (${fmtMaybePct(r.realized_ret_pct)})</td>
      <td class="wrap">${escHtml(r.close_reason_zh || r.close_reason || "--")}</td>
    </tr>`).join("") : `<tr><td colspan="9" class="ct-muted">尚無已結算紀錄</td></tr>`;

    const rawTradeRows = trades.length ? trades.map((t) => `<tr>
      <td>${escHtml(t.date || fmtTaipei(t.ts_utc))}</td>
      <td>${escHtml(t.engine_zh || "--")}</td>
      <td><strong>${escHtml(t.name_zh || t.symbol || "--")}</strong></td>
      <td>${escHtml(t.side_zh || t.action || "--")}</td>
      <td>${t.qty == null ? "--" : Number(t.qty).toLocaleString("en-US", { maximumFractionDigits: 6 })}</td>
      <td>${fmtPrice(t.price)}</td>
      <td class="wrap">${escHtml(t.reason_zh || actionZh(t.action) || "--")}</td>
    </tr>`).join("") : `<tr><td colspan="7" class="ct-muted">尚無成交明細</td></tr>`;

    return `
      <details class="ct-adv-fold" id="ct-advanced-fold">
        <summary>
          <span>進階資料（歷史回測對照、工程持倉表、全部成交明細與系統狀態）</span>
          <span style="font-size:0.76rem;color:#38bdf8;">展開 / 收合</span>
        </summary>
        <div class="ct-adv-body">
          <div class="ct-adv-block">
            <h3>系統與歷史回測對照</h3>
            <div class="ct-adv-strip tabular">
              <span>啟動基準：<strong>${escHtml(ledger.started_label_zh || fmtUsd(ledger.initial_capital_usd, 0))}</strong></span>
              <span>帳本更新（台北）：<strong>${escHtml(ledger.updated_at_taipei || fmtTaipei(ledger.updated_at_utc))}</strong></span>
              ${summary.v2_start_equity_usd != null ? `<span>V2 切分淨值：<strong>${fmtUsd(summary.v2_start_equity_usd)}</strong></span>` : ""}
              ${ledger.accounting_ok != null ? `<span>帳務核對：<strong>${ledger.accounting_ok ? "通過" : "異常"}</strong></span>` : ""}
              ${ledger.id === "crypto-v2-dual" ? `<span>即時報價狀態：<strong>${escHtml(liveQuoteLabel)}</strong></span>` : ""}
            </div>
            ${ledger.launch_fill_note_zh ? `<p class="ct-muted" style="margin:6px 0 0;font-size:0.79rem;">${escHtml(ledger.launch_fill_note_zh)}</p>` : ""}
            ${btHtml}
          </div>

          ${candBlocks}

          <div class="ct-adv-block">
            <h3>目前持倉工程明細（${opens.length} 筆）</h3>
            <div class="table-wrap"><table class="ct-adv-table"><thead><tr>
              <th>標的</th><th>引擎</th><th>方向</th><th>名目價值</th><th>權重</th><th>數量</th><th>開倉 / 現價</th><th>未實現盈虧</th><th>累積資金費</th><th>開倉時間</th>
            </tr></thead><tbody>${rawOpenRows}</tbody></table></div>
          </div>

          <div class="ct-adv-block">
            <h3>歷史倉位／已結算（${settled.length} 筆）</h3>
            <div class="table-wrap"><table class="ct-adv-table"><thead><tr>
              <th>平倉時間</th><th>標的</th><th>類型</th><th>進場 → 平倉價</th><th>平倉數量</th><th>平倉金額</th><th>手續費／滑點</th><th>已實現盈虧</th><th>平倉原因</th>
            </tr></thead><tbody>${rawSettledRows}</tbody></table></div>
          </div>

          <div class="ct-adv-block">
            <h3>全部成交明細（${trades.length} 筆）</h3>
            <div class="table-wrap"><table class="ct-adv-table"><thead><tr>
              <th>時間（台北）</th><th>引擎</th><th>標的</th><th>動作</th><th>數量</th><th>價格</th><th>說明</th>
            </tr></thead><tbody>${rawTradeRows}</tbody></table></div>
          </div>
        </div>
      </details>
    `;
  }

  /* ==================== 詳情頁互動綁定與原地刷新 ==================== */
  function bindOpenTabInteractions(ledger) {
    const body = document.getElementById("ct-book-body");
    if (!body) return;

    body.querySelectorAll("[data-ct-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        posSideFilter = btn.getAttribute("data-ct-filter") || "all";
        destroyActiveKline();
        selectedPosKey = null;
        rerenderBookBody(ledger);
      });
    });

    const sortSel = document.getElementById("ct-pos-sort");
    if (sortSel) {
      sortSel.addEventListener("change", () => {
        posSortKey = sortSel.value || "upnl";
        rerenderBookBody(ledger);
      });
    }

    const opens = openPositions(ledger);
    const byKey = {};
    opens.forEach((p, idx) => { byKey[positionKeyOf(p, idx)] = p; });

    body.querySelectorAll("[data-pos-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-pos-key");
        const p = byKey[key];
        if (!p) return;
        const isMobile = window.innerWidth <= 720;

        if (isMobile) {
          selectedPosKey = key;
          body.querySelectorAll(".ct-pos-wrap.is-selected").forEach((el) => el.classList.remove("is-selected"));
          btn.closest(".ct-pos-wrap")?.classList.add("is-selected");
          openPositionKline(ledger, p, key);
          return;
        }

        if (selectedPosKey === key) {
          selectedPosKey = null;
          destroyActiveKline();
          rerenderBookBody(ledger);
          return;
        }
        selectedPosKey = key;
        destroyActiveKline();
        rerenderBookBody(ledger);
        openPositionKline(ledger, p, key);
      });
    });

    body.querySelectorAll("[data-ct-kline-close]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectedPosKey = null;
        destroyActiveKline();
        rerenderBookBody(ledger);
      });
    });
  }

  function rerenderBookBody(ledger) {
    const body = document.getElementById("ct-book-body");
    if (!body) return;
    if (activeDetailTab === "history") {
      destroyActiveKline();
      body.innerHTML = renderHistoryTabHtml(ledger, collectSettled(ledger));
    } else {
      body.innerHTML = renderOpenTabHtml(ledger);
      bindOpenTabInteractions(ledger);
    }
  }

  function updateLiveMetricsInPlace(ledger) {
    const pinFile = ledger && ledger.id === "crypto-v2-dual";
    const retVal = pinFile ? ledger.base_return_pct : ledger.return_pct;
    const pnlVal = pinFile ? ledger.base_pnl_usd : ledger.pnl_usd;
    const eqVal = pinFile ? ledger.base_equity_usd : ledger.equity_usd;
    const elRet = document.getElementById("ct-pstat-ret");
    if (elRet) { elRet.textContent = fmtPct(retVal, true, 2); elRet.className = `ct-pstat-val is-big tabular ${ctPnlCls(retVal)}`; }
    const showRaw = ledger && (ledger.id === "crypto-v2-dual" || Number(ledger.dividend_cash_usd) > 0);
    const elPnl = document.getElementById("ct-pstat-pnl");
    if (elPnl) { elPnl.textContent = showRaw ? fmtRawSignedUsd(pnlVal) : fmtSignedUsd(pnlVal, 2); elPnl.className = `ct-pstat-val tabular ${ctPnlCls(pnlVal)}`; }
    const elEq = document.getElementById("ct-pstat-eq");
    if (elEq) elEq.textContent = showRaw ? fmtRawSignedUsd(eqVal).replace(/^\+/, "") : fmtUsd(eqVal, 2);
    const qNote = document.getElementById("ct-book-quote-note");
    if (qNote && ledger.id === "crypto-v2-dual") qNote.textContent = `即時報價：${liveQuoteShort}`;

    // 僅更新持倉卡片數字（避免重繪時把正在看的 K 線圖清掉！）
    if (activeDetailTab === "open") {
      const opens = openPositions(ledger);
      opens.forEach((p, idx) => {
        const key = positionKeyOf(p, idx);
        const wrap = document.querySelector(`[data-pos-wrap="${CSS.escape(key)}"]`);
        if (!wrap) return;
        const usdEl = wrap.querySelector(".ct-pos-pnl-usd");
        const pctEl = wrap.querySelector(".ct-pos-pnl-pct");
        if (usdEl) { usdEl.textContent = fmtMaybeUsd(p.unrealized_pnl_usd, true); usdEl.className = `ct-pos-pnl-usd ${ctPnlCls(p.unrealized_pnl_usd)}`; }
        if (pctEl) { pctEl.textContent = fmtMaybePct(p.unrealized_ret_pct); pctEl.className = `ct-pos-pnl-pct ${ctPnlCls(p.unrealized_ret_pct)}`; }
        const strongs = wrap.querySelectorAll(".ct-pos-fields strong");
        if (strongs.length >= 4) {
          strongs[1].textContent = fmtPrice(p.last_px);
          strongs[2].textContent = fmtUsd(p.notional_usd || p.market_value_usd, 0);
          strongs[3].textContent = finiteOrNull(p.weight_pct) != null ? `${Number(p.weight_pct).toFixed(1)}%` : "--";
        }
      });
    }
  }

  /* ==================== 詳情頁主渲染 ==================== */
  function renderDetail(ledger) {
    const root = document.getElementById("strategy-detail-root");
    if (!root) return;
    if (!ledger) {
      destroyActiveKline();
      root.innerHTML = `<div class="ct-surface"><p class="error-box">找不到這套策略，或資料暫時無法讀取。</p><a class="btn" href="#/strategies">← 返回策略專區</a></div>`;
      return;
    }

    if (lastStrategyId !== ledger.id) {
      lastStrategyId = ledger.id;
      activeDetailTab = "open";
      chartRange = "all";
      posSideFilter = "all";
      posSortKey = "upnl";
      selectedPosKey = null;
      destroyActiveKline();
    }

    applyLiveMarks(ledger);

    const tm = TRADER_META[ledger.id] || {
      name: ledger.name_zh || ledger.id,
      avatar: "策略",
      avCls: "av-us",
      tags: ledger.market_tags_zh || [],
      oneLineRule: (ledger.rules && ledger.rules.summary_zh) || "",
    };
    const opens = openPositions(ledger);
    const settled = collectSettled(ledger);
    const mddAbs = Math.abs(finiteOrNull(ledger.max_drawdown_pct) || 0);
    const rules = ledger.rules || {};
    const tagHtml = (tm.tags || []).map((t) => `<span class="ct-mtag">${escHtml(t)}</span>`).join("");
    const quoteText = ledger.id === "crypto-v2-dual"
      ? `即時報價：${liveQuoteShort}`
      : `收盤價更新：${ledger.updated_at_taipei || fmtTaipei(ledger.updated_at_utc)}`;

    const tabBodyHtml = activeDetailTab === "history"
      ? renderHistoryTabHtml(ledger, settled)
      : renderOpenTabHtml(ledger);

    root.innerHTML = `
      <!-- ① 交易員資料列（精簡） -->
      <section class="ct-profile-card" aria-label="交易員基本資料">
        <div class="ct-profile-top">
          <div class="ct-profile-left">
            <a class="ct-back-btn" href="#/strategies">← 列表</a>
            <span class="ct-trader-avatar ${tm.avCls}" aria-hidden="true">${escHtml(tm.avatar)}</span>
            <h1 class="ct-profile-name">${escHtml(tm.name)}</h1>
            <span class="ct-status-dot-pill"><span class="ct-dot"></span>模擬追蹤中</span>
            <div class="ct-market-tags" style="margin-top:0;">${tagHtml}</div>
          </div>
          <div class="ct-profile-right">
            <span class="ct-list-updated tabular">更新 ${escHtml(ledger.updated_at_taipei || fmtTaipei(ledger.updated_at_utc))}（台北）</span>
            <button type="button" class="ct-glossary-mini-btn" data-open-sz-glossary aria-haspopup="dialog" aria-controls="sz-glossary-modal">💡 名詞小抄</button>
          </div>
        </div>

        <div class="ct-profile-stats">
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">累計收益率</span>
            <strong class="ct-pstat-val is-big tabular ${ctPnlCls(ledger.id === "crypto-v2-dual" ? ledger.base_return_pct : ledger.return_pct)}" id="ct-pstat-ret">${fmtPct(ledger.id === "crypto-v2-dual" ? ledger.base_return_pct : ledger.return_pct, true, 2)}</strong>
          </div>
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">累計收益</span>
            <strong class="ct-pstat-val tabular ${ctPnlCls(ledger.id === "crypto-v2-dual" ? ledger.base_pnl_usd : ledger.pnl_usd)}" id="ct-pstat-pnl">${ledger.id === "crypto-v2-dual" || Number(ledger.dividend_cash_usd) > 0 ? fmtRawSignedUsd(ledger.id === "crypto-v2-dual" ? ledger.base_pnl_usd : ledger.pnl_usd) : fmtSignedUsd(ledger.pnl_usd, 2)}</strong>
            ${ledger.id === "crypto-v2-dual" ? `<small>自 11/16，依目前帳本淨值</small>` : ""}
            ${Number(ledger.dividend_cash_usd) > 0 ? `<small>含應入帳配息 ${fmtRawSignedUsd(ledger.dividend_cash_usd)}</small>` : ""}
          </div>
          ${ledger.id === "crypto-v2-dual" ? cryptoPnlScopeHtml(ledger) : ""}
          ${Number(ledger.dividend_cash_usd) > 0 ? `<div class="ct-pstat" style="grid-column:1/-1;"><span class="ct-pstat-lbl">持有期間配息</span><small>${(ledger.dividend_rows || []).map((r) => `${escHtml(r.symbol)} ${escHtml(r.ex_date)} 持有 ${r.qty} 股，每股 ${r.amount_usd}，合計 ${fmtRawSignedUsd(r.cash_usd)}`).join("；")}。帳本收盤淨值 ${fmtRawSignedUsd(ledger.book_equity_usd).replace("+", "")} 加上配息 ${fmtRawSignedUsd(ledger.dividend_cash_usd)} ＝ 帳戶總值 ${fmtRawSignedUsd(ledger.equity_usd).replace("+", "")}。配息只修正顯示，沒有改持倉、也沒有下單。</small></div>` : ""}
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">帳戶總值</span>
            <strong class="ct-pstat-val tabular" id="ct-pstat-eq">${ledger.id === "crypto-v2-dual" || Number(ledger.dividend_cash_usd) > 0 ? fmtRawSignedUsd(ledger.id === "crypto-v2-dual" ? ledger.base_equity_usd : ledger.equity_usd).replace(/^\+/, "") : fmtUsd(ledger.equity_usd, 2)}</strong>
          </div>
          <div class="ct-pstat">
            <span class="ct-pstat-lbl"><button type="button" class="sz-term-tip" data-sz-glossary="max_dd">最大回撤</button></span>
            <strong class="ct-pstat-val tabular">${mddAbs < 0.005 ? "0.00%" : `-${mddAbs.toFixed(2)}%`}</strong>
          </div>
        </div>

        <details class="ct-rules-inline">
          <summary>
            <span class="ct-rules-summary-txt"><strong>策略規則：</strong>${escHtml(tm.oneLineRule)}</span>
            <span class="ct-rules-toggle">展開規則 ▾</span>
          </summary>
          <div class="ct-rules-body">
            <ul>
              ${rules.summary_zh ? `<li>${escHtml(rules.summary_zh)}</li>` : ""}
              ${rules.allocation_zh ? `<li>${escHtml(rules.allocation_zh)}</li>` : ""}
              ${rules.engine_a_zh ? `<li>${escHtml(rules.engine_a_zh)}</li>` : ""}
              ${rules.engine_b_zh ? `<li>${escHtml(rules.engine_b_zh)}</li>` : ""}
              ${rules.execution_zh ? `<li>${escHtml(rules.execution_zh)}</li>` : ""}
            </ul>
          </div>
        </details>
      </section>

      <!-- ② 精簡收益曲線（7天 / 30天 / 全部） -->
      <section class="ct-chart-card" aria-label="收益走勢">
        <div class="ct-chart-head">
          <h2 class="ct-chart-title">
            <span>收益走勢</span>
            <span class="ct-chart-stat tabular" id="ct-chart-stat">--</span>
          </h2>
          <div class="ct-sort-tabs" role="tablist" aria-label="時間區間">
            <button type="button" class="ct-sort-btn${chartRange === "7d" ? " is-active" : ""}" data-ct-range="7d" role="tab" aria-selected="${chartRange === "7d" ? "true" : "false"}">7天</button>
            <button type="button" class="ct-sort-btn${chartRange === "30d" ? " is-active" : ""}" data-ct-range="30d" role="tab" aria-selected="${chartRange === "30d" ? "true" : "false"}">30天</button>
            <button type="button" class="ct-sort-btn${chartRange === "all" ? " is-active" : ""}" data-ct-range="all" role="tab" aria-selected="${chartRange === "all" ? "true" : "false"}">全部</button>
          </div>
        </div>
        <div class="ct-canvas-wrap">
          <canvas id="ct-perf-canvas" height="205"></canvas>
          <div id="ct-perf-tooltip" class="ct-chart-tooltip" style="display:none;"></div>
        </div>
      </section>

      <!-- ③ 頁面主角：目前持倉 / 歷史倉位 -->
      <section class="ct-book-card" aria-label="目前持倉與歷史倉位">
        <div class="ct-book-tabs">
          <div class="ct-book-tab-group" role="tablist">
            <button type="button" class="ct-tab-btn${activeDetailTab === "open" ? " is-active" : ""}" data-ct-tab="open" role="tab" aria-selected="${activeDetailTab === "open" ? "true" : "false"}">
              目前持倉 <span class="ct-tab-num tabular">${opens.length}</span>
            </button>
            <button type="button" class="ct-tab-btn${activeDetailTab === "history" ? " is-active" : ""}" data-ct-tab="history" role="tab" aria-selected="${activeDetailTab === "history" ? "true" : "false"}">
              歷史倉位 <span class="ct-tab-num tabular">${settled.length}</span>
            </button>
          </div>
          <span class="ct-book-quote-note tabular" id="ct-book-quote-note">${escHtml(quoteText)}</span>
        </div>
        <div class="ct-book-body" id="ct-book-body">${tabBodyHtml}</div>
      </section>

      <!-- ④ 最底下「進階資料」摺疊區 -->
      ${renderAdvancedFoldHtml(ledger, settled)}
    `;

    // 綁定走勢區間按鈕
    root.querySelectorAll("[data-ct-range]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-ct-range") || "all";
        if (next === chartRange) return;
        chartRange = next;
        root.querySelectorAll("[data-ct-range]").forEach((b) => {
          const active = b === btn;
          b.classList.toggle("is-active", active);
          b.setAttribute("aria-selected", active ? "true" : "false");
        });
        drawEquityChart(ledger);
      });
    });

    // 綁定頁籤切換
    root.querySelectorAll("[data-ct-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-ct-tab") || "open";
        if (next === activeDetailTab) return;
        activeDetailTab = next;
        root.querySelectorAll("[data-ct-tab]").forEach((b) => {
          const active = b === btn;
          b.classList.toggle("is-active", active);
          b.setAttribute("aria-selected", active ? "true" : "false");
        });
        rerenderBookBody(ledger);
      });
    });

    if (activeDetailTab === "open") {
      bindOpenTabInteractions(ledger);
    }

    requestAnimationFrame(() => drawEquityChart(ledger));
    ensureLiveTimer(ledger);
  }

  /* ==================== 加密瀏覽器即時報價（8 秒輪詢，原地更新不打斷 K 線） ==================== */
  async function fetchJsonSoft(url) {
    const res = await fetchSoft(url, 6000);
    return await res.json();
  }

  async function refreshCryptoLiveMarks(ledger) {
    if (!ledger || ledger.id !== "crypto-v2-dual" || liveBusy) return;
    liveBusy = true;
    const next = {};
    const sources = new Set();
    try {
      const spotPos = openPositions(ledger).filter((p) => p.quote_kind === "spot");
      const perpPos = openPositions(ledger).filter((p) => p.quote_kind === "perp");
      try {
        const okxSpot = await fetchJsonSoft("https://www.okx.com/api/v5/market/tickers?instType=SPOT");
        const byInst = {};
        ((okxSpot && okxSpot.data) || []).forEach((row) => { byInst[row.instId] = row; });
        spotPos.forEach((p) => {
          const inst = String(p.symbol || "").replace("USDT", "-USDT");
          const row = byInst[inst];
          if (row && row.last) { next[p.symbol] = { price: Number(row.last), source: "OKX 現貨" }; sources.add("OKX 現貨"); }
        });
      } catch (_) {}
      try {
        const okxSwap = await fetchJsonSoft("https://www.okx.com/api/v5/market/tickers?instType=SWAP");
        const byInst = {};
        ((okxSwap && okxSwap.data) || []).forEach((row) => { byInst[row.instId] = row; });
        perpPos.forEach((p) => {
          const raw = String(p.symbol || "");
          const base = raw.replace("USDT", "");
          for (const inst of [`${base}-USDT-SWAP`, `${base.replace(/^1000/, "")}-USDT-SWAP`]) {
            const row = byInst[inst];
            if (row && row.last) {
              let px = Number(row.last);
              if (raw.startsWith("1000") && !inst.startsWith("1000") && px < 1) px *= 1000;
              next[p.symbol] = { price: px, source: "OKX 永續" };
              sources.add("OKX 永續");
              break;
            }
          }
        });
      } catch (_) {}
      const missingSpot = spotPos.filter((p) => !next[p.symbol]).map((p) => p.symbol).filter(Boolean);
      if (missingSpot.length) {
        try {
          const qs = encodeURIComponent(JSON.stringify(missingSpot));
          const bin = await fetchJsonSoft(`https://data-api.binance.vision/api/v3/ticker/price?symbols=${qs}`);
          (Array.isArray(bin) ? bin : []).forEach((row) => {
            if (row && row.symbol && row.price) { next[row.symbol] = { price: Number(row.price), source: "Binance 現貨" }; sources.add("Binance 現貨"); }
          });
        } catch (_) {}
      }
      liveMarks = next;
      if (sources.size) {
        const joined = Array.from(sources).join("＋");
        liveQuoteShort = `${joined}（8 秒更新）`;
        liveQuoteLabel = `${joined}（每 8 秒自動更新）`;
      } else {
        liveQuoteShort = "帳本標記價";
        liveQuoteLabel = "帳本標記價";
      }
      if (detailLedger && detailLedger.id === "crypto-v2-dual" && currentRoute().route === "strategies" && currentRoute().id) {
        applyLiveMarks(detailLedger);
        updateLiveMetricsInPlace(detailLedger);
      }
    } finally {
      liveBusy = false;
    }
  }

  function ensureLiveTimer(ledger) {
    if (!ledger || ledger.id !== "crypto-v2-dual") {
      if (liveTimer) { clearInterval(liveTimer); liveTimer = null; }
      return;
    }
    if (liveTimer) return;
    refreshCryptoLiveMarks(ledger);
    liveTimer = setInterval(() => refreshCryptoLiveMarks(detailLedger), CFG.LIVE_REFRESH_MS || 8000);
  }

  /* ==================== 路由、排序與排程刷新 ==================== */
  function currentRoute() {
    const raw = (window.location.hash || "#/wall").replace(/^#\/?/, "");
    const parts = raw.split("/").filter(Boolean);
    return { route: parts[0] || "wall", id: parts[1] ? decodeURIComponent(parts[1]) : null };
  }

  async function refreshStrategies(isBackground = false) {
    const { route, id } = currentRoute();
    if (route !== "strategies") return;
    try {
      const reg = await loadRegistry();
      const metas = reg.strategies || [];

      if (id) {
        if (lastStrategyId !== id) {
          lastStrategyId = id;
          activeDetailTab = "open";
          chartRange = "all";
          posSideFilter = "all";
          posSortKey = "upnl";
          selectedPosKey = null;
          destroyActiveKline();
        }
        const meta = metas.find((m) => m.id === id);
        if (!meta) { detailLedger = null; renderDetail(null); return; }
        // 若使用者正在看 K 線且為背景刷新，不整頁重建以免打斷看圖
        if (isBackground && selectedPosKey) return;
        if (ledgerCache[id] && !isBackground) {
          detailLedger = ledgerCache[id];
          renderDetail(detailLedger);
        }
        try {
          const fresh = await loadStrategyLedger(meta);
          ledgerCache[id] = fresh;
          if (currentRoute().route === "strategies" && currentRoute().id === id) {
            detailLedger = fresh;
            if (isBackground && selectedPosKey) updateLiveMetricsInPlace(detailLedger);
            else renderDetail(detailLedger);
          }
        } catch (_) {
          if (!ledgerCache[id] && currentRoute().route === "strategies" && currentRoute().id === id) {
            detailLedger = null;
            renderDetail(null);
          }
        }
        return;
      }

      detailLedger = null;
      selectedPosKey = null;
      destroyActiveKline();
      ensureLiveTimer(null);

      const loaded = await Promise.all(metas.map(async (meta) => {
        try {
          const ledger = await loadStrategyLedger(meta);
          ledgerCache[meta.id] = ledger;
          return ledger;
        } catch (err) {
          if (ledgerCache[meta.id]) return ledgerCache[meta.id];
          return { id: meta.id, name_zh: meta.name_zh, error: err.message || String(err) };
        }
      }));
      cards = loaded;
      if (currentRoute().route === "strategies" && !currentRoute().id) renderOverview();
    } catch (err) {
      if (!cards.length && !detailLedger) {
        const box = document.getElementById(id ? "strategy-detail-root" : "strategy-cards");
        if (box) box.innerHTML = `<div class="error-box">策略專區資料來源失敗：${escHtml(err.message || err)}</div>`;
      }
    }
  }

  function bindOverviewSort() {
    const wrap = document.getElementById("ct-overview-sort");
    if (!wrap) return;
    wrap.querySelectorAll("[data-ct-sort]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const next = btn.getAttribute("data-ct-sort") || "return";
        if (next === overviewSort) return;
        overviewSort = next;
        wrap.querySelectorAll("[data-ct-sort]").forEach((b) => b.classList.toggle("is-active", b === btn));
        renderOverview();
      });
    });
  }

  window.__SIGNAL_DESK_STRATEGIES__ = { refreshStrategies, renderOverview, renderDetail };

  setupGlossaryUI();
  bindOverviewSort();

  window.addEventListener("hashchange", () => {
    closeMobileKlineDrawer();
    setTimeout(() => refreshStrategies(false), 20);
  });
  document.getElementById("refresh-btn")?.addEventListener("click", () => {
    refreshStrategies(false);
  });
  let resizeTimer = null;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (detailLedger && currentRoute().route === "strategies" && currentRoute().id) {
        drawEquityChart(detailLedger);
        if (activeKlineChart) {
          const host = window.innerWidth <= 720
            ? document.getElementById("ct-kline-mobile-host")
            : (selectedPosKey ? document.getElementById(`ct-kline-host-${CSS.escape(selectedPosKey)}`) : null);
          if (host && host.clientWidth > 0) {
            activeKlineChart.applyOptions({ width: host.clientWidth, height: host.clientHeight || 310 });
          }
        }
      }
    }, 120);
  });

  if ((window.location.hash || "").includes("strategies")) {
    refreshStrategies(false);
  }
  setInterval(() => refreshStrategies(true), REFRESH_MS);
})();
