(function () {
  "use strict";

  const CFG = window.SIGNAL_DESK_CONFIG || {};
  const DATA_BASE = CFG.DATA_BASE || "https://raw.githubusercontent.com/diabetepanda/pandatesttrading/data";
  const BINANCE_KLINES_API = "https://data-api.binance.vision/api/v3/klines";
  const REQUEST_TIMEOUT_MS = Math.max(CFG.REQUEST_TIMEOUT_MS || 0, 12000);
  const SUPPORTED_SHORT_INTERVALS = ["1m", "15m", "1h", "4h"];
  const INTERVAL_MS = { "1m": 60_000, "15m": 900_000, "1h": 3_600_000, "4h": 14_400_000 };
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

  // Binance 即時重算核對狀態（依 trade_id / position_id 快取）
  let verifyToken = 0;
  let verifyState = { status: "idle", total: 0, done: 0, ok: 0, fail: 0, err: null, checkedAtTaipei: null };
  let verifyResults = {};
  let expandedEvidenceIds = new Set();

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
    if (n == null) return "無資料";
    const sign = n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n).toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })}`;
  }

  function fmtSignedUsd(val, digits = 2) {
    const n = finiteOrNull(val);
    if (n == null) return "無資料";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n).toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })}`;
  }

  function fmtPct(val, signed = true, digits = 2) {
    const n = finiteOrNull(val);
    if (n == null) return "無資料";
    const sign = signed && n > 0 ? "+" : "";
    return `${sign}${n.toFixed(digits)}%`;
  }

  function fmtQty(val) {
    const n = finiteOrNull(val);
    if (n == null) return "無資料";
    return n.toLocaleString("en-US", { maximumFractionDigits: 6 });
  }

  function fmtNumClean(val, maxDec = 6) {
    const n = finiteOrNull(val);
    if (n == null) return "無資料";
    return Number(n.toFixed(maxDec)).toString();
  }

  function fmtPrice(val) {
    const n = finiteOrNull(val);
    if (n == null) return "無資料";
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

  function parseUtcMs(iso) {
    if (!iso) return null;
    const ms = Date.parse(String(iso));
    return Number.isFinite(ms) ? ms : null;
  }

  function fmtTaipei(isoOrMs) {
    if (isoOrMs == null || isoOrMs === "") return "無資料";
    if (typeof isoOrMs === "string" && /^\d{4}\/\d{2}\/\d{2}\s+\d{2}:\d{2}/.test(isoOrMs.trim())) {
      return isoOrMs.trim();
    }
    const dt = typeof isoOrMs === "number" ? new Date(isoOrMs) : new Date(String(isoOrMs).trim());
    if (Number.isNaN(dt.getTime())) return String(isoOrMs);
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
    if (mins == null || mins <= 0) return "無資料";
    if (mins < 60) return `預計 ${Math.round(mins)} 分鐘內出場`;
    if (mins % 60 === 0) return `預計 ${mins / 60} 小時內出場`;
    const h = Math.floor(mins / 60);
    const r = Math.round(mins % 60);
    return `預計 ${h} 小時 ${r} 分鐘內出場`;
  }

  function plannedExitDeadlineTaipei(item) {
    const openMs = parseUtcMs(item && item.opened_at_utc);
    const mins = finiteOrNull(item && item.planned_hold_minutes);
    if (openMs == null || mins == null || mins <= 0) return fmtHoldHorizon(item);
    return `${fmtTaipei(openMs + mins * 60_000)}（${fmtHoldHorizon(item)}）`;
  }

  function buildBinanceKlineUrl(symbol, interval, startTime, endTime, limit) {
    const params = [
      `symbol=${encodeURIComponent(String(symbol || "").toUpperCase())}`,
      `interval=${encodeURIComponent(interval)}`,
      `startTime=${Math.floor(Number(startTime))}`,
      `endTime=${Math.floor(Number(endTime))}`,
    ];
    if (limit != null) params.push(`limit=${Math.floor(Number(limit))}`);
    return `${BINANCE_KLINES_API}?${params.join("&")}`;
  }

  function tradeBinanceLinks(item) {
    const sym = String((item && item.symbol) || "").toUpperCase();
    const openMs = parseUtcMs(item && item.opened_at_utc);
    const closeMs = parseUtcMs(item && item.closed_at_utc);
    const entry15mUrl = openMs != null
      ? buildBinanceKlineUrl(sym, "15m", openMs - 21 * 900_000, openMs - 1)
      : null;
    const exit1mUrl = closeMs != null
      ? buildBinanceKlineUrl(sym, "1m", closeMs, closeMs + 59_999)
      : null;
    const path1mUrl = openMs != null && closeMs != null
      ? buildBinanceKlineUrl(sym, "1m", openMs, closeMs + 59_999)
      : null;
    return { entry15mUrl, exit1mUrl, path1mUrl };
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
    // 獨立短線帳本存放於 main 分支 data/ai_shortterm/ledger.json，優先讀取本地路徑避免無謂 404
    const urls = [
      `./data/ai_shortterm/ledger.json?${bust}`,
      `${DATA_BASE}/ai_shortterm/ledger.json?${bust}`,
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

  /* ==================== Binance 公開 K 線即時重算核對（全量自動驗算） ==================== */
  async function fetchBinanceRangeMap(symbol, interval, stepMs, startMs, endMs) {
    const bars = new Map();
    let cur = startMs;
    let safety = 0;
    while (cur <= endMs && safety < 25) {
      safety += 1;
      const url = buildBinanceKlineUrl(symbol, interval, cur, endMs, 1000);
      const res = await fetchSoft(url, 15000);
      const rows = await res.json();
      if (!Array.isArray(rows) || !rows.length) break;
      for (let i = 0; i < rows.length; i++) {
        const k = rows[i];
        bars.set(Number(k[0]), {
          openTime: Number(k[0]),
          closeTime: Number(k[6]),
          open: Number(k[1]),
          high: Number(k[2]),
          low: Number(k[3]),
          close: Number(k[4]),
          volume: Number(k[5]),
          rawOpen: String(k[1]),
          rawHigh: String(k[2]),
          rawLow: String(k[3]),
          rawClose: String(k[4]),
          rawVolume: String(k[5]),
        });
      }
      const lastT = Number(rows[rows.length - 1][0]);
      if (lastT < cur || rows.length < 1000) break;
      cur = lastT + stepMs;
    }
    return bars;
  }

  function evaluateTradeAgainstBars(item, k15Map, k1Map) {
    const isClosed = Boolean(item && item.closed_at_utc);
    const dir = String((item && item.direction) || "").toUpperCase();
    const openMs = parseUtcMs(item && item.opened_at_utc);
    const closeMs = parseUtcMs(item && item.closed_at_utc);
    const links = tradeBinanceLinks(item);
    const mismatches = [];

    if (openMs == null) {
      return {
        status: "mismatch",
        consistent: false,
        mismatches: ["缺少進場時間 opened_at_utc"],
        links,
      };
    }

    const barOpenMs = openMs - 900_000;
    const entryBar = k15Map ? k15Map.get(barOpenMs) : null;
    let prev20 = null;
    let entryFormulaText = "無資料";
    let slTpFormulaText = "無資料";
    let entryCondOk = false;

    if (!entryBar) {
      mismatches.push(`Binance 15m 缺少進場 K 線（${fmtTaipei(barOpenMs)}）`);
    } else {
      const pBars = [];
      let missingPrev = false;
      for (let i = 1; i <= 20; i++) {
        const b = k15Map.get(barOpenMs - i * 900_000);
        if (!b) {
          missingPrev = true;
          break;
        }
        pBars.push(b);
      }
      if (missingPrev) {
        mismatches.push("前 20 根 15m K 線資料不完整");
      } else {
        let pHigh = -Infinity;
        let pLow = Infinity;
        let pVolSum = 0;
        for (const b of pBars) {
          if (b.high > pHigh) pHigh = b.high;
          if (b.low < pLow) pLow = b.low;
          pVolSum += b.volume;
        }
        const pAvgVol = pVolSum / 20;
        prev20 = { high: pHigh, low: pLow, avgVol: pAvgVol };

        const entryPxLedger = finiteOrNull(item.entry_price);
        const slLedger = finiteOrNull(item.planned_stop_loss);
        const tpLedger = finiteOrNull(item.planned_take_profit);
        const closeOk = entryPxLedger != null && Math.abs(entryBar.close - entryPxLedger) <= 1e-6;
        if (!closeOk) {
          mismatches.push(`進場價不一致：帳本 ${entryPxLedger} vs Binance 收盤 ${entryBar.close}`);
        }

        const volOk = entryBar.volume > pAvgVol;
        if (!volOk) {
          mismatches.push(`成交量條件不成立：${fmtNumClean(entryBar.volume)} <= 前 20 根均量 ${fmtNumClean(pAvgVol)}`);
        }

        let priceCondOk = false;
        let expectedSl = null;
        let expectedTp = null;

        if (dir === "LONG") {
          priceCondOk = entryBar.close > pHigh;
          if (!priceCondOk) mismatches.push(`突破條件不成立：收盤 ${entryBar.close} <= 前 20 根最高 ${pHigh}`);
          expectedSl = entryBar.low;
          expectedTp = entryBar.close + 1.5 * (entryBar.close - entryBar.low);
          entryFormulaText = `收盤 ${fmtNumClean(entryBar.close)} ${priceCondOk ? ">" : "≤"} 前 20 根最高 ${fmtNumClean(pHigh)}，且成交量 ${fmtNumClean(entryBar.volume)} ${volOk ? ">" : "≤"} 平均 ${fmtNumClean(pAvgVol, 5)}，做多`;
          slTpFormulaText = `停損＝進場 K 線低點 ${fmtNumClean(expectedSl)}；停利＝${fmtNumClean(entryBar.close)} + 1.5 × (${fmtNumClean(entryBar.close)} - ${fmtNumClean(expectedSl)}) ＝ ${fmtNumClean(expectedTp)}`;
        } else {
          priceCondOk = entryBar.close < pLow;
          if (!priceCondOk) mismatches.push(`跌破條件不成立：收盤 ${entryBar.close} >= 前 20 根最低 ${pLow}`);
          expectedSl = entryBar.high;
          expectedTp = entryBar.close - 1.5 * (entryBar.high - entryBar.close);
          entryFormulaText = `收盤 ${fmtNumClean(entryBar.close)} ${priceCondOk ? "<" : "≥"} 前 20 根最低 ${fmtNumClean(pLow)}，且成交量 ${fmtNumClean(entryBar.volume)} ${volOk ? ">" : "≤"} 平均 ${fmtNumClean(pAvgVol, 5)}，做空`;
          slTpFormulaText = `停損＝進場 K 線高點 ${fmtNumClean(expectedSl)}；停利＝${fmtNumClean(entryBar.close)} - 1.5 × (${fmtNumClean(expectedSl)} - ${fmtNumClean(entryBar.close)}) ＝ ${fmtNumClean(expectedTp)}`;
        }

        const slTol = Math.max(1e-5, Math.abs(expectedSl) * 1e-6);
        const tpTol = Math.max(1e-4, Math.abs(expectedTp) * 1e-5);
        if (slLedger == null || Math.abs(expectedSl - slLedger) > slTol) {
          mismatches.push(`停損價不一致：帳本 ${slLedger} vs 重算 ${fmtNumClean(expectedSl)}`);
        }
        if (tpLedger == null || Math.abs(expectedTp - tpLedger) > tpTol) {
          mismatches.push(`停利價不一致：帳本 ${tpLedger} vs 重算 ${fmtNumClean(expectedTp)}`);
        }
        entryCondOk = closeOk && volOk && priceCondOk;
      }
    }

    // 出場 1m K 線與出場價重算（僅已平倉交易）
    let exitBar = null;
    let exitRuleText = isClosed ? "無資料" : "持倉尚未出場（等待觸及停損／停利或滿 4 小時到期）";
    let simExitMs = null;
    let simExitPx = null;
    let simExitType = null;

    if (isClosed) {
      const sl = finiteOrNull(item.planned_stop_loss);
      const tp = finiteOrNull(item.planned_take_profit);
      const holdMins = finiteOrNull(item.planned_hold_minutes) || 240;
      const maxMs = openMs + holdMins * 60_000;

      if (!k1Map || sl == null || tp == null || closeMs == null) {
        mismatches.push("缺少 1m K 線或停損停利參數，無法核對出場");
      } else {
        for (let cur = openMs; cur <= maxMs; cur += 60_000) {
          const b = k1Map.get(cur);
          if (!b) continue;
          if (cur === maxMs) {
            simExitMs = cur;
            simExitPx = b.open;
            simExitType = "TIMEOUT";
            exitBar = b;
            exitRuleText = `持有滿 ${Math.round(holdMins / 60)} 小時期間未觸及停損／停利，於到期 1 分鐘 K 線（${fmtTaipei(cur)}）以開盤價 ${fmtNumClean(b.open)} 出場`;
            break;
          }
          if (dir === "LONG") {
            const hitSl = b.low <= sl;
            const hitTp = b.high >= tp;
            if (hitSl && b.open <= sl) {
              simExitMs = cur; simExitPx = b.open; simExitType = "SL_GAP"; exitBar = b;
              exitRuleText = `該分鐘開盤價 ${fmtNumClean(b.open)} ≤ 停損價 ${fmtNumClean(sl)}（開盤已穿價），以開盤價 ${fmtNumClean(b.open)} 停損出場`;
              break;
            }
            if (hitTp && b.open >= tp) {
              simExitMs = cur; simExitPx = b.open; simExitType = "TP_GAP"; exitBar = b;
              exitRuleText = `該分鐘開盤價 ${fmtNumClean(b.open)} ≥ 停利價 ${fmtNumClean(tp)}（開盤已穿價），以開盤價 ${fmtNumClean(b.open)} 停利出場`;
              break;
            }
            if (hitSl) {
              simExitMs = cur; simExitPx = sl; simExitType = "SL"; exitBar = b;
              exitRuleText = `該分鐘開盤價 ${fmtNumClean(b.open)} > 停損價 ${fmtNumClean(sl)}（開盤尚未穿價），盤中最低 ${fmtNumClean(b.low)} ≤ ${fmtNumClean(sl)}，以停損價 ${fmtNumClean(sl)} 出場`;
              break;
            }
            if (hitTp) {
              simExitMs = cur; simExitPx = tp; simExitType = "TP"; exitBar = b;
              exitRuleText = `該分鐘開盤價 ${fmtNumClean(b.open)} < 停利價 ${fmtNumClean(tp)}（開盤尚未穿價），盤中最高 ${fmtNumClean(b.high)} ≥ ${fmtNumClean(tp)}，以停利價 ${fmtNumClean(tp)} 出場`;
              break;
            }
          } else {
            const hitSl = b.high >= sl;
            const hitTp = b.low <= tp;
            if (hitSl && b.open >= sl) {
              simExitMs = cur; simExitPx = b.open; simExitType = "SL_GAP"; exitBar = b;
              exitRuleText = `該分鐘開盤價 ${fmtNumClean(b.open)} ≥ 停損價 ${fmtNumClean(sl)}（開盤已穿價），以開盤價 ${fmtNumClean(b.open)} 停損出場`;
              break;
            }
            if (hitTp && b.open <= tp) {
              simExitMs = cur; simExitPx = b.open; simExitType = "TP_GAP"; exitBar = b;
              exitRuleText = `該分鐘開盤價 ${fmtNumClean(b.open)} ≤ 停利價 ${fmtNumClean(tp)}（開盤已穿價），以開盤價 ${fmtNumClean(b.open)} 停利出場`;
              break;
            }
            if (hitSl) {
              simExitMs = cur; simExitPx = sl; simExitType = "SL"; exitBar = b;
              exitRuleText = `該分鐘開盤價 ${fmtNumClean(b.open)} < 停損價 ${fmtNumClean(sl)}（開盤尚未穿價），盤中最高 ${fmtNumClean(b.high)} ≥ ${fmtNumClean(sl)}，以停損價 ${fmtNumClean(sl)} 出場`;
              break;
            }
            if (hitTp) {
              simExitMs = cur; simExitPx = tp; simExitType = "TP"; exitBar = b;
              exitRuleText = `該分鐘開盤價 ${fmtNumClean(b.open)} > 停利價 ${fmtNumClean(tp)}（開盤尚未穿價），盤中最低 ${fmtNumClean(b.low)} ≤ ${fmtNumClean(tp)}，以停利價 ${fmtNumClean(tp)} 出場`;
              break;
            }
          }
        }

        if (!exitBar) exitBar = k1Map.get(closeMs) || null;
        if (simExitMs !== closeMs) {
          mismatches.push(`出場時間不一致：帳本 ${fmtTaipei(closeMs)} vs Binance 重算 ${simExitMs ? fmtTaipei(simExitMs) : "未觸發"}`);
        }
        const exitPxLedger = finiteOrNull(item.exit_price);
        const exitTol = Math.max(1e-4, Math.abs(exitPxLedger || 1) * 1e-5);
        if (simExitPx == null || exitPxLedger == null || Math.abs(simExitPx - exitPxLedger) > exitTol) {
          mismatches.push(`出場價不一致：帳本 ${exitPxLedger} vs Binance 重算 ${fmtNumClean(simExitPx)}`);
        }

        // 驗算損益公式
        const qty = finiteOrNull(item.size_qty);
        const entryPx = finiteOrNull(item.entry_price);
        const fee = finiteOrNull(item.fee_usd) || 0;
        const slip = finiteOrNull(item.slippage_usd) || 0;
        const netLedger = finiteOrNull(item.net_pnl_usd);
        if (qty != null && entryPx != null && exitPxLedger != null && netLedger != null) {
          const sign = dir === "LONG" ? 1 : -1;
          const calcNet = sign * (exitPxLedger - entryPx) * qty - fee - slip;
          if (Math.abs(calcNet - netLedger) > 0.02) {
            mismatches.push(`損益驗算不一致：算式 ${fmtSignedUsd(calcNet, 4)} vs 帳本 ${fmtSignedUsd(netLedger, 4)}`);
          }
        }
      }
    }

    const consistent = mismatches.length === 0;
    return {
      status: consistent ? "match" : "mismatch",
      consistent,
      mismatches,
      entryBar,
      prev20,
      entryCondOk,
      entryFormulaText,
      slTpFormulaText,
      exitBar,
      exitRuleText,
      simExitMs,
      simExitPx,
      simExitType,
      links,
    };
  }

  async function verifyAllTradesWithBinance(ledger) {
    const token = ++verifyToken;
    const allItems = (ledger.open_positions || []).concat(ledger.closed_trades || []);
    verifyResults = {};
    verifyState = {
      status: allItems.length ? "loading" : "done",
      total: allItems.length,
      done: 0,
      ok: 0,
      fail: 0,
      err: null,
      checkedAtTaipei: null,
    };
    updateVerificationDom();
    if (!allItems.length) return;

    const bySym = new Map();
    for (const item of allItems) {
      const sym = String(item.symbol || "").toUpperCase();
      if (!bySym.has(sym)) bySym.set(sym, []);
      bySym.get(sym).push(item);
    }

    try {
      const entries = Array.from(bySym.entries());
      // 逐幣種並行抓取（最多 5 個幣種，各自以 limit=1000 區間合併請求，速度快且不觸發限速）
      await Promise.all(entries.map(async ([sym, items]) => {
        const openMsList = items.map((x) => parseUtcMs(x.opened_at_utc)).filter((x) => x != null);
        const closeMsList = items.map((x) => parseUtcMs(x.closed_at_utc || x.opened_at_utc)).filter((x) => x != null);
        if (!openMsList.length) return;
        const minOpen = Math.min(...openMsList);
        const maxClose = Math.max(...closeMsList);
        const hasClosed = items.some((x) => Boolean(x.closed_at_utc));

        const [k15Map, k1Map] = await Promise.all([
          fetchBinanceRangeMap(sym, "15m", 900_000, minOpen - 22 * 900_000, maxClose + 900_000),
          hasClosed ? fetchBinanceRangeMap(sym, "1m", 60_000, minOpen, maxClose + 120_000) : Promise.resolve(new Map()),
        ]);

        if (token !== verifyToken) return;
        for (const item of items) {
          const tid = item.trade_id || item.position_id;
          const res = evaluateTradeAgainstBars(item, k15Map, k1Map);
          verifyResults[tid] = res;
          verifyState.done += 1;
          if (res.consistent) verifyState.ok += 1;
          else verifyState.fail += 1;
        }
        updateVerificationDom();
      }));

      if (token !== verifyToken) return;
      verifyState.status = "done";
      verifyState.checkedAtTaipei = fmtTaipei(Date.now());
      updateVerificationDom();
    } catch (err) {
      if (token !== verifyToken) return;
      verifyState.status = "error";
      verifyState.err = err && err.message ? err.message : String(err);
      updateVerificationDom();
    }
  }

  function renderVerifyBadgeHtml(tid) {
    const res = verifyResults[tid];
    if (res) {
      if (res.consistent) {
        return `<span class="aist-vbadge is-ok">與 Binance 原始資料核對：一致</span>`;
      }
      return `<span class="aist-vbadge is-fail">與 Binance 原始資料核對：不一致</span>`;
    }
    if (verifyState.status === "error") {
      return `<span class="aist-vbadge is-fail">與 Binance 原始資料核對：連線失敗</span>`;
    }
    return `<span class="aist-vbadge is-loading">與 Binance 原始資料核對：驗證中...</span>`;
  }

  function renderEvidenceBodyHtml(item) {
    const tid = item.trade_id || item.position_id;
    const isClosed = Boolean(item.closed_at_utc);
    const res = verifyResults[tid];
    const links = (res && res.links) || tradeBinanceLinks(item);

    const linksHtml = `
      <div class="aist-ev-section">
        <div class="aist-ev-title">③ Binance 公開 K 線 API 原始連結（點擊可自行查核 JSON 原值）</div>
        <div class="aist-api-links">
          ${links.entry15mUrl ? `<a class="aist-api-link" href="${escHtml(links.entry15mUrl)}" target="_blank" rel="noopener noreferrer">進場 15 分鐘 K 線（含前 20 根）↗</a>` : `<span class="ct-muted">無資料</span>`}
          ${links.exit1mUrl ? `<a class="aist-api-link" href="${escHtml(links.exit1mUrl)}" target="_blank" rel="noopener noreferrer">出場 1 分鐘 K 線 ↗</a>` : ""}
          ${links.path1mUrl ? `<a class="aist-api-link" href="${escHtml(links.path1mUrl)}" target="_blank" rel="noopener noreferrer">持倉期間 1 分鐘 K 線全程 ↗</a>` : ""}
        </div>
      </div>
    `;

    if (!res) {
      if (verifyState.status === "error") {
        return `
          <div class="aist-ev-verdict is-fail">
            <strong>與 Binance 原始資料核對：連線失敗（無法驗證）</strong>
            <span>原因：${escHtml(verifyState.err || "網路錯誤")}</span>
          </div>
          ${linksHtml}
        `;
      }
      return `
        <div class="aist-ev-verdict is-loading">
          <strong>與 Binance 原始資料核對：正在向 Binance 公開 API 重新抓取並驗算...</strong>
        </div>
        ${linksHtml}
      `;
    }

    const eb = res.entryBar;
    const p20 = res.prev20;
    const xb = res.exitBar;

    const entryBlock = eb && p20 ? `
      <div class="aist-ev-section">
        <div class="aist-ev-title">① 進場 15 分鐘 K 線與前 20 根條件</div>
        <div class="aist-ev-kv-grid tabular">
          <div class="aist-ev-kv"><span>進場 K 線（台北）</span><strong>${escHtml(fmtTaipei(eb.openTime))} – ${escHtml(fmtTaipei(eb.closeTime + 1))}</strong></div>
          <div class="aist-ev-kv"><span>開 / 高 / 低 / 收</span><strong>${fmtNumClean(eb.open)} / ${fmtNumClean(eb.high)} / ${fmtNumClean(eb.low)} / ${fmtNumClean(eb.close)}</strong></div>
          <div class="aist-ev-kv"><span>該根成交量</span><strong>${fmtNumClean(eb.volume)}</strong></div>
          <div class="aist-ev-kv"><span>前 20 根最高價</span><strong>${fmtNumClean(p20.high)}</strong></div>
          <div class="aist-ev-kv"><span>前 20 根最低價</span><strong>${fmtNumClean(p20.low)}</strong></div>
          <div class="aist-ev-kv"><span>前 20 根平均量</span><strong>${fmtNumClean(p20.avgVol, 5)}</strong></div>
        </div>
        <div class="aist-ev-formula">
          <div><strong>進場判斷式：</strong>「${escHtml(res.entryFormulaText)}」</div>
          <div><strong>停損／停利重算：</strong>${escHtml(res.slTpFormulaText)}</div>
        </div>
      </div>
    ` : `
      <div class="aist-ev-section">
        <div class="aist-ev-title">① 進場 15 分鐘 K 線與前 20 根條件</div>
        <div class="recon-danger">無資料（Binance API 未回傳該時段 15m K 線）</div>
      </div>
    `;

    const exitBlock = isClosed ? `
      <div class="aist-ev-section">
        <div class="aist-ev-title">② 出場 1 分鐘 K 線與出場價來源</div>
        ${xb ? `
          <div class="aist-ev-kv-grid tabular">
            <div class="aist-ev-kv"><span>出場 1m K 線（台北）</span><strong>${escHtml(fmtTaipei(xb.openTime))}</strong></div>
            <div class="aist-ev-kv"><span>開盤價 (O)</span><strong>${fmtNumClean(xb.open)}</strong></div>
            <div class="aist-ev-kv"><span>最高價 (H)</span><strong>${fmtNumClean(xb.high)}</strong></div>
            <div class="aist-ev-kv"><span>最低價 (L)</span><strong>${fmtNumClean(xb.low)}</strong></div>
            <div class="aist-ev-kv"><span>收盤價 (C)</span><strong>${fmtNumClean(xb.close)}</strong></div>
            <div class="aist-ev-kv"><span>帳本出場價 / 重算出場價</span><strong>${fmtNumClean(item.exit_price)} / ${fmtNumClean(res.simExitPx)}</strong></div>
          </div>
        ` : `<div class="recon-danger">無資料（未取得出場 1 分鐘 K 線）</div>`}
        <div class="aist-ev-formula"><strong>出場價判定：</strong>${escHtml(res.exitRuleText)}</div>
      </div>
    ` : `
      <div class="aist-ev-section">
        <div class="aist-ev-title">② 出場 1 分鐘 K 線與出場價來源</div>
        <div class="aist-ev-formula">${escHtml(res.exitRuleText)}</div>
      </div>
    `;

    const verdictHtml = res.consistent
      ? `<div class="aist-ev-verdict is-ok">
           <strong>✓ 與 Binance 原始資料核對：一致</strong>
           <span>進場 15m K 線、前 20 根高低點與均量、停損／停利價${isClosed ? "、出場 1m K 線時間與出場價及損益算式" : ""}皆與 Binance 原始 API 完全吻合。</span>
         </div>`
      : `<div class="aist-ev-verdict is-fail">
           <strong>✕ 與 Binance 原始資料核對：不一致</strong>
           <ul>${res.mismatches.map((m) => `<li>${escHtml(m)}</li>`).join("")}</ul>
         </div>`;

    return `${verdictHtml}${entryBlock}${exitBlock}${linksHtml}`;
  }

  function renderVerifySummaryHtml() {
    if (verifyState.status === "loading") {
      return `
        <div class="aist-verify-banner is-loading">
          <span>⏳ 正在向 <code>data-api.binance.vision/api/v3/klines</code> 重算全部 ${verifyState.total} 筆交易（已完成 ${verifyState.done}/${verifyState.total}）...</span>
        </div>
      `;
    }
    if (verifyState.status === "error") {
      return `
        <div class="aist-verify-banner is-fail">
          <span>⚠ Binance 原始 K 線即時核對失敗（${escHtml(verifyState.err || "網路錯誤")}）</span>
          <button type="button" class="btn btn-sm" id="aist-retry-verify-btn">重新核對</button>
        </div>
      `;
    }
    if (verifyState.status === "done" && verifyState.total > 0) {
      const allOk = verifyState.fail === 0;
      return `
        <div class="aist-verify-banner ${allOk ? "is-ok" : "is-fail"}">
          <span>${allOk ? "✓" : "⚠"} 與 Binance 原始資料核對（網頁載入即時重算）：<strong>${verifyState.ok} / ${verifyState.total} 筆一致</strong>${verifyState.fail > 0 ? `，<strong>${verifyState.fail} 筆不一致</strong>` : ""}（查核時間 ${escHtml(verifyState.checkedAtTaipei || "")} 台北）</span>
          <button type="button" class="btn btn-sm" id="aist-retry-verify-btn">重新核對</button>
        </div>
      `;
    }
    return "";
  }

  function updateVerificationDom() {
    const summaryHost = document.getElementById("aist-binance-verify-summary");
    if (summaryHost) {
      summaryHost.innerHTML = renderVerifySummaryHtml();
      const retryBtn = document.getElementById("aist-retry-verify-btn");
      if (retryBtn && currentLedger) {
        retryBtn.addEventListener("click", () => verifyAllTradesWithBinance(currentLedger));
      }
    }
    if (!currentLedger) return;
    const allItems = (currentLedger.open_positions || []).concat(currentLedger.closed_trades || []);
    for (const item of allItems) {
      const tid = item.trade_id || item.position_id;
      const badgeHost = document.querySelector(`[data-aist-vbadge="${CSS.escape(tid)}"]`);
      if (badgeHost) badgeHost.innerHTML = renderVerifyBadgeHtml(tid);
      const bodyHost = document.querySelector(`[data-aist-ev-body="${CSS.escape(tid)}"]`);
      if (bodyHost) bodyHost.innerHTML = renderEvidenceBodyHtml(item);
    }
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
    const res = await fetchSoft(url, 8000);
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
    const tid = (item && (item.trade_id || item.position_id)) || "";
    const cacheKey = `${rawSym}|${tid}|${iv}`;
    const cached = klineCache[cacheKey];
    if (cached && Date.now() - cached.fetchedAt < 60_000) {
      return cached.data;
    }

    const pairSym = rawSym.endsWith("USDT") ? rawSym : `${rawSym}USDT`;
    const base = pairSym.replace(/USDT$/, "");
    const stepMs = INTERVAL_MS[iv] || 900_000;
    const openMs = parseUtcMs(item && item.opened_at_utc);
    const closeMs = parseUtcMs(item && item.closed_at_utc);

    let windowQs = "limit=150";
    if (openMs != null) {
      const startMs = openMs - 30 * stepMs;
      const endMs = closeMs != null ? closeMs + 30 * stepMs : Date.now();
      windowQs = `startTime=${Math.floor(startMs)}&endTime=${Math.floor(endMs)}&limit=300`;
    }

    const attempts = [
      () => fetchBinanceIntraday(`${BINANCE_KLINES_API}?symbol=${encodeURIComponent(pairSym)}&interval=${encodeURIComponent(iv)}&${windowQs}`, `Binance 現貨 ${iv}`),
      () => fetchBinanceIntraday(`https://fapi.binance.com/fapi/v1/klines?symbol=${encodeURIComponent(pairSym)}&interval=${encodeURIComponent(iv)}&${windowQs}`, `Binance 永續 ${iv}`),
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
      try { activeChart.remove(); } catch (_) {}
      activeChart = null;
    }
  }

  function findNearestCandleTime(candles, targetSec) {
    if (!Array.isArray(candles) || !candles.length || !Number.isFinite(targetSec)) return null;
    let best = null;
    let bestDiff = Infinity;
    for (const c of candles) {
      const diff = Math.abs(c.time - targetSec);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = c.time;
      }
    }
    return best;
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

    const markers = [];
    const openMs = parseUtcMs(item.opened_at_utc);
    const closeMs = parseUtcMs(item.closed_at_utc);
    const dir = String(item.direction || "").toUpperCase();
    if (openMs != null) {
      const entrySec = findNearestCandleTime(data.candles, Math.floor((openMs - 900_000) / 1000));
      if (entrySec != null) {
        markers.push({
          time: entrySec,
          position: dir === "SHORT" ? "aboveBar" : "belowBar",
          color: "#38bdf8",
          shape: dir === "SHORT" ? "arrowDown" : "arrowUp",
          text: `進場 ${fmtPrice(item.entry_price)}`,
        });
      }
    }
    if (closeMs != null) {
      const exitSec = findNearestCandleTime(data.candles, Math.floor(closeMs / 1000));
      if (exitSec != null) {
        markers.push({
          time: exitSec,
          position: dir === "SHORT" ? "belowBar" : "aboveBar",
          color: "#f5b942",
          shape: "circle",
          text: `出場 ${fmtPrice(item.exit_price)}`,
        });
      }
    }
    if (markers.length && typeof series.setMarkers === "function") {
      markers.sort((a, b) => a.time - b.time);
      series.setMarkers(markers);
    }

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
        title: `停損 ${fmtPrice(slPx)}`,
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
        title: `停利 ${fmtPrice(tpPx)}`,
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
      : `<span class="aist-kf-item">標記價 <strong>${fmtPrice(item.mark_price != null ? item.mark_price : item.entry_price)}</strong></span>`;
    return `
      <div class="aist-kf-left">
        <span class="aist-kf-item"><i class="ct-kline-legend-line ct-ll-entry"></i>進場價 <strong>${fmtPrice(item.entry_price)}</strong></span>
        ${exitBit}
        <span class="aist-kf-item"><i class="ct-kline-legend-line ct-ll-sl"></i>停損 <strong class="ct-neg">${fmtPrice(item.planned_stop_loss)}</strong></span>
        <span class="aist-kf-item"><i class="aist-ll aist-ll-tp"></i>停利 <strong class="ct-pos">${fmtPrice(item.planned_take_profit)}</strong></span>
      </div>
      <span class="aist-kf-right">進場（台北）：<strong>${escHtml(fmtTaipei(item.opened_at_taipei || item.opened_at_utc))}</strong></span>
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
        <span class="ct-kline-hint">點擊商品打開 K 線（標示進場點、停損線、停利線）</span>
      </div>
    ` : "";

    const bodyHtml = filtered.length ? filtered.map((p, idx) => {
      const tid = p.position_id || `open-${idx}`;
      const key = `open-${tid}`;
      const dir = directionInfo(p.direction);
      const selected = !isMobile && selectedKlineKey === key;
      const markPx = finiteOrNull(p.mark_price) != null ? p.mark_price : p.entry_price;
      const isExpanded = expandedEvidenceIds.has(tid);

      return `
        <div class="ct-pos-wrap aist-pos-wrap ${dir.wrapCls}${selected ? " is-selected" : ""}" data-aist-wrap="${escHtml(key)}">
          <div class="aist-pos-body">
            <div class="ct-pos-top">
              <div class="ct-pos-id">
                <span class="aist-id-chip tabular">${escHtml(tid)}</span>
                <button type="button" class="aist-symbol-btn" data-aist-kline-key="${escHtml(key)}" aria-expanded="${selected ? "true" : "false"}">
                  <span class="ct-pos-symbol">${escHtml(p.display_name || p.symbol)}</span>
                  <span class="ct-kline-pill">${selected ? "收合 K 線" : "📈 開啟 K 線"}</span>
                </button>
                <span class="ct-side-tag ${dir.tagCls}">${escHtml(dir.label)}</span>
                <span class="ct-eng-chip tabular">${escHtml(p.timeframe || "15m")} 短線</span>
                <span data-aist-vbadge="${escHtml(tid)}">${renderVerifyBadgeHtml(tid)}</span>
              </div>
              <div class="ct-pos-pnl tabular">
                <span class="ct-pos-pnl-usd ${pnlCls(p.unrealized_pnl_usd)}">${fmtSignedUsd(p.unrealized_pnl_usd, 2)}</span>
                <span class="ct-pos-pnl-pct ${pnlCls(p.unrealized_ret_pct)}">${fmtPct(p.unrealized_ret_pct, true, 2)}</span>
              </div>
            </div>

            <div class="aist-pos-fields tabular">
              <div class="ct-pfield"><span>進場時間（台北）</span><strong>${escHtml(fmtTaipei(p.opened_at_taipei || p.opened_at_utc))}</strong><small>部位 ${fmtUsd(p.size_notional_usd, 0)}（${fmtQty(p.size_qty)}）</small></div>
              <div class="ct-pfield"><span>進場價</span><strong>${fmtPrice(p.entry_price)}</strong></div>
              <div class="ct-pfield"><span>標記價</span><strong>${fmtPrice(markPx)}</strong></div>
              <div class="ct-pfield"><span>預計停損</span><strong class="ct-neg">${fmtPrice(p.planned_stop_loss)}</strong></div>
              <div class="ct-pfield"><span>預計停利</span><strong class="ct-pos">${fmtPrice(p.planned_take_profit)}</strong></div>
              <div class="ct-pfield"><span>預計多久內出場</span><strong>${escHtml(plannedExitDeadlineTaipei(p))}</strong></div>
            </div>

            <div class="aist-pos-reasons">
              <div class="ct-reason-row">
                <span class="ct-reason-k">為什麼開這筆（開倉原因）：</span>
                <span class="ct-reason-v">${escHtml(p.open_reason || "無資料")}</span>
              </div>
              <div class="ct-reason-row">
                <span class="ct-reason-k">手續費 / 滑價：</span>
                <span class="ct-reason-v tabular">手續費 ${fmtUsd(p.entry_fee_usd, 2)} ｜ 滑價 ${fmtUsd(p.entry_slippage_usd, 2)}</span>
              </div>
            </div>

            <details class="aist-evidence-fold" data-aist-ev-id="${escHtml(tid)}"${isExpanded ? " open" : ""}>
              <summary>展開進場 K 線證據與 Binance 公開連結</summary>
              <div class="aist-evidence-body" data-aist-ev-body="${escHtml(tid)}">${renderEvidenceBodyHtml(p)}</div>
            </details>
          </div>
          ${selected ? renderInlineKlinePanelHtml(p, key) : ""}
        </div>
      `;
    }).join("") : `
      <div class="aist-empty-box">
        <div class="aist-empty-title">目前空手（0 筆短線持倉）</div>
        <p class="aist-empty-desc">
          $100,000.00 獨立模擬短線帳戶目前無在倉部位。本專區為紙上模擬，不自動在交易所下單，亦不捏造任何行情或成交紀錄。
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
      if (q && !String(t.symbol || "").toUpperCase().includes(q) && !String(t.display_name || "").toUpperCase().includes(q) && !String(t.trade_id || "").toUpperCase().includes(q)) return false;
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
          <small>${totalCount > 0 ? `勝率 ${winRate.toFixed(1)}%（獲利 ${wins} 筆）` : "尚無平倉紀錄"}</small>
        </div>
        <div class="ct-hstat">
          <span>累計手續費 / 滑價</span>
          <strong>${fmtUsd(sumFee + sumSlip, 2)}</strong>
          <small>手續費 ${fmtUsd(sumFee, 2)} ／ 滑價 ${fmtUsd(sumSlip, 2)}（模擬帳本未扣）</small>
        </div>
        <div class="ct-hstat">
          <span>扣成本後的損益（逐筆加總）</span>
          <strong class="${pnlCls(totalCount ? sumNet : null)}">${totalCount ? fmtSignedUsd(sumNet, 2) : "$0.00"}</strong>
          <small>帳面已實現 ${fmtSignedUsd(ledger.realized_pnl_usd, 2)}</small>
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
        <input id="aist-hist-search" type="search" class="aist-search-input" value="${escHtml(historySymbolQuery)}" placeholder="搜尋商品或交易編號（如 ETHUSDT / 0120）" aria-label="搜尋歷史成交" />
      </div>
    ` : "";

    const listHtml = filtered.length ? filtered.map((t, idx) => {
      const tid = t.trade_id || `closed-${idx}`;
      const key = `closed-${tid}`;
      const dir = directionInfo(t.direction);
      const selected = !isMobile && selectedKlineKey === key;
      const isExpanded = expandedEvidenceIds.has(tid);
      const exitShort = String(t.actual_exit_reason || "無資料").split("。")[0];

      return `
        <article class="aist-trade-card ${dir.wrapCls}${selected ? " is-selected" : ""}" data-aist-wrap="${escHtml(key)}" data-trade-id="${escHtml(tid)}">
          <div class="aist-trade-head">
            <div class="ct-pos-id">
              <span class="aist-id-chip tabular">${escHtml(tid)}</span>
              <button type="button" class="aist-symbol-btn" data-aist-kline-key="${escHtml(key)}" aria-expanded="${selected ? "true" : "false"}">
                <span class="ct-pos-symbol">${escHtml(t.display_name || t.symbol)}</span>
                <span class="ct-kline-pill">${selected ? "收合 K 線" : "📈 K 線"}</span>
              </button>
              <span class="ct-side-tag ${dir.tagCls}">${escHtml(dir.label)}</span>
              <span class="aist-exit-badge">${escHtml(exitShort)}</span>
              <span data-aist-vbadge="${escHtml(tid)}">${renderVerifyBadgeHtml(tid)}</span>
            </div>
            <div class="ct-pos-pnl tabular">
              <span class="ct-pos-pnl-usd ${pnlCls(t.net_pnl_usd)}">${fmtSignedUsd(t.net_pnl_usd, 2)}</span>
              <span class="ct-pos-pnl-pct ${pnlCls(t.net_ret_pct)}">${fmtPct(t.net_ret_pct, true, 2)}</span>
            </div>
          </div>

          <div class="aist-trade-grid tabular">
            <div class="ct-pfield">
              <span>進出場時間（台北時間）</span>
              <strong>${escHtml(fmtTaipei(t.opened_at_taipei || t.opened_at_utc))}</strong>
              <small>出場 ${escHtml(fmtTaipei(t.closed_at_taipei || t.closed_at_utc))}</small>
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
              <span class="ct-reason-v">${escHtml(t.open_reason || "無資料")}</span>
            </div>
            <div class="ct-reason-row">
              <span class="ct-reason-k">實際出場原因：</span>
              <span class="ct-reason-v">${escHtml(t.actual_exit_reason || "無資料")}</span>
            </div>
          </div>

          <details class="aist-evidence-fold" data-aist-ev-id="${escHtml(tid)}"${isExpanded ? " open" : ""}>
            <summary>展開查核證據（15m 進場 K 線、1m 出場 K 線、Binance 公開連結與核對結果）</summary>
            <div class="aist-evidence-body" data-aist-ev-body="${escHtml(tid)}">${renderEvidenceBodyHtml(t)}</div>
          </details>
          ${selected ? renderInlineKlinePanelHtml(t, key) : ""}
        </article>
      `;
    }).join("") : `
      <div class="aist-empty-box">
        <div class="aist-empty-title">${totalCount === 0 ? "目前尚無歷史短線成交紀錄" : "沒有符合篩選條件的歷史短線成交"}</div>
        <p class="aist-empty-desc">
          ${totalCount === 0 ? "無資料" : "請清除篩選條件以檢視全部短線成交紀錄。"}
        </p>
      </div>
    `;

    return `${statsBar}${toolbar}<div class="aist-trade-list">${listHtml}</div>`;
  }

  function renderLedger(ledger, triggerVerify = false) {
    currentLedger = ledger;
    const root = document.getElementById("ai-shortterm-root");
    if (!root) return;

    const tf = ledger.data_timeframe || {};
    const openPositions = Array.isArray(ledger.open_positions) ? ledger.open_positions : [];
    const closedTrades = Array.isArray(ledger.closed_trades) ? ledger.closed_trades : [];
    const totalCost = (finiteOrNull(ledger.total_fees_usd) || 0) + (finiteOrNull(ledger.total_slippage_usd) || 0);
    const activeIv = tf.active_interval || "1m";
    const supportedIvs = Array.isArray(tf.supported_intervals) ? tf.supported_intervals.join(" / ") : "1m / 15m / 1h / 4h";
    const mddVal = finiteOrNull(ledger.max_drawdown_pct);
    const mddText = mddVal == null ? "無資料" : `-${Math.abs(mddVal).toFixed(2)}%`;

    const R = window.SignalDeskReconcile;
    const rec = R && typeof R.reconcileAiShortTermAccount === "function" ? R.reconcileAiShortTermAccount(ledger) : null;
    const auditHtml = R && typeof R.renderAuditStripHtml === "function"
      ? R.renderAuditStripHtml({
          nature_zh: "紙上模擬，沒有在交易所下單",
          source_branch: "main",
          source_path: "data/ai_shortterm/ledger.json",
          reconcile: rec,
        })
      : "";

    root.innerHTML = `
      <!-- ① 帶單員風格頂部帳戶總覽卡 -->
      <section class="ct-profile-card aist-profile-card" aria-label="AI 短線交易獨立帳戶總覽">
        <div class="ct-profile-top">
          <div class="ct-profile-left">
            <span class="ct-trader-avatar aist-avatar" aria-hidden="true">短線</span>
            <div>
              <div class="aist-title-row">
                <h1 class="ct-profile-name">${escHtml(ledger.name_zh || "AI 短線交易")}</h1>
                <span class="ct-status-dot-pill"><span class="ct-dot"></span>紙上模擬・不自動下單</span>
              </div>
              <div class="ct-market-tags">
                <span class="ct-mtag">15m 突破＋1m 逐分出場</span>
                <span class="ct-mtag">獨立啟動資金 ${fmtUsd(ledger.initial_capital_usd, 0)}</span>
                <span class="ct-mtag">不與既有 7 套策略共用</span>
              </div>
            </div>
          </div>
          <div class="ct-profile-right">
            <span class="ct-list-updated tabular">最後更新（台北時間）：${escHtml(fmtTaipei(ledger.updated_at_taipei || ledger.updated_at_utc))}</span>
          </div>
        </div>

        <div class="aist-stats-grid tabular">
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">帳戶淨值</span>
            <strong class="ct-pstat-val is-big" id="aist-equity-val">${fmtUsd(ledger.equity_usd, 2)}</strong>
            <small class="aist-pstat-sub">啟動本金 ${fmtUsd(ledger.initial_capital_usd, 0)}</small>
          </div>
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">累計損益｜總損益（扣成本）</span>
            <strong class="ct-pstat-val is-big ${pnlCls(ledger.net_pnl_usd)}" id="aist-pnl-val">${fmtSignedUsd(ledger.net_pnl_usd, 2)}</strong>
            <small class="aist-pstat-sub ${pnlCls(ledger.return_pct)}">報酬率 ${fmtPct(ledger.return_pct, true, 2)}</small>
          </div>
          <div class="ct-pstat">
            <span class="ct-pstat-lbl">最大回撤</span>
            <strong class="ct-pstat-val">${mddText}</strong>
            <small class="aist-pstat-sub">持倉數 ${openPositions.length} 筆</small>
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
            <span class="ct-pstat-lbl">可用現金 / 累計成本</span>
            <strong class="ct-pstat-val">${fmtUsd(ledger.cash_usd, 2)}</strong>
            <small class="aist-pstat-sub">成本 ${fmtUsd(totalCost, 2)}（費 ${fmtUsd(ledger.total_fees_usd, 2)} / 滑 ${fmtUsd(ledger.total_slippage_usd, 2)}）</small>
          </div>
        </div>

        ${auditHtml}

        <div id="aist-binance-verify-summary">${renderVerifySummaryHtml()}</div>

        <div class="aist-timeframe-bar" id="aist-timeframe-disclosure">
          <div class="aist-tf-row">
            <span class="aist-tf-badge">實際資料週期：${escHtml(tf.label_zh || `${activeIv} 收盤 K 線`)}</span>
            <span class="aist-tf-chip">可用短線週期：${escHtml(supportedIvs)}</span>
            <span class="aist-tf-chip aist-tf-warn">無逐筆 / 毫秒級資料・非毫秒級高頻</span>
          </div>
          <p class="aist-tf-note">${escHtml(tf.note_zh || "")} ${escHtml(tf.schedule_note_zh || "")}</p>
        </div>
      </section>

      <!-- ② 目前持倉 -->
      <section class="ct-book-card aist-section-card" aria-label="目前短線持倉">
        <div class="ct-book-tabs">
          <div class="ct-book-tab-group">
            <h2 class="aist-sec-heading">目前持倉 <span class="ct-tab-num tabular">${openPositions.length}</span></h2>
          </div>
          <span class="ct-book-quote-note">點商品開啟 K 線（標進場點／停損／停利）· 可展開核對證據</span>
        </div>
        <div class="ct-book-body" id="aist-open-body">
          ${renderOpenPositionsHtml(ledger)}
        </div>
      </section>

      <!-- ③ 歷史短線成交 -->
      <section class="ct-book-card aist-section-card" aria-label="歷史短線成交紀錄">
        <div class="ct-book-tabs">
          <div class="ct-book-tab-group">
            <h2 class="aist-sec-heading">歷史短線成交 <span class="ct-tab-num tabular">${closedTrades.length}</span></h2>
          </div>
          <span class="ct-book-quote-note">台北時間 (UTC+8) · 每筆可展開 15m/1m K 線與 Binance 公開 API 核對證據</span>
        </div>
        <div class="ct-book-body" id="aist-history-body">
          ${renderHistoryTradesHtml(ledger)}
        </div>
      </section>
    `;

    bindInteractions(ledger);
    if (triggerVerify) {
      verifyAllTradesWithBinance(ledger);
    }
  }

  function bindInteractions(ledger) {
    const root = document.getElementById("ai-shortterm-root");
    if (!root) return;

    const itemByKey = {};
    (ledger.open_positions || []).forEach((p, idx) => {
      itemByKey[`open-${p.position_id || `open-${idx}`}`] = p;
    });
    (ledger.closed_trades || []).forEach((t, idx) => {
      itemByKey[`closed-${t.trade_id || `closed-${idx}`}`] = t;
    });

    const retryBtn = document.getElementById("aist-retry-verify-btn");
    if (retryBtn) {
      retryBtn.addEventListener("click", () => verifyAllTradesWithBinance(ledger));
    }

    root.querySelectorAll("details[data-aist-ev-id]").forEach((det) => {
      det.addEventListener("toggle", () => {
        const tid = det.getAttribute("data-aist-ev-id");
        if (!tid) return;
        if (det.open) expandedEvidenceIds.add(tid);
        else expandedEvidenceIds.delete(tid);
      });
    });

    root.querySelectorAll("[data-aist-open-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        openDirFilter = btn.getAttribute("data-aist-open-filter") || "all";
        selectedKlineKey = null;
        selectedKlineItem = null;
        destroyActiveChart();
        renderLedger(ledger, false);
      });
    });

    root.querySelectorAll("[data-aist-hist-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        historyDirFilter = btn.getAttribute("data-aist-hist-filter") || "all";
        selectedKlineKey = null;
        selectedKlineItem = null;
        destroyActiveChart();
        renderLedger(ledger, false);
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
          renderLedger(ledger, false);
          return;
        }

        selectedKlineKey = key;
        selectedKlineItem = item;
        selectedKlineInterval = SUPPORTED_SHORT_INTERVALS.includes(item.timeframe) ? item.timeframe : "15m";
        destroyActiveChart();
        renderLedger(ledger, false);
        openItemKline(item, key, selectedKlineInterval);
      });
    });

    root.querySelectorAll("[data-aist-kline-close]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        selectedKlineKey = null;
        selectedKlineItem = null;
        destroyActiveChart();
        renderLedger(ledger, false);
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
            if (currentLedger) renderLedger(currentLedger, false);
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
      renderLedger(ledger, true);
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
    BINANCE_KLINES_API,
    buildBinanceKlineUrl,
    evaluateTradeAgainstBars,
    refresh,
    applyRoute: applyAiShortTermRoute,
    renderLedgerForTest(ledger) {
      setupGlobalBindings();
      renderLedger(ledger, false);
    },
    getCurrentLedger() {
      return currentLedger;
    },
    getVerifyState() {
      return verifyState;
    },
    getVerifyResults() {
      return verifyResults;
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
