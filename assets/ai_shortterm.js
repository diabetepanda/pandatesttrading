(function () {
  "use strict";

  const CFG = window.SIGNAL_DESK_CONFIG || {};
  const DATA_BASE = CFG.DATA_BASE || "https://raw.githubusercontent.com/diabetepanda/pandatesttrading/data";
  const REQUEST_TIMEOUT_MS = Math.max(CFG.REQUEST_TIMEOUT_MS || 0, 10000);
  const SUPPORTED_SHORT_INTERVALS = ["1m", "15m", "1h", "4h"];
  const TAIPEI_OFFSET_SEC = 8 * 3600;

  let currentLedger = null;
  let openDirFilter = "all";
  let historyDirFilter = "all";
  let historySymbolQuery = "";
  let selectedKlineKey = null;
  let selectedKlineItem = null;
  let selectedKlineInterval = "15m";
  let activeChart = null;
  let klineReqToken = 0;
  let klineCache = {};
  let resizeBound = false;
  let modalBound = false;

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
    return `${sign}$${Math.abs(n).toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })}`;
  }

  function fmtSignedUsd(val, digits = 2) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n).toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })}`;
  }

  function fmtPct(val, signed = true, digits = 2) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    const sign = signed && n > 0 ? "+" : "";
    return `${sign}${n.toFixed(digits)}%`;
  }

  function fmtQty(val) {
    const n = finiteOrNull(val);
    if (n == null) return "--";
    return n.toLocaleString("en-US", { maximumFractionDigits: 6 });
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

  function pnlCls(val) {
    const n = finiteOrNull(val);
    if (n == null || Math.abs(n) < 1e-9) return "ct-muted";
    return n > 0 ? "ct-pos" : "ct-neg";
  }

  function fmtTaipei(isoOrFormatted) {
    if (!isoOrFormatted) return "--";
    const raw = String(isoOrFormatted).trim();
    if (/^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}/.test(raw)) return raw;
    const dt = new Date(raw);
    if (Number.isNaN(dt.getTime())) return raw;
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
    const m = {};
    for (const p of parts) m[p.type] = p.value;
    const hh = m.hour === "24" ? "00" : (m.hour || "00");
    return `${m.year}/${m.month}/${m.day} ${hh}:${m.minute}:${m.second}`;
  }

  function fmtChartTaipeiTime(unixSec) {
    const dt = new Date((Number(unixSec) + TAIPEI_OFFSET_SEC) * 1000);
    if (Number.isNaN(dt.getTime())) return "";
    const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const dd = String(dt.getUTCDate()).padStart(2, "0");
    const hh = String(dt.getUTCHours()).padStart(2, "0");
    const mi = String(dt.getUTCMinutes()).padStart(2, "0");
    return `${mm}/${dd} ${hh}:${mi}`;
  }

  function directionInfo(dir) {
    const d = String(dir || "").toUpperCase();
    if (d === "SHORT") {
      return { key: "SHORT", label: "做空", tagCls: "ct-side-short", wrapCls: "is-short" };
    }
    return { key: "LONG", label: "做多", tagCls: "ct-side-long", wrapCls: "is-long" };
  }

  function fmtHoldHorizon(item) {
    if (item && item.planned_exit_horizon_zh) return String(item.planned_exit_horizon_zh);
    const mins = finiteOrNull(item && item.planned_hold_minutes);
    if (mins == null || mins <= 0) return "--";
    if (mins < 60) return `預計 ${Math.round(mins)} 分鐘內出場`;
    if (mins % 60 === 0) return `預計 ${mins / 60} 小時內出場`;
    const h = Math.floor(mins / 60);
    const r = Math.round(mins % 60);
    return `預計 ${h} 小時 ${r} 分鐘內出場`;
  }

  async function fetchSoft(url, timeoutMs = REQUEST_TIMEOUT_MS) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, { signal: ctrl.signal, cache: "no-store" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchLedgerJson() {
    const bust = `t=${Date.now()}`;
    const urls = [
      `${DATA_BASE}/ai_shortterm/ledger.json?${bust}`,
      `./data/ai_shortterm/ledger.json?${bust}`,
    ];
    let lastErr = null;
    for (const url of urls) {
      try {
        const res = await fetchSoft(url, 8000);
        const data = await res.json();
        if (data && data.schema === "ai_shortterm_ledger_v1") {
          return data;
        }
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error("無法讀取 AI 短線交易獨立帳本");
  }

  /* ==================== 短線 K 線抓取（1m / 15m / 1h / 4h 真實公開行情） ==================== */
  function normalizeCandles(rows) {
    const bySec = new Map();
    (rows || []).forEach((r) => {
      const sec = Math.floor(Number(r.time));
      const o = Number(r.open);
      const h = Number(r.high);
      const l = Number(r.low);
      const c = Number(r.close);
      if (!Number.isFinite(sec) || sec <= 0) return;
      if (![o, h, l, c].every((x) => Number.isFinite(x) && x > 0)) return;
      bySec.set(sec, { time: sec, open: o, high: h, low: l, close: c });
    });
    return Array.from(bySec.values()).sort((a, b) => a.time - b.time);
  }

  async function fetchBinanceIntraday(url, label) {
    const res = await fetchSoft(url, 7000);
    const arr = await res.json();
    if (!Array.isArray(arr) || arr.length < 2) return null;
    const candles = normalizeCandles(
      arr.map((r) => ({
        time: Math.floor(Number(r[0]) / 1000),
        open: Number(r[1]),
        high: Number(r[2]),
        low: Number(r[3]),
        close: Number(r[4]),
      }))
    );
    return candles.length >= 2 ? { candles, source: label } : null;
  }

  async function fetchOkxIntraday(instId, interval, label, scale = 1) {
    const okxBarMap = { "1m": "1m", "15m": "15m", "1h": "1H", "4h": "4H" };
    const bar = okxBarMap[interval] || "15m";
    const res = await fetchSoft(
      `https://www.okx.com/api/v5/market/candles?instId=${encodeURIComponent(instId)}&bar=${encodeURIComponent(bar)}&limit=120`,
      7000
    );
    const json = await res.json();
    if (!json || json.code !== "0" || !Array.isArray(json.data) || json.data.length < 2) return null;
    const candles = normalizeCandles(
      json.data.map((r) => ({
        time: Math.floor(Number(r[0]) / 1000),
        open: Number(r[1]) * scale,
        high: Number(r[2]) * scale,
        low: Number(r[3]) * scale,
        close: Number(r[4]) * scale,
      }))
    );
    return candles.length >= 2 ? { candles, source: label } : null;
  }

  async function loadShortTermKlines(item, interval) {
    const iv = SUPPORTED_SHORT_INTERVALS.includes(interval) ? interval : "15m";
    const rawSym = String((item && item.symbol) || "").trim().toUpperCase();
    const quoteKind = String((item && item.quote_kind) || "perp").toLowerCase();
    const cacheKey = `${rawSym}|${quoteKind}|${iv}`;
    const cached = klineCache[cacheKey];
    if (cached && Date.now() - cached.fetchedAt < 30000) {
      return cached.data;
    }

    const pairSym = rawSym.endsWith("USDT") ? rawSym : `${rawSym}USDT`;
    const base = pairSym.replace(/USDT$/, "");
    const unscaledBase = base.replace(/^1000/, "");
    const is1000 = base.startsWith("1000");

    const attempts = quoteKind === "spot"
      ? [
          () => fetchBinanceIntraday(`https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(pairSym)}&interval=${encodeURIComponent(iv)}&limit=150`, `Binance 現貨 ${iv}`),
          () => fetchOkxIntraday(`${base}-USDT`, iv, `OKX 現貨 ${iv}`, 1),
          () => fetchBinanceIntraday(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(pairSym)}&interval=${encodeURIComponent(iv)}&limit=150`, `Binance 永續 ${iv}`),
        ]
      : [
          () => fetchBinanceIntraday(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(pairSym)}&interval=${encodeURIComponent(iv)}&limit=150`, `Binance 永續 ${iv}`),
          () => fetchBinanceIntraday(`https://data-api.binance.vision/api/v3/klines?symbol=${encodeURIComponent(pairSym)}&interval=${encodeURIComponent(iv)}&limit=150`, `Binance 現貨 ${iv}`),
          () => fetchOkxIntraday(`${base}-USDT-SWAP`, iv, `OKX 永續 ${iv}`, 1),
          ...(is1000 ? [() => fetchOkxIntraday(`${unscaledBase}-USDT-SWAP`, iv, `OKX 永續 ${iv}（1000x）`, 1000)] : []),
          () => fetchOkxIntraday(`${base}-USDT`, iv, `OKX 現貨 ${iv}`, 1),
        ];

    for (const fn of attempts) {
      try {
        const res = await fn();
        if (res && res.candles && res.candles.length >= 2) {
          klineCache[cacheKey] = { fetchedAt: Date.now(), data: res };
          return res;
        }
      } catch (_) {}
    }
    return null;
  }

  function destroyActiveChart() {
    if (activeChart) {
      try {
        activeChart.remove();
      } catch (_) {}
      activeChart = null;
    }
  }

  function mountKlineChart(hostEl, data, item) {
    destroyActiveChart();
    if (!hostEl) return;
    if (!data || !Array.isArray(data.candles) || data.candles.length < 2 || typeof LightweightCharts === "undefined") {
      hostEl.innerHTML = `<div class="ct-kline-msg">暫時無法連線公開交易所 API 載入短線 K 線（不捏造行情）</div>`;
      return;
    }

    hostEl.innerHTML = "";
    const width = hostEl.clientWidth || 640;
    const height = hostEl.clientHeight || 310;
    const chart = LightweightCharts.createChart(hostEl, {
      width,
      height,
      layout: { background: { color: "#090d13" }, textColor: "#94a3b8" },
      grid: {
        vertLines: { color: "rgba(255,255,255,0.04)" },
        horzLines: { color: "rgba(255,255,255,0.05)" },
      },
      rightPriceScale: { borderColor: "rgba(255,255,255,0.1)" },
      timeScale: {
        borderColor: "rgba(255,255,255,0.1)",
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 8,
        tickMarkFormatter: (time) => fmtChartTaipeiTime(time),
      },
      localization: {
        timeFormatter: (time) => `${fmtChartTaipeiTime(time)} (台北)`,
      },
      crosshair: { mode: 0 },
    });
    activeChart = chart;

    const samplePx = finiteOrNull(item.mark_price) || finiteOrNull(item.exit_price) || finiteOrNull(item.entry_price) || data.candles[data.candles.length - 1].close;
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

    const entryPx = finiteOrNull(item.entry_price);
    if (entryPx != null && entryPx > 0) {
      series.createPriceLine({
        price: entryPx,
        color: "#38bdf8",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: `進場 ${fmtPrice(entryPx)}`,
      });
    }

    const slPx = finiteOrNull(item.planned_stop_loss);
    if (slPx != null && slPx > 0) {
      series.createPriceLine({
        price: slPx,
        color: "#ff5263",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: `預計停損 ${fmtPrice(slPx)}`,
      });
    }

    const tpPx = finiteOrNull(item.planned_take_profit);
    if (tpPx != null && tpPx > 0) {
      series.createPriceLine({
        price: tpPx,
        color: "#00c896",
        lineWidth: 2,
        lineStyle: 2,
        axisLabelVisible: true,
        title: `預計停利 ${fmtPrice(tpPx)}`,
      });
    }

    const exitPx = finiteOrNull(item.exit_price);
    if (exitPx != null && exitPx > 0) {
      series.createPriceLine({
        price: exitPx,
        color: "#f5b942",
        lineWidth: 2,
        lineStyle: 0,
        axisLabelVisible: true,
        title: `出場 ${fmtPrice(exitPx)}`,
      });
    }

    chart.timeScale().fitContent();
  }

  function klineFooterHtml(item) {
    const exitBit = finiteOrNull(item.exit_price) != null
      ? `<span class="aist-kf-item"><i class="aist-ll aist-ll-exit"></i>出場價 <strong>${fmtPrice(item.exit_price)}</strong></span>`
      : `<span class="aist-kf-item">最新標記價 <strong>${fmtPrice(item.mark_price != null ? item.mark_price : item.entry_price)}</strong></span>`;
    return `
      <div class="aist-kf-left">
        <span class="aist-kf-item"><i class="ct-kline-legend-line ct-ll-entry"></i>進場價 <strong>${fmtPrice(item.entry_price)}</strong></span>
        ${exitBit}
        <span class="aist-kf-item"><i class="ct-kline-legend-line ct-ll-sl"></i>預計停損 <strong class="ct-neg">${fmtPrice(item.planned_stop_loss)}</strong></span>
        <span class="aist-kf-item"><i class="aist-ll aist-ll-tp"></i>預計停利 <strong class="ct-pos">${fmtPrice(item.planned_take_profit)}</strong></span>
      </div>
      <span class="aist-kf-right">開倉（台北）：<strong>${escHtml(fmtTaipei(item.opened_at_taipei || item.opened_at_utc))}</strong></span>
    `;
  }

  function intervalTabsHtml(activeIv, scope) {
    return SUPPORTED_SHORT_INTERVALS.map((iv) => `
      <button type="button" class="ct-sort-btn${iv === activeIv ? " is-active" : ""}" data-aist-kline-iv="${iv}" data-aist-kline-scope="${scope}">${iv}</button>
    `).join("");
  }

  function closeMobileKlineDrawer() {
    const modal = document.getElementById("aist-kline-mobile-modal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    document.body.style.overflow = "";
    destroyActiveChart();
    selectedKlineKey = null;
    selectedKlineItem = null;
    document.querySelectorAll(".aist-pos-wrap.is-selected, .aist-trade-card.is-selected").forEach((el) => {
      el.classList.remove("is-selected");
    });
  }

  async function openItemKline(item, key, preferredInterval) {
    const isMobile = window.innerWidth <= 720;
    const iv = SUPPORTED_SHORT_INTERVALS.includes(preferredInterval)
      ? preferredInterval
      : (SUPPORTED_SHORT_INTERVALS.includes(item.timeframe) ? item.timeframe : "15m");
    selectedKlineKey = key;
    selectedKlineItem = item;
    selectedKlineInterval = iv;
    const reqId = ++klineReqToken;

    if (isMobile) {
      const modal = document.getElementById("aist-kline-mobile-modal");
      const titleEl = document.getElementById("aist-kline-mobile-title");
      const subEl = document.getElementById("aist-kline-mobile-sub");
      const tabsEl = document.getElementById("aist-kline-mobile-tabs");
      const hostEl = document.getElementById("aist-kline-mobile-host");
      const footEl = document.getElementById("aist-kline-mobile-footer");
      if (!modal || !hostEl) return;

      const dir = directionInfo(item.direction);
      if (titleEl) titleEl.textContent = `${item.display_name || item.symbol}（${dir.label}）· 短線 K 線`;
      if (subEl) subEl.textContent = `載入 ${iv} 真實 K 線中...`;
      if (tabsEl) tabsEl.innerHTML = intervalTabsHtml(iv, "mobile");
      if (footEl) footEl.innerHTML = klineFooterHtml(item);
      hostEl.innerHTML = `<div class="ct-kline-msg">載入 ${escHtml(iv)} 短線 K 線中...</div>`;
      modal.hidden = false;
      document.body.style.overflow = "hidden";

      const data = await loadShortTermKlines(item, iv);
      if (reqId !== klineReqToken || modal.hidden) return;
      if (data) {
        if (subEl) subEl.textContent = `週期 ${iv}（台北時間）· ${data.source}`;
        mountKlineChart(hostEl, data, item);
      } else {
        if (subEl) subEl.textContent = `週期 ${iv}（台北時間）`;
        hostEl.innerHTML = `<div class="ct-kline-msg">暫時無法連線公開交易所 API 載入 ${escHtml(iv)} K 線（不捏造行情）</div>`;
      }
      return;
    }

    const hostEl = document.getElementById(`aist-kline-host-${CSS.escape(key)}`);
    const srcEl = document.getElementById(`aist-kline-src-${CSS.escape(key)}`);
    if (!hostEl) return;
    hostEl.innerHTML = `<div class="ct-kline-msg">載入 ${escHtml(iv)} 短線 K 線中...</div>`;
    if (srcEl) srcEl.textContent = `讀取公開 ${iv} K 線行情中...`;

    const data = await loadShortTermKlines(item, iv);
    if (reqId !== klineReqToken || selectedKlineKey !== key) return;
    const liveHost = document.getElementById(`aist-kline-host-${CSS.escape(key)}`);
    const liveSrc = document.getElementById(`aist-kline-src-${CSS.escape(key)}`);
    if (!liveHost) return;
    if (data) {
      if (liveSrc) liveSrc.textContent = `週期 ${iv}（台北時間）· ${data.source}`;
      mountKlineChart(liveHost, data, item);
    } else {
      if (liveSrc) liveSrc.textContent = `週期 ${iv}（台北時間）`;
      liveHost.innerHTML = `<div class="ct-kline-msg">暫時無法連線公開交易所 API 載入 ${escHtml(iv)} K 線（不捏造行情）</div>`;
    }
  }

  /* ==================== 頁面區塊渲染 ==================== */
  function renderInlineKlinePanelHtml(item, key) {
    return `
      <div class="ct-kline-inline aist-kline-inline">
        <div class="ct-kline-bar">
          <div class="ct-kline-meta">
            <strong>${escHtml(item.display_name || item.symbol)} 短線 K 線</strong>
            <span class="ct-kline-src tabular" id="aist-kline-src-${escHtml(key)}">讀取中...</span>
          </div>
          <div class="aist-kline-controls">
            <div class="ct-sort-tabs" role="group" aria-label="切換短線 K 線週期">
              ${intervalTabsHtml(selectedKlineInterval, "inline")}
            </div>
            <button type="button" class="ct-kline-close-btn" data-aist-kline-close="${escHtml(key)}">收合 K 線 ✕</button>
          </div>
        </div>
        <div class="ct-kline-chart-host" id="aist-kline-host-${escHtml(key)}">
          <div class="ct-kline-msg">載入短線 K 線中...</div>
        </div>
        <div class="ct-kline-footer tabular">${klineFooterHtml(item)}</div>
      </div>
    `;
  }

  function renderOpenPositionsHtml(ledger) {
    const allOpen = Array.isArray(ledger.open_positions) ? ledger.open_positions : [];
    const filtered = openDirFilter === "all"
      ? allOpen
      : allOpen.filter((p) => String(p.direction || "").toUpperCase() === openDirFilter);

    const nLong = allOpen.filter((p) => String(p.direction || "").toUpperCase() === "LONG").length;
    const nShort = allOpen.filter((p) => String(p.direction || "").toUpperCase() === "SHORT").length;
    const isMobile = window.innerWidth <= 720;

    const filterHtml = allOpen.length > 0 ? `
      <div class="ct-toolbar">
        <div class="ct-filter-pills" role="group" aria-label="持倉方向篩選">
          <button type="button" class="ct-fpill${openDirFilter === "all" ? " is-active" : ""}" data-aist-open-filter="all">全部 <span class="tabular">${allOpen.length}</span></button>
          <button type="button" class="ct-fpill${openDirFilter === "LONG" ? " is-active" : ""}" data-aist-open-filter="LONG">做多 <span class="tabular">${nLong}</span></button>
          <button type="button" class="ct-fpill${openDirFilter === "SHORT" ? " is-active" : ""}" data-aist-open-filter="SHORT">做空 <span class="tabular">${nShort}</span></button>
        </div>
        <span class="ct-kline-hint">點擊持倉商品即可展開短線 K 線與進場／停損／停利線</span>
      </div>
    ` : "";

    const bodyHtml = filtered.length ? filtered.map((p, idx) => {
      const key = `open-${p.position_id || idx}`;
      const dir = directionInfo(p.direction);
      const selected = !isMobile && selectedKlineKey === key;
      const markPx = finiteOrNull(p.mark_price) != null ? p.mark_price : p.entry_price;

      return `
        <div class="ct-pos-wrap aist-pos-wrap ${dir.wrapCls}${selected ? " is-selected" : ""}" data-aist-wrap="${escHtml(key)}">
          <div class="aist-pos-body">
            <div class="ct-pos-top">
              <div class="ct-pos-id">
                <button type="button" class="aist-symbol-btn" data-aist-kline-key="${escHtml(key)}" aria-expanded="${selected ? "true" : "false"}">
                  <span class="ct-pos-symbol">${escHtml(p.display_name || p.symbol)}</span>
                  <span class="ct-kline-pill">${selected ? "收合 K 線" : "📈 開啟 K 線"}</span>
                </button>
                <span class="ct-side-tag ${dir.tagCls}">${escHtml(dir.label)}</span>
                <span class="ct-eng-chip tabular">${escHtml(p.timeframe || "1m")} 短線</span>
                <span class="aist-time-chip tabular">開倉 ${escHtml(fmtTaipei(p.opened_at_taipei || p.opened_at_utc))}（台北）</span>
              </div>
              <div class="ct-pos-pnl tabular">
                <span class="ct-pos-pnl-usd ${pnlCls(p.unrealized_pnl_usd)}">${fmtSignedUsd(p.unrealized_pnl_usd, 2)}</span>
                <span class="ct-pos-pnl-pct ${pnlCls(p.unrealized_ret_pct)}">${fmtPct(p.unrealized_ret_pct, true, 2)}</span>
              </div>
            </div>

            <div class="aist-pos-fields tabular">
              <div class="ct-pfield"><span>部位大小</span><strong>${fmtUsd(p.size_notional_usd, 2)}</strong><small>${fmtQty(p.size_qty)} 單位</small></div>
              <div class="ct-pfield"><span>進場價</span><strong>${fmtPrice(p.entry_price)}</strong></div>
              <div class="ct-pfield"><span>最新標記價</span><strong>${fmtPrice(markPx)}</strong></div>
              <div class="ct-pfield"><span>預計停損</span><strong class="ct-neg">${fmtPrice(p.planned_stop_loss)}</strong></div>
              <div class="ct-pfield"><span>預計停利</span><strong class="ct-pos">${fmtPrice(p.planned_take_profit)}</strong></div>
              <div class="ct-pfield"><span>預計多久內出場</span><strong>${escHtml(fmtHoldHorizon(p))}</strong></div>
            </div>

            <div class="aist-pos-reasons">
              <div class="ct-reason-row">
                <span class="ct-reason-k">為什麼開這筆：</span>
                <span class="ct-reason-v">${escHtml(p.open_reason || "--")}</span>
              </div>
              <div class="ct-reason-row">
                <span class="ct-reason-k">已計開倉成本：</span>
                <span class="ct-reason-v tabular">手續費 ${fmtUsd(p.entry_fee_usd, 2)} ｜ 滑價 ${fmtUsd(p.entry_slippage_usd, 2)}（未實現損益已扣成本）</span>
              </div>
            </div>
          </div>
          ${selected ? renderInlineKlinePanelHtml(p, key) : ""}
        </div>
      `;
    }).join("") : `
      <div class="aist-empty-box">
        <div class="aist-empty-title">目前空手（0 筆短線持倉）</div>
        <p class="aist-empty-desc">
          $100,000.00 獨立模擬短線帳戶已就緒，等待交易總管開立短線單。本專區不自動下單、不留長線部位，亦不捏造任何行情或成交紀錄。
        </p>
      </div>
    `;

    return `${filterHtml}<div class="ct-pos-list">${bodyHtml}</div>`;
  }

  function renderHistoryTradesHtml(ledger) {
    const allClosed = Array.isArray(ledger.closed_trades) ? ledger.closed_trades : [];
    const q = historySymbolQuery.trim().toUpperCase();
    const filtered = allClosed.filter((t) => {
      if (historyDirFilter !== "all" && String(t.direction || "").toUpperCase() !== historyDirFilter) return false;
      if (q && !String(t.symbol || "").toUpperCase().includes(q) && !String(t.display_name || "").toUpperCase().includes(q)) return false;
      return true;
    });

    const totalCount = allClosed.length;
    const wins = allClosed.filter((t) => Number(t.net_pnl_usd) > 0).length;
    const winRate = totalCount > 0 ? (wins / totalCount) * 100 : null;
    const sumFee = allClosed.reduce((s, t) => s + (finiteOrNull(t.fee_usd) || 0), 0);
    const sumSlip = allClosed.reduce((s, t) => s + (finiteOrNull(t.slippage_usd) || 0), 0);
    const sumNet = allClosed.reduce((s, t) => s + (finiteOrNull(t.net_pnl_usd) || 0), 0);
    const isMobile = window.innerWidth <= 720;

    const statsBar = `
      <div class="ct-hist-stats tabular">
        <div class="ct-hstat">
          <span>歷史短線成交筆數</span>
          <strong>${totalCount} 筆</strong>
          <small>${totalCount > 0 ? `勝率 ${winRate.toFixed(1)}%（獲利 ${wins} 筆）` : "等待交易總管首筆平倉"}</small>
        </div>
        <div class="ct-hstat">
          <span>累計交易成本</span>
          <strong>${fmtUsd(sumFee + sumSlip, 2)}</strong>
          <small>手續費 ${fmtUsd(sumFee, 2)} ／ 滑價 ${fmtUsd(sumSlip, 2)}</small>
        </div>
        <div class="ct-hstat">
          <span>扣成本後累計損益</span>
          <strong class="${pnlCls(totalCount ? sumNet : null)}">${totalCount ? fmtSignedUsd(sumNet, 2) : "$0.00"}</strong>
          <small>獨立帳戶已實現淨損益</small>
        </div>
      </div>
    `;

    const toolbar = totalCount > 0 ? `
      <div class="ct-toolbar">
        <div class="ct-filter-pills" role="group" aria-label="歷史成交方向篩選">
          <button type="button" class="ct-fpill${historyDirFilter === "all" ? " is-active" : ""}" data-aist-hist-filter="all">全部 <span class="tabular">${totalCount}</span></button>
          <button type="button" class="ct-fpill${historyDirFilter === "LONG" ? " is-active" : ""}" data-aist-hist-filter="LONG">做多</button>
          <button type="button" class="ct-fpill${historyDirFilter === "SHORT" ? " is-active" : ""}" data-aist-hist-filter="SHORT">做空</button>
        </div>
        <input id="aist-hist-search" type="search" class="aist-search-input" value="${escHtml(historySymbolQuery)}" placeholder="搜尋商品（如 BTCUSDT）" aria-label="搜尋歷史成交商品" />
      </div>
    ` : "";

    const listHtml = filtered.length ? filtered.map((t, idx) => {
      const key = `closed-${t.trade_id || idx}`;
      const dir = directionInfo(t.direction);
      const selected = !isMobile && selectedKlineKey === key;

      return `
        <article class="aist-trade-card ${dir.wrapCls}${selected ? " is-selected" : ""}" data-aist-wrap="${escHtml(key)}">
          <div class="aist-trade-head">
            <div class="ct-pos-id">
              <button type="button" class="aist-symbol-btn" data-aist-kline-key="${escHtml(key)}" aria-expanded="${selected ? "true" : "false"}">
                <span class="ct-pos-symbol">${escHtml(t.display_name || t.symbol)}</span>
                <span class="ct-kline-pill">${selected ? "收合 K 線" : "📈 K 線"}</span>
              </button>
              <span class="ct-side-tag ${dir.tagCls}">${escHtml(dir.label)}</span>
              <span class="ct-eng-chip tabular">${escHtml(t.timeframe || "1m")}</span>
              <span class="aist-exit-badge">${escHtml(t.actual_exit_reason || "--")}</span>
            </div>
            <div class="ct-pos-pnl tabular">
              <span class="ct-pos-pnl-usd ${pnlCls(t.net_pnl_usd)}">${fmtSignedUsd(t.net_pnl_usd, 2)}</span>
              <span class="ct-pos-pnl-pct ${pnlCls(t.net_ret_pct)}">${fmtPct(t.net_ret_pct, true, 2)}</span>
            </div>
          </div>

          <div class="aist-trade-grid tabular">
            <div class="ct-pfield">
              <span>時間（台北時間）</span>
              <strong>${escHtml(fmtTaipei(t.opened_at_taipei || t.opened_at_utc))}</strong>
              <small>平倉 ${escHtml(fmtTaipei(t.closed_at_taipei || t.closed_at_utc))}</small>
            </div>
            <div class="ct-pfield">
              <span>部位大小</span>
              <strong>${fmtUsd(t.size_notional_usd, 2)}</strong>
              <small>${fmtQty(t.size_qty)} 單位</small>
            </div>
            <div class="ct-pfield">
              <span>進場價 → 出場價</span>
              <strong>${fmtPrice(t.entry_price)} → ${fmtPrice(t.exit_price)}</strong>
              <small>扣成本前 ${fmtSignedUsd(t.gross_pnl_usd, 2)}</small>
            </div>
            <div class="ct-pfield">
              <span>預計停損 / 預計停利</span>
              <strong><span class="ct-neg">${fmtPrice(t.planned_stop_loss)}</span> / <span class="ct-pos">${fmtPrice(t.planned_take_profit)}</span></strong>
              <small>${escHtml(fmtHoldHorizon(t))}</small>
            </div>
            <div class="ct-pfield">
              <span>手續費 / 滑價</span>
              <strong>${fmtUsd(t.fee_usd, 2)} / ${fmtUsd(t.slippage_usd, 2)}</strong>
              <small>總成本 ${fmtUsd((finiteOrNull(t.fee_usd) || 0) + (finiteOrNull(t.slippage_usd) || 0), 2)}</small>
            </div>
            <div class="ct-pfield">
              <span>扣成本後的損益</span>
              <strong class="${pnlCls(t.net_pnl_usd)}">${fmtSignedUsd(t.net_pnl_usd, 2)}</strong>
              <small>${fmtPct(t.net_ret_pct, true, 2)}</small>
            </div>
          </div>

          <div class="aist-trade-reasons">
            <div class="ct-reason-row">
              <span class="ct-reason-k">為什麼開這筆：</span>
              <span class="ct-reason-v">${escHtml(t.open_reason || "--")}</span>
            </div>
            <div class="ct-reason-row">
              <span class="ct-reason-k">實際出場原因：</span>
              <span class="ct-reason-v">${escHtml(t.actual_exit_reason || "--")}</span>
            </div>
          </div>
          ${selected ? renderInlineKlinePanelHtml(t, key) : ""}
        </article>
      `;
    }).join("") : `
      <div class="aist-empty-box">
        <div class="aist-empty-title">${totalCount === 0 ? "目前尚無歷史短線成交紀錄" : "沒有符合篩選條件的歷史短線成交"}</div>
        <p class="aist-empty-desc">
          ${totalCount === 0
            ? "每筆實際平倉後將完整記錄：台北時間、商品、方向、部位大小、進場價／出場價、為什麼開這筆、預計停損／停利、預計多久內出場、實際出場原因、手續費、滑價與扣成本後損益。"
            : "請清除篩選條件以檢視全部短線成交紀錄。"}
        </p>
      </div>
    `;

    return `${statsBar}${toolbar}<div class="aist-trade-list">${listHtml}</div>`;
  }

  function renderLedger(ledger) {
    currentLedger = ledger;
    const root = document.getElementById("ai-shortterm-root");
    if (!root) return;

    const tf = ledger.data_timeframe || {};
    const openPositions = Array.isArray(ledger.open_positions) ? ledger.open_positions : [];
    const closedTrades = Array.isArray(ledger.closed_trades) ? ledger.closed_trades : [];
    const totalCost = (finiteOrNull(ledger.total_fees_usd) || 0) + (finiteOrNull(ledger.total_slippage_usd) || 0);
    const activeIv = tf.active_interval || "1m";
    const supportedIvs = Array.isArray(tf.supported_intervals) ? tf.supported_intervals.join(" / ") : "1m / 15m / 1h / 4h";

    root.innerHTML = `
      <!-- ① 交易總管獨立帳戶總覽卡（帶單頁頂部） -->
      <section class="ct-profile-card aist-profile-card" aria-label="AI 短線交易獨立帳戶總覽">
        <div class="ct-profile-top">
          <div class="ct-profile-left">
            <span class="ct-trader-avatar aist-avatar" aria-hidden="true">短線</span>
            <div>
              <div class="aist-title-row">
                <h1 class="ct-profile-name">${escHtml(ledger.name_zh || "AI 短線交易")}</h1>
                <span class="ct-status-dot-pill"><span class="ct-dot"></span>獨立模擬帳本・不自動下單</span>
              </div>
              <div class="ct-market-tags">
                <span class="ct-mtag">只做短線（不留長線）</span>
                <span class="ct-mtag">獨立啟動資金 ${fmtUsd(ledger.initial_capital_usd, 0)}</span>
                <span class="ct-mtag">不與既有 7 套策略共用</span>
                <span class="ct-mtag">實際週期 ${escHtml(activeIv)} 收盤 K 線</span>
              </div>
            </div>
          </div>
          <div class="ct-profile-right">
            <span class="ct-list-updated tabular">帳本更新（台北）：${escHtml(fmtTaipei(ledger.updated_at_taipei || ledger.updated_at_utc))}</span>
          </div>
        </div>

        <div class="aist-stats-grid tabular">
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">帳戶淨值</span>
            <strong class="ct-pstat-val is-big" id="aist-equity-val">${fmtUsd(ledger.equity_usd, 2)}</strong>
            <small class="aist-pstat-sub">啟動本金 ${fmtUsd(ledger.initial_capital_usd, 0)}</small>
          </div>
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">總損益（扣成本）</span>
            <strong class="ct-pstat-val is-big ${pnlCls(ledger.net_pnl_usd)}" id="aist-pnl-val">${fmtSignedUsd(ledger.net_pnl_usd, 2)}</strong>
            <small class="aist-pstat-sub ${pnlCls(ledger.return_pct)}">收益率 ${fmtPct(ledger.return_pct, true, 2)}</small>
          </div>
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">已實現損益</span>
            <strong class="ct-pstat-val ${pnlCls(ledger.realized_pnl_usd)}">${fmtSignedUsd(ledger.realized_pnl_usd, 2)}</strong>
            <small class="aist-pstat-sub">歷史成交 ${closedTrades.length} 筆</small>
          </div>
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">未實現損益</span>
            <strong class="ct-pstat-val ${pnlCls(ledger.unrealized_pnl_usd)}">${fmtSignedUsd(ledger.unrealized_pnl_usd, 2)}</strong>
            <small class="aist-pstat-sub">目前持倉 ${openPositions.length} 筆</small>
          </div>
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">可用現金</span>
            <strong class="ct-pstat-val">${fmtUsd(ledger.cash_usd, 2)}</strong>
            <small class="aist-pstat-sub">已用部位 ${fmtUsd(ledger.margin_used_usd, 2)}</small>
          </div>
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">累計成本</span>
            <strong class="ct-pstat-val">${fmtUsd(totalCost, 2)}</strong>
            <small class="aist-pstat-sub">手續費 ${fmtUsd(ledger.total_fees_usd, 2)} ／ 滑價 ${fmtUsd(ledger.total_slippage_usd, 2)}</small>
          </div>
        </div>

        <div class="aist-timeframe-bar" id="aist-timeframe-disclosure">
          <div class="aist-tf-row">
            <span class="aist-tf-badge">實際資料週期：${escHtml(tf.label_zh || `${activeIv} 收盤 K 線`)}</span>
            <span class="aist-tf-chip">可用短線週期：${escHtml(supportedIvs)}</span>
            <span class="aist-tf-chip aist-tf-warn">無逐筆 / 毫秒級資料・非毫秒級高頻</span>
          </div>
          <p class="aist-tf-note">${escHtml(tf.note_zh || "")} ${escHtml(tf.schedule_note_zh || "")}</p>
        </div>
      </section>

      <!-- ② 目前持倉（一眼看到商品、開單原因、停損停利、點擊開 K 線） -->
      <section class="ct-book-card aist-section-card" aria-label="目前短線持倉">
        <div class="ct-book-tabs">
          <div class="ct-book-tab-group">
            <h2 class="aist-sec-heading">目前持倉 <span class="ct-tab-num tabular">${openPositions.length}</span></h2>
          </div>
          <span class="ct-book-quote-note">只做短線（最長 48 小時）· 點持倉商品開啟 K 線</span>
        </div>
        <div class="ct-book-body" id="aist-open-body">
          ${renderOpenPositionsHtml(ledger)}
        </div>
      </section>

      <!-- ③ 歷史短線成交（完整 12 項交易紀錄欄位） -->
      <section class="ct-book-card aist-section-card" aria-label="歷史短線成交紀錄">
        <div class="ct-book-tabs">
          <div class="ct-book-tab-group">
            <h2 class="aist-sec-heading">歷史短線成交 <span class="ct-tab-num tabular">${closedTrades.length}</span></h2>
          </div>
          <span class="ct-book-quote-note">所有時間皆為台北時間 (UTC+8) · 損益已扣手續費與滑價</span>
        </div>
        <div class="ct-book-body" id="aist-history-body">
          ${renderHistoryTradesHtml(ledger)}
        </div>
      </section>
    `;

    bindInteractions(ledger);
  }

  function bindInteractions(ledger) {
    const root = document.getElementById("ai-shortterm-root");
    if (!root) return;

    const itemByKey = {};
    (ledger.open_positions || []).forEach((p, idx) => {
      itemByKey[`open-${p.position_id || idx}`] = p;
    });
    (ledger.closed_trades || []).forEach((t, idx) => {
      itemByKey[`closed-${t.trade_id || idx}`] = t;
    });

    root.querySelectorAll("[data-aist-open-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        openDirFilter = btn.getAttribute("data-aist-open-filter") || "all";
        selectedKlineKey = null;
        selectedKlineItem = null;
        destroyActiveChart();
        renderLedger(ledger);
      });
    });

    root.querySelectorAll("[data-aist-hist-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        historyDirFilter = btn.getAttribute("data-aist-hist-filter") || "all";
        selectedKlineKey = null;
        selectedKlineItem = null;
        destroyActiveChart();
        renderLedger(ledger);
      });
    });

    const searchInput = document.getElementById("aist-hist-search");
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        historySymbolQuery = e.target.value || "";
        const histBody = document.getElementById("aist-history-body");
        if (histBody) {
          histBody.innerHTML = renderHistoryTradesHtml(ledger);
          bindInteractions(ledger);
          const nextSearch = document.getElementById("aist-hist-search");
          if (nextSearch) {
            nextSearch.focus();
            nextSearch.setSelectionRange(historySymbolQuery.length, historySymbolQuery.length);
          }
        }
      });
    }

    root.querySelectorAll("[data-aist-kline-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-aist-kline-key");
        const item = itemByKey[key];
        if (!item) return;
        const isMobile = window.innerWidth <= 720;

        if (isMobile) {
          root.querySelectorAll(".aist-pos-wrap.is-selected, .aist-trade-card.is-selected").forEach((el) => {
            el.classList.remove("is-selected");
          });
          btn.closest("[data-aist-wrap]")?.classList.add("is-selected");
          openItemKline(item, key, item.timeframe);
          return;
        }

        if (selectedKlineKey === key) {
          selectedKlineKey = null;
          selectedKlineItem = null;
          destroyActiveChart();
          renderLedger(ledger);
          return;
        }

        selectedKlineKey = key;
        selectedKlineItem = item;
        selectedKlineInterval = SUPPORTED_SHORT_INTERVALS.includes(item.timeframe) ? item.timeframe : "15m";
        destroyActiveChart();
        renderLedger(ledger);
        openItemKline(item, key, selectedKlineInterval);
      });
    });

    root.querySelectorAll("[data-aist-kline-close]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectedKlineKey = null;
        selectedKlineItem = null;
        destroyActiveChart();
        renderLedger(ledger);
      });
    });

    root.querySelectorAll('[data-aist-kline-iv][data-aist-kline-scope="inline"]').forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const iv = btn.getAttribute("data-aist-kline-iv");
        if (!iv || !selectedKlineItem || !selectedKlineKey) return;
        selectedKlineInterval = iv;
        btn.parentElement?.querySelectorAll("[data-aist-kline-iv]").forEach((b) => {
          b.classList.toggle("is-active", b === btn);
        });
        openItemKline(selectedKlineItem, selectedKlineKey, iv);
      });
    });
  }

  function setupGlobalBindings() {
    if (!modalBound) {
      modalBound = true;
      const modal = document.getElementById("aist-kline-mobile-modal");
      const closeBtn = document.getElementById("aist-kline-mobile-close");
      const tabsEl = document.getElementById("aist-kline-mobile-tabs");
      if (closeBtn) closeBtn.addEventListener("click", closeMobileKlineDrawer);
      if (modal) {
        modal.addEventListener("click", (e) => {
          if (e.target === modal) closeMobileKlineDrawer();
        });
      }
      if (tabsEl) {
        tabsEl.addEventListener("click", (e) => {
          const btn = e.target && e.target.closest ? e.target.closest("[data-aist-kline-iv]") : null;
          if (!btn || !selectedKlineItem || !selectedKlineKey) return;
          const iv = btn.getAttribute("data-aist-kline-iv");
          if (!iv) return;
          openItemKline(selectedKlineItem, selectedKlineKey, iv);
        });
      }
      document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") closeMobileKlineDrawer();
      });
    }

    if (!resizeBound) {
      resizeBound = true;
      let lastMobile = window.innerWidth <= 720;
      window.addEventListener("resize", () => {
        const isMobile = window.innerWidth <= 720;
        if (isMobile !== lastMobile) {
          lastMobile = isMobile;
          if (selectedKlineKey) {
            closeMobileKlineDrawer();
            selectedKlineKey = null;
            selectedKlineItem = null;
            destroyActiveChart();
            if (currentLedger) renderLedger(currentLedger);
          }
          return;
        }
        if (activeChart && selectedKlineKey) {
          const host = isMobile
            ? document.getElementById("aist-kline-mobile-host")
            : document.getElementById(`aist-kline-host-${CSS.escape(selectedKlineKey)}`);
          if (host && host.clientWidth > 0) {
            activeChart.applyOptions({ width: host.clientWidth, height: host.clientHeight || 310 });
          }
        }
      });
    }
  }

  async function refresh() {
    setupGlobalBindings();
    const root = document.getElementById("ai-shortterm-root");
    if (!root) return;
    if (!currentLedger) {
      root.innerHTML = `<div class="ct-surface"><p class="ct-muted">AI 短線交易獨立帳本載入中...</p></div>`;
    }
    try {
      const ledger = await fetchLedgerJson();
      renderLedger(ledger);
    } catch (err) {
      root.innerHTML = `<div class="ct-surface"><p class="error-box">無法讀取 AI 短線交易獨立帳本：${escHtml(err && err.message ? err.message : err)}</p></div>`;
    }
  }

  function isAiShortTermRoute() {
    const raw = (window.location.hash || "").split("?")[0];
    const parts = raw.replace(/^#\/?/, "").split("/").filter(Boolean);
    return parts[0] === "ai-shortterm";
  }

  function applyAiShortTermRoute() {
    const active = isAiShortTermRoute();
    const navEl = document.querySelector('.aist-nav-link[data-route="ai-shortterm"]');
    const viewEl = document.getElementById("view-ai-shortterm");
    if (!active) {
      if (navEl) navEl.classList.remove("active");
      if (viewEl) viewEl.classList.add("hidden");
      closeMobileKlineDrawer();
      return;
    }
    document.querySelectorAll(".route-view").forEach((el) => el.classList.add("hidden"));
    document.querySelectorAll(".nav-link").forEach((el) => el.classList.remove("active"));
    if (viewEl) viewEl.classList.remove("hidden");
    if (navEl) navEl.classList.add("active");
    refresh();
  }

  window.__SIGNAL_DESK_AI_SHORTTERM__ = {
    SUPPORTED_SHORT_INTERVALS,
    refresh,
    applyRoute: applyAiShortTermRoute,
    renderLedgerForTest(ledger) {
      setupGlobalBindings();
      renderLedger(ledger);
    },
    getCurrentLedger() {
      return currentLedger;
    },
  };

  window.addEventListener("hashchange", applyAiShortTermRoute);
  const refreshBtn = document.getElementById("refresh-btn");
  if (refreshBtn) {
    refreshBtn.addEventListener("click", () => {
      if (isAiShortTermRoute()) refresh();
    });
  }
  applyAiShortTermRoute();
})();
