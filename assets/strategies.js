(function () {
  "use strict";

  const CFG = window.SIGNAL_DESK_CONFIG || {};
  const DATA_BASE = CFG.DATA_BASE || "https://raw.githubusercontent.com/diabetepanda/pandatesttrading/data";
  const REQUEST_TIMEOUT_MS = CFG.REQUEST_TIMEOUT_MS || 8000;
  const REFRESH_MS = CFG.DATA_REFRESH_MS || 60000;

  let registry = null;
  let cards = [];
  let detailLedger = null;
  let detailChart = null;
  let posTab = "open";
  let posSideFilter = "all";
  let posSortKey = "upnl";
  let liveMarks = {};
  let liveQuoteLabel = "帳本標記價";
  let liveTimer = null;
  let liveBusy = false;

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function fmtUsd(val, digits = 2) {
    const n = Number(val);
    if (!Number.isFinite(n)) return "--";
    const sign = n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  function fmtSignedUsd(val, digits = 2) {
    const n = Number(val);
    if (!Number.isFinite(n)) return "--";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return `${sign}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  function fmtPct(val, signed = true) {
    if (val == null || val === "") return "--";
    const n = Number(val);
    if (!Number.isFinite(n)) return "--";
    const sign = signed && n > 0 ? "+" : "";
    return `${sign}${n.toFixed(2)}%`;
  }

  function fmtPrice(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return "--";
    if (n === 0) return "0";
    const abs = Math.abs(n);
    if (abs >= 1000) return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (abs >= 1) return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 });
    const leadingZeros = Math.max(0, -Math.floor(Math.log10(abs)) - 1);
    const decimals = Math.min(12, Math.max(6, leadingZeros + 4));
    return n.toFixed(decimals).replace(/0+$/, "").replace(/\.$/, "");
  }

  function fmtMaybeUsd(val, signed) {
    if (val == null || val === "") return "--";
    return signed ? fmtSignedUsd(val) : fmtUsd(val);
  }

  function fmtMaybePct(val, signed) {
    if (val == null || val === "") return "--";
    return fmtPct(val, signed !== false);
  }

  function finiteOrNull(val) {
    if (val == null || val === "") return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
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

  function pnlClass(val) {
    const n = Number(val);
    if (!Number.isFinite(n) || Math.abs(n) < 1e-9) return "muted";
    return n > 0 ? "chg-up" : "chg-down";
  }

  const ACTION_ZH = {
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
    CARRY_IDLE_SCALE_DOWN: "縮減套利騰出現金",
    "CARRY_REBAL_DRIFT+SCALE_DOWN": "再平衡並縮減套利",
    CARRY_CLOSE_CB_1H_SETTLE: "熔斷平倉（1 小時結算）",
    CARRY_CLOSE_CB_EXTREME_RATE: "熔斷平倉（極端費率）",
    CARRY_CLOSE_CB_NEG_FUND: "熔斷平倉（費率轉負）",
    CARRY_CLOSE_DEMON_EXIT: "極端幣風控出場",
    CARRY_CLOSE_NEG_FUNDING: "費率轉負平倉",
    CARRY_CLOSE_LOW_AVG_FUNDING: "費率轉弱平倉",
    CARRY_CLOSE_IDLE_CASH_CLOSE: "全平套利騰出現金",
    BUY: "買進",
    SELL: "賣出",
  };

  function actionZh(action) {
    if (!action) return "--";
    return ACTION_ZH[action] || String(action);
  }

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
      try {
        return await fetchJson(url);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error(`無法讀取 ${filename}`);
  }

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
        engine_zh: "引擎一｜強弱配對合約",
        symbol: p.symbol,
        name_zh: p.symbol,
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
        side: p.side,
        stop_px: p.stop_px,
        dist_to_sl_pct: p.dist_to_sl_pct,
        acc_funding_usd: p.acc_funding_usd,
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        quote_kind: "perp",
        exit_rule_zh: p.side === "SHORT" && p.stop_px != null
          ? `空單 +35% 硬停損價 ${fmtPrice(p.stop_px)}｜距離停損 ${fmtPct(p.dist_to_sl_pct, false)}`
          : "多單無硬停損；跌出強弱榜後每日 1/7 平滑清倉",
      });
    });
    (e2.spot_positions || []).forEach((p) => {
      positions.push({
        engine_zh: "引擎二｜現貨 50 日均線",
        symbol: p.symbol,
        name_zh: p.symbol,
        side: "SPOT",
        side_zh: "現貨買進",
        qty: p.qty,
        avg_px: p.entry_px,
        last_px: p.mark_px,
        json_last_px: p.mark_px,
        notional_usd: p.notional_usd,
        market_value_usd: p.notional_usd,
        weight_pct: equity ? (Number(p.notional_usd || 0) / equity) * 100 : 0,
        unrealized_pnl_usd: p.unrealized_pnl_usd,
        unrealized_ret_pct: p.unrealized_ret_pct,
        ma50: p.ma50,
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        quote_kind: "spot",
        exit_rule_zh: p.ma50 != null ? `跌破 50 日均線賣出（MA50 ${fmtPrice(p.ma50)}）` : "跌破 50 日均線賣出",
      });
    });
    (e2.carry_positions || []).forEach((p) => {
      positions.push({
        engine_zh: "引擎二｜期現套利",
        symbol: p.symbol,
        name_zh: p.symbol,
        side: "CARRY",
        side_zh: "期現套利",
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
        acc_funding_usd: p.acc_funding_usd,
        entry_utc: p.entry_utc,
        entry_taipei: p.entry_taipei,
        quote_kind: "spot",
        exit_rule_zh: "費率轉負、極端費率或熔斷條件觸發時平倉",
      });
    });
    const trades = [];
    const e1Trades = e1.trade_history || e1.recent_trades || [];
    const e2Trades = e2.trade_history || e2.recent_trades || [];
    e1Trades.forEach((t) => {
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
    e2Trades.forEach((t) => {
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
    return {
      id: meta.id,
      name_zh: meta.name_zh,
      subtitle_zh: meta.subtitle_zh,
      style_badge_zh: meta.style_badge_zh,
      market_tags_zh: meta.market_tags_zh || [],
      status_zh: meta.status_zh,
      initial_capital_usd: initCap,
      equity_usd: equity,
      pnl_usd: pnl,
      return_pct: ret,
      max_drawdown_pct: mddFromCurve(points),
      n_positions: nPos,
      cash_usd: e2.free_cash_usd,
      cash_label_zh: "引擎二可用現金",
      updated_at_utc: dash.updated_at_utc,
      updated_at_taipei: dash.updated_at_taipei,
      sparkline: points.map((p) => ({ t: p.ts_utc, equity: p.total_equity_usd })),
      equity_curve: points,
      positions,
      engines: [
        {
          id: "engine1",
          name_zh: e1.name_zh || "加密強弱配對合約（每日 1/7 平滑）",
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
      trades: trades,
      trade_history: trades,
      closed_positions: dash.closed_positions || [],
      raw_dashboard: dash,
      rules: {
        summary_zh: "延續 Day 1 起 $100,000 連續淨值帳本，不重跑、不歸零。一半資金做加密強弱配對合約，一半做現貨 50 日均線與閒錢套利。",
        engine_a_zh: e1.subtitle_zh || "50% 本金｜幣安永續前 40 大、多強空弱、每日 12:00（台北時間）平滑調倉。",
        engine_b_zh: e2.subtitle_zh || "50% 本金｜現貨站上 50 日均線持有，空手閒錢做期現套利。",
        execution_zh: "本頁直接讀取既有 V2 連續淨值帳本與倉位，不會改寫原始資料。",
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
      return adaptCryptoDashboard(dash, meta);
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
      side: p.side || (String(p.side_zh || "").includes("現貨") ? "SPOT" : "LONG"),
    }));
    if (!ledger.closed_positions) ledger.closed_positions = [];
    if (!ledger.trade_history) ledger.trade_history = ledger.trades || [];
    return ledger;
  }

  function sparklineSvg(points) {
    const vals = (points || []).map((p) => Number(p.equity)).filter((n) => Number.isFinite(n));
    if (vals.length === 1) {
      vals.unshift(vals[0]);
    }
    if (vals.length < 2) {
      return `<svg class="strategy-spark" viewBox="0 0 160 42" aria-hidden="true"><text x="8" y="26" fill="#8b949e" font-size="11">淨值累積中</text></svg>`;
    }
    const min = Math.min(...vals);
    const max = Math.max(...vals);
    const span = Math.max(max - min, 1e-9);
    const w = 160;
    const h = 42;
    const coords = vals.map((v, i) => {
      const x = (i / (vals.length - 1)) * (w - 4) + 2;
      const y = h - 4 - ((v - min) / span) * (h - 8);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });
    const up = vals[vals.length - 1] >= vals[0];
    const color = up ? "#3fb950" : "#f85149";
    return `<svg class="strategy-spark" viewBox="0 0 ${w} ${h}" aria-hidden="true"><polyline fill="none" stroke="${color}" stroke-width="2" points="${coords.join(" ")}" /></svg>`;
  }

  function renderOverview() {
    const root = document.getElementById("strategy-cards");
    const status = document.getElementById("strategy-zone-status");
    if (!root) return;
    if (!cards.length) {
      root.innerHTML = `<div class="empty-state">策略資料載入中...</div>`;
      return;
    }
    if (status) {
      const latest = cards.map((c) => c.updated_at_taipei).filter(Boolean).sort().slice(-1)[0];
      status.textContent = latest ? `最後更新（台北時間） ${latest}` : "資料讀取完成";
    }
    root.innerHTML = cards.map((c) => {
      if (c.error) {
        return `<article class="strategy-card strategy-card-error">
          <h2>${escHtml(c.name_zh)}</h2>
          <p class="error-box">資料來源失敗：${escHtml(c.error)}</p>
        </article>`;
      }
      const tags = (c.market_tags_zh || []).map((t) => `<span class="pill pill-neutral">${escHtml(t)}</span>`).join("");
      return `<a class="strategy-card" href="#/strategies/${encodeURIComponent(c.id)}">
        <div class="strategy-card-head">
          <div>
            <h2>${escHtml(c.name_zh)}</h2>
            <p class="subtitle">${escHtml(c.subtitle_zh || "")}</p>
          </div>
          <span class="pill pill-ok">${escHtml(c.status_zh || "模擬實盤追蹤中")}</span>
        </div>
        <div class="strategy-badges">
          <span class="pill pill-accent">${escHtml(c.style_badge_zh || "")}</span>
          ${tags}
        </div>
        <div class="strategy-spark-wrap">${sparklineSvg(c.sparkline)}</div>
        <div class="strategy-metrics">
          <div><span>啟動資金</span><strong>${fmtUsd(c.initial_capital_usd, 0)}</strong></div>
          <div><span>目前淨值</span><strong>${fmtUsd(c.equity_usd)}</strong></div>
          <div><span>累計報酬率</span><strong class="${pnlClass(c.return_pct)}">${fmtPct(c.return_pct)}</strong></div>
          <div><span>累計盈虧</span><strong class="${pnlClass(c.pnl_usd)}">${fmtSignedUsd(c.pnl_usd)}</strong></div>
          <div><span>最大回撤</span><strong>${fmtPct(c.max_drawdown_pct, false)}</strong></div>
          <div><span>目前持倉</span><strong>${Number.isFinite(Number(c.n_positions)) ? `${c.n_positions} 檔` : "--"}</strong></div>
        </div>
        ${c.backtest_summary_zh || ((c.rules || {}).backtest_reference || {}).summary_zh ? `<p class="strategy-card-backtest muted">${escHtml(c.backtest_summary_zh || c.rules.backtest_reference.summary_zh)}</p>` : ""}
        <div class="strategy-card-foot muted">點進去看持倉、訊號與換倉紀錄 →</div>
      </a>`;
    }).join("");
  }

  function metricCell(label, value, cls) {
    return `<div class="summary-card"><span class="metric-label">${escHtml(label)}</span><strong class="metric-value ${cls || ""}">${value}</strong></div>`;
  }

  const EXIT_RULES = {
    "us-allweather-dual": {
      engine_a: "每日 1/5 平滑調倉；動能轉弱或跌破 60 日均線後逐步減倉",
      engine_b: "收盤站上 5 日均線則次日開盤出場",
    },
    "us-allweather-v2": {
      engine_trend: "每日 1/5 平滑調倉；未入選或跌破 60 日均線後逐步減倉",
      engine_crash: "收盤站上 5 日均線則次日開盤出場",
    },
    "cross-market-momentum": { engine_main: "雙週 10 批平滑；跌出動能前段或風險開關關閉後減倉" },
    "defense-first-levered-backup": { engine_main: "21 批平滑；防禦排序下滑或備援條件消失後減倉" },
    "us-macro-dynamic": { engine_main: "21 批平滑；跌出 Top 2 或跌破 126 日均線後改停泊短債" },
    "us-inflation-gate-lowcorr": { engine_main: "21 批平滑；閘門關閉或跌出低相關三檔後減倉" },
  };

  function sideKind(p) {
    const side = String(p.side || "").toUpperCase();
    const zh = String(p.side_zh || "");
    if (side === "CASH" || p.symbol === "CASH") return "cash";
    if (side === "SHORT" || zh.includes("做空")) return "short";
    if (side === "CARRY" || zh.includes("套利")) return "carry";
    if (side === "SPOT" || zh.includes("現貨")) return "spot";
    return "long";
  }

  function sideBadge(p) {
    const kind = sideKind(p);
    if (kind === "short") return `<span class="ex-side ex-side-short">做空 SHORT</span>`;
    if (kind === "carry") return `<span class="ex-side ex-side-carry">期現套利</span>`;
    if (kind === "spot") return `<span class="ex-side ex-side-spot">現貨</span>`;
    if (kind === "cash") return `<span class="ex-side">現金</span>`;
    return `<span class="ex-side ex-side-long">做多 LONG</span>`;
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

  function closedNotional(r) {
    const existing = finiteOrNull(r.closed_notional_usd);
    if (existing != null) return existing;
    const q = finiteOrNull(r.closed_qty != null ? r.closed_qty : r.qty);
    const px = finiteOrNull(r.exit_px);
    if (q == null || px == null) return null;
    return Math.abs(q * px);
  }

  function holdingDays(p) {
    const raw = p.entry_utc || p.entry_date;
    if (!raw) return null;
    const dt = new Date(String(raw).length <= 10 ? `${raw}T00:00:00+08:00` : raw);
    if (Number.isNaN(dt.getTime())) return null;
    return Math.max(0, (Date.now() - dt.getTime()) / 86400000);
  }

  function exitRuleText(ledger, p) {
    if (p.exit_rule_zh) return p.exit_rule_zh;
    if (sideKind(p) === "short" && p.stop_px != null) {
      const dist = finiteOrNull(p.dist_to_sl_pct);
      return `空單 +35% 硬停損價 ${fmtPrice(p.stop_px)}${dist == null ? "" : `｜距離停損 ${fmtPct(dist, false)}`}`;
    }
    const byEng = (EXIT_RULES[ledger.id] || {})[p.engine];
    return byEng || p.side_zh || "--";
  }

  function openPositions(ledger) {
    return (ledger.positions || []).filter((p) => sideKind(p) !== "cash");
  }

  function applyLiveMarks(ledger) {
    if (!ledger || ledger.id !== "crypto-v2-dual") return ledger;
    const equity = Number(ledger.equity_usd) || 0;
    (ledger.positions || []).forEach((p) => {
      const live = liveMarks[p.symbol];
      const jsonPx = finiteOrNull(p.json_last_px != null ? p.json_last_px : p.last_px);
      let mark = jsonPx;
      if (live && Number.isFinite(live.price) && live.price > 0 && jsonPx && Math.abs(live.price / jsonPx - 1) < 0.25) {
        mark = live.price;
      }
      if (mark == null) return;
      p.last_px = mark;
      const qty = Number(p.qty);
      const avg = Number(p.avg_px);
      if (!Number.isFinite(qty) || !Number.isFinite(avg) || avg <= 0) return;
      if (sideKind(p) === "carry") return;
      const signedQty = sideKind(p) === "short" ? -Math.abs(qty) : Math.abs(qty);
      const upnl = signedQty * (mark - avg);
      const ret = sideKind(p) === "short" ? (1 - mark / avg) * 100 : (mark / avg - 1) * 100;
      p.unrealized_pnl_usd = upnl;
      p.unrealized_ret_pct = ret;
      p.notional_usd = Math.abs(qty * mark);
      p.market_value_usd = p.notional_usd;
      if (equity > 0) p.weight_pct = (p.notional_usd / equity) * 100;
      if (sideKind(p) === "short" && p.stop_px != null && mark > 0) {
        p.dist_to_sl_pct = (Number(p.stop_px) / mark - 1) * 100;
        p.exit_rule_zh = `空單 +35% 硬停損價 ${fmtPrice(p.stop_px)}｜距離停損 ${fmtPct(p.dist_to_sl_pct, false)}`;
      }
    });
    return ledger;
  }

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
        engine_zh: "引擎一（強弱配對）",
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
        funding_complete: true,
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
        settle(pos, oldQ - newQ, px, ev.ts, fee, slip, "SMOOTH_TRIM", "每日 1/7 平滑減碼", "PARTIAL");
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
      const reconstructed = reconstructEngine1Settlements(e1.trade_history || e1.recent_trades || [], e1.funding_history || []);
      reconstructed.forEach(push);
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

  function renderExchangeCard(ledger) {
    applyLiveMarks(ledger);
    const opens = openPositions(ledger);
    const settled = collectSettled(ledger);
    const trades = ledger.trade_history || ledger.trades || [];
    const equity = Number(ledger.equity_usd) || 0;
    const longExp = opens.filter((p) => sideKind(p) === "long" || sideKind(p) === "spot").reduce((s, p) => s + Math.abs(Number(p.notional_usd || p.market_value_usd || 0)), 0);
    const shortExp = opens.filter((p) => sideKind(p) === "short").reduce((s, p) => s + Math.abs(Number(p.notional_usd || p.market_value_usd || 0)), 0);
    const carryExp = opens.filter((p) => sideKind(p) === "carry").reduce((s, p) => s + Math.abs(Number(p.notional_usd || p.market_value_usd || 0)), 0);
    const gross = longExp + shortExp + carryExp;
    const upnl = opens.reduce((s, p) => s + (finiteOrNull(p.unrealized_pnl_usd) || 0), 0);
    const upnlPct = equity ? (upnl / equity) * 100 : null;
    const cash = finiteOrNull(ledger.cash_usd);
    const cashPct = cash != null && equity ? (cash / equity) * 100 : null;

    let filtered = opens.filter((p) => {
      if (posSideFilter === "all") return true;
      return sideKind(p) === posSideFilter;
    });
    filtered = filtered.slice().sort((a, b) => {
      const av = posSortKey === "roi" ? Number(a.unrealized_ret_pct) : posSortKey === "value" ? Number(a.notional_usd || a.market_value_usd) : posSortKey === "weight" ? Number(a.weight_pct) : Number(a.unrealized_pnl_usd);
      const bv = posSortKey === "roi" ? Number(b.unrealized_ret_pct) : posSortKey === "value" ? Number(b.notional_usd || b.market_value_usd) : posSortKey === "weight" ? Number(b.weight_pct) : Number(b.unrealized_pnl_usd);
      return (Number.isFinite(bv) ? bv : -Infinity) - (Number.isFinite(av) ? av : -Infinity);
    });

    const openSummary = `
      <div class="ex-sum-bar">
        <div class="ex-sum-item"><span>持倉筆數</span><strong>${opens.length}</strong></div>
        <div class="ex-sum-item"><span>總名目價值</span><strong>${fmtUsd(gross)}｜${equity ? fmtPct((gross / equity) * 100, false) : "--"}</strong></div>
        <div class="ex-sum-item"><span>多單曝險</span><strong>${fmtUsd(longExp)}</strong></div>
        ${shortExp > 0 ? `<div class="ex-sum-item"><span>空單曝險</span><strong>${fmtUsd(shortExp)}</strong></div>
        <div class="ex-sum-item"><span>淨曝險</span><strong>${fmtUsd(longExp - shortExp)}</strong></div>` : ""}
        <div class="ex-sum-item"><span>總未實現盈虧</span><strong class="${pnlClass(upnl)}">${fmtSignedUsd(upnl)}｜${fmtMaybePct(upnlPct)}</strong></div>
        ${cash != null ? `<div class="ex-sum-item"><span>${escHtml(ledger.cash_label_zh || "可用現金")}</span><strong>${fmtUsd(cash)}｜${fmtMaybePct(cashPct, false)}</strong></div>` : ""}
      </div>`;

    const filters = `
      <div class="ex-filter-row">
        <label>方向
          <select id="ex-side-filter">
            <option value="all"${posSideFilter === "all" ? " selected" : ""}>全部</option>
            <option value="long"${posSideFilter === "long" ? " selected" : ""}>做多</option>
            <option value="short"${posSideFilter === "short" ? " selected" : ""}>做空</option>
            <option value="spot"${posSideFilter === "spot" ? " selected" : ""}>現貨</option>
            <option value="carry"${posSideFilter === "carry" ? " selected" : ""}>期現套利</option>
          </select>
        </label>
        <label>排序
          <select id="ex-sort-key">
            <option value="upnl"${posSortKey === "upnl" ? " selected" : ""}>未實現盈虧</option>
            <option value="roi"${posSortKey === "roi" ? " selected" : ""}>報酬率 %</option>
            <option value="value"${posSortKey === "value" ? " selected" : ""}>倉位價值</option>
            <option value="weight"${posSortKey === "weight" ? " selected" : ""}>權重 %</option>
          </select>
        </label>
      </div>`;

    const openTable = filtered.length ? filtered.map((p) => {
      const hold = holdingDays(p);
      const fund = finiteOrNull(p.acc_funding_usd);
      return `<tr>
        <td><strong>${escHtml(p.name_zh || p.symbol)}</strong><div>${sideBadge(p)}</div><div class="muted">${escHtml(p.engine_zh || "--")}</div></td>
        <td class="${pnlClass(p.unrealized_pnl_usd)}"><div class="ex-pnl-stack"><strong>${fmtMaybeUsd(p.unrealized_pnl_usd, true)}</strong><strong>${fmtMaybePct(p.unrealized_ret_pct)}</strong></div></td>
        <td>${fmtUsd(p.notional_usd || p.market_value_usd)}<div class="muted">${fmtPct(p.weight_pct, false)}</div></td>
        <td>${fmtPrice(p.avg_px)}<div class="muted">${fmtPrice(p.last_px)}</div></td>
        <td>${p.qty == null ? "--" : Number(p.qty).toLocaleString("en-US", { maximumFractionDigits: 8 })}</td>
        <td>${escHtml(exitRuleText(ledger, p))}</td>
        <td>${escHtml(fmtOpenTime(p))}<div class="muted">${hold == null ? "--" : `${hold.toFixed(1)} 天`}</div><div class="muted">資金費 ${fund == null ? "--" : fmtSignedUsd(fund, 4)}</div></td>
      </tr>`;
    }).join("") : `<tr><td colspan="7" class="muted center">目前沒有符合條件的持倉。</td></tr>`;

    const openCards = filtered.length ? filtered.map((p) => {
      const hold = holdingDays(p);
      const fund = finiteOrNull(p.acc_funding_usd);
      return `<article class="ex-mcard">
        <div class="ex-mcard-head">
          <div><strong>${escHtml(p.name_zh || p.symbol)}</strong> ${sideBadge(p)}<div class="muted">${escHtml(p.engine_zh || "--")}</div></div>
          <div class="ex-pnl-stack ${pnlClass(p.unrealized_pnl_usd)}"><strong>${fmtMaybeUsd(p.unrealized_pnl_usd, true)}</strong><strong>${fmtMaybePct(p.unrealized_ret_pct)}</strong></div>
        </div>
        <div class="ex-mcard-grid">
          <div><span>倉位價值／權重</span><strong>${fmtUsd(p.notional_usd || p.market_value_usd)}｜${fmtPct(p.weight_pct, false)}</strong></div>
          <div><span>數量</span><strong>${p.qty == null ? "--" : Number(p.qty).toLocaleString("en-US", { maximumFractionDigits: 8 })}</strong></div>
          <div><span>開倉均價</span><strong>${fmtPrice(p.avg_px)}</strong></div>
          <div><span>標記／最新價</span><strong>${fmtPrice(p.last_px)}</strong></div>
          <div><span>開倉時間／持有</span><strong>${escHtml(fmtOpenTime(p))}｜${hold == null ? "--" : `${hold.toFixed(1)} 天`}</strong></div>
          <div><span>累積資金費</span><strong>${fund == null ? "--" : fmtSignedUsd(fund, 4)}</strong></div>
        </div>
        <p class="muted" style="margin:8px 0 0;">${escHtml(exitRuleText(ledger, p))}</p>
      </article>`;
    }).join("") : `<p class="muted center">目前沒有符合條件的持倉。</p>`;

    const known = settled.filter((r) => finiteOrNull(r.realized_pnl_usd) != null);
    const realizedSum = known.reduce((s, r) => s + Number(r.realized_pnl_usd), 0);
    const nFull = settled.filter((r) => closeTypeOf(r) === "FULL").length;
    const nPartial = settled.filter((r) => closeTypeOf(r) === "PARTIAL").length;
    const wins = known.filter((r) => Number(r.realized_pnl_usd) > 0).length;
    const winRate = known.length ? (wins / known.length) * 100 : null;
    const feeSum = settled.reduce((s, r) => s + (finiteOrNull(r.fee_usd) || 0), 0);
    const slipKnown = settled.some((r) => finiteOrNull(r.slip_usd) != null);
    const slipSum = settled.reduce((s, r) => s + (finiteOrNull(r.slip_usd) || 0), 0);
    const feeKnown = settled.some((r) => finiteOrNull(r.fee_usd) != null);

    const settledSummary = `
      <div class="ex-sum-bar">
        <div class="ex-sum-item"><span>累計已實現淨損益</span><strong class="${pnlClass(realizedSum)}">${known.length ? fmtSignedUsd(realizedSum) : "--"}</strong></div>
        <div class="ex-sum-item"><span>結算筆數</span><strong>${settled.length}（全部平倉 ${nFull}／部分平倉 ${nPartial}）</strong></div>
        <div class="ex-sum-item"><span>勝率</span><strong>${winRate == null ? "--" : fmtPct(winRate, false)}</strong></div>
        <div class="ex-sum-item"><span>累計手續費與滑點</span><strong>${feeKnown || slipKnown ? `${fmtUsd(feeSum)}${slipKnown ? ` ＋ ${fmtUsd(slipSum)}` : ""}` : "--"}</strong></div>
      </div>`;

    const settledTable = settled.length ? settled.map((r) => {
      const stop = String(r.close_reason || "").includes("STOP") || String(r.close_reason_zh || "").includes("停損");
      const typeLabel = `${closeTypeOf(r) === "PARTIAL" ? "部分平倉" : "全部平倉"}${stop ? "｜停損" : ""}`;
      const typeCls = stop ? "ex-close-stop" : (closeTypeOf(r) === "PARTIAL" ? "ex-close-partial" : "ex-close-full");
      return `<tr>
        <td>${escHtml(r.exit_taipei || fmtTaipei(r.exit_utc))}</td>
        <td><strong>${escHtml(r.name_zh || r.symbol)}</strong><div>${sideBadge(r)}</div><div class="muted">${escHtml(r.engine_zh || "--")}</div></td>
        <td><span class="ex-side ${typeCls}">${escHtml(typeLabel)}</span><div class="muted">${escHtml(r.close_reason_zh || r.close_reason || "--")}</div></td>
        <td>${fmtPrice(r.entry_px)}<div class="muted">${fmtPrice(r.exit_px)}</div></td>
        <td>${r.closed_qty == null && r.qty == null ? "--" : Number(r.closed_qty != null ? r.closed_qty : r.qty).toLocaleString("en-US", { maximumFractionDigits: 8 })}<div class="muted">${fmtMaybeUsd(closedNotional(r))}</div></td>
        <td>${finiteOrNull(r.fee_usd) == null && finiteOrNull(r.slip_usd) == null ? "--" : `${fmtMaybeUsd(r.fee_usd)}／${fmtMaybeUsd(r.slip_usd)}`}</td>
        <td class="${pnlClass(r.realized_pnl_usd)}"><div class="ex-pnl-stack"><strong>${fmtMaybeUsd(r.realized_pnl_usd, true)}</strong><strong>${fmtMaybePct(r.realized_ret_pct)}</strong></div></td>
      </tr>`;
    }).join("") : `<tr><td colspan="7" class="muted center">尚無已結算倉位。</td></tr>`;

    const settledCards = settled.length ? settled.map((r) => {
      const stop = String(r.close_reason || "").includes("STOP") || String(r.close_reason_zh || "").includes("停損");
      const typeLabel = `${closeTypeOf(r) === "PARTIAL" ? "部分平倉" : "全部平倉"}${stop ? "｜停損" : ""}`;
      return `<article class="ex-mcard">
        <div class="ex-mcard-head">
          <div><strong>${escHtml(r.name_zh || r.symbol)}</strong> ${sideBadge(r)}<div class="muted">${escHtml(r.engine_zh || "--")}</div></div>
          <div class="ex-pnl-stack ${pnlClass(r.realized_pnl_usd)}"><strong>${fmtMaybeUsd(r.realized_pnl_usd, true)}</strong><strong>${fmtMaybePct(r.realized_ret_pct)}</strong></div>
        </div>
        <div class="ex-mcard-grid">
          <div><span>平倉時間（台北）</span><strong>${escHtml(r.exit_taipei || fmtTaipei(r.exit_utc))}</strong></div>
          <div><span>平倉類型</span><strong>${escHtml(typeLabel)}</strong></div>
          <div><span>進場均價</span><strong>${fmtPrice(r.entry_px)}</strong></div>
          <div><span>平倉價</span><strong>${fmtPrice(r.exit_px)}</strong></div>
          <div><span>平倉數量</span><strong>${r.closed_qty == null && r.qty == null ? "--" : Number(r.closed_qty != null ? r.closed_qty : r.qty).toLocaleString("en-US", { maximumFractionDigits: 8 })}</strong></div>
          <div><span>平倉金額</span><strong>${fmtMaybeUsd(closedNotional(r))}</strong></div>
          <div><span>手續費／滑點</span><strong>${finiteOrNull(r.fee_usd) == null && finiteOrNull(r.slip_usd) == null ? "--" : `${fmtMaybeUsd(r.fee_usd)}／${fmtMaybeUsd(r.slip_usd)}`}</strong></div>
        </div>
      </article>`;
    }).join("") : `<p class="muted center">尚無已結算倉位。</p>`;

    const tradeRows = trades.length ? trades.map((t) => `<tr>
        <td data-label="時間（台北）">${escHtml(t.date || fmtTaipei(t.ts_utc))}</td>
        <td data-label="引擎">${escHtml(t.engine_zh || "--")}</td>
        <td data-label="標的">${escHtml(t.name_zh || t.symbol || "--")}</td>
        <td data-label="動作">${escHtml(t.side_zh || t.reason_zh || actionZh(t.action) || "--")}</td>
        <td data-label="數量">${t.qty == null ? "--" : Number(t.qty).toLocaleString("en-US", { maximumFractionDigits: 6 })}</td>
        <td data-label="價格">${fmtPrice(t.price)}</td>
        <td data-label="說明">${escHtml(t.reason_zh || actionZh(t.action) || "--")}</td>
      </tr>`).join("") : `<tr><td colspan="7" class="muted center">尚無換倉紀錄。</td></tr>`;

    let body = "";
    if (posTab === "settled") {
      body = `${settledSummary}<div class="table-wrap ex-table-wrap"><table class="data-table ex-table"><thead><tr>
        <th>平倉時間（台北）</th><th>引擎／標的／方向</th><th>平倉類型</th><th>進場均價／平倉價</th><th>平倉數量／金額</th><th>手續費／滑點</th><th>已實現盈虧</th>
      </tr></thead><tbody>${settledTable}</tbody></table></div><div class="ex-pos-cards">${settledCards}</div>`;
    } else if (posTab === "trades") {
      body = `<div class="table-wrap"><table class="data-table mobile-cards"><thead><tr>
        <th>時間（台北）</th><th>引擎</th><th>標的</th><th>動作</th><th>數量</th><th>價格</th><th>說明</th>
      </tr></thead><tbody>${tradeRows}</tbody></table></div>`;
    } else {
      body = `${openSummary}${filters}${ledger.id === "crypto-v2-dual" ? `<p class="ex-quote-src muted">報價更新來源：${escHtml(liveQuoteLabel)}</p>` : ""}
        <div class="table-wrap ex-table-wrap"><table class="data-table ex-table"><thead><tr>
          <th>標的／方向／引擎</th><th>未實現盈虧／ROI</th><th>倉位價值／權重</th><th>開倉均價／標記價</th><th>持倉數量</th><th>風控／出場參考</th><th>開倉時間／持有／資金費</th>
        </tr></thead><tbody>${openTable}</tbody></table></div><div class="ex-pos-cards">${openCards}</div>`;
    }

    return `<section class="card ex-pos-card" id="strategy-positions-card">
      <h2>持倉與結算</h2>
      <div class="ex-pos-tabs">
        <button type="button" data-pos-tab="open" class="${posTab === "open" ? "active" : ""}">目前持倉（${opens.length}）</button>
        <button type="button" data-pos-tab="settled" class="${posTab === "settled" ? "active" : ""}">歷史倉位／已結算（${settled.length}）</button>
        <button type="button" data-pos-tab="trades" class="${posTab === "trades" ? "active" : ""}">全部成交明細（${trades.length}）</button>
      </div>
      ${body}
    </section>`;
  }

  function bindExchangeCard(ledger) {
    const card = document.getElementById("strategy-positions-card");
    if (!card) return;
    card.querySelectorAll("[data-pos-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        posTab = btn.getAttribute("data-pos-tab") || "open";
        renderDetail(ledger);
      });
    });
    const sideSel = document.getElementById("ex-side-filter");
    const sortSel = document.getElementById("ex-sort-key");
    if (sideSel) sideSel.addEventListener("change", () => { posSideFilter = sideSel.value; renderDetail(ledger); });
    if (sortSel) sortSel.addEventListener("change", () => { posSortKey = sortSel.value; renderDetail(ledger); });
  }

  async function fetchJsonSoft(url) {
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
          if (row && row.last) {
            next[p.symbol] = { price: Number(row.last), source: "OKX 現貨" };
            sources.add("OKX 現貨");
          }
        });
      } catch (_) {}
      try {
        const okxSwap = await fetchJsonSoft("https://www.okx.com/api/v5/market/tickers?instType=SWAP");
        const byInst = {};
        ((okxSwap && okxSwap.data) || []).forEach((row) => { byInst[row.instId] = row; });
        perpPos.forEach((p) => {
          const raw = String(p.symbol || "");
          const base = raw.replace("USDT", "");
          const candidates = [`${base}-USDT-SWAP`, `${base.replace(/^1000/, "")}-USDT-SWAP`];
          for (const inst of candidates) {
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
            if (row && row.symbol && row.price) {
              next[row.symbol] = { price: Number(row.price), source: "Binance 現貨" };
              sources.add("Binance 現貨");
            }
          });
        } catch (_) {}
      }
      liveMarks = next;
      liveQuoteLabel = sources.size ? `${Array.from(sources).join("＋")}（每 8 秒；失敗則退回帳本標記價）` : "帳本標記價（即時報價失敗）";
      if (detailLedger && detailLedger.id === "crypto-v2-dual" && currentRoute().route === "strategies" && currentRoute().id) {
        renderDetail(detailLedger);
      }
    } finally {
      liveBusy = false;
    }
  }

  function ensureLiveTimer(ledger) {
    if (!ledger || ledger.id !== "crypto-v2-dual") {
      if (liveTimer) {
        clearInterval(liveTimer);
        liveTimer = null;
      }
      return;
    }
    if (liveTimer) return;
    refreshCryptoLiveMarks(ledger);
    liveTimer = setInterval(() => refreshCryptoLiveMarks(detailLedger), CFG.LIVE_REFRESH_MS || 8000);
  }

  function renderDetail(ledger) {
    const root = document.getElementById("strategy-detail-root");
    if (!root) return;
    if (!ledger) {
      root.innerHTML = `<div class="card"><p class="error-box">找不到這套策略，或資料來源失敗。</p><a class="btn" href="#/strategies">返回策略專區</a></div>`;
      return;
    }
    const tags = (ledger.market_tags_zh || []).map((t) => `<span class="pill pill-neutral">${escHtml(t)}</span>`).join("");
    const engineBlocks = (ledger.engines || []).map((eng) => {
      const sig = eng.signal || {};
      let extra = "";
      if (sig.reason_zh) extra += `<p>${escHtml(sig.reason_zh)}</p>`;
      if (eng.signal_zh) extra += `<p>${escHtml(eng.signal_zh)}</p>`;
      if (eng.extra_zh) extra += `<p class="muted">${escHtml(eng.extra_zh)}</p>`;
      if (Array.isArray(sig.candidates) && sig.candidates.length) {
        extra += `<div class="table-wrap"><table class="data-table mobile-cards"><thead><tr>
          <th>標的</th><th>收盤</th><th>關鍵指標</th><th>狀態</th>
        </tr></thead><tbody>${sig.candidates.map((c) => {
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
          return `<tr>
            <td data-label="標的">${escHtml(c.name_zh || c.symbol)}</td>
            <td data-label="收盤">${fmtPrice(c.close)}</td>
            <td data-label="關鍵指標">${escHtml(bits.join("｜") || "--")}</td>
            <td data-label="狀態">${escHtml(st)}</td>
          </tr>`;
        }).join("")}</tbody></table></div>`;
      }
      const tw = eng.target_weights || {};
      const twKeys = Object.keys(tw);
      if (twKeys.length) {
        extra += `<p>即時目標部位：${twKeys.map((k) => `${escHtml(k)} ${(Number(tw[k]) * 100).toFixed(1)}%`).join("、")}</p>`;
      }
      return `<section class="card">
        <div class="section-header">
          <div>
            <h2>${escHtml(eng.name_zh || "")}</h2>
            <p class="subtitle">配置 ${eng.allocation_pct || 50}%｜目前淨值 ${fmtUsd(eng.equity_usd)}</p>
          </div>
        </div>
        ${extra || `<p class="muted">尚無最新訊號說明。</p>`}
      </section>`;
    }).join("");

    const rules = ledger.rules || {};
    const bt = rules.backtest_reference || {};
    let btHtml = "";
    if (bt.summary_zh) {
      btHtml = `<div class="strategy-backtest">
          <h3>驗證回測摘要</h3>
          <p>${escHtml(bt.label_zh || "")}</p>
          <p>${escHtml(bt.summary_zh)}</p>
          <p class="muted">${escHtml(bt.note_zh || "以上為歷史回測參考，不是本模擬帳本績效。")}</p>
        </div>`;
    } else if (bt.label_zh) {
      btHtml = `<div class="strategy-backtest">
          <h3>${escHtml(bt.label_zh)}</h3>
          <p>樣本內 ${escHtml(bt.is_period || "")}：年化 ${fmtPct(bt.is_cagr_pct)}、最大回撤 ${fmtPct(bt.is_mdd_pct)}、Sharpe ${bt.is_sharpe}</p>
          <p>樣本外 ${escHtml(bt.oos_period || "")}：年化 ${fmtPct(bt.oos_cagr_pct)}、最大回撤 ${fmtPct(bt.oos_mdd_pct)}、Sharpe ${bt.oos_sharpe}</p>
          <p>17 年全期最大回撤 ${fmtPct(bt.full_mdd_pct)}</p>
          <p class="muted">${escHtml(bt.note_zh || "以上為歷史回測參考，不是本模擬帳本績效。")}</p>
        </div>`;
    }

    root.innerHTML = `
      <section class="card">
        <div class="section-header">
          <div>
            <p class="muted"><a class="strategy-back-link" href="#/strategies">← 返回策略專區</a></p>
            <div class="strategy-badges">
              <span class="pill pill-ok">${escHtml(ledger.status_zh || "模擬實盤追蹤中")}</span>
              <span class="pill pill-accent">${escHtml(ledger.style_badge_zh || "")}</span>
              ${tags}
            </div>
            <h1>${escHtml(ledger.name_zh)}</h1>
            <p class="subtitle">${escHtml(ledger.subtitle_zh || ledger.started_label_zh || "")}</p>
            ${ledger.launch_fill_note_zh ? `<p class="muted">${escHtml(ledger.launch_fill_note_zh)}</p>` : ""}
          </div>
          <span class="badge badge-warn">模擬驗證中，非投資建議</span>
        </div>
        <div class="summary-grid">
          ${metricCell("啟動資金", fmtUsd(ledger.initial_capital_usd, 0))}
          ${metricCell("目前淨值", fmtUsd(ledger.equity_usd))}
          ${metricCell("總盈虧", fmtSignedUsd(ledger.pnl_usd), pnlClass(ledger.pnl_usd))}
          ${metricCell("報酬率", fmtPct(ledger.return_pct), pnlClass(ledger.return_pct))}
          ${metricCell("最大回撤", fmtPct(ledger.max_drawdown_pct, false))}
          ${metricCell("最後更新（台北）", escHtml(ledger.updated_at_taipei || fmtTaipei(ledger.updated_at_utc)))}
        </div>
      </section>
      <section class="card">
        <h2>完整淨值曲線</h2>
        <div id="strategy-equity-chart-box" class="chart-container" style="min-height:320px;"></div>
      </section>
      ${renderExchangeCard(ledger)}
      ${engineBlocks}
      <section class="card">
        <h2>策略規則摘要</h2>
        <ul class="strategy-rules">
          ${rules.summary_zh ? `<li>${escHtml(rules.summary_zh)}</li>` : ""}
          ${rules.allocation_zh ? `<li>${escHtml(rules.allocation_zh)}</li>` : ""}
          ${rules.engine_a_zh ? `<li>${escHtml(rules.engine_a_zh)}</li>` : ""}
          ${rules.engine_b_zh ? `<li>${escHtml(rules.engine_b_zh)}</li>` : ""}
          ${rules.execution_zh ? `<li>${escHtml(rules.execution_zh)}</li>` : ""}
        </ul>
        ${btHtml}
      </section>
    `;
    renderDetailChart(ledger);
    bindExchangeCard(ledger);
    ensureLiveTimer(ledger);
  }

  function renderDetailChart(ledger) {
    const box = document.getElementById("strategy-equity-chart-box");
    if (!box || typeof LightweightCharts === "undefined") return;
    box.innerHTML = "";
    const pts = (ledger.equity_curve || ledger.sparkline || []).map((p) => {
      const eq = Number(p.equity_usd != null ? p.equity_usd : (p.total_equity_usd != null ? p.total_equity_usd : p.equity));
      let time = p.date;
      if (!time && p.ts_utc) time = String(p.ts_utc).slice(0, 10);
      if (!time && p.t) time = String(p.t).slice(0, 10);
      return { time, value: eq };
    }).filter((p) => p.time && Number.isFinite(p.value));
    // Dedup by date keeping last
    const byDate = {};
    pts.forEach((p) => { byDate[p.time] = p; });
    const seriesData = Object.keys(byDate).sort().map((k) => byDate[k]);
    if (!seriesData.length) {
      box.innerHTML = `<p class="muted">淨值曲線尚在累積。</p>`;
      return;
    }
    detailChart = LightweightCharts.createChart(box, {
      width: box.clientWidth || 640,
      height: 320,
      layout: { background: { color: "#161b22" }, textColor: "#e6edf3" },
      grid: { vertLines: { color: "#21262d" }, horzLines: { color: "#21262d" } },
      rightPriceScale: { borderColor: "#30363d" },
      timeScale: { borderColor: "#30363d" },
    });
    const line = detailChart.addLineSeries({ color: "#58a6ff", lineWidth: 2 });
    line.setData(seriesData);
    detailChart.timeScale().fitContent();
  }

  function currentRoute() {
    const raw = (window.location.hash || "#/wall").replace(/^#\/?/, "");
    const parts = raw.split("/").filter(Boolean);
    return { route: parts[0] || "wall", id: parts[1] ? decodeURIComponent(parts[1]) : null };
  }

  async function refreshStrategies() {
    const { route, id } = currentRoute();
    if (route !== "strategies") return;
    try {
      const reg = await loadRegistry();
      const metas = reg.strategies || [];
      const loaded = [];
      for (const meta of metas) {
        try {
          const ledger = await loadStrategyLedger(meta);
          loaded.push(ledger);
        } catch (err) {
          loaded.push({ id: meta.id, name_zh: meta.name_zh, error: err.message || String(err) });
        }
      }
      cards = loaded;
      if (id) {
        detailLedger = loaded.find((c) => c.id === id && !c.error) || null;
        renderDetail(detailLedger);
      } else {
        renderOverview();
      }
    } catch (err) {
      const box = document.getElementById(id ? "strategy-detail-root" : "strategy-cards");
      if (box) box.innerHTML = `<div class="error-box">策略專區資料來源失敗：${escHtml(err.message || err)}</div>`;
    }
  }

  window.__SIGNAL_DESK_STRATEGIES__ = { refreshStrategies, renderOverview, renderDetail };

  window.addEventListener("hashchange", () => {
    setTimeout(refreshStrategies, 20);
  });
  document.getElementById("refresh-btn")?.addEventListener("click", () => {
    refreshStrategies();
  });
  window.addEventListener("resize", () => {
    const box = document.getElementById("strategy-equity-chart-box");
    if (detailChart && box && box.clientWidth > 0) {
      detailChart.applyOptions({ width: box.clientWidth, height: 320 });
    }
  });

  if ((window.location.hash || "").includes("strategies")) {
    refreshStrategies();
  }
  setInterval(refreshStrategies, REFRESH_MS);
})();
