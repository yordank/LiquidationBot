// backtest3.js — does a MACD filter improve variant B?
// After a sharp move (signal), wait for MACD momentum to turn:
//   DUMP -> LONG : wait until MACD histogram starts RISING
//   PUMP -> SHORT: wait until MACD histogram starts FALLING
// Modes:
//   base   : no MACD (current bot, variant B)
//   gate   : wait for MACD turn, then place the same ladder (levels from the 30m high/low)
//   market : wait for MACD turn, then enter at market (1 position), TP/SL from entry
// MACD 12/26/9 on 1m or 5m closes (no look-ahead: only closed candles).
// Realistic fills: buffer 0.2%, cap 5 ladders, $300 each. Usage: node backtest3.js -> results3.txt
const fs = require('fs');
const DIR = 'data_1m', USD = 300, CAP = 5, BUF = 0.002;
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
function macdHist(closes) { const f = ema(closes, 12), s = ema(closes, 26), m = new Float64Array(closes.length); for (let i = 0; i < m.length; i++) m[i] = f[i] - s[i]; const sig = ema(m, 9); for (let i = 0; i < m.length; i++) m[i] -= sig[i]; return m; }
// histogram value known at the CLOSE of 1m candle j, for timeframe tf (1 or 5 minutes)
function histAt(a, tf) {
  if (tf === 1) return macdHist(a.c);
  const nb = Math.ceil(a.n / tf), cl = new Float64Array(nb);
  for (let i = 0; i < a.n; i++) cl[Math.floor(i / tf)] = a.c[i];
  const hb = macdHist(cl), o = new Float64Array(a.n).fill(NaN);
  for (let j = 0; j < a.n; j++) { const done = Math.floor((j + 1) / tf) - 1; if (done >= 2) o[j] = hb[done]; } // last fully closed tf-bar
  return o;
}
// 'turn' at candle j: histogram moved in our direction vs the previous closed value
// cond 'rise' : histogram moved in our direction (momentum slowing)
// cond 'cross': histogram crossed zero = MACD crossed its signal line (stronger confirmation)
function turned(H, j, side, tf, cond) {
  const prev = j - tf; if (prev < 0 || isNaN(H[j]) || isNaN(H[prev])) return false;
  if (tf === 5 && (j + 1) % 5 !== 0) return false; // only check when a new 5m bar closes
  if (cond === 'cross') return side === 1 ? H[prev] <= 0 && H[j] > 0 : H[prev] >= 0 && H[j] < 0;
  return side === 1 ? H[j] > H[prev] : H[j] < H[prev];
}

function coinTrades(a, coin, p, H) {
  const res = []; let i = 30;
  while (i < a.n - 1) {
    if (a.t[i] - a.t[i - 30] > 35 * 60e3) { i++; continue; }
    let hi = -Infinity, lo = Infinity;
    for (let k = i - 30; k < i; k++) { if (a.h[k] > hi) hi = a.h[k]; if (a.l[k] < lo) lo = a.l[k]; }
    let side = 0, ref = 0;
    if (a.l[i] <= hi * (1 - p.T)) { side = 1; ref = hi; } else if (a.h[i] >= lo * (1 + p.T)) { side = -1; ref = lo; }
    if (!side) { i++; continue; }
    // wait for MACD turn
    let start = i;
    if (p.mode !== 'base') {
      start = -1;
      for (let j = i; j < Math.min(a.n - 1, i + p.wait); j++) if (turned(H, j, side, p.tf, p.cond)) { start = j; break; }
      if (start < 0) { i += 60; continue; } // no turn -> skip signal
    }
    let q = 0, cost = 0, fb = -1, ex = null, j, lv = [], tot = 1;
    if (p.mode === 'market') { q = 1; cost = a.c[start] * (1 + side * 0.0005); fb = start; }
    else { let w = 1; for (let k = 0; k < 5; k++) { lv.push({ px: ref * (1 - side * (p.T + p.s * (k + 1))), w, f: false }); w *= 1.5; } tot = lv.reduce((s, L) => s + L.w, 0); }
    const end = Math.min(a.n, start + p.hold);
    for (j = start + 1; j < end; j++) {
      const h = a.h[j], l = a.l[j];
      if (q > 0) {
        const avg = cost / q, sl = avg * (1 - side * p.sl), tp = avg * (1 + side * p.tp);
        if (side === 1 ? l <= sl : h >= sl) { ex = { px: sl * (1 - side * 0.001), fee: 4.5, why: 'SL' }; break; }
        if (j > fb && (side === 1 ? h >= tp * (1 + BUF) : l <= tp * (1 - BUF))) { ex = { px: tp, fee: 1.5, why: 'TP' }; break; }
      }
      if (p.mode !== 'market' && j <= start + 60) for (const L of lv) if (!L.f && (side === 1 ? l <= L.px * (1 - BUF) : h >= L.px * (1 + BUF))) { L.f = true; q += L.w; cost += L.w * L.px; fb = j; }
      if (p.mode !== 'market' && j > start + 60 && q === 0) break;
    }
    const jj = Math.min(j, a.n - 1);
    if (q > 0) {
      if (!ex) ex = { px: a.c[jj] * (1 - side * 0.0005), fee: 4.5, why: 'TIME' };
      const entryFee = p.mode === 'market' ? 4.5 : 1.5, avg = cost / q;
      const ret = side * (ex.px / avg - 1) - (entryFee + ex.fee) / 1e4;
      // market mode uses the same $ as a fully-filled ladder would AVERAGE in base B (~$100), so results are comparable
      const usd = p.mode === 'market' ? p.mktUsd : USD;
      res.push({ coin, t0: a.t[i], t1: a.t[jj], side, pnl: ret * (p.mode === 'market' ? 1 : q / tot) * usd, why: ex.why, filled: true });
    } else res.push({ coin, t0: a.t[i], t1: a.t[jj], filled: false });
    i = Math.max(j, i + 1) + 60;
  }
  return res;
}
function run(D, HS, p) {
  let all = [];
  for (const c in D) all.push(...coinTrades(D[c], c, p, HS[c]));
  all.sort((x, y) => x.t0 - y.t0);
  const act = [], taken = [];
  for (const t of all) { for (let k = act.length - 1; k >= 0; k--) if (act[k].t1 <= t.t0) act.splice(k, 1); if (act.length >= CAP) continue; act.push(t); taken.push(t); }
  return taken.filter(t => t.filled);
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
out(`coins ${Object.keys(D).length} | cap ${CAP} | $${USD}/ladder | fill buffer ${BUF * 100}% | MACD 12/26/9`);
const H1 = {}, H5 = {};
for (const c in D) { H1[c] = histAt(D[c], 1); H5[c] = histAt(D[c], 5); }

const B = { T: 0.05, s: 0.01, tp: 0.04, sl: 0.15, hold: 240 };
const show = (name, p, HS) => { const s = stats(run(D, HS, p), mid); out(`${name.padEnd(40)} ${JSON.stringify({ ...s, mon: undefined })}`); return s; };

out('\n=== 1) BASE (current bot, variant B) ===');
const base = show('base', { ...B, mode: 'base' }, H1);

out('\n=== 2) GATE: wait for MACD turn, then the same ladder ===');
for (const cond of ['rise', 'cross']) for (const tf of [1, 5]) for (const wait of [15, 30, 60]) show(`gate ${cond} MACD ${tf}m, wait max ${wait}m`, { ...B, mode: 'gate', cond, tf, wait }, tf === 1 ? H1 : H5);

out('\n=== 3) MARKET: wait for MACD turn, enter at market (fixed $100 position) ===');
for (const cond of ['rise', 'cross']) for (const tf of [1, 5]) for (const wait of [30, 60]) for (const [tp, sl] of [[0.02, 0.05], [0.03, 0.08], [0.04, 0.15]])
  show(`market ${cond} MACD ${tf}m, wait ${wait}m, TP ${tp * 100}% SL ${sl * 100}%`, { ...B, mode: 'market', cond, tf, wait, tp, sl, mktUsd: 100 }, tf === 1 ? H1 : H5);

out('\n=== 4) MONTHLY ===');
out('base       : ' + Object.entries(base.mon).map(([k, v]) => `${k.slice(2)}:${v.toFixed(0)}`).join(' '));
for (const cond of ['rise', 'cross']) for (const tf of [1, 5]) { const s = stats(run(D, tf === 1 ? H1 : H5, { ...B, mode: 'gate', cond, tf, wait: 30 }), mid); out(`gate ${cond} ${tf}m 30 : ` + Object.entries(s.mon).map(([k, v]) => `${k.slice(2)}:${v.toFixed(0)}`).join(' ')); }

fs.writeFileSync('results3.txt', lines.join('\n') + '\n');
console.log('\nsaved results3.txt — send it back');
