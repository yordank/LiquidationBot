// liqbot.mjs — Liquidation-cascade ladder bot for Hyperliquid perps (main dex)
// Idea: when price moves sharply (cascade of liquidations), place a ladder of
// limit orders deep in the direction of the move, then exit on the bounce.
// DRY_RUN=true (default) simulates fills from mark price and logs to trades.csv.
import fs from 'node:fs';
import 'dotenv/config';

const E = process.env;
const num = (k, d) => (E[k] !== undefined && E[k] !== '' ? Number(E[k]) : d);
const CFG = {
  DRY_RUN: (E.DRY_RUN ?? 'true') !== 'false',
  TESTNET: E.TESTNET === 'true',
  PRIVATE_KEY: E.PRIVATE_KEY,            // agent (API) wallet key
  ACCOUNT: E.ACCOUNT_ADDRESS,            // main account address (for state queries)
  TOP_N: num('TOP_N', 40),               // trade top N coins by 24h volume
  EXCLUDE: (E.EXCLUDE || '').split(',').filter(Boolean),
  ONLY: (E.ONLY || '').split(',').filter(Boolean),
  ALLOW_SHORT: (E.ALLOW_SHORT ?? 'true') !== 'false',
  LOOKBACK_MIN: num('LOOKBACK_MIN', 30), // window for reference high/low
  TRIGGER_PCT: num('TRIGGER_PCT', 5),    // move from window high/low that triggers
  LEVELS: num('LEVELS', 5),
  STEP_PCT: num('STEP_PCT', 1),        // distance between ladder levels
  SIZE_MULT: num('SIZE_MULT', 1.5),      // each level is X times bigger
  LADDER_USD: num('LADDER_USD', 300),    // total notional of full ladder
  LEVERAGE: num('LEVERAGE', 3),          // isolated
  BID_TTL_MIN: num('BID_TTL_MIN', 60),   // cancel unfilled levels after
  TP_PCT: num('TP_PCT', 4),            // take profit from avg entry
  SL_PCT: num('SL_PCT', 15),              // stop loss from avg entry
  MAX_HOLD_MIN: num('MAX_HOLD_MIN', 240),// time stop from trigger
  COOLDOWN_MIN: num('COOLDOWN_MIN', 60), // per coin after ladder ends
  MAX_LADDERS: num('MAX_LADDERS', 5),    // concurrent ladders
  OI_DROP_MIN: num('OI_DROP_MIN', 0),    // require OI drop % in window (0 = off, log only)
  POLL_MS: num('POLL_MS', 2000),
  PAPER_FILL_BUF: num('PAPER_FILL_BUF_PCT', 0.2) / 100, // paper: price must trade THROUGH a level by this much
  SLIPPAGE: num('SLIPPAGE_PCT', 1) / 100,
  TG_TOKEN: E.TG_TOKEN, TG_CHAT: E.TG_CHAT,
};
const API = CFG.TESTNET ? 'https://api.hyperliquid-testnet.xyz' : 'https://api.hyperliquid.xyz';
// DATA_DIR: folder for state + trades (on Railway mount a Volume, e.g. /data)
const DATA_DIR = E.DATA_DIR || '.';
fs.mkdirSync(DATA_DIR, { recursive: true });
const STATE_FILE = DATA_DIR + '/liqbot-state.json', CSV = DATA_DIR + '/trades.csv';

// ---------- utils ----------
const sleep = ms => new Promise(r => setTimeout(r, ms));
const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
const log = (...a) => console.log(ts(), ...a);
async function info(body) {
  for (let i = 0; i < 4; i++) {
    try {
      const r = await fetch(API + '/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (r.status === 429) { await sleep(2000 * (i + 1)); continue; }
      return await r.json();
    } catch (e) { await sleep(1000 * (i + 1)); }
  }
  throw new Error('info failed ' + body.type);
}
async function tg(text) {
  if (!CFG.TG_TOKEN || !CFG.TG_CHAT) return;
  try { await fetch(`https://api.telegram.org/bot${CFG.TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: CFG.TG_CHAT, text }) }); } catch {}
}
const say = msg => { log(msg); tg((CFG.DRY_RUN ? '[PAPER] ' : '') + msg); };
// Hyperliquid price rules: <=5 significant figures, <= (6 - szDecimals) decimals
function roundPx(px, szDec) {
  const dec = Math.max(0, 6 - szDec);
  let p = px >= 1e5 ? Math.round(px) : Number(px.toPrecision(5));
  return Number(p.toFixed(dec));
}
const roundSz = (sz, szDec) => Math.floor(sz * 10 ** szDec) / 10 ** szDec;
const fmt = n => String(n);

// ---------- exchange (live only) ----------
let ex = null;
async function initExchange() {
  if (CFG.DRY_RUN) return;
  if (!CFG.PRIVATE_KEY || !CFG.ACCOUNT) throw new Error('PRIVATE_KEY and ACCOUNT_ADDRESS required for live');
  const hl = await import('@nktkas/hyperliquid');
  const { privateKeyToAccount } = await import('viem/accounts');
  ex = new hl.ExchangeClient({ transport: new hl.HttpTransport({ isTestnet: CFG.TESTNET }), wallet: privateKeyToAccount(CFG.PRIVATE_KEY) });
}
async function placeOrders(orders) { // returns oids (or null per order)
  const r = await ex.order({ orders, grouping: 'na' });
  return r.response.data.statuses.map(s => s.resting?.oid ?? s.filled?.oid ?? (s.error ? (log('order error', s.error), null) : null));
}
async function cancel(a, oids) {
  const list = oids.filter(Boolean).map(o => ({ a, o }));
  if (!list.length) return;
  try { await ex.cancel({ cancels: list }); } catch (e) { log('cancel err', e.message); }
}

async function cancelAllOnCoin(coin) {
  try {
    const oo = await info({ type: 'openOrders', user: CFG.ACCOUNT });
    const oids = oo.filter(o => o.coin === coin).map(o => o.oid);
    if (oids.length) { await cancel(meta[coin].a, oids); log(coin, 'cancelled', oids.length, 'orphan orders'); }
  } catch (e) { log('cancelAllOnCoin err', e.message); }
}

// ---------- market data ----------
let meta = {};            // coin -> {a, szDec, maxLev}
let universe = [];        // coins we watch
const hist = {};          // coin -> [{t, px, oi}]
const marks = {};         // coin -> mark price
async function loadMeta() {
  const [m, ctx] = await info({ type: 'metaAndAssetCtxs' });
  meta = {};
  m.universe.forEach((u, i) => { if (!u.isDelisted) meta[u.name] = { a: i, szDec: u.szDecimals, maxLev: u.maxLeverage, vol: +ctx[i].dayNtlVlm }; });
  let coins = Object.keys(meta).sort((x, y) => meta[y].vol - meta[x].vol);
  if (CFG.ONLY.length) coins = coins.filter(c => CFG.ONLY.includes(c));
  universe = coins.filter(c => !CFG.EXCLUDE.includes(c)).slice(0, CFG.TOP_N);
  log(`watching ${universe.length} coins:`, universe.join(','));
}
async function seedHistory() { // fill price history from 1m candles after (re)start
  const end = Date.now(), start = end - CFG.LOOKBACK_MIN * 60e3;
  let n = 0;
  for (const c of universe) {
    try {
      const cs = await info({ type: 'candleSnapshot', req: { coin: c, interval: '1m', startTime: start, endTime: end } });
      if (Array.isArray(cs) && cs.length) { hist[c] = cs.map(k => ({ t: k.t, px: +k.c, oi: null })); n++; }
    } catch (e) { log('seed err', c, e.message); }
    await sleep(150);
  }
  log(`history seeded for ${n}/${universe.length} coins`);
}
async function pollMarket() {
  const [m, ctx] = await info({ type: 'metaAndAssetCtxs' });
  const now = Date.now(), keep = CFG.LOOKBACK_MIN * 60e3;
  m.universe.forEach((u, i) => {
    if (!universe.includes(u.name)) return;
    const px = +ctx[i].markPx, oi = +ctx[i].openInterest;
    marks[u.name] = px;
    const h = (hist[u.name] ??= []);
    h.push({ t: now, px, oi });
    while (h.length && h[0].t < now - keep) h.shift();
  });
}

// ---------- state ----------
// ladder: {coin, side(1 long/-1 short), ref, t0, levels:[{px,sz,oid,filled}], pos, avg, tpOid, tpPx, status}
// If the data volume is empty (new volume / lost data), restore trades from the backup in the repo
const BACKUP_CSV = [new URL('./data-backup/trades.csv', import.meta.url).pathname, process.cwd() + '/data-backup/trades.csv'].find(f => fs.existsSync(f)) || 'data-backup/trades.csv';
const csvRows = f => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim().split('\n').length - 1 : -1);
let restored = false;
if (csvRows(CSV) <= 0 && csvRows(BACKUP_CSV) > 0) { fs.copyFileSync(BACKUP_CSV, CSV); restored = true; console.log('trades.csv restored from data-backup/ (' + csvRows(CSV) + ' rows)'); }
// is DATA_DIR really on a mounted volume? (otherwise data is lost on every redeploy)
const ON_VOLUME = (() => { try { const d = fs.realpathSync(DATA_DIR); return fs.readFileSync('/proc/mounts', 'utf8').split('\n').some(l => { const m = l.split(' ')[1]; return m && m !== '/' && (d === m || d.startsWith(m + '/')); }); } catch { return null; } })();
console.log(`DATA_DIR=${fs.realpathSync(DATA_DIR)} on volume: ${ON_VOLUME}`);
let S = { ladders: {}, cooldown: {}, paperPnl: 0 };
let stateLoaded = false;
try { S = JSON.parse(fs.readFileSync(STATE_FILE)); stateLoaded = true; } catch {}
const save = () => fs.writeFileSync(STATE_FILE, JSON.stringify(S, null, 1));
if (!fs.existsSync(CSV)) fs.writeFileSync(CSV, 'time,coin,side,ref,levels_filled,avg,exit,reason,notional,pnl_usd,pnl_pct,oi_chg_pct\n');
if (!stateLoaded || restored) S.paperPnl = fs.readFileSync(CSV, 'utf8').trim().split('\n').slice(1).reduce((t, r) => t + (+r.split(',')[9] || 0), 0); // total from trades

// ---------- signal ----------
function checkSignal(coin) {
  const h = hist[coin];
  if (!h || h.length < 10 || h.at(-1).t - h[0].t < CFG.LOOKBACK_MIN * 60e3 * 0.9) return null; // warm-up
  const px = h.at(-1).px;
  let hi = -Infinity, lo = Infinity;
  for (const x of h) { if (x.px > hi) hi = x.px; if (x.px < lo) lo = x.px; }
  const oi0 = h.find(x => x.oi)?.oi; // seeded candles have no OI
  const oiChg = oi0 ? (h.at(-1).oi / oi0 - 1) * 100 : 0;
  const T = CFG.TRIGGER_PCT / 100;
  const oiOk = CFG.OI_DROP_MIN <= 0 || oiChg <= -CFG.OI_DROP_MIN;
  if (px <= hi * (1 - T) && oiOk) return { side: 1, ref: hi, px, oiChg };
  if (CFG.ALLOW_SHORT && px >= lo * (1 + T) && oiOk) return { side: -1, ref: lo, px, oiChg };
  return null;
}
function buildLadder(coin, sig) {
  const { szDec } = meta[coin];
  const ws = []; let w = 1;
  for (let k = 0; k < CFG.LEVELS; k++) { ws.push(w); w *= CFG.SIZE_MULT; }
  const tot = ws.reduce((a, b) => a + b, 0);
  const levels = [];
  for (let k = 0; k < CFG.LEVELS; k++) {
    const dist = (CFG.TRIGGER_PCT + CFG.STEP_PCT * (k + 1)) / 100;
    const px = roundPx(sig.ref * (1 - sig.side * dist), szDec);
    const usd = CFG.LADDER_USD * ws[k] / tot;
    const sz = roundSz(usd / px, szDec);
    if (sz * px < 10.5) continue; // HL min order $10
    levels.push({ px, sz, oid: null, filled: false });
  }
  return levels;
}

// ---------- ladder lifecycle ----------
async function openLadder(coin, sig) {
  const levels = buildLadder(coin, sig);
  if (!levels.length) { log(coin, 'ladder too small (min $10 per level) — raise LADDER_USD'); return; }
  const L = { coin, side: sig.side, ref: sig.ref, t0: Date.now(), levels, pos: 0, avg: 0, tpOid: null, tpPx: null, status: 'open', oiChg: sig.oiChg };
  if (!CFG.DRY_RUN) {
    const { a } = meta[coin];
    try { await ex.updateLeverage({ asset: a, isCross: false, leverage: Math.min(CFG.LEVERAGE, meta[coin].maxLev) }); } catch (e) { log('lev err', e.message); }
    let oids;
    try {
      oids = await placeOrders(levels.map(l => ({ a, b: sig.side === 1, p: fmt(l.px), s: fmt(l.sz), r: false, t: { limit: { tif: 'Gtc' } } })));
    } catch (e) {
      say(`⚠️ ${coin} ladder order failed: ${e.message} — cancelling any orders left on ${coin}`);
      await cancelAllOnCoin(coin);
      S.cooldown[coin] = Date.now() + CFG.COOLDOWN_MIN * 60e3; save();
      return;
    }
    oids.forEach((o, i) => (levels[i].oid = o));
  }
  S.ladders[coin] = L; save();
  say(`${coin} ${sig.side === 1 ? 'DUMP → LONG' : 'PUMP → SHORT'} ladder | move ${((sig.px / sig.ref - 1) * 100).toFixed(2)}% from ${sig.ref} | OI ${sig.oiChg.toFixed(2)}% | levels ${levels.map(l => l.px).join(', ')}`);
}

async function syncLive(L) { // read real position for coin
  const st = await info({ type: 'clearinghouseState', user: CFG.ACCOUNT });
  const p = st.assetPositions.find(x => x.position.coin === L.coin)?.position;
  return { pos: p ? Math.abs(+p.szi) : 0, avg: p ? +p.entryPx : 0 };
}

// TP = reduce-only limit; SL = reduce-only stop-market trigger ON THE EXCHANGE
// (protects the position even if the bot is down). Re-placed when size/avg changes.
async function placeExits(L) {
  const { a, szDec } = meta[L.coin];
  const tpPx = roundPx(L.avg * (1 + L.side * CFG.TP_PCT / 100), szDec);
  const slPx = roundPx(L.avg * (1 - L.side * CFG.SL_PCT / 100), szDec);
  if (L.tpPx === tpPx && L.tpSz === L.pos && L.slPx === slPx && L.slSz === L.pos) return;
  if (!CFG.DRY_RUN) {
    const sz = fmt(roundSz(L.pos, szDec));
    if (L.slPx !== slPx || L.slSz !== L.pos) {
      // place the new SL first, then cancel the old one -> never without a stop
      const worst = roundPx(slPx * (1 - L.side * 0.1), szDec); // market trigger, max 10% slippage
      let slOid = null;
      try { [slOid] = await placeOrders([{ a, b: L.side !== 1, p: fmt(worst), s: sz, r: true, t: { trigger: { isMarket: true, triggerPx: fmt(slPx), tpsl: 'sl' } } }]); }
      catch (e) { log('SL order err', e.message); }
      if (slOid) {
        if (L.slOid) await cancel(a, [L.slOid]);
        L.slOid = slOid; L.slPx = slPx; L.slSz = L.pos; L.slWarned = false;
      } else if (!L.slWarned) { say(`⚠️ ${L.coin} exchange STOP not placed — retrying`); L.slWarned = true; }
    }
    if (L.tpPx !== tpPx || L.tpSz !== L.pos) {
      if (L.tpOid) await cancel(a, [L.tpOid]);
      let oid = null;
      try { [oid] = await placeOrders([{ a, b: L.side !== 1, p: fmt(tpPx), s: sz, r: true, t: { limit: { tif: 'Gtc' } } }]); }
      catch (e) { log('TP order err', e.message); }
      L.tpOid = oid;
      if (!oid) return; // retry next loop
    }
  } else { L.slPx = slPx; L.slSz = L.pos; }
  L.tpPx = tpPx; L.tpSz = L.pos;
}

async function closeLadder(L, reason, exitPx, alreadyFlat = false) {
  const { a, szDec } = meta[L.coin];
  if (!CFG.DRY_RUN) {
    await cancel(a, [...L.levels.map(l => l.oid), L.tpOid]); // all levels (a filled one just errors harmlessly)
    L.levels.forEach(l => (l.oid = null)); L.tpOid = null;
    if (!alreadyFlat) {
      // close with IOC and CHECK it is really flat; widen slippage on each retry
      let { pos } = await syncLive(L);
      for (let i = 0; i < 3 && pos > 0; i++) {
        const px = roundPx(marks[L.coin] * (1 - L.side * CFG.SLIPPAGE * (i + 1)), szDec);
        try { await placeOrders([{ a, b: L.side !== 1, p: fmt(px), s: fmt(roundSz(pos, szDec)), r: true, t: { limit: { tif: 'Ioc' } } }]); }
        catch (e) { log('close err', e.message); }
        await sleep(1500);
        ({ pos } = await syncLive(L));
      }
      if (pos > 0) { // still open: keep ladder + exchange SL, try again next loop
        if (!L.closeWarned) { say(`⚠️ ${L.coin} ${reason} close FAILED — position still open (${pos}), exchange stop kept, retrying`); L.closeWarned = true; }
        L.pos = pos; save(); return;
      }
    }
    await cancel(a, [L.slOid]); // flat now -> remove the exchange stop
  }
  const notional = L.pos * L.avg;
  let pnl = 0, pct = 0;
  if (L.pos > 0) {
    const fee = notional * (1.5 + (reason === 'TP' ? 1.5 : 4.5)) / 1e4;
    pnl = L.side * (exitPx - L.avg) * L.pos - fee;
    pct = pnl / notional * 100;
    S.paperPnl += pnl;
  }
  const filled = L.levels.filter(l => l.filled).length;
  fs.appendFileSync(CSV, [new Date().toISOString(), L.coin, L.side, L.ref, filled, L.avg.toFixed(6), exitPx, reason, notional.toFixed(2), pnl.toFixed(2), pct.toFixed(2), (L.oiChg ?? 0).toFixed(2)].join(',') + '\n');
  if (L.pos > 0) say(`${L.coin} closed ${reason} | filled ${filled}/${L.levels.length} | avg ${L.avg.toFixed(5)} → ${exitPx} | PnL $${pnl.toFixed(2)} (${pct.toFixed(2)}%)${CFG.DRY_RUN ? ` | total paper $${S.paperPnl.toFixed(2)}` : ''}`);
  else log(L.coin, 'ladder expired without fills');
  delete S.ladders[L.coin];
  S.cooldown[L.coin] = Date.now() + CFG.COOLDOWN_MIN * 60e3;
  save();
}

async function manage(L) {
  const px = marks[L.coin]; if (!px) return;
  const now = Date.now();
  // 1) fills
  if (CFG.DRY_RUN) {
    for (const l of L.levels) if (!l.filled && now - L.t0 < CFG.BID_TTL_MIN * 60e3 && (L.side === 1 ? px <= l.px * (1 - CFG.PAPER_FILL_BUF) : px >= l.px * (1 + CFG.PAPER_FILL_BUF))) {
      l.filled = true; L.avg = (L.avg * L.pos + l.px * l.sz) / (L.pos + l.sz); L.pos += l.sz;
      log(L.coin, 'paper fill', l.px, l.sz);
    }
  } else {
    const { pos, avg } = await syncLive(L);
    if (pos > L.pos + 1e-12) { // new fills
      let cum = 0; // levels fill in order -> count them from the real position size
      L.levels.forEach(l => { cum += l.sz; if (cum <= pos * 1.02 + 1e-12) l.filled = true; });
      L.pos = pos; L.avg = avg; log(L.coin, 'live position', pos, '@', avg);
    } else if (L.pos > 0 && pos < 1e-12) { // closed on exchange: TP, exchange SL, or manual
      const hitSL = L.side === 1 ? px < L.avg : px > L.avg;
      return closeLadder(L, hitSL ? 'SL' : 'TP', hitSL ? (L.slPx ?? px) : L.tpPx, true);
    } else { L.pos = pos; if (pos) L.avg = avg; }
  }
  // 2) exits
  if (L.pos > 0) {
    await placeExits(L);
    if (CFG.DRY_RUN && (L.side === 1 ? px >= L.tpPx * (1 + CFG.PAPER_FILL_BUF) : px <= L.tpPx * (1 - CFG.PAPER_FILL_BUF))) return closeLadder(L, 'TP', L.tpPx);
    const sl = L.avg * (1 - L.side * (CFG.SL_PCT + (CFG.DRY_RUN ? 0 : 1)) / 100); // live: backup behind exchange stop
    if (L.side === 1 ? px <= sl : px >= sl) return closeLadder(L, 'SL', px);
  }
  if (now - L.t0 > CFG.MAX_HOLD_MIN * 60e3) return closeLadder(L, 'TIME', px);
  // 3) expire unfilled levels
  if (now - L.t0 > CFG.BID_TTL_MIN * 60e3 && !L.expired) {
    L.expired = true;
    if (!CFG.DRY_RUN) await cancel(meta[L.coin].a, L.levels.filter(l => !l.filled).map(l => l.oid));
    if (L.pos === 0) return closeLadder(L, 'EXPIRED', px);
  }
  save();
}

// ---------- tiny web page (Railway gives PORT) ----------
// /            -> status (open ladders, paper PnL)
// /trades.csv  -> download trades (needs ?token=HTTP_TOKEN if set)
import http from 'node:http';
if (E.PORT) {
  http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (E.HTTP_TOKEN && u.searchParams.get('token') !== E.HTTP_TOKEN) { res.writeHead(401); return res.end('unauthorized'); }
    if (u.pathname === '/trades.csv') {
      res.writeHead(200, { 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename=trades.csv' });
      return res.end(fs.existsSync(CSV) ? fs.readFileSync(CSV) : '');
    }
    const rows = fs.existsSync(CSV) ? fs.readFileSync(CSV, 'utf8').trim().split('\n').length - 1 : 0;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ mode: CFG.DRY_RUN ? 'PAPER' : 'LIVE', closedLadders: rows, paperPnl: +S.paperPnl.toFixed(2), open: Object.values(S.ladders).map(L => ({ coin: L.coin, side: L.side === 1 ? 'LONG' : 'SHORT', pos: L.pos, avg: L.avg, tp: L.tpPx, since: new Date(L.t0).toISOString() })), watching: universe.length, dataDir: fs.realpathSync(DATA_DIR), onVolume: ON_VOLUME, backupRows: csvRows(BACKUP_CSV), restored, mounts: (() => { try { return fs.readFileSync('/proc/mounts', 'utf8').split('\n').map(l => l.split(' ')[1]).filter(m => m && !/^\/(proc|sys|dev)/.test(m)); } catch { return []; } })() }, null, 2));
  }).listen(+E.PORT, () => log('status page on port', E.PORT));
}

// ---------- main loop ----------
async function main() {
  log(`liqbot start | ${CFG.DRY_RUN ? 'PAPER' : 'LIVE'} | ${CFG.TESTNET ? 'testnet' : 'mainnet'} | trigger ${CFG.TRIGGER_PCT}%/${CFG.LOOKBACK_MIN}m levels ${CFG.LEVELS}x${CFG.STEP_PCT}% ladder $${CFG.LADDER_USD} TP ${CFG.TP_PCT}% SL ${CFG.SL_PCT}%`);
  await initExchange();
  await loadMeta();
  await seedHistory();
  let lastMeta = Date.now();
  for (;;) {
    const t = Date.now();
    try {
      if (t - lastMeta > 3600e3) { await loadMeta(); lastMeta = t; }
      await pollMarket();
      for (const L of Object.values(S.ladders)) await manage(L);
      for (const c of universe) {
        if (S.ladders[c] || (S.cooldown[c] || 0) > t) continue;
        if (Object.keys(S.ladders).length >= CFG.MAX_LADDERS) break;
        const sig = checkSignal(c);
        if (sig) await openLadder(c, sig);
      }
    } catch (e) { log('loop error', e.message); }
    await sleep(Math.max(0, CFG.POLL_MS - (Date.now() - t)));
  }
}
const stop = () => { save(); log('stopped (open live orders stay on the exchange)'); process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);
main();
