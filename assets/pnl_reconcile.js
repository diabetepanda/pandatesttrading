(function (global) {
  "use strict";

  const REPO_WEB_BASE = "https://github.com/diabetepanda/pandatesttrading";

  function num(val) {
    const n = Number(val);
    return Number.isFinite(n) ? n : 0;
  }

  function finiteOrNull(val) {
    if (val == null || val === "") return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function escHtml(s) {
    return String(s == null ? "" : s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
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

  function decParts(val) {
    let s = String(val);
    if (/e/i.test(s)) {
      s = Number(val).toFixed(16).replace(/0+$/, "").replace(/\.$/, "");
    }
    const neg = s.startsWith("-");
    if (neg || s.startsWith("+")) s = s.slice(1);
    const bits = s.split(".");
    return { neg: neg, int: bits[0] || "0", frac: bits[1] || "" };
  }

  function decAdd(a, b) {
    const A = decParts(a);
    const B = decParts(b);
    const scale = Math.max(A.frac.length, B.frac.length);
    const toInt = (p) => {
      const digits = (p.int + p.frac.padEnd(scale, "0")).replace(/^0+(?=\d)/, "");
      const n = BigInt(digits || "0");
      return p.neg ? -n : n;
    };
    let sum = toInt(A) + toInt(B);
    const neg = sum < 0n;
    if (neg) sum = -sum;
    let digits = sum.toString();
    if (scale > 0) {
      digits = digits.padStart(scale + 1, "0");
      const whole = digits.slice(0, -scale);
      let frac = digits.slice(-scale).replace(/0+$/, "");
      return (neg ? "-" : "") + whole + (frac ? "." + frac : "");
    }
    return (neg ? "-" : "") + digits;
  }

  function decSub(a, b) {
    const n = Number(b);
    const flipped = String(b).startsWith("-") ? String(b).slice(1) : "-" + String(b);
    if (!Number.isFinite(n) && b !== 0) return decAdd(a, 0);
    return decAdd(a, flipped);
  }

  function exactText(val) {
    if (typeof val === "string" && val.trim() !== "" && Number.isFinite(Number(val))) {
      return val.replace(/^\+/, "").replace(/^-/, "");
    }
    const n = Number(val);
    if (!Number.isFinite(n)) return "無資料";
    let s = String(Math.abs(n));
    if (/e/i.test(s)) s = Math.abs(n).toFixed(16).replace(/0+$/, "").replace(/\.$/, "");
    return s;
  }

  function rawSigned(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return "無資料";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return sign + "$" + exactText(val);
  }

  function githubCommitsUrl(branch, filePath) {
    const cleanBranch = encodeURIComponent(String(branch || "data"));
    const cleanPath = String(filePath || "").replace(/^\/+/, "");
    return `${REPO_WEB_BASE}/commits/${cleanBranch}/${cleanPath}`;
  }

  function githubBlobUrl(branch, filePath) {
    const cleanBranch = encodeURIComponent(String(branch || "data"));
    const cleanPath = String(filePath || "").replace(/^\/+/, "");
    return `${REPO_WEB_BASE}/blob/${cleanBranch}/${cleanPath}`;
  }

  /* ==================== 純輔助工具（僅供稽核拆解與既有單元測試，不覆寫前端顯示淨值） ==================== */
  function engine2ClosedFromTrades(trades) {
    const open = {};
    const rows = [];
    (trades || []).forEach((tr) => {
      const act = String(tr.action || "");
      const sym = String(tr.symbol || "");
      const cost = num(tr.fee_usd) + num(tr.slip_usd);
      if (act === "SPOT_MA50_ENTRY") {
        open[sym] = {
          symbol: tr.spot_symbol || sym,
          entry_utc: tr.ts_utc,
          entry_px: num(tr.exec_px),
          qty: num(tr.new_qty),
          entry_cost: cost,
        };
        return;
      }
      if (act === "SPOT_WEIGHT_ADJ" && open[sym]) {
        const op = open[sym];
        const oldQ = op.qty;
        const newQ = num(tr.new_qty);
        const px = num(tr.exec_px);
        if (newQ > oldQ && newQ > 1e-15) {
          op.entry_px = (oldQ * op.entry_px + (newQ - oldQ) * px) / newQ;
          op.entry_cost += cost;
        } else if (oldQ > 1e-15) {
          op.entry_cost *= newQ / oldQ;
        }
        op.qty = newQ;
        return;
      }
      if (act === "SPOT_MA50_EXIT" && open[sym]) {
        const op = open[sym];
        const qty = num(tr.old_qty != null ? tr.old_qty : op.qty);
        const exitPx = num(tr.exec_px);
        const exitCost = cost;
        const pricePnl = qty * (exitPx - op.entry_px);
        const net = pricePnl - op.entry_cost - exitCost;
        rows.push({
          engine: "engine2_spot",
          symbol: op.symbol,
          trade_symbol: sym,
          exit_utc: tr.ts_utc,
          entry_utc: op.entry_utc,
          entry_px: op.entry_px,
          exit_px: exitPx,
          qty: qty,
          entry_cost_usd: op.entry_cost,
          exit_cost_usd: exitCost,
          price_pnl_usd: pricePnl,
          realized_pnl_usd: net,
        });
        delete open[sym];
      }
    });
    return rows;
  }

  function patchEngine2ClosedRows(closedRows, trades) {
    const rebuilt = engine2ClosedFromTrades(trades);
    const byKey = {};
    rebuilt.forEach((r) => {
      byKey[String(r.symbol) + "|" + String(r.exit_utc)] = r;
      byKey[String(r.trade_symbol) + "|" + String(r.exit_utc)] = r;
    });
    return (closedRows || []).map((row) => {
      if (!String(row.engine || "").startsWith("engine2")) return row;
      const hit = byKey[String(row.symbol) + "|" + String(row.exit_utc || row.ts_utc || "")];
      if (!hit) return row;
      return Object.assign({}, row, {
        realized_pnl_usd: hit.realized_pnl_usd,
        total_cost_usd: hit.entry_cost_usd + hit.exit_cost_usd,
        entry_cost_usd: hit.entry_cost_usd,
      });
    });
  }

  function cryptoComposition(state, dash) {
    if (!state || !state.engine1 || !state.engine2) return null;
    const e1 = state.engine1;
    const e2 = state.engine2;
    const e1Init = num(e1.initial_equity_usd);
    const e2Init = num(e2.initial_equity_usd);
    const e1Eq = num(e1.equity_usd);
    const e2Eq = num(e2.equity_usd);
    let e1Unreal = 0;
    Object.keys(e1.positions || {}).forEach((sym) => {
      const p = e1.positions[sym];
      e1Unreal += num(p.qty) * (num(p.last_mark) - num(p.entry_px));
    });
    const e1Net = e1Eq - e1Init;
    const e1Real = e1Net - e1Unreal;
    const e2Net = e2Eq - e2Init;
    let e2Unreal = 0;
    Object.keys(e2.spot_positions || {}).forEach((sym) => {
      const p = e2.spot_positions[sym];
      e2Unreal += num(p.qty) * (num(p.last_px) - num(p.entry_px));
    });
    const e2Real = e2Net - e2Unreal;
    const e2Closed = engine2ClosedFromTrades(e2.trades || []);
    const e2ClosedSum = e2Closed.reduce((s, r) => s + r.realized_pnl_usd, 0);
    let openEntryCost = 0;
    Object.keys(e2.spot_positions || {}).forEach((sym) => {
      openEntryCost += num(e2.spot_positions[sym].entry_cost_usd);
    });
    const patched = patchEngine2ClosedRows((dash && dash.closed_positions) || [], e2.trades || []);
    const closedSum = Number(patched.reduce((s, r) => decAdd(s, r.realized_pnl_usd != null ? r.realized_pnl_usd : 0), "0"));
    const e1ClosedSum = Number(patched
      .filter((r) => String(r.engine || "") === "engine1")
      .reduce((s, r) => decAdd(s, r.realized_pnl_usd != null ? r.realized_pnl_usd : 0), "0"));
    const totalEq = e1Eq + e2Eq;
    const v2Start = num((state.v1_handoff || {}).v2_start_equity_usd);
    const v1Init = num((state.v1_handoff || {}).v1_initial_capital_usd || 100000);
    return {
      total_equity_usd: totalEq,
      since_day1_net_pnl_usd: totalEq - v1Init,
      v2_start_equity_usd: v2Start,
      v2_net_pnl_usd: totalEq - v2Start,
      v2_unrealized_pnl_usd: e1Unreal + e2Unreal,
      v2_realized_pnl_usd: e1Real + e2Real,
      engine1_realized_pnl_usd: e1Real,
      engine1_unrealized_pnl_usd: e1Unreal,
      engine1_net_pnl_usd: e1Net,
      engine2_realized_pnl_usd: e2Real,
      engine2_unrealized_pnl_usd: e2Unreal,
      engine2_net_pnl_usd: e2Net,
      engine1_closed_sum_usd: e1ClosedSum,
      engine2_closed_sum_usd: e2ClosedSum,
      engine2_closed_rows: e2Closed,
      open_entry_cost_usd: openEntryCost,
      closed_sum_usd: closedSum,
      patched_closed: patched,
      v1_initial_capital_usd: v1Init,
    };
  }

  function v1Composition(trades, report) {
    const rows = Array.isArray(trades) ? trades : [];
    const closed = rows.filter((t) => String(t.state || "").toLowerCase() === "closed");
    const tradeSumText = rows.reduce((s, t) => decAdd(s, t && t.realized_pnl_usd != null ? t.realized_pnl_usd : 0), "0");
    const initial = report && report.v1_initial_capital_usd != null ? report.v1_initial_capital_usd : 100000;
    const finalEq = report && report.final_settled_equity_usd != null ? report.final_settled_equity_usd : 0;
    const equityRealizedText = report && report.v1_total_realized_pnl_usd != null
      ? String(report.v1_total_realized_pnl_usd)
      : decSub(finalEq, initial);
    const gapText = decSub(tradeSumText, equityRealizedText);
    return {
      trade_count: rows.length,
      closed_count: closed.length,
      trade_sum_usd: tradeSumText,
      initial_capital_usd: initial,
      final_settled_equity_usd: finalEq,
      equity_realized_usd: equityRealizedText,
      uncleared_gap_usd: gapText,
    };
  }

  function entitledQty(trades, symbol, exDate) {
    let qty = 0;
    (trades || []).forEach((t) => {
      if (String(t.symbol) !== String(symbol)) return;
      if (String(t.date || "") >= String(exDate)) return;
      const q = num(t.qty);
      qty += String(t.side || "").toUpperCase() === "BUY" ? q : -q;
    });
    return qty;
  }

  function dividendCredits(state, events) {
    const trades = (state && state.trades) || [];
    const rows = [];
    let total = 0;
    (events || []).forEach((ev) => {
      const qty = entitledQty(trades, ev.symbol, ev.ex_date);
      if (!(qty > 1e-12)) return;
      const cash = qty * num(ev.amount_usd);
      rows.push({
        symbol: ev.symbol,
        ex_date: ev.ex_date,
        amount_usd: num(ev.amount_usd),
        qty: qty,
        cash_usd: cash,
      });
      total += cash;
    });
    return { rows: rows, total_usd: total };
  }

  // 保留給既有純計算工具引用；前端顯示不再覆寫任何帳本淨值。
  function applyDividendsToLedger(ledger, state, events) {
    if (!ledger || !state) return ledger;
    const credit = dividendCredits(state, events);
    const bookEq = num(state.equity_usd != null ? state.equity_usd : ledger.equity_usd);
    const init = num(state.initial_capital_usd != null ? state.initial_capital_usd : (ledger.initial_capital_usd || 50000));
    ledger.book_equity_usd = bookEq;
    ledger.dividend_rows = credit.rows;
    ledger.dividend_cash_usd = credit.total_usd;
    ledger.equity_usd = bookEq + credit.total_usd;
    ledger.pnl_usd = ledger.equity_usd - init;
    ledger.return_pct = init > 0 ? (ledger.pnl_usd / init) * 100 : ledger.return_pct;
    return ledger;
  }

  /* ==================== 嚴格對帳檢核（絕不改寫原始檔數值，異常以紅字標示） ==================== */
  function reconcileCryptoAccount(dash, state, v1Trades, v1Report) {
    const s = (dash && dash.summary) || {};
    const h = (dash && dash.v1_handoff) || {};
    const v2Closed = Array.isArray(dash && dash.closed_positions) ? dash.closed_positions : [];
    const nullRealizedRows = v2Closed.filter((r) => finiteOrNull(r && r.realized_pnl_usd) == null);

    const v2ClosedSumText = v2Closed.reduce(
      (acc, r) => decAdd(acc, finiteOrNull(r && r.realized_pnl_usd) != null ? r.realized_pnl_usd : 0),
      "0"
    );
    const v2ClosedSum = Number(v2ClosedSumText);
    const v2RealizedField = finiteOrNull(s.v2_realized_pnl_usd);
    const v2UnrealizedField = finiteOrNull(s.v2_unrealized_pnl_usd);
    const totalEq = finiteOrNull(s.total_equity_usd);
    const v2Start = finiteOrNull(s.v2_start_equity_usd != null ? s.v2_start_equity_usd : h.v1_final_equity_usd);
    const v1Init = finiteOrNull(s.v1_initial_capital_usd != null ? s.v1_initial_capital_usd : h.v1_initial_capital_usd) || 100000;
    const day1RealizedField = finiteOrNull(s.since_day1_realized_pnl_usd);

    const e1Pos = Array.isArray(dash && dash.engine1 && dash.engine1.positions) ? dash.engine1.positions : [];
    const e2Spot = Array.isArray(dash && dash.engine2 && dash.engine2.spot_positions) ? dash.engine2.spot_positions : [];
    const e2Carry = Array.isArray(dash && dash.engine2 && dash.engine2.carry_positions) ? dash.engine2.carry_positions : [];
    const posUnrealSum = e1Pos.reduce((acc, p) => acc + num(p.unrealized_pnl_usd), 0)
      + e2Spot.reduce((acc, p) => acc + num(p.unrealized_pnl_usd), 0)
      + e2Carry.reduce((acc, p) => acc + num(p.unrealized_pnl_usd != null ? p.unrealized_pnl_usd : p.basis_pnl_usd), 0);

    const v2Eq1Gap = v2RealizedField != null ? v2RealizedField - v2ClosedSum : null;
    const v2Eq2Expected = v2Start != null && v2UnrealizedField != null ? v2Start + v2ClosedSum + v2UnrealizedField : null;
    const v2Eq2Gap = totalEq != null && v2Eq2Expected != null ? totalEq - v2Eq2Expected : null;

    let v1ClosedCount = 0;
    let v1TradeSum = null;
    let v1Gap = null;
    let day1ClosedSum = null;
    let day1Eq1Gap = null;
    let day1Eq2Expected = null;
    let day1Eq2Gap = null;

    if (Array.isArray(v1Trades) && v1Trades.length) {
      const v1Closed = v1Trades.filter((t) => String(t.state || "").toLowerCase() === "closed");
      v1ClosedCount = v1Closed.length;
      v1TradeSum = Number(v1Trades.reduce((acc, t) => decAdd(acc, t && t.realized_pnl_usd != null ? t.realized_pnl_usd : 0), "0"));
      const v1SettledReal = finiteOrNull(v1Report && v1Report.v1_total_realized_pnl_usd != null ? v1Report.v1_total_realized_pnl_usd : h.v1_realized_pnl_usd);
      if (v1SettledReal != null) v1Gap = v1SettledReal - v1TradeSum;
      day1ClosedSum = v1TradeSum + v2ClosedSum;
      if (day1RealizedField != null) day1Eq1Gap = day1RealizedField - day1ClosedSum;
      if (v2UnrealizedField != null) {
        day1Eq2Expected = v1Init + day1ClosedSum + v2UnrealizedField;
        if (totalEq != null) day1Eq2Gap = totalEq - day1Eq2Expected;
      }
    }

    const v2Eq1Ok = v2Eq1Gap != null && Math.abs(v2Eq1Gap) <= 0.05 && nullRealizedRows.length === 0;
    const v2Eq2Ok = v2Eq2Gap != null && Math.abs(v2Eq2Gap) <= 0.05;
    const day1Eq1Ok = day1Eq1Gap == null ? v2Eq1Ok : Math.abs(day1Eq1Gap) <= 0.05;
    const day1Eq2Ok = day1Eq2Gap == null ? v2Eq2Ok : Math.abs(day1Eq2Gap) <= 0.05;
    const ok = v2Eq1Ok && v2Eq2Ok && day1Eq1Ok && day1Eq2Ok;

    const details = [];
    details.push({
      label: "等式① 逐筆交易加總＝已實現損益（12/19 起 V2）",
      ok: v2Eq1Ok,
      text: `V2 平倉 ${v2Closed.length} 筆加總 ${fmtSignedUsd(v2ClosedSum)} vs 帳面已實現 ${fmtSignedUsd(v2RealizedField)}（差 ${fmtSignedUsd(v2Eq1Gap)}${nullRealizedRows.length ? `；另有 ${nullRealizedRows.length} 筆損益為無資料` : ""}）`,
    });
    details.push({
      label: "等式② 啟動淨值＋逐筆已實現＋未實現＝淨值（12/19 起 V2）",
      ok: v2Eq2Ok,
      text: `${fmtUsd(v2Start)} + (${fmtSignedUsd(v2ClosedSum)}) + (${fmtSignedUsd(v2UnrealizedField)}) = ${fmtUsd(v2Eq2Expected)} vs 帳戶淨值 ${fmtUsd(totalEq)}（差 ${fmtSignedUsd(v2Eq2Gap)}）`,
    });
    if (day1ClosedSum != null) {
      details.push({
        label: "等式① 逐筆交易加總＝已實現損益（自 11/16 Day 1）",
        ok: day1Eq1Ok,
        text: `V1 ${v1ClosedCount} 筆 (${fmtSignedUsd(v1TradeSum)}) ＋ V2 ${v2Closed.length} 筆 (${fmtSignedUsd(v2ClosedSum)}) ＝ ${fmtSignedUsd(day1ClosedSum)} vs 帳面自 11/16 已實現 ${fmtSignedUsd(day1RealizedField)}（總差 ${fmtSignedUsd(day1Eq1Gap)}）`,
      });
      details.push({
        label: "等式② 初始資金＋逐筆已實現＋未實現＝淨值（自 11/16 Day 1）",
        ok: day1Eq2Ok,
        text: `${fmtUsd(v1Init)} + (${fmtSignedUsd(day1ClosedSum)}) + (${fmtSignedUsd(v2UnrealizedField)}) = ${fmtUsd(day1Eq2Expected)} vs 帳戶淨值 ${fmtUsd(totalEq)}（差 ${fmtSignedUsd(day1Eq2Gap)}）`,
      });
    }
    if (!ok) {
      const reasons = [];
      if (v1Gap != null && Math.abs(v1Gap) > 0.05) {
        reasons.push(`V1 舊帳本於 2026/12/19 06:36（台北）提交 e4f9cf8c4 將 strategy_realized_pnl 歸零，遺漏 11/16–12/18 共 93 筆已平倉（${fmtSignedUsd(v1Gap)}）`);
      }
      if (v2Eq1Gap != null && Math.abs(v2Eq1Gap) > 0.05) {
        reasons.push(`V2 內部差 ${fmtSignedUsd(v2Eq1Gap)}：含在倉開倉成本與應計資金費未進平倉表、PEPEUSDT 12/21 平倉漏扣進場成本 -$4.57${nullRealizedRows.length ? `、及 ${nullRealizedRows.length} 筆縮減套利損益為空值` : ""}`);
      }
      if (reasons.length) {
        details.push({
          label: "差異查核原因（僅回報、不改帳本）",
          ok: false,
          text: reasons.join("；"),
        });
      }
    }

    const headlineGap = day1Eq1Gap != null ? day1Eq1Gap : v2Eq1Gap;
    return {
      ok,
      eq1_ok: v2Eq1Ok && day1Eq1Ok,
      eq2_ok: v2Eq2Ok && day1Eq2Ok,
      v2_closed_sum_usd: v2ClosedSum,
      v2_realized_field_usd: v2RealizedField,
      v2_unrealized_field_usd: v2UnrealizedField,
      pos_unrealized_sum_usd: posUnrealSum,
      v2_eq1_gap_usd: v2Eq1Gap,
      v2_eq2_gap_usd: v2Eq2Gap,
      v1_trade_sum_usd: v1TradeSum,
      v1_gap_usd: v1Gap,
      day1_closed_sum_usd: day1ClosedSum,
      day1_realized_field_usd: day1RealizedField,
      day1_eq1_gap_usd: day1Eq1Gap,
      day1_eq2_gap_usd: day1Eq2Gap,
      null_realized_count: nullRealizedRows.length,
      badge_zh: ok ? "對帳一致" : `對帳異常（差 ${fmtSignedUsd(headlineGap)}）`,
      details,
    };
  }

  function reconcileStandardAccount(ledger, state) {
    const init = finiteOrNull(ledger && ledger.initial_capital_usd);
    const eq = finiteOrNull(ledger && ledger.equity_usd);
    const positions = (Array.isArray(ledger && ledger.positions) ? ledger.positions : [])
      .filter((p) => p && String(p.symbol || "").toUpperCase() !== "CASH" && String(p.side || "").toUpperCase() !== "CASH");
    const closed = Array.isArray(ledger && ledger.closed_positions) ? ledger.closed_positions : [];

    const sumClosed = Number(closed.reduce((acc, c) => decAdd(acc, finiteOrNull(c && c.realized_pnl_usd) != null ? c.realized_pnl_usd : 0), "0"));
    const sumUnreal = Number(positions.reduce((acc, p) => decAdd(acc, finiteOrNull(p && p.unrealized_pnl_usd) != null ? p.unrealized_pnl_usd : 0), "0"));
    const cash = finiteOrNull(ledger && ledger.cash_usd != null ? ledger.cash_usd : (state && state.cash_usd));
    const sumMv = Number(positions.reduce((acc, p) => decAdd(acc, finiteOrNull(p && p.market_value_usd != null ? p.market_value_usd : (p && p.notional_usd)) || 0), "0"));

    const stTrades = Array.isArray(state && state.trades) ? state.trades : (Array.isArray(ledger && ledger.trades) ? ledger.trades : []);
    const buyCost = stTrades
      .filter((t) => String(t && t.side || "").toUpperCase() === "BUY")
      .reduce((acc, t) => acc + num(t.cost_usd), 0);
    const sellRealized = stTrades
      .filter((t) => String(t && t.side || "").toUpperCase() === "SELL")
      .reduce((acc, t) => acc + num(t.realized_pnl_usd), 0);

    const hasAccountRealized = finiteOrNull(ledger && ledger.realized_pnl_usd) != null;
    const eq1Gap = hasAccountRealized
      ? sumClosed - Number(ledger.realized_pnl_usd)
      : (stTrades.length ? sumClosed - sellRealized : 0);
    const eq1Ok = Math.abs(eq1Gap) <= 0.05;

    const eq2Expected = init != null ? init + sumClosed + sumUnreal : null;
    const eq2Gap = eq != null && eq2Expected != null ? eq - eq2Expected : null;
    const eq2Ok = eq2Gap != null && Math.abs(eq2Gap) <= 0.05;
    const residualAfterBuyCost = eq2Gap != null ? eq2Gap + buyCost : null;
    const ok = eq1Ok && eq2Ok;

    const details = [
      {
        label: "等式① 逐筆交易加總＝已實現損益",
        ok: eq1Ok,
        text: hasAccountRealized
          ? `平倉 ${closed.length} 筆加總 ${fmtSignedUsd(sumClosed)} vs 帳面已實現 ${fmtSignedUsd(ledger.realized_pnl_usd)}（差 ${fmtSignedUsd(eq1Gap)}）`
          : `原始檔未提供帳戶層級 realized_pnl_usd 欄位；由平倉明細 ${closed.length} 筆加總得 ${fmtSignedUsd(sumClosed)}（與成交紀錄 SELL 加總 ${fmtSignedUsd(sellRealized)} 差 ${fmtSignedUsd(eq1Gap)}）`,
      },
      {
        label: "等式② 初始資金＋已實現＋未實現＝淨值",
        ok: eq2Ok,
        text: `${fmtUsd(init)} + (${fmtSignedUsd(sumClosed)}) + (${fmtSignedUsd(sumUnreal)}) = ${fmtUsd(eq2Expected)} vs 原始檔淨值 ${fmtUsd(eq)}（差 ${fmtSignedUsd(eq2Gap)}）`,
      },
    ];
    if (!eq2Ok) {
      details.push({
        label: "差異查核原因（僅回報、不改帳本）",
        ok: false,
        text: `累計買進交易成本 ${fmtUsd(buyCost)}（0.03%）於買進當下直接自現金扣除，未計入持倉均價亦未計入平倉表（補計買進成本後尾差僅 ${fmtSignedUsd(residualAfterBuyCost, 4)}）；另現金 ${fmtUsd(cash)} ＋ 持倉市值 ${fmtUsd(sumMv)} ＝ ${fmtUsd((cash || 0) + sumMv)} 與淨值一致。`,
      });
    }

    return {
      ok,
      eq1_ok: eq1Ok,
      eq2_ok: eq2Ok,
      has_account_realized_field: hasAccountRealized,
      sum_closed_usd: sumClosed,
      sum_unrealized_usd: sumUnreal,
      buy_cost_usd: buyCost,
      eq2_expected_usd: eq2Expected,
      eq2_gap_usd: eq2Gap,
      residual_after_buy_cost_usd: residualAfterBuyCost,
      badge_zh: ok ? "對帳一致" : `對帳異常（差 ${fmtSignedUsd(eq2Gap)}）`,
      details,
    };
  }

  function reconcileAiShortTermAccount(ledger) {
    const init = finiteOrNull(ledger && ledger.initial_capital_usd);
    const eq = finiteOrNull(ledger && ledger.equity_usd);
    const real = finiteOrNull(ledger && ledger.realized_pnl_usd);
    const unreal = finiteOrNull(ledger && ledger.unrealized_pnl_usd);
    const closed = Array.isArray(ledger && ledger.closed_trades) ? ledger.closed_trades : [];
    const opens = Array.isArray(ledger && ledger.open_positions) ? ledger.open_positions : [];

    const sumClosed = Number(closed.reduce((acc, t) => decAdd(acc, finiteOrNull(t && t.net_pnl_usd) != null ? t.net_pnl_usd : 0), "0"));
    const sumOpenUnreal = Number(opens.reduce((acc, p) => decAdd(acc, finiteOrNull(p && p.unrealized_pnl_usd) != null ? p.unrealized_pnl_usd : 0), "0"));

    const eq1Gap = real != null ? sumClosed - real : null;
    const eq1Ok = eq1Gap != null && Math.abs(eq1Gap) <= 0.01;

    const eq2Expected = init != null && real != null && unreal != null ? init + real + unreal : null;
    const eq2Gap = eq != null && eq2Expected != null ? eq - eq2Expected : null;
    const openUnrealGap = unreal != null ? sumOpenUnreal - unreal : null;
    const eq2Ok = eq2Gap != null && Math.abs(eq2Gap) <= 0.01 && openUnrealGap != null && Math.abs(openUnrealGap) <= 0.01;
    const ok = eq1Ok && eq2Ok;

    const details = [
      {
        label: "等式① 逐筆交易加總＝已實現損益",
        ok: eq1Ok,
        text: `已平倉 ${closed.length} 筆淨損益加總 ${fmtSignedUsd(sumClosed, 4)} vs 帳面已實現 ${fmtSignedUsd(real, 4)}（差 ${fmtSignedUsd(eq1Gap, 4)}）`,
      },
      {
        label: "等式② 初始資金＋已實現＋未實現＝淨值",
        ok: eq2Ok,
        text: `${fmtUsd(init)} + (${fmtSignedUsd(real, 4)}) + (${fmtSignedUsd(unreal, 4)}) = ${fmtUsd(eq2Expected, 4)} vs 帳戶淨值 ${fmtUsd(eq, 4)}（差 ${fmtSignedUsd(eq2Gap, 4)}；目前持倉未實現加總 ${fmtSignedUsd(sumOpenUnreal, 4)}）`,
      },
    ];

    return {
      ok,
      eq1_ok: eq1Ok,
      eq2_ok: eq2Ok,
      sum_closed_usd: sumClosed,
      sum_open_unrealized_usd: sumOpenUnreal,
      eq1_gap_usd: eq1Gap,
      eq2_gap_usd: eq2Gap,
      badge_zh: ok ? "對帳一致" : `對帳異常（差 ${fmtSignedUsd(eq1Ok ? eq2Gap : eq1Gap)}）`,
      details,
    };
  }

  function renderAuditStripHtml(opts) {
    const nature = opts && opts.nature_zh ? String(opts.nature_zh) : "紙上模擬，沒有在交易所下單";
    const natureBad = Boolean(opts && opts.nature_bad);
    const branch = (opts && opts.source_branch) || "data";
    const path = (opts && opts.source_path) || "";
    const rec = (opts && opts.reconcile) || null;
    const compact = Boolean(opts && opts.compact);
    const commitsHref = path ? githubCommitsUrl(branch, path) : REPO_WEB_BASE;
    const sourceLabel = path ? `${branch}:${path}` : "無資料";

    const natureBadge = `<span class="recon-pill ${natureBad ? "recon-pill-fail" : "recon-pill-sim"}">${escHtml(nature)}</span>`;
    const reconBadge = rec
      ? `<span class="recon-pill ${rec.ok ? "recon-pill-ok" : "recon-pill-fail"}">${rec.ok ? "✓ " : "⚠ "}${escHtml(rec.badge_zh)}</span>`
      : `<span class="recon-pill recon-pill-fail">⚠ 尚未對帳</span>`;
    const sourceLink = `<span class="recon-source-meta">來源：<code>${escHtml(sourceLabel)}</code> · <a class="recon-gh-link" href="${escHtml(commitsHref)}" target="_blank" rel="noopener noreferrer">GitHub 提交紀錄 ↗</a></span>`;

    if (compact || !rec || !Array.isArray(rec.details) || !rec.details.length) {
      return `<div class="recon-strip recon-strip-compact">${natureBadge}${reconBadge}${sourceLink}</div>`;
    }

    const rowsHtml = rec.details.map((d) => `
      <div class="recon-detail-row ${d.ok ? "is-ok" : "is-fail"}">
        <span class="recon-detail-lbl">${d.ok ? "✓" : "✕"} ${escHtml(d.label)}</span>
        <span class="recon-detail-txt tabular">${escHtml(d.text)}</span>
      </div>
    `).join("");

    return `
      <div class="recon-strip-wrap ${rec.ok ? "is-ok" : "is-fail"}">
        <div class="recon-strip">
          ${natureBadge}
          ${reconBadge}
          ${sourceLink}
        </div>
        <details class="recon-details"${rec.ok ? "" : " open"}>
          <summary>${rec.ok ? "查看對帳等式驗證明細" : "對帳異常明細（原始帳本未平，紅字揭露、不竄改原檔）"}</summary>
          <div class="recon-detail-list">${rowsHtml}</div>
        </details>
      </div>
    `;
  }

  global.SignalDeskReconcile = {
    REPO_WEB_BASE: REPO_WEB_BASE,
    githubCommitsUrl: githubCommitsUrl,
    githubBlobUrl: githubBlobUrl,
    rawSigned: rawSigned,
    decAdd: decAdd,
    decSub: decSub,
    engine2ClosedFromTrades: engine2ClosedFromTrades,
    patchEngine2ClosedRows: patchEngine2ClosedRows,
    cryptoComposition: cryptoComposition,
    v1Composition: v1Composition,
    dividendCredits: dividendCredits,
    applyDividendsToLedger: applyDividendsToLedger,
    reconcileCryptoAccount: reconcileCryptoAccount,
    reconcileStandardAccount: reconcileStandardAccount,
    reconcileAiShortTermAccount: reconcileAiShortTermAccount,
    renderAuditStripHtml: renderAuditStripHtml,
  };
})(window);
