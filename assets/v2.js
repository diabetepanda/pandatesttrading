(function () {
  "use strict";

  const CFG = window.SIGNAL_DESK_CONFIG || {};
  const DATA_BASE = CFG.DATA_BASE || "https://raw.githubusercontent.com/diabetepanda/pandatesttrading/data";
  const REQUEST_TIMEOUT_MS = CFG.REQUEST_TIMEOUT_MS || 8000;
  const REFRESH_MS = CFG.DATA_REFRESH_MS || 60000;

  let cachedDash = null;
  let cachedPk = null;
  let cachedV1Report = null;
  let cachedV1Trades = null;
  let v1ArchiveLoaded = false;
  let v2EquityChart = null;
  let v2PkChart = null;
  let equityChartMode = "total"; // "total" | "engines"
  let pkChartMode = "value";     // "value" | "return"
  let closedEngFilter = "all";   // "all" | "engine1" | "engine2"
  let v1ClosedMode = "settled";  // "settled" | "all"
  let momentumBoardExpanded = false;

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

  function fmtTwd(val, digits = 0) {
    const n = Number(val);
    if (!Number.isFinite(n)) return "--";
    const sign = n < 0 ? "-" : "";
    return `${sign}NT$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
  }

  function fmtSignedTwd(val, digits = 0) {
    const n = Number(val);
    if (!Number.isFinite(n)) return "--";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return `${sign}NT$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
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
    if (!Number.isFinite(n) || n === 0) return "--";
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
    if (val == null || val === "") return "muted";
    const n = Number(val);
    if (!Number.isFinite(n) || Math.abs(n) < 1e-9) return "muted";
    return n > 0 ? "chg-up" : "chg-down";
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
    const n = Number(days);
    if (!Number.isFinite(n) || n < 0) return "--";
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
      // Preserve both V1 settlement and V2 initial point if they share the exact same second
      const key = bySec.has(sec) ? sec + 1 : sec;
      bySec.set(key, { ...pt, time: key });
    }
    return Array.from(bySec.values()).sort((a, b) => a.time - b.time);
  }

  async function fetchJsonWithFallback(filename) {
    const bust = `t=${Date.now()}`;
    const urls = [`${DATA_BASE}/${filename}?${bust}`, `data/${filename}?${bust}`];
    for (const url of urls) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
      try {
        const resp = await fetch(url, { cache: "no-store", signal: ctrl.signal });
        if (resp.ok) {
          return await resp.json();
        }
      } catch (_) {
        // try fallback
      } finally {
        clearTimeout(timer);
      }
    }
    return null;
  }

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
    if (lastUpEl && dash.updated_at_taipei) {
      lastUpEl.textContent = dash.updated_at_taipei;
    }
    if (nextEstEl) {
      nextEstEl.textContent = "";
      nextEstEl.classList.add("hidden");
    }

    // Minimalist status light: single green "系統正常" pill; hide noisy technical pills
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
      if (ageMin <= 300) {
        delayBanner.classList.add("hidden");
      } else {
        delayBanner.textContent = `⚠️ V2 資料更新延遲：距離最後更新已超過 ${Math.round(ageMin / 60)} 小時`;
        delayBanner.classList.remove("hidden");
      }
    }
  }

  function renderTodaySummary(dash) {
    const ts = dash?.today_summary;
    const badgeEl = document.getElementById("v2-today-badge");
    const headlineEl = document.getElementById("v2-today-headline");
    const dateEl = document.getElementById("v2-today-date");
    const e1El = document.getElementById("v2-today-e1-status");
    const e2El = document.getElementById("v2-today-e2-status");
    const actionsWrap = document.getElementById("v2-today-actions-wrap");
    const actionsTbody = document.getElementById("v2-today-actions-tbody");

    if (!headlineEl) return;

    if (!ts) {
      const e1 = dash?.engine1 || {};
      const e2 = dash?.engine2 || {};
      if (badgeEl) {
        badgeEl.className = "pill pill-neutral";
        badgeEl.textContent = "正常巡邏中";
      }
      headlineEl.textContent = `引擎一維持 ${e1.n_long || 0} 多 / ${e1.n_short || 0} 空，引擎二現貨 ${e2.n_spot || 0} 檔、套利 ${e2.n_carry || 0} 檔。`;
      if (dateEl) dateEl.textContent = dash?.updated_at_taipei || "--";
      if (e1El) e1El.textContent = `上次換倉：${e1.last_rebal_taipei || "--"}`;
      if (e2El) e2El.textContent = `上次現貨檢查：${e2.last_spot_rebal_taipei || "--"}`;
      actionsWrap?.classList.add("hidden");
      return;
    }

    if (badgeEl) {
      if (ts.has_actions_today) {
        badgeEl.className = "pill pill-ok";
        badgeEl.textContent = `今日有 ${ts.actions_count || (ts.actions || []).length} 筆操作`;
      } else {
        badgeEl.className = "pill pill-neutral";
        badgeEl.textContent = "今日無新開單";
      }
    }
    headlineEl.textContent = ts.headline_zh || "--";
    if (dateEl) dateEl.textContent = `台北日期：${ts.date_taipei || "--"}（更新於 ${ts.updated_at_taipei || dash.updated_at_taipei || "--"}）`;
    if (e1El) e1El.textContent = ts.engine1_status_zh || "--";
    if (e2El) e2El.textContent = ts.engine2_status_zh || "--";

    const actions = Array.isArray(ts.actions) ? ts.actions : [];
    if (actionsWrap && actionsTbody) {
      if (actions.length > 0) {
        actionsWrap.classList.remove("hidden");
        actionsTbody.innerHTML = actions.map((a) => `
          <tr>
            <td>${escHtml(a.time_taipei || "--")}</td>
            <td><span class="pill ${a.engine === "engine1" ? "pill-ok" : "pill-neutral"}">${escHtml(a.engine_zh || a.engine)}</span></td>
            <td><strong>${escHtml(a.symbol)}</strong></td>
            <td>${escHtml(a.action_zh || actionZh(a.action))}</td>
            <td class="muted">${escHtml(a.detail_zh || "--")}</td>
          </tr>`).join("");
      } else {
        actionsWrap.classList.add("hidden");
        actionsTbody.innerHTML = "";
      }
    }
  }

  function renderSingleLineEquityChart(boxId, dash, existingChartRef, mode = "total", markerLabelOverride = null) {
    const box = document.getElementById(boxId);
    if (!box || !dash || !dash.equity_curve) return existingChartRef;

    const cleanPts = prepareCleanCurvePoints(dash.equity_curve.points);
    const marker = dash.equity_curve.transition_marker || null;
    if (!cleanPts.length || typeof window.LightweightCharts === "undefined") {
      box.innerHTML = '<div class="empty-state">尚無歷史淨值曲線資料。</div>';
      return null;
    }

    if (existingChartRef) {
      try { existingChartRef.remove(); } catch (_) {}
    }
    box.innerHTML = "";

    const chartWidth = Math.max(300, box.clientWidth || 760);
    const chart = window.LightweightCharts.createChart(box, {
      width: chartWidth,
      height: 320,
      layout: {
        background: { color: "#0f172a" },
        textColor: "#cbd5e1",
        fontFamily: "system-ui, -apple-system, sans-serif",
      },
      grid: {
        vertLines: { color: "rgba(148,163,184,0.10)" },
        horzLines: { color: "rgba(148,163,184,0.10)" },
      },
      rightPriceScale: { borderColor: "rgba(148,163,184,0.25)" },
      timeScale: { borderColor: "rgba(148,163,184,0.25)", timeVisible: true, secondsVisible: false },
      localization: {
        priceFormatter: (p) => fmtUsd(p, 2),
      },
    });

    if (mode === "total") {
      const areaSeries = chart.addAreaSeries({
        lineColor: "#38bdf8",
        topColor: "rgba(56, 189, 248, 0.25)",
        bottomColor: "rgba(56, 189, 248, 0.02)",
        lineWidth: 2,
        title: "總淨值 (USD)",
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
        const mText = markerLabelOverride || marker.label || "V1 → V2 策略改版";
        if (closest) {
          areaSeries.setMarkers([
            {
              time: closest.time,
              position: "aboveBar",
              color: "#f59e0b",
              shape: "arrowDown",
              text: `${mText} (2026/12/19)`,
            },
          ]);
        }
        areaSeries.createPriceLine({
          price: Number(marker.v1_final_equity_usd),
          color: "rgba(245, 158, 11, 0.85)",
          lineWidth: 1,
          lineStyle: 2,
          axisLabelVisible: true,
          title: mText,
        });
      }
    } else {
      const v2Only = cleanPts.filter((p) => p.phase === "v2" && p.engine1_equity_usd != null);
      const s1 = chart.addLineSeries({ color: "#38bdf8", lineWidth: 2, title: "引擎一｜加密強弱配對合約（每日 1/7 平滑）" });
      const s2 = chart.addLineSeries({ color: "#34d399", lineWidth: 2, title: "引擎二｜加密現貨 50 日均線＋閒錢套利" });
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
      noteEl.innerHTML =
        `歷史淨值自 Day 1（${escHtml(h.v1_start_taipei)}，${fmtUsd(h.v1_initial_capital_usd)}）起連續不斷線；` +
        `<strong style="color:#f59e0b;">${escHtml(h.transition_label)}</strong>：${escHtml(h.v1_settled_taipei)} 結清 V1 全部 ${h.v1_settled_positions_count} 筆部位，` +
        `以真實結算淨值 <strong>${fmtUsd(h.v1_final_equity_usd)}</strong>（${fmtPct(h.v1_return_pct)}）直接延續至 V2 雙引擎（各 50%）。`;
    }
  }

  function renderMomentumBoardRows(board) {
    if (!Array.isArray(board) || !board.length) {
      return { html: '<tr><td colspan="9" class="muted center">尚未產生前 40 大漲跌幅與選幣榜資料（等待下次 4 小時更新）。</td></tr>', hiddenCount: 0, total: 0 };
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
        return `<tr class="v2-board-divider"><td colspan="9" class="muted center">⋯ 中間觀望／排除共 ${item.count} 檔已收合（點擊右上角按鈕可展開全部 ${total} 檔）⋯</td></tr>`;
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
      : `${e1.week_leverage.toFixed(2)}x（28 日暖身期第 ${e1.vol_warmup_days} 天，滿 28 天啟用 20% 目標波動縮放）`;

    const posRows = (e1.positions || []).length
      ? e1.positions.map((p) => {
          const badge = p.side === "LONG"
            ? '<span class="pill pill-ok">做多</span>'
            : '<span class="pill pill-fail">做空</span>';
          const slCell = p.stop_px != null
            ? `${fmtPrice(p.stop_px)} <span class="muted">(${p.dist_to_sl_pct != null ? `+${p.dist_to_sl_pct.toFixed(1)}%` : "--"})</span>`
            : '<span class="muted">多單無硬停損</span>';
          return `
            <tr>
              <td><strong>${escHtml(p.symbol)}</strong></td>
              <td>${badge}</td>
              <td>${fmtUsd(p.notional_usd)} <span class="muted">(${p.weight_of_equity_pct.toFixed(1)}%)</span></td>
              <td>${fmtPrice(p.entry_px)}</td>
              <td>${fmtPrice(p.mark_px)}</td>
              <td class="${pnlClass(p.unrealized_pnl_usd)}">${fmtSignedUsd(p.unrealized_pnl_usd)} (${fmtPct(p.unrealized_ret_pct)})</td>
              <td>${slCell}</td>
            </tr>`;
        }).join("")
      : '<tr><td colspan="7" class="muted center">目前尚無持倉。</td></tr>';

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
      </tr>`).join("") || '<tr><td colspan="4" class="muted center">等待下一次每 8 小時資金費率結算。</td></tr>';

    root.innerHTML = `
      <div class="v2-logic-card">
        <div class="v2-logic-title">策略邏輯（6 年回測勝出：每日 1/7 平滑調倉）</div>
        <p class="v2-logic-text">
          <strong>每日 12:00（台北時間）自動調倉與開新單</strong>：從前 40 大 USDT 永續合約中，依 <strong>14 / 28 / 60 日波動調整綜合動能</strong>選出目標前 8 強做多、後 8 弱放空（自動排除 1h 高頻結算、極端費率軋空幣與負費率放空）；
          採 28 日波動倒數加權（單幣上限總名目 15%），每日將目前持倉往最新目標平滑移動 <strong>1/7</strong>（新進榜當日開倉、續留榜上微調、跌出榜逐步減碼清倉），<strong>僅空單設 -35% 硬停損、多單無硬停損、不設止盈</strong>，每 4 小時巡邏停損與資金費率。
        </p>
      </div>

      <div class="v2-kv-grid">
        <div class="v2-kv"><span>目前動態倍數</span><strong>${escHtml(volDesc)}</strong></div>
        <div class="v2-kv"><span>多單 / 空單名目</span><strong>${fmtUsd(e1.long_notional_usd)} / ${fmtUsd(e1.short_notional_usd)}（${e1.n_long} 多 / ${e1.n_short} 空）</strong></div>
        <div class="v2-kv"><span>累計資費損益</span><strong class="${pnlClass(e1.cum_funding_pnl_usd)}">${fmtSignedUsd(e1.cum_funding_pnl_usd, 4)}</strong></div>
        <div class="v2-kv"><span>累計手續費 / 滑價</span><strong>${fmtUsd(e1.cum_fee_usd, 2)} / ${fmtUsd(e1.cum_slip_usd, 2)}</strong></div>
        <div class="v2-kv"><span>上次每日平滑調倉（台北）</span><strong>${escHtml(e1.last_rebal_taipei)}</strong></div>
        <div class="v2-kv"><span>最大回撤（MDD）</span><strong>${e1.max_drawdown_pct.toFixed(2)}%</strong></div>
      </div>

      <h3 class="v2-subhead">目前多空平滑持倉表（${e1.n_long} 多 / ${e1.n_short} 空，共 ${e1.n_long + e1.n_short} 檔）</h3>
      <div class="table-wrap">
        <table class="data-table mobile-cards">
          <thead>
            <tr>
              <th>幣種</th>
              <th>方向</th>
              <th>金額（佔淨值）</th>
              <th>進場均價</th>
              <th>現價</th>
              <th>浮動盈虧</th>
              <th>空單 -35% 停損價（距離）</th>
            </tr>
          </thead>
          <tbody>${posRows}</tbody>
        </table>
      </div>

      <div class="v2-chart-header" style="margin-top:20px;">
        <div>
          <h3 class="v2-subhead" style="margin:0;">前 40 大 USDT 永續合約漲跌幅與選幣排行榜</h3>
          <p class="muted" style="margin:3px 0 0;font-size:0.82rem;">依 14d / 28d / 60d 綜合波動調整動能由強到弱排序；每 4 小時更新即時排行，並於每日 12:00（台北時間）執行 1/7 平滑開倉與調倉。</p>
        </div>
        ${toggleBtnHtml}
      </div>
      <div class="table-wrap">
        <table class="data-table mobile-cards" id="v2-momentum-board-table">
          <thead>
            <tr>
              <th>排名</th>
              <th>幣種 / 現價</th>
              <th>24h 漲跌</th>
              <th>14d 漲跌</th>
              <th>28d 漲跌</th>
              <th>60d 漲跌</th>
              <th>綜合動能 Z</th>
              <th>軋空過濾</th>
              <th>入選標記</th>
            </tr>
          </thead>
          <tbody>${boardRes.html}</tbody>
        </table>
      </div>

      <details class="v2-holdings-fold" style="margin-top:16px;">
        <summary>檢視引擎一最近交易、換倉與資金費率明細</summary>
        <div class="v2-two-col" style="margin-top:12px;">
          <div>
            <h4 class="v2-subhead" style="margin-top:0;">最近交易與換倉紀錄</h4>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>台北時間</th><th>標的</th><th>動作</th><th>成交價</th><th>成交額</th><th>成本</th></tr></thead>
                <tbody>${tradeRows}</tbody>
              </table>
            </div>
          </div>
          <div>
            <h4 class="v2-subhead" style="margin-top:0;">最近資金費率明細</h4>
            <div class="table-wrap">
              <table class="data-table">
                <thead><tr><th>台北時間</th><th>標的</th><th>結算費率</th><th>資費損益</th></tr></thead>
                <tbody>${fundRows}</tbody>
              </table>
            </div>
          </div>
        </div>
      </details>
    `;

    document.getElementById("v2-momentum-toggle-btn")?.addEventListener("click", () => {
      momentumBoardExpanded = !momentumBoardExpanded;
      if (cachedDash) {
        renderEngine1Panel(cachedDash.engine1, cachedDash.engine1_momentum_board);
      }
    });
  }

  function renderEngine2Panel(e2, ma50Board) {
    const root = document.getElementById("v2-engine2-detail");
    if (!root || !e2) return;

    const spotRows = (e2.spot_positions || []).length
      ? e2.spot_positions.map((p) => `
          <tr>
            <td><strong>${escHtml(p.spot_symbol || p.symbol)}</strong></td>
            <td>${fmtPrice(p.entry_px)}</td>
            <td>${fmtPrice(p.mark_px)}</td>
            <td>${p.ma50 != null ? fmtPrice(p.ma50) : "--"}</td>
            <td>${fmtUsd(p.notional_usd)} <span class="muted">(${p.weight_of_equity_pct.toFixed(1)}%)</span></td>
            <td class="${pnlClass(p.unrealized_pnl_usd)}">${fmtSignedUsd(p.unrealized_pnl_usd)} (${fmtPct(p.unrealized_ret_pct)})</td>
          </tr>`).join("")
      : '<tr><td colspan="6" class="muted center">目前前 10 大主流幣多位於 50 日均線下方，現貨主部位暫維持空手觀望（資金交由閒錢套利與現金緩衝運用）。</td></tr>';

    const carryRows = (e2.carry_positions || []).length
      ? e2.carry_positions.map((p) => `
          <tr>
            <td><strong>${escHtml(p.symbol)}</strong> <span class="muted">(${escHtml(p.spot_symbol)})</span></td>
            <td>${fmtPrice(p.last_spot_px)} / ${fmtPrice(p.last_perp_px)}</td>
            <td>${p.basis_pct >= 0 ? "+" : ""}${p.basis_pct.toFixed(3)}%</td>
            <td>${p.avg_7d_rate_8h_pct.toFixed(4)}%</td>
            <td>${fmtUsd(p.notional_usd)} <span class="muted">(${p.weight_of_equity_pct.toFixed(1)}%)</span></td>
            <td class="${pnlClass(p.acc_funding_usd)}">${fmtSignedUsd(p.acc_funding_usd, 4)}</td>
            <td class="${pnlClass(p.basis_pnl_usd)}">${fmtSignedUsd(p.basis_pnl_usd, 4)}</td>
          </tr>`).join("")
      : '<tr><td colspan="7" class="muted center">目前尚無符合門檻（上線滿 180 天、近 7 日平均 8h 費率 > 0.015% 且最新費率 ≥ 0）之老幣套利機會，維持安全現金水位。</td></tr>';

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
          const rowCls = r.status === "above_ma50_hold" ? "v2-row-long" : r.status === "excluded" ? "v2-row-excluded" : "";
          const stBadge =
            r.status === "above_ma50_hold" ? '<span class="pill pill-ok">站上持有</span>' :
            r.status === "below_ma50_cash" ? '<span class="pill pill-neutral">跌破空手</span>' :
            `<span class="pill pill-warn">${escHtml(r.status_zh || "風控排除")}</span>`;
          const heldTag = r.is_held ? '<span class="v2-held-tag v2-held-long">持有中</span>' : "";
          return `
            <tr class="${rowCls}">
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

    const tradeRows = (e2.recent_trades || []).slice(0, 20).map((t) => `
      <tr>
        <td>${escHtml(fmtTaipei(t.ts_utc))}</td>
        <td><strong>${escHtml(t.symbol)}</strong></td>
        <td>${escHtml(actionZh(t.action))}</td>
        <td>${fmtPrice(t.exec_px || t.spot_px)}</td>
        <td>${fmtUsd(t.turnover_usd)}</td>
        <td class="muted">${fmtUsd((Number(t.fee_usd) || 0) + (Number(t.slip_usd) || 0), 4)}</td>
      </tr>`).join("") || '<tr><td colspan="6" class="muted center">尚無交易紀錄。</td></tr>';

    const vtDesc = e2.ref_vol_28d_pct != null
      ? `${e2.vt_scale.toFixed(2)}x（28 日波動 ${e2.ref_vol_28d_pct.toFixed(1)}%，上限 1.0x）`
      : `${e2.vt_scale.toFixed(2)}x（28 日暖身期第 ${e2.vol_warmup_days} 天，上限 1.0x）`;

    const spotPct = Math.max(0, Math.min(100, Number(e2.spot_pct_equity || 0)));
    const carryPct = Math.max(0, Math.min(100 - spotPct, Number(e2.carry_pct_equity || 0)));
    const cashPct = Math.max(0, 100 - spotPct - carryPct);

    root.innerHTML = `
      <div class="v2-logic-card">
        <div class="v2-logic-title">策略邏輯</div>
        <p class="v2-logic-text">
          <strong>每日 12:00（台北時間）</strong>檢查前 10 大主流現貨：<strong>站上 50 日均線才持有</strong>（零槓桿、單幣上限 20%、總曝險上限 1.0x），跌破即換回現金；
          空手閒錢扣除 <strong>10% 流動性緩衝</strong>後，自動投入上線滿 180 天老幣之正資費期現套利（買現貨＋空永續、最多 5 槽、總動用率嚴禁超過 100%，費率轉負或異常即時熔斷）。
        </p>
      </div>

      <div class="v2-alloc-bar-wrap">
        <div class="v2-alloc-bar">
          <div class="v2-alloc-seg v2-alloc-spot" style="width:${spotPct.toFixed(1)}%" title="現貨 ${spotPct.toFixed(1)}%"></div>
          <div class="v2-alloc-seg v2-alloc-carry" style="width:${carryPct.toFixed(1)}%" title="套利 ${carryPct.toFixed(1)}%"></div>
          <div class="v2-alloc-seg v2-alloc-cash" style="width:${cashPct.toFixed(1)}%" title="現金 ${cashPct.toFixed(1)}%"></div>
        </div>
        <div class="v2-alloc-legend">
          <span><i class="v2-dot" style="background:#34d399;"></i> 現貨主部位：<strong>${spotPct.toFixed(1)}%</strong>（${fmtUsd(e2.spot_notional_usd)}）</span>
          <span><i class="v2-dot" style="background:#38bdf8;"></i> 閒錢期現套利：<strong>${carryPct.toFixed(1)}%</strong>（${fmtUsd(e2.carry_notional_usd)}）</span>
          <span><i class="v2-dot" style="background:#64748b;"></i> 自由現金緩衝：<strong>${cashPct.toFixed(1)}%</strong>（${fmtUsd(e2.free_cash_usd)}）</span>
        </div>
      </div>

      <div class="v2-kv-grid">
        <div class="v2-kv"><span>現貨主部位曝險</span><strong>${fmtUsd(e2.spot_notional_usd)}（${e2.spot_pct_equity.toFixed(1)}%，${e2.n_spot} 檔）</strong></div>
        <div class="v2-kv"><span>閒錢期現套利名目</span><strong>${fmtUsd(e2.carry_notional_usd)}（${e2.carry_pct_equity.toFixed(1)}%，${e2.n_carry} / 5 槽）</strong></div>
        <div class="v2-kv"><span>現金比例 / 總動用率</span><strong>現金 ${e2.free_cash_pct.toFixed(1)}%｜總動用 ${e2.total_utilization_pct.toFixed(1)}%</strong></div>
        <div class="v2-kv"><span>現貨波動縮放</span><strong>${escHtml(vtDesc)}</strong></div>
        <div class="v2-kv"><span>累計套利資費 / 基差損益</span><strong class="${pnlClass(e2.cum_carry_funding_pnl_usd)}">${fmtSignedUsd(e2.cum_carry_funding_pnl_usd, 4)}</strong> / <strong class="${pnlClass(e2.cum_carry_basis_pnl_usd)}">${fmtSignedUsd(e2.cum_carry_basis_pnl_usd, 4)}</strong></div>
        <div class="v2-kv"><span>上次每日 50MA 檢查</span><strong>${escHtml(e2.last_spot_rebal_taipei)}</strong></div>
      </div>

      <h3 class="v2-subhead">現貨 50 日均線主部位（${e2.n_spot} 檔）</h3>
      <div class="table-wrap">
        <table class="data-table mobile-cards">
          <thead><tr><th>現貨標的</th><th>進場價</th><th>最新現貨價</th><th>50 日均線</th><th>金額（佔淨值）</th><th>未實現損益</th></tr></thead>
          <tbody>${spotRows}</tbody>
        </table>
      </div>

      <h3 class="v2-subhead">空手閒錢老幣期現套利雙腿持倉（${e2.n_carry} / 5 槽）</h3>
      <div class="table-wrap">
        <table class="data-table mobile-cards">
          <thead><tr><th>標的（現貨對）</th><th>現貨價 / 永續價</th><th>即時基差</th><th>近 7 日平均 8h 費率</th><th>套利金額（佔淨值）</th><th>累計資費</th><th>基差損益</th></tr></thead>
          <tbody>${carryRows}</tbody>
        </table>
      </div>

      <h3 class="v2-subhead" style="margin-top:20px;">前 10 大主流現貨 vs 50 日均線狀態表</h3>
      <div class="table-wrap">
        <table class="data-table mobile-cards" id="v2-ma50-board-table">
          <thead>
            <tr>
              <th>排名</th>
              <th>幣種</th>
              <th>現價</th>
              <th>24h 漲跌</th>
              <th>50 日均線價格</th>
              <th>距離 50MA %</th>
              <th>狀態</th>
            </tr>
          </thead>
          <tbody>${ma50Rows}</tbody>
        </table>
      </div>

      <details class="v2-holdings-fold" style="margin-top:16px;">
        <summary>檢視引擎二最近交易、再平衡與熔斷紀錄</summary>
        <div class="table-wrap" style="margin-top:10px;">
          <table class="data-table">
            <thead><tr><th>台北時間</th><th>標的</th><th>動作</th><th>成交價</th><th>成交額</th><th>手續費＋滑價</th></tr></thead>
            <tbody>${tradeRows}</tbody>
          </table>
        </div>
      </details>
    `;
  }

  function renderPnlHero(dash) {
    const s = dash?.summary;
    const h = dash?.v1_handoff;
    if (!s) return;

    const e1Unreal = (dash.engine1?.positions || []).reduce((acc, p) => acc + (Number(p.unrealized_pnl_usd) || 0), 0);
    const e2SpotUnreal = (dash.engine2?.spot_positions || []).reduce((acc, p) => acc + (Number(p.unrealized_pnl_usd) || 0), 0);
    const e2CarryUnreal = (dash.engine2?.carry_positions || []).reduce((acc, p) => acc + (Number(p.basis_pnl_usd) || 0), 0);
    const fallbackUnreal = Math.round((e1Unreal + e2SpotUnreal + e2CarryUnreal) * 100) / 100;

    const v2Net = Number(s.v2_net_pnl_usd ?? 0);
    const v2Ret = Number(s.v2_return_pct ?? 0);
    const v2Unreal = s.v2_unrealized_pnl_usd != null ? Number(s.v2_unrealized_pnl_usd) : fallbackUnreal;
    const v2Real = s.v2_realized_pnl_usd != null ? Number(s.v2_realized_pnl_usd) : Math.round((v2Net - v2Unreal) * 100) / 100;

    const v1Init = Number(s.v1_initial_capital_usd ?? h?.v1_initial_capital_usd ?? 100000);
    const d1Net = s.since_day1_net_pnl_usd != null ? Number(s.since_day1_net_pnl_usd) : Math.round((Number(s.total_equity_usd || 0) - v1Init) * 100) / 100;
    const d1Ret = Number(s.since_day1_return_pct ?? 0);
    const d1Unreal = s.since_day1_unrealized_pnl_usd != null ? Number(s.since_day1_unrealized_pnl_usd) : v2Unreal;
    const d1Real = s.since_day1_realized_pnl_usd != null ? Number(s.since_day1_realized_pnl_usd) : Math.round((d1Net - d1Unreal) * 100) / 100;

    const v2BaseEl = document.getElementById("v2-pnl-v2-base");
    if (v2BaseEl) v2BaseEl.textContent = `12/19 起算（基準 ${fmtUsd(s.v2_start_equity_usd)}）`;
    const d1BaseEl = document.getElementById("v2-pnl-day1-base");
    if (d1BaseEl) d1BaseEl.textContent = `11/16 Day 1 起算（原始 ${fmtUsd(v1Init)}）`;

    const setSigned = (id, text, val, extraCls = "") => {
      const el = document.getElementById(id);
      if (!el) return;
      el.textContent = text;
      el.className = `${extraCls} ${pnlClass(val)}`.trim();
    };

    setSigned("v2-pnl-v2-total", `${fmtSignedUsd(v2Net)} (${fmtPct(v2Ret)})`, v2Net, "v2-pnl-hero-val");
    setSigned("v2-pnl-v2-realized", fmtSignedUsd(v2Real), v2Real, "v2-pnl-split-val");
    setSigned("v2-pnl-v2-unrealized", fmtSignedUsd(v2Unreal), v2Unreal, "v2-pnl-split-val");

    setSigned("v2-pnl-day1-total", `${fmtSignedUsd(d1Net)} (${fmtPct(d1Ret)})`, d1Net, "v2-pnl-hero-val");
    setSigned("v2-pnl-day1-realized", fmtSignedUsd(d1Real), d1Real, "v2-pnl-split-val");
    setSigned("v2-pnl-day1-unrealized", fmtSignedUsd(d1Unreal), d1Unreal, "v2-pnl-split-val");
  }

  function renderV2ClosedPositions(dash) {
    const tbody = document.getElementById("v2-closed-positions-tbody");
    const badgeEl = document.getElementById("v2-closed-count-badge");
    const summaryBar = document.getElementById("v2-closed-summary-bar");
    if (!tbody) return;

    const allRows = Array.isArray(dash?.closed_positions) ? dash.closed_positions : [];
    const filtered = allRows.filter((r) => {
      if (closedEngFilter === "engine1") return r.engine === "engine1";
      if (closedEngFilter === "engine2") return String(r.engine || "").startsWith("engine2");
      return true;
    });

    if (badgeEl) {
      badgeEl.textContent = `V2 已平倉 ${allRows.length} 筆`;
      badgeEl.className = allRows.length > 0 ? "pill pill-ok" : "pill pill-neutral";
    }

    if (summaryBar) {
      if (allRows.length === 0) {
        summaryBar.innerHTML = "V2 自 <strong>2026/12/19</strong> 啟動，目前尚無已平倉倉位；首次平滑清倉、空單 -35% 停損、跌破 50MA 或套利平倉後將自動紀錄於此。";
      } else {
        const wins = filtered.filter((r) => Number(r.realized_pnl_usd) > 0).length;
        const losses = filtered.filter((r) => Number(r.realized_pnl_usd) < 0).length;
        const netPnl = filtered.reduce((acc, r) => acc + (Number(r.realized_pnl_usd) || 0), 0);
        summaryBar.innerHTML =
          `顯示 <strong>${filtered.length}</strong> 筆（獲利 ${wins} 筆 / 虧損 ${losses} 筆）｜` +
          `已平倉淨損益：<strong class="${pnlClass(netPnl)}">${fmtSignedUsd(netPnl)}</strong>`;
      }
    }

    if (!filtered.length) {
      const msg = allRows.length === 0
        ? "V2 自 12/19 啟動，首次換倉或觸發平倉後將自動列於此。"
        : "此篩選條件下尚無已平倉倉位。";
      tbody.innerHTML = `<tr><td colspan="8" class="muted center">${msg}</td></tr>`;
      return;
    }

    tbody.innerHTML = filtered.map((r) => {
      const dirCls = r.side === "LONG" ? "pill-ok" : r.side === "SHORT" ? "pill-fail" : "pill-neutral";
      const engCls = r.engine === "engine1" ? "pill-ok" : "pill-neutral";
      return `
        <tr>
          <td><strong>${escHtml(r.symbol)}</strong></td>
          <td><span class="pill ${engCls}">${escHtml(r.engine_zh || r.engine)}</span></td>
          <td><span class="pill ${dirCls}">${escHtml(r.side_zh || r.side)}</span></td>
          <td>
            <div>${escHtml(r.entry_taipei || fmtTaipei(r.entry_utc))}</div>
            <div class="muted" style="font-size:12px;">${fmtPrice(r.entry_px)}</div>
          </td>
          <td>
            <div>${escHtml(r.exit_taipei || fmtTaipei(r.exit_utc))}</div>
            <div class="muted" style="font-size:12px;">${fmtPrice(r.exit_px)}</div>
          </td>
          <td>${fmtHoldDays(r.holding_days)}</td>
          <td>${escHtml(r.close_reason_zh || actionZh(r.close_reason))}</td>
          <td class="${pnlClass(r.realized_pnl_usd)}"><strong>${fmtSignedUsd(r.realized_pnl_usd)}</strong> (${fmtPct(r.realized_ret_pct)})</td>
        </tr>`;
    }).join("");
  }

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
    if (foldSummary) {
      foldSummary.textContent = `查看 V1 封存歷史已平倉紀錄（${settledCnt} 筆結算明細）`;
    }

    if (!report && !allTrades.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="muted center">暫時無法讀取 archive/v1/ 封存檔案，請稍後重新整理。</td></tr>';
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
        const retPct = notl > 1e-9 ? (pnl / notl * 100.0) : null;
        return {
          strategy: st.strategy || orig.strategy || "--",
          symbol: st.symbol || orig.symbol || "--",
          direction: String(st.direction || orig.direction || "").toLowerCase(),
          entryUtc,
          entryPx,
          exitUtc,
          exitPx,
          holdDays: calcHoldingDays(entryUtc, exitUtc),
          reason: st.exit_reason || orig.exit_reason || "strategy_retired",
          pnl,
          retPct,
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
          const retPct = notl > 1e-9 ? (pnl / notl * 100.0) : null;
          return {
            strategy: tr.strategy || "--",
            symbol: tr.symbol || "--",
            direction: String(tr.direction || "").toLowerCase(),
            entryUtc,
            entryPx,
            exitUtc,
            exitPx,
            holdDays: calcHoldingDays(entryUtc, exitUtc),
            reason: tr.exit_reason || "closed",
            pnl,
            retPct,
          };
        })
        .sort((a, b) => String(b.exitUtc || "").localeCompare(String(a.exitUtc || "")));
    }

    if (summaryBar) {
      const sumPnl = rows.reduce((acc, r) => acc + (Number(r.pnl) || 0), 0);
      const wins = rows.filter((r) => Number(r.pnl) > 0).length;
      const losses = rows.filter((r) => Number(r.pnl) < 0).length;
      const v1Tot = report ? `｜V1 全期結算淨值 ${fmtUsd(report.final_settled_equity_usd)}（${fmtSignedUsd(report.v1_total_realized_pnl_usd)} / ${fmtPct(report.v1_total_return_pct)}）` : "";
      summaryBar.innerHTML =
        `顯示 <strong>${rows.length}</strong> 筆（獲利 ${wins} / 虧損 ${losses}，本表合計 <strong class="${pnlClass(sumPnl)}">${fmtSignedUsd(sumPnl)}</strong>）${v1Tot}`;
    }

    if (!rows.length) {
      tbody.innerHTML = '<tr><td colspan="8" class="muted center">archive/v1/ 中尚無可顯示的已平倉紀錄。</td></tr>';
      return;
    }

    tbody.innerHTML = rows.map((r) => {
      const isLong = r.direction === "long";
      const dirPill = isLong ? '<span class="pill pill-ok">做多</span>' : '<span class="pill pill-fail">做空</span>';
      return `
        <tr>
          <td><span class="pill pill-neutral">${escHtml(r.strategy)}</span></td>
          <td><strong>${escHtml(r.symbol)}</strong></td>
          <td>${dirPill}</td>
          <td>
            <div>${escHtml(fmtTaipei(r.entryUtc))}</div>
            <div class="muted" style="font-size:12px;">${fmtPrice(r.entryPx)}</div>
          </td>
          <td>
            <div>${escHtml(fmtTaipei(r.exitUtc))}</div>
            <div class="muted" style="font-size:12px;">${fmtPrice(r.exitPx)}</div>
          </td>
          <td>${r.holdDays != null ? fmtHoldDays(r.holdDays) : "--"}</td>
          <td>${escHtml(actionZh(r.reason))}</td>
          <td class="${pnlClass(r.pnl)}"><strong>${fmtSignedUsd(r.pnl)}</strong>${r.retPct != null ? ` (${fmtPct(r.retPct)})` : ""}</td>
        </tr>`;
    }).join("");
  }

  async function loadV1ArchiveIfNeeded() {
    if (v1ArchiveLoaded) {
      renderV1ArchivedClosedPositions();
      return;
    }
    const tbody = document.getElementById("v1-closed-positions-tbody");
    if (tbody) {
      tbody.innerHTML = '<tr><td colspan="8" class="muted center">正在讀取 archive/v1/ 封存歷史已平倉紀錄...</td></tr>';
    }
    const [report, trades] = await Promise.all([
      fetchJsonWithFallback("archive/v1/v1_settlement_report.json"),
      fetchJsonWithFallback("archive/v1/trades.json"),
    ]);
    cachedV1Report = report;
    cachedV1Trades = trades;
    v1ArchiveLoaded = Boolean(report || trades);
    renderV1ArchivedClosedPositions();
  }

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
      "v2-updated-badge": `最後更新（台北時間）：${dash.updated_at_taipei}`,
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
        `V1 舊策略（S2、S3、L1～L4）已於 <strong>${escHtml(h.v1_settled_taipei)}</strong> 依真實市價一次平倉結清全部 ${h.v1_settled_positions_count} 筆部位，` +
        `32 天歷史資料完整封存於 <code>${escHtml(h.archive_path)}</code>，並以真實結算淨值 <strong>${fmtUsd(h.v1_final_equity_usd)}</strong> 延續啟動 V2 雙引擎（各 50%：${fmtUsd(e1.initial_equity_usd)}）。`;
      const foldSummary = document.getElementById("v1-closed-history-summary");
      if (foldSummary && h.v1_settled_positions_count) {
        foldSummary.textContent = `查看 V1 封存歷史已平倉紀錄（${h.v1_settled_positions_count} 筆結算明細）`;
      }
    }

    const wallBox = document.getElementById("v2-equity-chart-box");
    if (wallBox && wallBox.clientWidth > 0) {
      renderV2EquityChart(dash);
    }
    renderEngine1Panel(e1, dash.engine1_momentum_board);
    renderEngine2Panel(e2, dash.engine2_ma50_board);
    renderV2ClosedPositions(dash);
  }

  function renderPkChart(pk) {
    const box = document.getElementById("v2-pk-chart-box");
    if (!box || !pk || !Array.isArray(pk.daily_series) || box.clientWidth <= 0) return;
    if (!pk.daily_series.length || typeof window.LightweightCharts === "undefined") {
      box.innerHTML = '<div class="empty-state">尚無定期定額 PK 走勢資料。</div>';
      return;
    }

    if (v2PkChart) {
      try { v2PkChart.remove(); } catch (_) {}
      v2PkChart = null;
    }
    box.innerHTML = "";

    const chart = window.LightweightCharts.createChart(box, {
      width: Math.max(300, box.clientWidth || 760),
      height: 340,
      layout: {
        background: { color: "#0f172a" },
        textColor: "#cbd5e1",
        fontFamily: "system-ui, -apple-system, sans-serif",
      },
      grid: {
        vertLines: { color: "rgba(148,163,184,0.12)" },
        horzLines: { color: "rgba(148,163,184,0.12)" },
      },
      rightPriceScale: { borderColor: "rgba(148,163,184,0.25)" },
      timeScale: { borderColor: "rgba(148,163,184,0.25)" },
      localization: {
        priceFormatter: (p) => (pkChartMode === "value" ? fmtTwd(p, 0) : `${Number(p).toFixed(2)}%`),
      },
    });
    v2PkChart = chart;

    const rows = pk.daily_series;
    if (pkChartMode === "value") {
      const invLine = chart.addLineSeries({
        color: "#94a3b8",
        lineWidth: 1,
        lineStyle: 2,
        title: "累計投入本金 (TWD)",
      });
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
        if (c.id === "p3_0050") {
          detailText = `${lastC.date} 買進 ${Number(lastC.shares_added).toFixed(2)} 股 @ ${lastC.price_0050}（費 ${fmtTwd(lastC.fee_twd, 1)}）`;
        } else if (c.id === "p4_7030") {
          detailText = `${lastC.date} 買 0050 ${Number(lastC.shares_0050_added).toFixed(2)} 股 + 00631L ${Number(lastC.shares_00631L_added).toFixed(2)} 股`;
        } else if (c.id === "ref_dual_5050") {
          detailText = `${lastC.date} 各投 NT$5,000（匯率 ${lastC.fx_usdtwd}）`;
        } else {
          detailText = `${lastC.date} 投入 ${fmtUsd(lastC.usd_amount)}（匯率 ${lastC.fx_usdtwd}）`;
        }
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
      if (wallBox && wallBox.clientWidth > 0) {
        renderV2EquityChart(cachedDash);
      }
    }
    if (cachedPk) {
      const pkBox = document.getElementById("v2-pk-chart-box");
      if (pkBox && pkBox.clientWidth > 0) {
        renderPkChart(cachedPk);
      }
    }
  }

  async function refreshV2() {
    const [dash, pk] = await Promise.all([
      fetchJsonWithFallback("v2_dashboard.json"),
      fetchJsonWithFallback("v2_pk_twd.json"),
    ]);
    if (dash) {
      cachedDash = dash;
      updateTopbarWithV2(dash);
      renderUpperDashboard(dash);
    }
    if (pk) {
      cachedPk = pk;
      renderPkBoard(pk);
    }
  }

  function bindEvents() {
    document.getElementById("v2-eq-mode-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (!btn || !btn.dataset.eqMode) return;
      equityChartMode = btn.dataset.eqMode;
      document.querySelectorAll("#v2-eq-mode-tabs .tab").forEach((b) =>
        b.classList.toggle("active", b.dataset.eqMode === equityChartMode)
      );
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
      document.querySelectorAll("#v2-closed-filter-tabs .tab").forEach((b) =>
        b.classList.toggle("active", b.dataset.closedEng === closedEngFilter)
      );
      if (cachedDash) renderV2ClosedPositions(cachedDash);
    });

    document.getElementById("v1-closed-history-fold")?.addEventListener("toggle", (e) => {
      if (e.currentTarget.open) {
        loadV1ArchiveIfNeeded();
      }
    });

    document.getElementById("v1-closed-mode-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (!btn || !btn.dataset.v1Mode) return;
      v1ClosedMode = btn.dataset.v1Mode;
      document.querySelectorAll("#v1-closed-mode-tabs .tab").forEach((b) =>
        b.classList.toggle("active", b.dataset.v1Mode === v1ClosedMode)
      );
      renderV1ArchivedClosedPositions();
    });

    document.getElementById("refresh-btn")?.addEventListener("click", () => {
      refreshV2();
      if (document.getElementById("v1-closed-history-fold")?.open) {
        v1ArchiveLoaded = false;
        loadV1ArchiveIfNeeded();
      }
    });

    window.addEventListener("hashchange", () => {
      // Wait one animation frame for route-view .hidden toggle in app.js to complete
      setTimeout(() => {
        rerenderVisibleCharts();
      }, 30);
    });

    window.addEventListener("resize", () => {
      if (v2EquityChart) {
        const box = document.getElementById("v2-equity-chart-box");
        if (box && box.clientWidth > 0) v2EquityChart.applyOptions({ width: box.clientWidth, height: 320 });
      }
      if (v2PkChart) {
        const box = document.getElementById("v2-pk-chart-box");
        if (box && box.clientWidth > 0) v2PkChart.applyOptions({ width: box.clientWidth, height: 340 });
      }
    });
  }

  window.__SIGNAL_DESK_V2__ = {
    refreshV2,
    renderTodaySummary,
    renderPnlHero,
    renderV2ClosedPositions,
    loadV1ArchiveIfNeeded,
    renderUpperDashboard,
    renderPkBoard,
    filterEquityGlitches,
  };

  bindEvents();
  refreshV2();
  setInterval(refreshV2, REFRESH_MS);
})();
