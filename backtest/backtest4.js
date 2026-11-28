// backtest4.js — FAST move + MACD turn + ladder
// 1) Signal: price moves T% within the last W minutes (W = 3 or 5)  -> fast cascade
// 2) Wait (max 30 min) for MACD on the W-minute chart to turn:
//      DUMP -> LONG : histogram starts rising ('rise') or MACD crosses above signal ('cross')
//      PUMP -> SHORT: histogram starts falling / MACD crosses below signal
// 3) At the turn: level 1 at market + 4 limit levels further away (step s, sizes x1.5)
// 4) Exit: TP from average, SL from average, max 4h.
// Realistic: market entry 4.5 bps + 0.05% slippage, limits need 0.2% through, cap 5, $300 per full ladder.
// Usage: node backtest4.js -> results4.txt
const fs = require('fs');
const DIR = 'data_1m', USD = 300, CAP = 5, BUF = 0.002, WAIT = 30, HOLD = 240;
const lines = [];
const out = (...a) => { const s = a.join(' '); console.log(s); lines.push(s); };

function load() {
  const D = {};
  for (const f of fs.readdirSync(DIR).filter(f => f.endsWith('.bin'))) {
    const b = fs.readFileSync(`${DIR}/${f}`), n = b.length / 24;
    const t = new Float64Array(n), h = new Float32Array(n), l = new Float32Array(n), c = new Float32Array(n);
    for (let i = 0; i < n; i++) { t[i] = b.readDoubleLE(i * 24); h[i] = b.readFloatLE(i * 24 + 12); l[i] = b.readFloatLE(i * 24 + 16); c[i] = b.readFloatLE(i * 24 + 20); }
    D[f.slice(0, -4)] = { t, h, l, c, n };
  }
  return D;
}
const ema = (src, len) => { const k = 2 / (len + 1), o = new Float64Array(src.length); o[0] = src[0]; for (let i = 1; i < src.length; i++) o[i] = src[i] * k + o[i - 1] * (1 - k); return o; };
function macdHist(cl) { const f = ema(cl, 12), s = ema(cl, 26), m = new Float64Array(cl.length); for (let i = 0; i < m.length; i++) m[i] = f[i] - s[i]; const sg = ema(m, 9); for (let i = 0; i < m.length; i++) m[i] -= sg[i]; return m; }
// histogram of the last CLOSED tf-bar, known at the close of 1m candle j (no look-ahead)
function histTF(a, tf) {
  const nb = Math.ceil(a.n / tf), cl = new Float64Array(nb);
  for (let i = 0; i < a.n; i++) cl[Math.floor(i / tf)] = a.c[i];
  const hb = macdHist(cl), o = new Float64Array(a.n).fill(NaN);
  for (let j = 0; j < a.n; j++) { const done = Math.floor((j + 1) / tf) - 1; if (done >= 1) o[j] = hb[done]; }
  return o;
}
function turned(H, j, side, tf, cond) {
  if ((j + 1) % tf !== 0) return false;           // check only when a new tf-bar closes
  const prev = j - tf; if (prev < 0 || isNaN(H[j]) || isNaN(H[prev])) return false;
  if (cond === 'cross') return side === 1 ? H[prev] <= 0 && H[j] > 0 : H[prev] >= 0 && H[j] < 0;
  return side === 1 ? H[j] > H[prev] : H[j] < H[prev];
}

function coinTrades(a, coin, p, H) {
  const res = []; let i = Math.max(30, p.W);
  while (i < a.n - 1) {
    if (a.t[i] - a.t[i - p.W] > (p.W + 2) * 60e3) { i++; continue; }
    let hi = -Infinity, lo = Infinity;
    for (let k = i - p.W; k < i; k++) { if (a.h[k] > hi) hi = a.h[k]; if (a.l[k] < lo) lo = a.l[k]; }
    let side = 0;
    if (a.l[i] <= hi * (1 - p.T)) side = 1; else if (a.h[i] >= lo * (1 + p.T)) side = -1;
    if (!side) { i++; continue; }
    // wait for the MACD turn
    let st = -1;
    for (let j = i; j < Math.min(a.n - 1, i + WAIT); j++) if (turned(H, j, side, p.W, p.cond)) { st = j; break; }
    if (st < 0) { i += 30; continue; }
    // level 1 at market, 4 limit levels further away
    const entry = a.c[st] * (1 + side * 0.0005);
    let q = 1, cost = entry, fb = st, ex = null, j, mktFee = 1; // weight 1 paid as taker
    const lv = []; let w = 1.5;
    for (let k = 1; k <= 4; k++) { lv.push({ px: entry * (1 - side * p.s * k), w, f: false }); w *= 1.5; }
    const tot = 1 + lv.reduce((s, L) => s + L.w, 0);
    const end = Math.min(a.n, st + HOLD);
    for (j = st + 1; j < end; j++) {
      const h = a.h[j], l = a.l[j], avg = cost / q, sl = avg * (1 - side * p.sl), tp = avg * (1 + side * p.tp);
      if (side === 1 ? l <= sl : h >= sl) { ex = { px: sl * (1 - side * 0.001), fee: 4.5, why: 'SL' }; break; }
      if (j > fb && (side === 1 ? h >= tp * (1 + BUF) : l <= tp * (1 - BUF))) { ex = { px: tp, fee: 1.5, why: 'TP' }; break; }
      if (j <= st + 60) for (const L of lv) if (!L.f && (side === 1 ? l <= L.px * (1 - BUF) : h >= L.px * (1 + BUF))) { L.f = true; q += L.w; cost += L.w * L.px; fb = j; }
    }
    const jj = Math.min(j, a.n - 1);
    if (!ex) ex = { px: a.c[jj] * (1 - side * 0.0005), fee: 4.5, why: 'TIME' };
    const avg = cost / q;
    const gross = side * (ex.px / avg - 1) * q;
    const fees = (mktFee * 4.5 + (q - mktFee) * 1.5 + q * ex.fee) / 1e4;
    res.push({ coin, t0: a.t[i], t1: a.t[jj], side, pnl: (gross - fees) / tot * USD, why: ex.why });
    i = Math.max(j, i + 1) + 30;
  }
  return res;
}
function run(D, HS, p) {
  let all = [];
  for (const c in D) all.push(...coinTrades(D[c], c, p, HS[c]));
  all.sort((x, y) => x.t0 - y.t0);
  const act = [], taken = [];
  for (const t of all) { for (let k = act.length - 1; k >= 0; k--) if (act[k].t1 <= t.t0) act.splice(k, 1); if (act.length >= CAP) continue; act.push(t); taken.push(t); }
  return taken;
}
function stats(tr, mid) {
  const mon = {}, day = {}; let cum = 0, pk = 0, dd = 0, h1 = 0;
  for (const t of tr) { const d = new Date(t.t0).toISOString(); mon[d.slice(0, 7)] = (mon[d.slice(0, 7)] || 0) + t.pnl; day[d.slice(0, 10)] = (day[d.slice(0, 10)] || 0) + t.pnl; cum += t.pnl; pk = Math.max(pk, cum); dd = Math.min(dd, cum - pk); if (t.t0 < mid) h1 += t.pnl; }
  const mv = Object.values(mon), top5 = Object.values(day).sort((a, b) => b - a).slice(0, 5).reduce((a, b) => a + b, 0);
  const why = {}; tr.forEach(t => (why[t.why] = (why[t.why] || 0) + 1));
  return { n: tr.length, win: tr.length ? (tr.filter(t => t.pnl > 0).length / tr.length * 100).toFixed(0) + '%' : '-', total: +cum.toFixed(0), half1: +h1.toFixed(0), half2: +(cum - h1).toFixed(0), no_best5: +(cum - top5).toFixed(0), max_dd: +dd.toFixed(0), pos_months: `${mv.filter(x => x > 0).length}/${mv.length}`, exits: why, mon };
}

const D = load();
let t0 = Infinity, t1 = 0; for (const c in D) { t0 = Math.min(t0, D[c].t[0]); t1 = Math.max(t1, D[c].t[D[c].n - 1]); }
const mid = (t0 + t1) / 2;
out(`coins ${Object.keys(D).length} | cap ${CAP} | $${USD}/ladder | buf ${BUF * 100}% | wait MACD max ${WAIT}m | hold ${HOLD}m`);
out('reference: variant B (current bot) = +$494 / year in backtest2 (same conditions)');
const HS = { 3: {}, 5: {} };
for (const c in D) { HS[3][c] = histTF(D[c], 3); HS[5][c] = histTF(D[c], 5); }

const rows = [];
for (const W of [3, 5]) for (const T of [0.02, 0.03, 0.04]) for (const cond of ['rise', 'cross']) for (const s of [0.01, 0.015]) for (const tp of [0.02, 0.03, 0.04]) for (const sl of [0.08, 0.15]) {
  const p = { W, T, cond, s, tp, sl };
  const st = stats(run(D, HS[W], p), mid);
  rows.push({ W, T, cond, s, tp, sl, ...st, mon: undefined, exits: undefined, _mon: st.mon, _ex: st.exits });
}
rows.sort((x, y) => y.total - x.total);
out(`\n${rows.length} configs. Positive in BOTH halves: ${rows.filter(r => r.half1 > 0 && r.half2 > 0).length}`);
out('\nsignals per config (avg): ' + Math.round(rows.reduce((a, r) => a + r.n, 0) / rows.length));
out('\nTOP 15:'); rows.slice(0, 15).forEach(r => out('  ' + JSON.stringify({ ...r, _mon: undefined, _ex: undefined })));
out('\nWORST 5:'); rows.slice(-5).forEach(r => out('  ' + JSON.stringify({ ...r, _mon: undefined, _ex: undefined })));
out('\nBY GROUP (average total):');
const grp = k => { const g = {}; rows.forEach(r => { (g[r[k]] ??= []).push(r.total); }); return Object.entries(g).map(([v, a]) => `${v}: ${(a.reduce((x, y) => x + y, 0) / a.length).toFixed(0)}`).join(' | '); };
for (const k of ['W', 'T', 'cond', 's', 'tp', 'sl']) out(`  ${k.padEnd(5)} ${grp(k)}`);
out('\nBEST 3 monthly + exits:');
rows.slice(0, 3).forEach(r => out(`  W${r.W} T${r.T} ${r.cond} s${r.s} tp${r.tp} sl${r.sl}: ` + Object.entries(r._mon).map(([k, v]) => `${k.slice(2)}:${v.toFixed(0)}`).join(' ') + ' | ' + JSON.stringify(r._ex)));

fs.writeFileSync('results4.txt', lines.join('\n') + '\n');
console.log('\nsaved results4.txt — send it back');
