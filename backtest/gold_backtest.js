// gold_backtest.js — liquidation-cascade ladder on gold, with gold-sized thresholds
// Same logic as liqbot.mjs: sharp move from 30/60-min high/low -> 5-level ladder -> TP / SL / time exit.
// Realistic fills: price must trade THROUGH a level by BUF. Usage: node gold_backtest.js -> results_gold.txt
const fs = require('fs');
const DIR = 'data_gold', USD = 300;
const lines = [];
const out = (...a) => { const s = a.join(' '); console.log(s); lines.push(s); };

function load(f) {
  const b = fs.readFileSync(`${DIR}/${f}`), n = b.length / 40;
  const t = new Float64Array(n), h = new Float64Array(n), l = new Float64Array(n), c = new Float64Array(n);
  for (let i = 0; i < n; i++) { t[i] = b.readDoubleLE(i * 40); h[i] = b.readDoubleLE(i * 40 + 16); l[i] = b.readDoubleLE(i * 40 + 24); c[i] = b.readDoubleLE(i * 40 + 32); }
  return { t, h, l, c, n };
}
function trades(a, p) {
  const res = [], B = p.buf;
  let i = p.lb;
  while (i < a.n - 1) {
    if (a.t[i] - a.t[i - p.lb] > (p.lb + 5) * 60e3) { i++; continue; }
    let hi = -Infinity, lo = Infinity;
    for (let k = i - p.lb; k < i; k++) { if (a.h[k] > hi) hi = a.h[k]; if (a.l[k] < lo) lo = a.l[k]; }
    let side = 0, ref = 0;
    if (a.l[i] <= hi * (1 - p.T)) { side = 1; ref = hi; } else if (a.h[i] >= lo * (1 + p.T)) { side = -1; ref = lo; }
    if (!side) { i++; continue; }
    if (p.countOnly) { res.push({ t0: a.t[i] }); i += 60; continue; }
    const lv = []; let w = 1;
    for (let k = 0; k < 5; k++) { lv.push({ px: ref * (1 - side * (p.T + p.s * (k + 1))), w, f: false }); w *= 1.5; }
    const tot = lv.reduce((s, L) => s + L.w, 0);
    let q = 0, cost = 0, fb = -1, ex = null, j;
    const end = Math.min(a.n, i + p.hold);
    for (j = i + 1; j < end; j++) {
      const h = a.h[j], l = a.l[j];
      if (q > 0) {
        const avg = cost / q, sl = avg * (1 - side * p.sl), tp = avg * (1 + side * p.tp);
        if (side === 1 ? l <= sl : h >= sl) { ex = { px: sl * (1 - side * 0.0005), fee: p.taker, why: 'SL' }; break; }
        if (j > fb && (side === 1 ? h >= tp * (1 + B) : l <= tp * (1 - B))) { ex = { px: tp, fee: p.maker, why: 'TP' }; break; }
      }
      if (j <= i + 60) for (const L of lv) if (!L.f && (side === 1 ? l <= L.px * (1 - B) : h >= L.px * (1 + B))) { L.f = true; q += L.w; cost += L.w * L.px; fb = j; }
      if (j > i + 60 && q === 0) break;
    }
    const jj = Math.min(j, a.n - 1);
    if (q > 0) {
      if (!ex) ex = { px: a.c[jj] * (1 - side * 0.0002), fee: p.taker, why: 'TIME' };
      const avg = cost / q, ret = side * (ex.px / avg - 1) - (p.maker + ex.fee) / 1e4;
      res.push({ t0: a.t[i], side, pnl: ret * q / tot * USD, why: ex.why });
    }
    i = Math.max(j, i + 1) + 60;
  }
  return res;
}
function stats(tr, mid) {
  const mon = {}, day = {}; let cum = 0, pk = 0, dd = 0, h1 = 0;
  for (const t of tr) {
    const d = new Date(t.t0).toISOString();
    mon[d.slice(0, 7)] = (mon[d.slice(0, 7)] || 0) + t.pnl; day[d.slice(0, 10)] = (day[d.slice(0, 10)] || 0) + t.pnl;
    cum += t.pnl; pk = Math.max(pk, cum); dd = Math.min(dd, cum - pk); if (t.t0 < mid) h1 += t.pnl;
  }
  const mv = Object.values(mon), top5 = Object.values(day).sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0);
  const why = {}; tr.forEach(t => (why[t.why] = (why[t.why] || 0) + 1));
  return { n: tr.length, win: tr.length ? (tr.filter(t => t.pnl > 0).length / tr.length * 100).toFixed(0) + '%' : '-', total: +cum.toFixed(0), half1: +h1.toFixed(0), half2: +(cum - h1).toFixed(0),
    no_best5: +(cum - top5).toFixed(0), max_dd: +dd.toFixed(0), pos_months: `${mv.filter(x => x > 0).length}/${mv.length}`, exits: why, mon };
}

for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.bin'))) {
  const a = load(f), mid = (a.t[0] + a.t[a.n - 1]) / 2, weeks = (a.t[a.n - 1] - a.t[0]) / 6048e5;
  out(`\n################ ${f.slice(0, -4)} | ${new Date(a.t[0]).toISOString().slice(0, 10)} -> ${new Date(a.t[a.n - 1]).toISOString().slice(0, 10)} | $${USD}/ladder`);
  // how often does gold move X% within the window?
  out('signals per week (lookback 30m / 60m):');
  for (const T of [0.005, 0.0075, 0.01, 0.015, 0.02]) {
    const s = [30, 60].map(lb => trades(a, { lb, T, countOnly: true }).length);
    out(`   move ${(T * 100).toFixed(2)}%: ${(s[0] / weeks).toFixed(1)} / ${(s[1] / weeks).toFixed(1)} per week`);
  }
  // grid — fees as on Hyperliquid (maker 1.5 / taker 4.5 bps), fill buffer 0.05%
  const rows = [];
  for (const lb of [30, 60]) for (const T of [0.005, 0.0075, 0.01, 0.015]) for (const s of [0.002, 0.003, 0.005]) for (const tp of [0.003, 0.005, 0.008, 0.012])
    for (const sl of [0.015, 0.03]) for (const hold of [240, 720]) {
      const p = { lb, T, s, tp, sl, hold, buf: 0.0005, maker: 1.5, taker: 4.5 };
      const st = stats(trades(a, p), mid);
      rows.push({ lb, T, s, tp, sl, hold, ...st, mon: undefined, exits: undefined });
    }
  rows.sort((x, y) => y.total - x.total);
  out(`\nGRID (${rows.length} configs, buf 0.05%, fees 1.5/4.5 bps). Positive in BOTH halves: ${rows.filter(r => r.half1 > 0 && r.half2 > 0).length}`);
  out('top 12:'); rows.slice(0, 12).forEach(r => out('  ' + JSON.stringify(r)));
  out('worst 3:'); rows.slice(-3).forEach(r => out('  ' + JSON.stringify(r)));
  // robustness of the best config: fill buffer + double fees + monthly
  const b = rows[0];
  out('\nBEST config robustness:');
  for (const [buf, mk, tk] of [[0, 1.5, 4.5], [0.0005, 1.5, 4.5], [0.001, 1.5, 4.5], [0.002, 1.5, 4.5], [0.0005, 3, 9]]) {
    const st = stats(trades(a, { ...b, buf, maker: mk, taker: tk }), mid);
    out(`   buf ${(buf * 100).toFixed(2)}% fees ${mk}/${tk}: ${JSON.stringify({ ...st, mon: undefined })}`);
  }
  const st = stats(trades(a, b), mid);
  out('   monthly: ' + Object.entries(st.mon).map(([k, v]) => `${k.slice(2)}:${v.toFixed(0)}`).join(' '));
}
fs.writeFileSync('results_gold.txt', lines.join('\n') + '\n');
console.log('\nsaved results_gold.txt — send it back');
