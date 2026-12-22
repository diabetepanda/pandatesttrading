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
    const abs = Math.abs(n);
    if (abs >= 1000) return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (abs >= 1) return n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 });
    return n.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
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
        weight_pct: equity ? (Number(p.notional_usd || 0) / equity) * 100 : 0,
        unrealized_pnl_usd: p.unrealized_pnl_usd,
        unrealized_ret_pct: p.unrealized_ret_pct,
      });
    });
    (e2.spot_positions || []).forEach((p) => {
      positions.push({
        engine_zh: "引擎二｜現貨 50 日均線",
        symbol: p.symbol,
        name_zh: p.symbol,
        side_zh: "現貨買進",
        qty: p.qty,
        avg_px: p.entry_px,
        last_px: p.mark_px,
        weight_pct: equity ? (Number(p.notional_usd || 0) / equity) * 100 : 0,
        unrealized_pnl_usd: p.unrealized_pnl_usd,
        unrealized_ret_pct: p.unrealized_ret_pct,
      });
    });
    (e2.carry_positions || []).forEach((p) => {
      positions.push({
        engine_zh: "引擎二｜期現套利",
        symbol: p.symbol,
        name_zh: p.symbol,
        side_zh: "期現套利",
        qty: p.qty,
        avg_px: p.entry_spot_px,
        last_px: p.last_spot_px,
        weight_pct: p.weight_of_equity_pct,
        unrealized_pnl_usd: p.basis_pnl_usd,
        unrealized_ret_pct: p.basis_pct,
      });
    });
    const trades = [];
    (e1.recent_trades || []).forEach((t) => {
      trades.push({
        ts_utc: t.ts_utc,
        engine_zh: "引擎一",
        symbol: t.symbol,
        side_zh: actionZh(t.action),
        qty: t.qty || t.delta_qty,
        price: t.exec_px || t.fill_px,
        reason_zh: actionZh(t.action),
        notional_usd: t.turnover_usd,
      });
    });
    (e2.recent_trades || []).forEach((t) => {
      trades.push({
        ts_utc: t.ts_utc,
        engine_zh: "引擎二",
        symbol: t.spot_symbol || t.symbol,
        side_zh: actionZh(t.action),
        qty: t.qty,
        price: t.exec_px || t.spot_px,
        reason_zh: actionZh(t.action),
        notional_usd: t.turnover_usd,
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
      trades: trades.slice(0, 80),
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
      return adaptCryptoDashboard(dash, meta);
    }
    const ledger = await fetchJsonWithFallback(meta.source_file);
    ledger.style_badge_zh = ledger.style_badge_zh || meta.style_badge_zh;
    ledger.market_tags_zh = ledger.market_tags_zh || meta.market_tags_zh;
    ledger.status_zh = ledger.status_zh || meta.status_zh;
    ledger.started_label_zh = meta.started_label_zh;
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

  function renderDetail(ledger) {
    const root = document.getElementById("strategy-detail-root");
    if (!root) return;
    if (!ledger) {
      root.innerHTML = `<div class="card"><p class="error-box">找不到這套策略，或資料來源失敗。</p><a class="btn" href="#/strategies">返回策略專區</a></div>`;
      return;
    }
    const tags = (ledger.market_tags_zh || []).map((t) => `<span class="pill pill-neutral">${escHtml(t)}</span>`).join("");
    const posRows = (ledger.positions || []).length
      ? ledger.positions.map((p) => `<tr>
          <td data-label="引擎">${escHtml(p.engine_zh || "--")}</td>
          <td data-label="標的"><strong>${escHtml(p.name_zh || p.symbol)}</strong></td>
          <td data-label="方向">${escHtml(p.side_zh || "--")}</td>
          <td data-label="權重 %">${fmtPct(p.weight_pct, false)}</td>
          <td data-label="股數／數量">${p.qty == null ? "--" : Number(p.qty).toLocaleString("en-US", { maximumFractionDigits: 6 })}</td>
          <td data-label="成本價">${fmtPrice(p.avg_px)}</td>
          <td data-label="現價">${fmtPrice(p.last_px)}</td>
          <td data-label="未實現盈虧" class="${pnlClass(p.unrealized_pnl_usd)}">${fmtSignedUsd(p.unrealized_pnl_usd)}（${fmtPct(p.unrealized_ret_pct)}）</td>
        </tr>`).join("")
      : `<tr><td colspan="8" class="muted center">目前沒有持倉。</td></tr>`;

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

    const tradeRows = (ledger.trades || []).length
      ? ledger.trades.map((t) => `<tr>
          <td data-label="時間（台北）">${escHtml(t.date || fmtTaipei(t.ts_utc))}</td>
          <td data-label="引擎">${escHtml(t.engine_zh || "--")}</td>
          <td data-label="標的">${escHtml(t.name_zh || t.symbol || "--")}</td>
          <td data-label="動作">${escHtml(t.side_zh || t.reason_zh || "--")}</td>
          <td data-label="數量">${t.qty == null ? "--" : Number(t.qty).toLocaleString("en-US", { maximumFractionDigits: 6 })}</td>
          <td data-label="價格">${fmtPrice(t.price)}</td>
          <td data-label="說明">${escHtml(t.reason_zh || "--")}</td>
        </tr>`).join("")
      : `<tr><td colspan="7" class="muted center">尚無換倉紀錄。</td></tr>`;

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
      <section class="card">
        <h2>目前持倉明細</h2>
        <div class="table-wrap">
          <table class="data-table mobile-cards">
            <thead><tr>
              <th>引擎</th><th>標的</th><th>方向</th><th>權重 %</th><th>股數／數量</th><th>成本價</th><th>現價</th><th>未實現盈虧</th>
            </tr></thead>
            <tbody>${posRows}</tbody>
          </table>
        </div>
      </section>
      ${engineBlocks}
      <section class="card">
        <h2>近期換倉／成交紀錄</h2>
        <div class="table-wrap">
          <table class="data-table mobile-cards">
            <thead><tr>
              <th>時間（台北）</th><th>引擎</th><th>標的</th><th>動作</th><th>數量</th><th>價格</th><th>說明</th>
            </tr></thead>
            <tbody>${tradeRows}</tbody>
          </table>
        </div>
      </section>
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
