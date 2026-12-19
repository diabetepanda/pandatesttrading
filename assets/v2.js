(function () {
  "use strict";

  const CFG = window.SIGNAL_DESK_CONFIG || {};
  const DATA_BASE = CFG.DATA_BASE || "https://raw.githubusercontent.com/diabetepanda/pandatesttrading/data";
  const REQUEST_TIMEOUT_MS = CFG.REQUEST_TIMEOUT_MS || 8000;
  const REFRESH_MS = CFG.DATA_REFRESH_MS || 60000;

  let cachedDash = null;
  let cachedPk = null;
  let v2EquityChart = null;
  let accEquityChart = null;
  let v2PkChart = null;
  let equityChartMode = "total"; // "total" | "engines"
  let pkChartMode = "value";     // "value" | "return"
  let activeEngineTab = "engine1"; // "engine1" | "engine2"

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
    const n = Number(val);
    if (!Number.isFinite(n) || Math.abs(n) < 1e-9) return "muted";
    return n > 0 ? "chg-up" : "chg-down";
  }

  function actionZh(action) {
    const map = {
      OPEN_LONG: "建立多單",
      OPEN_SHORT: "建立空單",
      CLOSE: "換倉平倉",
      REBALANCE: "每週調倉",
      STOP_LOSS_S35: "空單 -35% 硬停損",
      SPOT_MA50_ENTRY: "站上 50 日均線買進",
      SPOT_MA50_EXIT: "跌破 50 日均線賣出",
      SPOT_WEIGHT_ADJ: "現貨權重微調",
      CARRY_ENTRY: "開啟期現套利",
      CARRY_REBAL_DRIFT: "套利雙腿再平衡",
      CARRY_IDLE_SCALE_DOWN: "騰出現金給現貨（縮減套利）",
      CARRY_REBAL_DRIFT_SCALE_DOWN: "再平衡並縮減套利",
      CARRY_CLOSE_CB_1H_SETTLE: "熔斷平倉（1 小時結算）",
      CARRY_CLOSE_CB_EXTREME_RATE: "熔斷平倉（極端費率）",
      CARRY_CLOSE_CB_NEG_FUND: "熔斷平倉（費率轉負）",
      CARRY_CLOSE_DEMON_EXIT: "極端幣風控出場",
      CARRY_CLOSE_NEG_FUNDING: "費率轉負平倉",
      CARRY_CLOSE_LOW_AVG_FUNDING: "費率轉弱平倉",
      CARRY_CLOSE_IDLE_CASH_CLOSE: "騰出現金給現貨（全平套利）",
    };
    return map[action] || String(action || "--");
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
      if (lbl) lbl.textContent = "引擎一｜加密每週強弱配對合約";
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
          lineStyle: 2, // dashed
          axisLabelVisible: true,
          title: mText,
        });
      }
    } else {
      const v2Only = cleanPts.filter((p) => p.phase === "v2" && p.engine1_equity_usd != null);
      const s1 = chart.addLineSeries({ color: "#38bdf8", lineWidth: 2, title: "引擎一｜加密每週強弱配對合約" });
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

  function renderAccountV2Page(dash, pk) {
    if (dash) {
      const s = dash.summary;
      const e1 = dash.engine1;
      const e2 = dash.engine2;
      const h = dash.v1_handoff;

      const introEl = document.getElementById("acc-v2-intro");
      if (introEl && h) {
        introEl.textContent =
          `原始本金 $100,000 USD（前 32 天 V1 舊策略實測結算 ${fmtUsd(h.v1_final_equity_usd)}）；` +
          `2026/12/19 起升級為兩套加密主動策略（各配 50%），並同步與每月 NT$10,000 定期定額 0050 進行長期實戰對照。`;
      }

      const setTxt = (id, txt) => {
        const el = document.getElementById(id);
        if (el) el.textContent = txt;
      };
      setTxt("acc-v2-total-eq", fmtUsd(s.total_equity_usd));
      const totRetEl = document.getElementById("acc-v2-total-ret");
      if (totRetEl) {
        totRetEl.textContent = `自 Day 1 累計 ${fmtPct(s.since_day1_return_pct)}（V2 起 ${fmtSignedUsd(s.v2_net_pnl_usd)}）`;
        totRetEl.className = `v2-card-sub ${pnlClass(s.since_day1_return_pct)}`;
      }
      setTxt("acc-v2-e1-eq", fmtUsd(e1.equity_usd));
      setTxt("acc-v2-e1-sub", `持倉 ${e1.n_long + e1.n_short} 檔（做多 ${e1.n_long}／放空 ${e1.n_short}）｜${fmtPct(e1.return_pct)}`);

      setTxt("acc-v2-e2-eq", fmtUsd(e2.equity_usd));
      setTxt("acc-v2-e2-sub", `自由現金 ${e2.free_cash_pct.toFixed(1)}%｜現貨 ${e2.n_spot} 檔、套利 ${e2.n_carry} 檔`);

      setTxt("acc-v2-mdd", `${Number(s.v2_max_drawdown_pct || 0).toFixed(2)}%`);

      // Only draw chart if #view-account is visible (has non-zero width); otherwise hashchange triggers redraw
      const accBox = document.getElementById("acc-v2-equity-chart");
      if (accBox && accBox.clientWidth > 0) {
        accEquityChart = renderSingleLineEquityChart("acc-v2-equity-chart", dash, accEquityChart, "total", "V1 → V2 策略改版");
      }
      const accNote = document.getElementById("acc-v2-equity-note");
      if (accNote && h) {
        accNote.innerHTML =
          `自 2026/11/16 原始本金 $100,000 USD 起連續記錄；虛線處為 <strong style="color:#f59e0b;">V1 → V2 策略改版（2026/12/19，結算交接 ${fmtUsd(h.v1_final_equity_usd)}）</strong>。`;
      }

      // 區塊三｜精簡可折疊持倉表（幣種、方向、投入金額、進場價、現價、未實現損益、停損價）
      const e1Title = document.getElementById("acc-v2-e1-fold-title");
      if (e1Title) {
        e1Title.textContent = `引擎一：每週強弱配對（做多 ${e1.n_long} 檔／放空 ${e1.n_short} 檔，空單 -35% 停損）`;
      }
      const e1Tbody = document.getElementById("acc-v2-e1-tbody");
      if (e1Tbody) {
        e1Tbody.innerHTML = (e1.positions || []).length
          ? e1.positions.map((p) => {
              const dirBadge = p.side === "LONG"
                ? '<span class="pill pill-ok">做多</span>'
                : '<span class="pill pill-fail">做空</span>';
              const slTxt = p.stop_px != null ? fmtPrice(p.stop_px) : '<span class="muted">—</span>';
              return `
                <tr>
                  <td><strong>${escHtml(p.symbol)}</strong></td>
                  <td>${dirBadge}</td>
                  <td>${fmtUsd(p.notional_usd)}</td>
                  <td>${fmtPrice(p.entry_px)}</td>
                  <td>${fmtPrice(p.mark_px)}</td>
                  <td class="${pnlClass(p.unrealized_pnl_usd)}">${fmtSignedUsd(p.unrealized_pnl_usd)} (${fmtPct(p.unrealized_ret_pct)})</td>
                  <td>${slTxt}</td>
                </tr>`;
            }).join("")
          : '<tr><td colspan="7" class="muted center">目前尚無持倉。</td></tr>';
      }

      const e2Title = document.getElementById("acc-v2-e2-fold-title");
      if (e2Title) {
        e2Title.textContent = `引擎二：現貨 50 日均線＋閒錢套利（現金 ${e2.free_cash_pct.toFixed(1)}%｜現貨 ${e2.n_spot} 檔、套利 ${e2.n_carry} 檔）`;
      }
      const e2Line = document.getElementById("acc-v2-e2-status-line");
      if (e2Line) {
        const carryStatus = e2.n_carry > 0
          ? `目前開啟 ${e2.n_carry} 檔老幣期現套利（名目 ${fmtUsd(e2.carry_notional_usd)}）`
          : "目前主流老幣資金費率尚未達進場門檻（>0.015%/8h），閒置資金維持安全現金水位";
        e2Line.textContent = `自由現金：${fmtUsd(e2.free_cash_usd)}（佔 ${e2.free_cash_pct.toFixed(1)}%）｜總資金動用率：${e2.total_utilization_pct.toFixed(1)}%｜${carryStatus}。`;
      }
      const e2Tbody = document.getElementById("acc-v2-e2-tbody");
      if (e2Tbody) {
        const rows = [];
        for (const p of (e2.spot_positions || [])) {
          rows.push(`
            <tr>
              <td><strong>${escHtml(p.spot_symbol || p.symbol)}</strong></td>
              <td><span class="pill pill-ok">現貨買進</span></td>
              <td>${fmtUsd(p.notional_usd)}</td>
              <td>${fmtPrice(p.entry_px)}</td>
              <td>${fmtPrice(p.mark_px)}</td>
              <td class="${pnlClass(p.unrealized_pnl_usd)}">${fmtSignedUsd(p.unrealized_pnl_usd)} (${fmtPct(p.unrealized_ret_pct)})</td>
              <td class="muted">跌破 50 日線出場</td>
            </tr>`);
        }
        for (const p of (e2.carry_positions || [])) {
          const pnl = Number(p.acc_funding_usd || 0) + Number(p.basis_pnl_usd || 0);
          rows.push(`
            <tr>
              <td><strong>${escHtml(p.symbol)}</strong></td>
              <td><span class="pill pill-neutral">期現套利</span></td>
              <td>${fmtUsd(p.notional_usd)}</td>
              <td>${fmtPrice(p.entry_spot_px)}</td>
              <td>${fmtPrice(p.last_spot_px)}</td>
              <td class="${pnlClass(pnl)}">${fmtSignedUsd(pnl, 2)}</td>
              <td class="muted">費率轉弱即刻熔斷</td>
            </tr>`);
        }
        e2Tbody.innerHTML = rows.length
          ? rows.join("")
          : '<tr><td colspan="7" class="muted center">目前主流幣位於 50 日均線下方且套利費率未達門檻，全數保持安全現金部位。</td></tr>';
      }

      // 區塊四｜歷史封存摘要
      const v1Box = document.getElementById("acc-v1-settlement-box");
      if (v1Box && h) {
        v1Box.innerHTML =
          `<strong>V1 舊版 6 策略（S2、S3、L1～L4）已於 ${escHtml(h.v1_settled_taipei)} 全數平倉停用：</strong>` +
          `原始本金 ${fmtUsd(h.v1_initial_capital_usd)} → 結清 ${h.v1_settled_positions_count} 筆部位後真實總淨值 ` +
          `<strong>${fmtUsd(h.v1_final_equity_usd)}</strong>（${fmtPct(h.v1_return_pct)}），完整 32 天交易與淨值紀錄封存於 <code>archive/v1/</code>。`;
      }
    }

    if (pk) {
      const q = pk.latest_quotes || {};
      const fx = q["TWD=X"]?.close;
      const p50 = q["0050.TW"]?.close;
      const p631 = q["00631L.TW"]?.close;
      const metaEl = document.getElementById("acc-v2-pk-meta");
      if (metaEl) {
        metaEl.textContent =
          `起跑日：${pk.started_date_taipei || "2026-12-19"}｜已定投 ${pk.months_count || 1} 期（每期 NT$10,000）｜` +
          `參考匯率 ${fx ? Number(fx).toFixed(2) : "--"}｜0050：${p50 ? Number(p50).toFixed(2) : "--"}｜00631L：${p631 ? Number(p631).toFixed(2) : "--"}`;
      }
      const tbody = document.getElementById("acc-v2-pk-tbody");
      if (tbody) {
        tbody.innerHTML = (pk.contestants || []).map((c) => {
          const rowCls = c.is_reference ? "v2-pk-ref-row" : "";
          const xirrTxt = c.xirr_pct != null ? fmtPct(c.xirr_pct) : '<span class="muted">起跑未滿 7 日</span>';
          const pnlColor = pnlClass(c.net_pnl_twd);
          return `
            <tr class="${rowCls}">
              <td>
                <span class="v2-dot" style="background:${escHtml(c.color)};margin-right:6px;"></span>
                <strong>${escHtml(c.rank_label)}｜${escHtml(c.name_zh)}</strong>
              </td>
              <td>${fmtTwd(c.cumulative_invested_twd, 0)}</td>
              <td><strong>${fmtTwd(c.market_value_twd, 0)}</strong></td>
              <td class="${pnlColor}"><strong>${fmtSignedTwd(c.net_pnl_twd, 0)}</strong> (${fmtPct(c.return_on_cost_pct)})</td>
              <td class="${c.xirr_pct != null ? pnlClass(c.xirr_pct) : "muted"}">${xirrTxt}</td>
              <td>${Number(c.max_drawdown_pct || 0).toFixed(2)}%</td>
            </tr>`;
        }).join("");
      }
    }
  }

  function renderEngine1Panel(e1) {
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
              <td><strong>${escHtml(p.symbol)}</strong> ${badge}</td>
              <td>${fmtPrice(p.entry_px)}</td>
              <td>${fmtPrice(p.mark_px)}</td>
              <td>${slCell}</td>
              <td>${fmtUsd(p.notional_usd)} <span class="muted">(${p.weight_of_equity_pct.toFixed(1)}%)</span></td>
              <td class="${pnlClass(p.unrealized_pnl_usd)}">${fmtSignedUsd(p.unrealized_pnl_usd)} (${fmtPct(p.unrealized_ret_pct)})</td>
              <td class="${pnlClass(p.acc_funding_usd)}">${fmtSignedUsd(p.acc_funding_usd, 4)}</td>
            </tr>`;
        }).join("")
      : '<tr><td colspan="7" class="muted center">目前尚無持倉。</td></tr>';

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
      </tr>`).join("") || '<tr><td colspan="4" class="muted center">等待下一次每 8 小時幣安資金費率結算。</td></tr>';

    root.innerHTML = `
      <div class="v2-meta-strip">
        <span><strong>規則：</strong>幣安永續前 40 大、14/28/60 日波動調整動能、多 8 強空 8 弱、28 日波動倒數加權（單幣上限總名目 15%）、每週一 12:00（台北時間）換倉、僅空單設 -35% 硬停損。</span>
      </div>
      <div class="v2-kv-grid">
        <div class="v2-kv"><span>目前動態倍數</span><strong>${escHtml(volDesc)}</strong></div>
        <div class="v2-kv"><span>多單 / 空單名目</span><strong>${fmtUsd(e1.long_notional_usd)} / ${fmtUsd(e1.short_notional_usd)}（${e1.n_long} 多 / ${e1.n_short} 空）</strong></div>
        <div class="v2-kv"><span>累計資費損益</span><strong class="${pnlClass(e1.cum_funding_pnl_usd)}">${fmtSignedUsd(e1.cum_funding_pnl_usd, 4)}</strong></div>
        <div class="v2-kv"><span>累計手續費 / 滑價</span><strong>${fmtUsd(e1.cum_fee_usd, 2)} / ${fmtUsd(e1.cum_slip_usd, 2)}</strong></div>
        <div class="v2-kv"><span>上次換倉（台北時間）</span><strong>${escHtml(e1.last_rebal_taipei)}</strong></div>
        <div class="v2-kv"><span>最大回撤（MDD）</span><strong>${e1.max_drawdown_pct.toFixed(2)}%</strong></div>
      </div>

      <h3 class="v2-subhead">當下持倉明細（共 ${e1.n_long + e1.n_short} 檔）</h3>
      <div class="table-wrap">
        <table class="data-table mobile-cards">
          <thead>
            <tr>
              <th>標的 / 方向</th>
              <th>進場價</th>
              <th>最新市價</th>
              <th>空單 -35% 停損價（距離）</th>
              <th>名目倉位（佔淨值）</th>
              <th>未實現損益</th>
              <th>累計資費</th>
            </tr>
          </thead>
          <tbody>${posRows}</tbody>
        </table>
      </div>

      <div class="v2-two-col">
        <div>
          <h3 class="v2-subhead">最近交易與換倉紀錄</h3>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>台北時間</th><th>標的</th><th>動作</th><th>成交價</th><th>成交額</th><th>手續費＋滑價</th></tr></thead>
              <tbody>${tradeRows}</tbody>
            </table>
          </div>
        </div>
        <div>
          <h3 class="v2-subhead">最近資金費率明細</h3>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>台北時間</th><th>標的</th><th>結算費率</th><th>資費損益</th></tr></thead>
              <tbody>${fundRows}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  }

  function renderEngine2Panel(e2) {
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
      : '<tr><td colspan="6" class="muted center">目前前 10 大幣多數位於 50 日均線下方，現貨主部位暫為空手觀望（資金交由閒錢套利與現金緩衝運用）。</td></tr>';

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
      : '<tr><td colspan="7" class="muted center">目前沒有符合進場門檻（上線滿 180 天、近 7 日平均 8h 費率 > 0.015% 且最新費率 ≥ 0）的老幣套利部位，維持安全現金水位。</td></tr>';

    const checkRows = (e2.spot_checks || []).map((c) => {
      const stBadge = c.status === "hold"
        ? '<span class="pill pill-ok">站上 50 日線（持有）</span>'
        : c.status === "cash"
        ? '<span class="pill pill-neutral">低於 50 日線（空手）</span>'
        : '<span class="pill pill-warn">風控排除</span>';
      return `
        <tr>
          <td><strong>${escHtml(c.spot_symbol || c.symbol)}</strong></td>
          <td>${c.close != null ? fmtPrice(c.close) : "--"}</td>
          <td>${c.ma50 != null ? fmtPrice(c.ma50) : "--"}</td>
          <td>${stBadge}</td>
        </tr>`;
    }).join("") || '<tr><td colspan="4" class="muted center">尚無檢查紀錄。</td></tr>';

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

    root.innerHTML = `
      <div class="v2-meta-strip">
        <span><strong>規則：</strong>幣安前 10 大真實現貨（上限 1x、零槓桿、零資費）每日 12:00（台北時間）檢查 50 日均線；空手閒錢扣除 10% 流動性緩衝後投入 180 天老幣期現套利（最多 5 槽、單槽上限 16%、總動用率嚴禁 > 100%）。</span>
      </div>
      <div class="v2-kv-grid">
        <div class="v2-kv"><span>現貨主部位曝險</span><strong>${fmtUsd(e2.spot_notional_usd)}（${e2.spot_pct_equity.toFixed(1)}%，${e2.n_spot} 檔）</strong></div>
        <div class="v2-kv"><span>閒錢期現套利名目</span><strong>${fmtUsd(e2.carry_notional_usd)}（${e2.carry_pct_equity.toFixed(1)}%，${e2.n_carry} / 5 槽）</strong></div>
        <div class="v2-kv"><span>流動性緩衝現金 / 總動用率</span><strong>${fmtUsd(e2.free_cash_usd)}（${e2.free_cash_pct.toFixed(1)}%）｜總動用 ${e2.total_utilization_pct.toFixed(1)}%</strong></div>
        <div class="v2-kv"><span>現貨波動縮放</span><strong>${escHtml(vtDesc)}</strong></div>
        <div class="v2-kv"><span>累計套利資費 / 基差損益</span><strong class="${pnlClass(e2.cum_carry_funding_pnl_usd)}">${fmtSignedUsd(e2.cum_carry_funding_pnl_usd, 4)}</strong> / <strong class="${pnlClass(e2.cum_carry_basis_pnl_usd)}">${fmtSignedUsd(e2.cum_carry_basis_pnl_usd, 4)}</strong></div>
        <div class="v2-kv"><span>累計手續費 / 滑價</span><strong>${fmtUsd(e2.cum_fee_usd, 2)} / ${fmtUsd(e2.cum_slip_usd, 2)}</strong></div>
      </div>

      <h3 class="v2-subhead">現貨 50 日均線主部位（${e2.n_spot} 檔）</h3>
      <div class="table-wrap">
        <table class="data-table mobile-cards">
          <thead><tr><th>現貨標的</th><th>進場價</th><th>最新現貨價</th><th>50 日均線</th><th>名目倉位（佔淨值）</th><th>未實現損益</th></tr></thead>
          <tbody>${spotRows}</tbody>
        </table>
      </div>

      <h3 class="v2-subhead">空手閒錢老幣期現套利部位（${e2.n_carry} / 5 槽）</h3>
      <div class="table-wrap">
        <table class="data-table mobile-cards">
          <thead><tr><th>標的（現貨對）</th><th>現貨價 / 永續價</th><th>即時基差</th><th>近 7 日平均 8h 費率</th><th>套利名目（佔淨值）</th><th>累計資費</th><th>基差損益</th></tr></thead>
          <tbody>${carryRows}</tbody>
        </table>
      </div>

      <div class="v2-two-col">
        <div>
          <h3 class="v2-subhead">前 10 大幣 50 日均線狀態（上次檢查：${escHtml(e2.last_spot_rebal_taipei)}）</h3>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>標的</th><th>收盤價</th><th>50 日均線</th><th>狀態</th></tr></thead>
              <tbody>${checkRows}</tbody>
            </table>
          </div>
        </div>
        <div>
          <h3 class="v2-subhead">最近交易與再平衡／熔斷紀錄</h3>
          <div class="table-wrap">
            <table class="data-table">
              <thead><tr><th>台北時間</th><th>標的</th><th>動作</th><th>成交價</th><th>成交額</th><th>手續費＋滑價</th></tr></thead>
              <tbody>${tradeRows}</tbody>
            </table>
          </div>
        </div>
      </div>
    `;
  }

  function renderUpperDashboard(dash) {
    if (!dash) return;
    const s = dash.summary;
    const e1 = dash.engine1;
    const e2 = dash.engine2;
    const h = dash.v1_handoff;

    const elMap = {
      "v2-total-eq": fmtUsd(s.total_equity_usd),
      "v2-total-ret": `${fmtSignedUsd(s.v2_net_pnl_usd)} (${fmtPct(s.v2_return_pct)})｜Day 1 起 ${fmtPct(s.since_day1_return_pct)}`,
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
    }

    const wallBox = document.getElementById("v2-equity-chart-box");
    if (wallBox && wallBox.clientWidth > 0) {
      renderV2EquityChart(dash);
    }
    renderEngine1Panel(e1);
    renderEngine2Panel(e2);
    applyEngineTabUI();
  }

  function applyEngineTabUI() {
    document.querySelectorAll("#v2-engine-tabs .tab").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.engineTab === activeEngineTab);
    });
    document.getElementById("v2-engine1-detail")?.classList.toggle("hidden", activeEngineTab !== "engine1");
    document.getElementById("v2-engine2-detail")?.classList.toggle("hidden", activeEngineTab !== "engine2");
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
      height: 320,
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
        `已投入期數：<strong>${pk.months_count || 0} 個月</strong>（累計本金 ${fmtTwd((pk.months_count || 0) * (pk.monthly_amount_twd || 10000))}）｜` +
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
          <td>${c.max_drawdown_pct.toFixed(2)}%</td>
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
      const accBox = document.getElementById("acc-v2-equity-chart");
      if (accBox && accBox.clientWidth > 0) {
        accEquityChart = renderSingleLineEquityChart("acc-v2-equity-chart", cachedDash, accEquityChart, "total", "V1 → V2 策略改版");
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
    if (dash || pk) {
      renderAccountV2Page(cachedDash, cachedPk);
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

    document.getElementById("v2-engine-tabs")?.addEventListener("click", (e) => {
      const btn = e.target.closest(".tab");
      if (!btn || !btn.dataset.engineTab) return;
      activeEngineTab = btn.dataset.engineTab;
      applyEngineTabUI();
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

    document.getElementById("refresh-btn")?.addEventListener("click", () => {
      refreshV2();
    });

    window.addEventListener("hashchange", () => {
      // Wait one animation frame for route-view .hidden toggle in app.js to complete
      setTimeout(() => {
        if (cachedDash || cachedPk) {
          renderAccountV2Page(cachedDash, cachedPk);
        }
        rerenderVisibleCharts();
      }, 30);
    });

    window.addEventListener("resize", () => {
      if (v2EquityChart) {
        const box = document.getElementById("v2-equity-chart-box");
        if (box && box.clientWidth > 0) v2EquityChart.applyOptions({ width: box.clientWidth, height: 320 });
      }
      if (accEquityChart) {
        const box = document.getElementById("acc-v2-equity-chart");
        if (box && box.clientWidth > 0) accEquityChart.applyOptions({ width: box.clientWidth, height: 320 });
      }
      if (v2PkChart) {
        const box = document.getElementById("v2-pk-chart-box");
        if (box && box.clientWidth > 0) v2PkChart.applyOptions({ width: box.clientWidth, height: 320 });
      }
    });
  }

  window.__SIGNAL_DESK_V2__ = {
    refreshV2,
    renderUpperDashboard,
    renderAccountV2Page,
    renderPkBoard,
    filterEquityGlitches,
  };

  bindEvents();
  refreshV2();
  setInterval(refreshV2, REFRESH_MS);
})();
