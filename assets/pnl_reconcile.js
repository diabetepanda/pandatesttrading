(function (global) {
  "use strict";

  function num(val) {
    const n = Number(val);
    return Number.isFinite(n) ? n : 0;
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
    if (!Number.isFinite(n)) return "--";
    let s = String(Math.abs(n));
    if (/e/i.test(s)) s = Math.abs(n).toFixed(16).replace(/0+$/, "").replace(/\.$/, "");
    return s;
  }

  function rawSigned(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return "--";
    const sign = n > 0 ? "+" : n < 0 ? "-" : "";
    return sign + "$" + exactText(val);
  }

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
    const tradeSum = Number(tradeSumText);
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
    ledger.base_equity_usd = ledger.equity_usd;
    ledger.base_pnl_usd = ledger.pnl_usd;
    ledger.base_return_pct = ledger.return_pct;
    const lift = (points) => (points || []).map((p) => {
      const day = String(p.date || p.ts_utc || p.t || "").slice(0, 10);
      let extra = 0;
      credit.rows.forEach((r) => {
        if (day && day >= r.ex_date) extra += r.cash_usd;
      });
      const key = p.equity_usd != null ? "equity_usd" : (p.total_equity_usd != null ? "total_equity_usd" : "equity");
      const base = num(p[key]);
      return Object.assign({}, p, { [key]: base + extra });
    });
    if (Array.isArray(ledger.equity_curve)) ledger.equity_curve = lift(ledger.equity_curve);
    if (Array.isArray(ledger.sparkline)) ledger.sparkline = lift(ledger.sparkline);
    const pinLast = (points) => {
      if (!Array.isArray(points) || !points.length) return;
      const last = points[points.length - 1];
      if (last.equity_usd != null) last.equity_usd = ledger.equity_usd;
      else if (last.equity != null) last.equity = ledger.equity_usd;
    };
    pinLast(ledger.equity_curve);
    pinLast(ledger.sparkline);
    const curve = ledger.equity_curve || [];
    if (curve.length) {
      let peak = null;
      let mdd = 0;
      curve.forEach((p) => {
        const eq = num(p.equity_usd != null ? p.equity_usd : p.equity);
        if (!(eq > 0)) return;
        peak = peak == null ? eq : Math.max(peak, eq);
        mdd = Math.max(mdd, ((peak - eq) / peak) * 100);
      });
      ledger.max_drawdown_pct = mdd;
    }
    return ledger;
  }

  global.SignalDeskReconcile = {
    rawSigned: rawSigned,
    decAdd: decAdd,
    decSub: decSub,
    engine2ClosedFromTrades: engine2ClosedFromTrades,
    patchEngine2ClosedRows: patchEngine2ClosedRows,
    cryptoComposition: cryptoComposition,
    v1Composition: v1Composition,
    dividendCredits: dividendCredits,
    applyDividendsToLedger: applyDividendsToLedger,
  };
})(window);
