// backtest2.js — realistic fill test for liqbot configs (uses same data_1m/*.bin)
// A limit order counts as filled only if price trades THROUGH it by FILL_BUF
// (e.g. 0.2% below a buy level). Same for take-profit orders.
// Usage: node backtest2.js   -> saves results2.txt
const fs = require('fs');
const DIR = 'data_1m', USD = 300, CAP = 5;
const MAJORS = ['BTC', 'ETH', 'BNB', 'XRP', 'LTC', 'ADA'];
const lines = [];
const out = (...a) => { const s = a.join(' '); console.log(s); lines.push(s); };

function load() {
  const D = {};
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.bin'))) {
    const b = fs.readFileSync(`${DIR}/${f}`), n = b.length / 24;
    const t = new Float64Array(n), h = new Float32Array(n), l = new Float32Array(n), c = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      t[i] = b.readDoubleLE(i * 24); h[i] = b.readFloatLE(i * 24 + 12); l[i] = b.readFloatLE(i * 24 + 16); c[i] = b.readFloatLE(i * 24 + 20);
    }
    D[f.slice(0, -4)] = { t, h, l, c, n };
  }
  return D;
}

function coinTrades(a, coin, p) {
  const res = [], B = p.buf;
  let i = p.lookback;
  while (i < a.n - 1) {
    if (a.t[i] - a.t[i - p.lookback] > (p.lookback + 5) * 60e3) { i++; continue; }
    let hi = -Infinity, lo = Infinity;
    for (let k = i - p.lookback; k < i; k++) { if (a.h[k] > hi) hi = a.h[k]; if (a.l[k] < lo) lo = a.l[k]; }
    let side = 0, ref = 0;
    if (a.l[i] <= hi * (1 - p.T)) { side = 1; ref = hi; }
    else if (p.short && a.h[i] >= lo * (1 + p.T)) { side = -1; ref = lo; }
    if (!side) { i++; continue; }
    const lv = []; let w = 1;
    for (let k = 0; k < p.N; k++) { lv.push({ px: ref * (1 - side * (p.T + p.s * (k + 1))), w, f: false }); w *= p.m; }
    const tot = lv.reduce((s, L) => s + L.w, 0);
    let qty = 0, cost = 0, fb = -1, exit = null, j;
    const end = Math.min(a.n, i + p.hold);
    for (j = i + 1; j < end; j++) {
      const h = a.h[j], l = a.l[j];
      if (qty > 0) {
        const avg = cost / qty, sl = avg * (1 - side * p.sl), tp = avg * (1 + side * p.tp);
        if (side === 1 ? l <= sl : h >= sl) { exit = { px: sl * (1 - side * 0.001), fee: 4.5, why: 'SL' }; break; } // +0.1% slippage on stop
        if (j > fb && (side === 1 ? h >= tp * (1 + B) : l <= tp * (1 - B))) { exit = { px: tp, fee: 1.5, why: 'TP' }; break; }
      }
      if (j <= i + 60) for (const L of lv) if (!L.f && (side === 1 ? l <= L.px * (1 - B) : h >= L.px * (1 + B))) { L.f = true; qty += L.w; cost += L.w * L.px; fb = j; }
      if (j > i + 60 && qty === 0) break;
    }
    const jj = Math.min(j, a.n - 1);
    if (qty > 0) {
      if (!exit) exit = { px: a.c[jj] * (1 - side * 0.0005), fee: 4.5, why: 'TIME' };
      const avg = cost / qty, ret = side * (exit.px / avg - 1) - (1.5 + exit.fee) / 1e4;
      res.push({ coin, t0: a.t[i], t1: a.t[jj], side, pnl: ret * qty / tot * USD, why: exit.why, filled: true });
    } else res.push({ coin, t0: a.t[i], t1: a.t[jj], side, pnl: 0, filled: false });
    i = Math.max(j, i + 1) + 60;
  }
  return res;
}
function run(D, p) {
  let all = [];
  for (const c in D) { if (p.noMajors && MAJORS.includes(c)) continue; all.push(...coinTrades(D[c], c, p)); }
  all.sort((x, y) => x.t0 - y.t0);
  const act = [], taken = [];
  for (const t of all) {
    for (let k = act.length - 1; k >= 0; k--) if (act[k].t1 <= t.t0) act.splice(k, 1);
    if (act.length >= CAP) continue;
    act.push(t); taken.push(t);
  }
  return taken.filter(t => t.filled);
}
function stats(tr, mid) {
  const day = {}, mon = {}; let cum = 0, pk = 0, dd = 0, h1 = 0;
  for (const t of tr) {
    const d = new Date(t.t0).toISOString();
    day[d.slice(0, 10)] = (day[d.slice(0, 10)] || 0) + t.pnl; mon[d.slice(0, 7)] = (mon[d.slice(0, 7)] || 0) + t.pnl;
    cum += t.pnl; pk = Math.max(pk, cum); dd = Math.min(dd, cum - pk); if (t.t0 < mid) h1 += t.pnl;
  }
  const dv = Object.values(day), top5 = [...dv].sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0);
  const mv = Object.values(mon);
  return { n: tr.length, win: (tr.filter(t => t.pnl > 0).length / tr.length * 100).toFixed(0) + '%', total: cum.toFixed(0), half1: h1.toFixed(0), half2: (cum - h1).toFixed(0),
    no_best5: (cum - top5).toFixed(0), max_dd: dd.toFixed(0), worst_day: Math.min(...dv).toFixed(0), pos_months: `${mv.filter(x => x > 0).length}/${mv.length}`, mon };
}

const BASE = { lookback: 30, N: 5, m: 1.5, hold: 240, short: true, noMajors: false };
const CONFIGS = {
  CURRENT: { ...BASE, T: 0.03, s: 0.015, tp: 0.025, sl: 0.08 },
  A: { ...BASE, T: 0.03, s: 0.01, tp: 0.015, sl: 0.15 },
  B: { ...BASE, T: 0.05, s: 0.01, tp: 0.04, sl: 0.15 },
  C: { ...BASE, T: 0.05, s: 0.01, tp: 0.04, sl: 0.08 },
};

const D = load();
let t0 = Infinity, t1 = 0; for (const c in D) { t0 = Math.min(t0, D[c].t[0]); t1 = Math.max(t1, D[c].t[D[c].n - 1]); }
const mid = (t0 + t1) / 2;
out(`coins ${Object.keys(D).length} | cap ${CAP} | $${USD}/ladder | stop slippage 0.1%, time-exit slippage 0.05%`);

out('\n=== 1) FILL BUFFER: price must trade through the level by X ===');
for (const [name, p] of Object.entries(CONFIGS)) for (const buf of [0, 0.001, 0.002, 0.005]) {
  const s = stats(run(D, { ...p, buf }), mid);
  out(`${name.padEnd(8)} buf ${(buf * 100).toFixed(1)}%: ${JSON.stringify({ ...s, mon: undefined })}`);
}

out('\n=== 2) VARIANTS at buf 0.2% ===');
for (const [name, p] of Object.entries(CONFIGS)) for (const [vn, v] of [['all', {}], ['longOnly', { short: false }], ['noMajors', { noMajors: true }], ['longOnly+noMajors', { short: false, noMajors: true }], ['hold12h', { hold: 720 }]]) {
  const s = stats(run(D, { ...p, ...v, buf: 0.002 }), mid);
  out(`${name.padEnd(8)} ${vn.padEnd(18)}: ${JSON.stringify({ ...s, mon: undefined })}`);
}

out('\n=== 3) MONTHLY at buf 0.2% ===');
for (const [name, p] of Object.entries(CONFIGS)) {
  const s = stats(run(D, { ...p, buf: 0.002 }), mid);
  out(`${name.padEnd(8)}: ` + Object.entries(s.mon).map(([k, v]) => `${k.slice(2)}:${v.toFixed(0)}`).join(' '));
}

fs.writeFileSync('results2.txt', lines.join('\n') + '\n');
console.log('\nsaved results2.txt — send it back');
