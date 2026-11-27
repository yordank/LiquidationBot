// backtest.js — liquidation-cascade ladder strategy on 1m candles (data_1m/*.bin)
// Usage: node backtest.js            -> main config + caps + monthly + grid
// Output is also saved to results.txt (send this file back)
const fs = require('fs');
const DIR = 'data_1m', USD = 300; // $ per full ladder
const lines = [];
const out = (...a) => { const s = a.join(' '); console.log(s); lines.push(s); };

function load() {
  const D = {};
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.bin'))) {
    const b = fs.readFileSync(`${DIR}/${f}`), n = b.length / 24;
    const t = new Float64Array(n), o = new Float32Array(n), h = new Float32Array(n), l = new Float32Array(n), c = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = b.readDoubleLE(i * 24); o[i] = b.readFloatLE(i * 24 + 8); h[i] = b.readFloatLE(i * 24 + 12);
      l[i] = b.readFloatLE(i * 24 + 16); c[i] = b.readFloatLE(i * 24 + 20);
    }
    D[f.slice(0, -4)] = { t, o, h, l, c, n };
  }
  return D;
}

// One coin. Same rules as liqbot.mjs. Conservative: SL checked before TP, no TP on the fill candle.
function coinTrades(a, coin, p) {
  const LB = p.lookback, W = p.bidTtl, H = p.hold, COOL = p.cool, res = [];
  let i = LB;
  while (i < a.n - 1) {
    if (a.t[i] - a.t[i - LB] > (LB + 5) * 60e3) { i++; continue; } // gap in data
    let hi = -Infinity, lo = Infinity;
    for (let k = i - LB; k < i; k++) { if (a.h[k] > hi) hi = a.h[k]; if (a.l[k] < lo) lo = a.l[k]; }
    let side = 0, ref = 0;
    if (a.l[i] <= hi * (1 - p.T)) { side = 1; ref = hi; }
    else if (p.short && a.h[i] >= lo * (1 + p.T)) { side = -1; ref = lo; }
    if (!side) { i++; continue; }
    const lv = []; let w = 1;
    for (let k = 0; k < p.N; k++) { lv.push({ px: ref * (1 - side * (p.T + p.s * (k + 1))), w, f: false }); w *= p.m; }
    const tot = lv.reduce((s, L) => s + L.w, 0);
    let qty = 0, cost = 0, fb = -1, exit = null, j;
    const end = Math.min(a.n, i + H);
    for (j = i + 1; j < end; j++) { // orders are placed after the trigger candle
      const h = a.h[j], l = a.l[j];
      if (qty > 0) {
        const avg = cost / qty, sl = avg * (1 - side * p.sl), tp = avg * (1 + side * p.tp);
        if (side === 1 ? l <= sl : h >= sl) { exit = { px: sl, fee: p.takerBps, why: 'SL' }; break; }
        if (j > fb && (side === 1 ? h >= tp : l <= tp)) { exit = { px: tp, fee: p.makerBps, why: 'TP' }; break; }
      }
      if (j <= i + W) for (const L of lv) if (!L.f && (side === 1 ? l <= L.px : h >= L.px)) { L.f = true; qty += L.w; cost += L.w * L.px; fb = j; }
      if (j > i + W && qty === 0) break;
    }
    const jj = Math.min(j, a.n - 1);
    if (qty > 0) {
      if (!exit) exit = { px: a.c[jj], fee: p.takerBps, why: 'TIME' };
      const avg = cost / qty, ret = side * (exit.px / avg - 1) - (p.makerBps + exit.fee) / 1e4;
      res.push({ coin, t0: a.t[i], t1: a.t[jj], side, frac: qty / tot, pnl: ret * qty / tot * USD, why: exit.why });
    } else res.push({ coin, t0: a.t[i], t1: a.t[jj], side, frac: 0, pnl: 0, why: 'EXP' });
    i = Math.max(j, i + 1) + COOL;
  }
  return res;
}
function run(D, p, cap = Infinity) {
  let all = [];
  for (const c in D) all.push(...coinTrades(D[c], c, p));
  all.sort((x, y) => x.t0 - y.t0);
  const act = [], taken = [];
  for (const t of all) {
    for (let k = act.length - 1; k >= 0; k--) if (act[k].t1 <= t.t0) act.splice(k, 1);
    if (act.length >= cap) continue;
    act.push(t); taken.push(t);
  }
  return taken.filter(t => t.frac > 0);
}
function stats(tr) {
  const day = {}, mon = {};
  let cum = 0, pk = 0, dd = 0;
  for (const t of tr) {
    const d = new Date(t.t0).toISOString();
    day[d.slice(0, 10)] = (day[d.slice(0, 10)] || 0) + t.pnl;
    mon[d.slice(0, 7)] = (mon[d.slice(0, 7)] || 0) + t.pnl;
    cum += t.pnl; pk = Math.max(pk, cum); dd = Math.min(dd, cum - pk);
  }
  const dv = Object.values(day), tot = cum;
  const top5 = [...dv].sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0);
  const why = {}; tr.forEach(t => (why[t.why] = (why[t.why] || 0) + 1));
  return {
    n: tr.length, win: tr.length ? (tr.filter(t => t.pnl > 0).length / tr.length * 100).toFixed(0) + '%' : '-',
    total: tot.toFixed(0), without_best5_days: (tot - top5).toFixed(0),
    win_days: dv.filter(x => x > 0).length, loss_days: dv.filter(x => x < 0).length,
    max_dd: dd.toFixed(0), best_day: Math.max(...dv).toFixed(0), worst_day: Math.min(...dv).toFixed(0), exits: why, mon,
  };
}
const fmtS = s => JSON.stringify({ ...s, mon: undefined });
const fmtM = s => Object.entries(s.mon).map(([k, v]) => `${k}:${v.toFixed(0)}`).join(' ');

const BASE = { lookback: 30, T: 0.03, N: 5, s: 0.015, m: 1.5, bidTtl: 60, tp: 0.025, sl: 0.08, hold: 240, cool: 60, short: true, makerBps: 1.5, takerBps: 4.5 };

const D = load();
const coins = Object.keys(D);
let t0 = Infinity, t1 = 0; for (const c of coins) { t0 = Math.min(t0, D[c].t[0]); t1 = Math.max(t1, D[c].t[D[c].n - 1]); }
out(`coins: ${coins.length} | ${new Date(t0).toISOString().slice(0, 10)} -> ${new Date(t1).toISOString().slice(0, 10)} | $${USD} per ladder`);

out('\n=== MAIN CONFIG (same as liqbot defaults) ===');
for (const cap of [3, 5, 10, Infinity]) {
  const s = stats(run(D, BASE, cap));
  out(`cap ${cap}: ${fmtS(s)}`);
  out(`   monthly: ${fmtM(s)}`);
}

out('\n=== LONG vs SHORT (no cap) ===');
const all = run(D, BASE);
const sum = a => a.reduce((x, t) => x + t.pnl, 0).toFixed(0);
out(`long: ${sum(all.filter(t => t.side === 1))} (${all.filter(t => t.side === 1).length})  short: ${sum(all.filter(t => t.side === -1))} (${all.filter(t => t.side === -1).length})`);
const pc = {}; all.forEach(t => (pc[t.coin] = (pc[t.coin] || 0) + t.pnl));
out('per coin: ' + Object.entries(pc).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}:${v.toFixed(0)}`).join(' '));

out('\n=== PARAMETER GRID (cap 5) — first half vs second half of data ===');
const mid = (t0 + t1) / 2;
const grid = [];
for (const T of [0.03, 0.05, 0.07]) for (const s of [0.01, 0.015, 0.025]) for (const tp of [0.015, 0.025, 0.04]) for (const sl of [0.05, 0.08, 0.15]) for (const hold of [240, 720])
  grid.push({ ...BASE, T, s, tp, sl, hold });
const rows = grid.map(p => {
  const tr = run(D, p, 5);
  const a = tr.filter(t => t.t0 < mid).reduce((x, t) => x + t.pnl, 0), b = tr.filter(t => t.t0 >= mid).reduce((x, t) => x + t.pnl, 0);
  return { T: p.T, s: p.s, tp: p.tp, sl: p.sl, hold: p.hold, n: tr.length, half1: a.toFixed(0), half2: b.toFixed(0), total: (a + b).toFixed(0) };
});
rows.sort((x, y) => y.total - x.total);
out('top 15:'); rows.slice(0, 15).forEach(r => out('  ' + JSON.stringify(r)));
out(`configs positive in BOTH halves: ${rows.filter(r => r.half1 > 0 && r.half2 > 0).length} of ${rows.length}`);
out('worst 3:'); rows.slice(-3).forEach(r => out('  ' + JSON.stringify(r)));

fs.writeFileSync('results.txt', lines.join('\n') + '\n');
console.log('\nsaved results.txt — send it back');
