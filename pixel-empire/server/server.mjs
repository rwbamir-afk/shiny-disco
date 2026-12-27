#!/usr/bin/env node
// =====================================================================
// Pixel Empire 4.0 — optional multiplayer server
// Zero npm dependencies: only node:http, node:crypto, node:fs, node:path, node:url.
//
//   PORT=8787 BOT_TOKEN=123:ABC node server.mjs
//
// What it does
//   - serves the game (index.html) and docs statically from ../ (STATIC_DIR)
//   - validates Telegram WebApp initData (HMAC-SHA256, BOT_TOKEN) -> session token
//   - keeps authoritative plot ownership for real players (conflict + adjacency checks)
//   - global chat, real leaderboard, async PvP attacks, shared world boss (dragon)
//   - Server-Sent Events stream (/api/stream) + polling fallbacks
//   - JSON file persistence (atomic write)
//
// The game works perfectly without this server (offline mode). Everything here is optional.
// =====================================================================
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VERSION = '5.0.0';
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ALLOW_GUESTS = process.env.ALLOW_GUESTS != null ? process.env.ALLOW_GUESTS === '1' : !BOT_TOKEN;
const STATIC_DIR = process.env.STATIC_DIR ? path.resolve(process.env.STATIC_DIR) : path.resolve(__dirname, '..');
const DATA_FILE = process.env.DATA_FILE ? path.resolve(process.env.DATA_FILE) : path.join(__dirname, 'data.json');
const WORLD_W = 128, WORLD_H = 128, WORLD_N = WORLD_W * WORLD_H;
const MAX_PLOTS = 600;
const DRAGON_BASE_HP = Number(process.env.DRAGON_HP || 2400);
const DRAGON_RESPAWN_MS = Number(process.env.DRAGON_RESPAWN || 60) * 1000;
const ONLINE_MS = 30000;
const MAX_BODY = 256 * 1024;

// ---------------------------------------------------------------------
// State + persistence
// ---------------------------------------------------------------------
function freshState() {
  return {
    v: 5,
    season: Math.floor(Date.now() / (30 * 86400000)),
    leagues: {},
    raids: {},
    seq: 0,
    players: {},          // id -> player
    chat: [],             // {seq,id,name,color,text,t}
    events: [],           // {seq,to,type,text,t}
    dragon: { hp: DRAGON_BASE_HP, maxHp: DRAGON_BASE_HP, lvl: 1, alive: true, respawnAt: 0, contrib: {}, killedBy: '', killedAt: 0, kills: 0 },
    stats: { attacks: 0, claims: 0, messages: 0, dragonHits: 0 }
  };
}
let state = freshState();
let plotOwner = new Map();   // plot index -> playerId (derived)
let saveTimer = null;

function loadState() {
  try {
    if (fs.existsSync(DATA_FILE)) {
      const raw = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
      if (raw && (raw.v === 4 || raw.v === 5) && raw.players) {
        state = Object.assign(freshState(), raw);
        state.dragon = Object.assign(freshState().dragon, raw.dragon || {});
        state.v = 5;
        if (!state.leagues || typeof state.leagues !== 'object') state.leagues = {};
        if (!state.raids || typeof state.raids !== 'object') state.raids = {};
        if (!state.season) state.season = Math.floor(Date.now() / (30 * 86400000));
        rebuildPlotOwner();
        return true;
      }
    }
  } catch (e) { console.error('[state] load failed:', e.message); }
  return false;
}
function saveNow() {
  saveTimer = null;
  try {
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(state));
    fs.renameSync(tmp, DATA_FILE);
  } catch (e) { console.error('[state] save failed:', e.message); }
}
function scheduleSave() { if (!saveTimer) saveTimer = setTimeout(saveNow, 350); }
function rebuildPlotOwner() {
  plotOwner = new Map();
  for (const id in state.players) for (const p of state.players[id].plots) plotOwner.set(p, id);
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
function send(res, code, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type, authorization',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  }, extraHeaders || {}));
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > MAX_BODY) { reject(new Error('too-large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { reject(new Error('bad-json')); } });
    req.on('error', reject);
  });
}
function cleanText(s, max) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
function clampNum(v, a, b) { v = Number(v); if (!isFinite(v)) return a; return v < a ? a : (v > b ? b : v); }
function isHexColor(c) { return typeof c === 'string' && /^#[0-9a-fA-F]{6}$/.test(c); }
function nowMs() { return Date.now(); }
function xOf(i) { return i % WORLD_W; }
function yOf(i) { return Math.floor(i / WORLD_W); }
function inBounds(x, y) { return x >= 0 && y >= 0 && x < WORLD_W && y < WORLD_H; }
function neighbors8(i) {
  const x = xOf(i), y = yOf(i), out = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    if (!dx && !dy) continue;
    const nx = x + dx, ny = y + dy;
    if (inBounds(nx, ny)) out.push(ny * WORLD_W + nx);
  }
  return out;
}

// ---------------------------------------------------------------------
// Telegram initData validation (HMAC-SHA256)
// ---------------------------------------------------------------------
function verifyInitData(initData) {
  if (!BOT_TOKEN || typeof initData !== 'string' || !initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const keys = Array.from(params.keys()).sort();
    const dataCheck = keys.map(k => k + '=' + params.get(k)).join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dataCheck).digest('hex');
    const a = Buffer.from(calc, 'hex'), b = Buffer.from(hash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const authDate = Number(params.get('auth_date') || 0);
    if (!authDate || nowMs() / 1000 - authDate > 86400) return null;   // 24h freshness
    const user = JSON.parse(params.get('user') || 'null');
    if (!user || !user.id) return null;
    return { id: 'tg:' + user.id, name: cleanText([user.first_name, user.last_name].filter(Boolean).join(' ') || 'فرمانروا', 24) || 'فرمانروا' };
  } catch (e) { return null; }
}

// ---------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------
const sessions = new Map();   // token -> { id, t }

function newSession(id) {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, { id, t: nowMs() });
  if (sessions.size > 5000) { const first = sessions.keys().next().value; sessions.delete(first); }
  return token;
}
function authOf(req, url, body) {
  let token = url.searchParams.get('token') || '';
  if (!token) {
    const h = req.headers['authorization'] || '';
    if (h.startsWith('Bearer ')) token = h.slice(7);
  }
  if (!token && body && body.token) token = body.token;
  const s = token ? sessions.get(token) : null;
  if (!s) return null;
  const p = state.players[s.id];
  return p ? p : null;
}

// ---------------------------------------------------------------------
// Players
// ---------------------------------------------------------------------
const COLORS = ['#ffd23f', '#5db2ff', '#ff6b5e', '#8fe06a', '#c07cff', '#ffa63d', '#3ddc97', '#ff6ec7', '#7fd0ff', '#f2e6c8'];
function ensurePlayer(id, name) {
  let p = state.players[id];
  if (!p) {
    const n = Object.keys(state.players).length;
    p = state.players[id] = {
      id: id, name: cleanText(name || 'فرمانروا', 24) || 'فرمانروا', color: COLORS[n % COLORS.length], title: '',
      home: -1, plots: [], power: 0, defense: 0, level: 1, lastSeen: nowMs(), joined: nowMs(), attacksWon: 0, attacksLost: 0, online: false
    };
  }
  if (name) p.name = cleanText(name, 24) || p.name;
  p.lastSeen = nowMs();
  return p;
}
function isOnline(p) { return nowMs() - p.lastSeen < ONLINE_MS; }
function publicPlayer(p) {
  return { id: p.id, name: p.name, color: p.color, title: p.title || '', power: Math.round(p.power || 0), land: p.plots.length, home: p.home, plots: p.plots.slice(), level: p.level || 1, online: isOnline(p), lastSeen: p.lastSeen, attacksWon: p.attacksWon || 0, attacksLost: p.attacksLost || 0 };
}
function worldPayload() {
  const players = Object.values(state.players).map(publicPlayer);
  return { ok: true, version: VERSION, serverTime: nowMs(), worldSize: WORLD_N, players: players, dragon: publicDragon(), stats: { players: players.length, online: players.filter(p => p.online).length } };
}

// ---------------------------------------------------------------------
// Dragon (shared world boss)
// ---------------------------------------------------------------------
function tickDragon() {
  const d = state.dragon;
  if (!d.alive && d.respawnAt && nowMs() >= d.respawnAt) {
    d.alive = true; d.hp = d.maxHp; d.respawnAt = 0; d.contrib = {}; d.killedBy = ''; scheduleSave(); broadcastWorld();
  }
}
function publicDragon() {
  tickDragon();
  const d = state.dragon;
  const contrib = Object.keys(d.contrib).map(id => ({ id: id, name: d.contrib[id].name, dmg: d.contrib[id].dmg })).sort((a, b) => b.dmg - a.dmg).slice(0, 12);
  return { hp: Math.max(0, Math.round(d.hp)), maxHp: d.maxHp, lvl: d.lvl, alive: d.alive, respawnAt: d.respawnAt, respawnIn: d.alive ? 0 : Math.max(0, Math.ceil((d.respawnAt - nowMs()) / 1000)), killedBy: d.killedBy || '', kills: d.kills || 0, contrib: contrib };
}

// ---------------------------------------------------------------------
// Events + SSE
// ---------------------------------------------------------------------
const sseClients = new Set();   // { res, id }
let broadcastTimer = null;

function pushEvent(to, type, text) {
  state.events.push({ seq: ++state.seq, to: to, type: type, text: text, t: nowMs() });
  if (state.events.length > 600) state.events.splice(0, state.events.length - 600);
  for (const c of sseClients) {
    if (to === '*' || c.id === to) sseSend(c, 'event', { seq: state.seq, type: type, text: text, t: nowMs() });
  }
  scheduleSave();
}
function sseSend(client, event, data) {
  try { client.res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); } catch (e) { /* dropped below */ }
}
function broadcastWorld() {
  if (!sseClients.size) return;
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    if (!sseClients.size) return;
    const payload = worldPayload();
    for (const c of sseClients) sseSend(c, 'world', payload);
  }, 250);
}

// ---------------------------------------------------------------------
// Plot rules
// ---------------------------------------------------------------------
// Try to add `plot` to player `p`. Returns { ok } or { ok:false, reason, owner? }.
function tryAssign(p, plot, growingSet) {
  if (!Number.isInteger(plot) || plot < 0 || plot >= WORLD_N) return { ok: false, reason: 'bad-plot' };
  const owner = plotOwner.get(plot);
  if (owner && owner !== p.id) return { ok: false, reason: 'taken', owner: (state.players[owner] && state.players[owner].name) || '' };
  if (owner === p.id) return { ok: true, already: true };
  // adjacency: must touch the player's territory (after the plots accepted so far in this batch).
  // The very first plot of a brand-new player is always allowed (it becomes their capital).
  let adjacent = false;
  for (const n of neighbors8(plot)) if (growingSet.has(n)) { adjacent = true; break; }
  if (!adjacent && growingSet.size === 0 && (p.home < 0 || plot === p.home)) adjacent = true;
  if (!adjacent) return { ok: false, reason: 'not-adjacent' };
  return { ok: true };
}
function applySync(p, incoming) {
  const cur = new Set(p.plots);
  const next = new Set();
  const accepted = [], rejected = [];
  // 1) removals (plots no longer in the incoming list)
  for (const old of p.plots) if (incoming.indexOf(old) < 0) { plotOwner.delete(old); cur.delete(old); }
  // 2) keeps
  for (const plot of incoming) if (cur.has(plot)) { next.add(plot); accepted.push(plot); }
  // 3) additions, validated sequentially
  for (const plot of incoming) {
    if (next.has(plot)) continue;
    if (next.size >= MAX_PLOTS) { rejected.push({ plot: plot, reason: 'too-many' }); continue; }
    const r = tryAssign(p, plot, next);
    if (r.ok) { next.add(plot); plotOwner.set(plot, p.id); accepted.push(plot); }
    else rejected.push({ plot: plot, reason: r.reason, owner: r.owner });
  }
  p.plots = Array.from(next);
  if (Number.isInteger(p.home) && p.plots.indexOf(p.home) < 0) p.home = p.plots.length ? p.plots[0] : -1;
  return { accepted: accepted, rejected: rejected };
}
function recomputePlayer(p, body) {
  if (body) {
    if (body.name) p.name = cleanText(body.name, 24) || p.name;
    if (isHexColor(body.color)) p.color = body.color;
    if (typeof body.title === 'string') p.title = cleanText(body.title, 32);
    if (Number.isInteger(body.home) && body.home >= 0 && body.home < WORLD_N) p.home = body.home;
    // only overwrite stats that were actually sent (a plain /api/claim must not zero them)
    if (body.power !== undefined) p.power = clampNum(body.power, 0, 1e7);
    if (body.defense !== undefined) p.defense = clampNum(body.defense, 0, 1e7);
    if (body.level !== undefined) p.level = Math.round(clampNum(body.level, 1, 99));
  }
  p.lastSeen = nowMs();
}

// ---------------------------------------------------------------------
// Rate limits (simple in-memory)
// ---------------------------------------------------------------------
const lastAct = new Map();   // key -> timestamp
function rateOk(key, ms) {
  const t = nowMs();
  if (lastAct.has(key) && t - lastAct.get(key) < ms) return false;
  lastAct.set(key, t);
  if (lastAct.size > 20000) lastAct.clear();
  return true;
}

// ---------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------
async function handleApi(req, res, url) {
  const p = url.pathname;
  if (req.method === 'OPTIONS') { send(res, 204, {}); return; }
  if (p === '/api/health' && req.method === 'GET') {
    const players = Object.values(state.players);
    send(res, 200, { ok: true, name: 'pixel-empire', version: VERSION, time: nowMs(), players: players.length, online: players.filter(isOnline).length, dragon: { alive: state.dragon.alive, hp: Math.round(state.dragon.hp), maxHp: state.dragon.maxHp, lvl: state.dragon.lvl }, guests: ALLOW_GUESTS, telegram: !!BOT_TOKEN });
    return;
  }
  let body = {};
  if (req.method === 'POST') {
    try { body = await readBody(req); } catch (e) { send(res, 400, { ok: false, error: e.message }); return; }
  }
  // ---- auth ----
  if (p === '/api/auth' && req.method === 'POST') {
    let who = null, mode = '';
    if (body.initData) { who = verifyInitData(body.initData); mode = 'telegram'; }
    if (!who && body.devId && ALLOW_GUESTS) {
      const devId = cleanText(body.devId, 48);
      if (devId.length >= 3) { who = { id: 'dev:' + devId, name: cleanText(body.name || 'فرمانروا', 24) || 'فرمانروا' }; mode = 'guest'; }
    }
    if (!who) { send(res, 401, { ok: false, error: BOT_TOKEN ? 'auth-failed' : 'guest-disabled', message: BOT_TOKEN && !ALLOW_GUESTS ? 'این سرور فقط از داخل تلگرام در دسترس است.' : 'احراز هویت ناموفق بود.' }); return; }
    const pl = ensurePlayer(who.id, who.name);
    const token = newSession(who.id);
    broadcastWorld();
    send(res, 200, { ok: true, token: token, mode: mode, player: { id: pl.id, name: pl.name, color: pl.color } });
    return;
  }
  // ---- everything else needs a session ----
  const me = authOf(req, url, body);
  if (!me) { send(res, 401, { ok: false, error: 'unauthorized' }); return; }
  me.lastSeen = nowMs();

  if (p === '/api/world' && req.method === 'GET') { send(res, 200, worldPayload()); return; }

  if (p === '/api/sync' && req.method === 'POST') {
    if (!Array.isArray(body.plots)) { send(res, 400, { ok: false, error: 'plots-required' }); return; }
    const incoming = [];
    const seen = new Set();
    for (const v of body.plots) { const n = Number(v); if (Number.isInteger(n) && n >= 0 && n < WORLD_N && !seen.has(n)) { seen.add(n); incoming.push(n); } }
    recomputePlayer(me, body);
    const r = applySync(me, incoming);
    scheduleSave();
    broadcastWorld();
    send(res, 200, { ok: true, accepted: r.accepted, rejected: r.rejected, world: worldPayload() });
    return;
  }
  if (p === '/api/claim' && req.method === 'POST') {
    const plot = Number(body.plot);
    if (!Number.isInteger(plot) || plot < 0 || plot >= WORLD_N) { send(res, 400, { ok: false, error: 'bad-plot' }); return; }
    recomputePlayer(me, body);
    const grow = new Set(me.plots);
    const r = tryAssign(me, plot, grow);
    if (!r.ok) { send(res, 200, { ok: false, plot: plot, reason: r.reason, owner: r.owner || '', world: worldPayload() }); return; }
    if (!r.already) {
      if (me.plots.length >= MAX_PLOTS) { send(res, 200, { ok: false, plot: plot, reason: 'too-many', world: worldPayload() }); return; }
      me.plots.push(plot); plotOwner.set(plot, me.id); state.stats.claims++;
    }
    if (me.home < 0) me.home = plot;
    scheduleSave(); broadcastWorld();
    send(res, 200, { ok: true, plot: plot, world: worldPayload() });
    return;
  }
  if (p === '/api/leaderboard' && req.method === 'GET') {
    const rows = Object.values(state.players).sort((a, b) => (b.power || 0) - (a.power || 0)).map((pl, i) => ({ rank: i + 1, id: pl.id, name: pl.name, color: pl.color, title: pl.title || '', power: Math.round(pl.power || 0), land: pl.plots.length, level: pl.level || 1, online: isOnline(pl) }));
    send(res, 200, { ok: true, rows: rows, total: rows.length });
    return;
  }
  if (p === '/api/chat' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    send(res, 200, { ok: true, seq: state.seq, messages: state.chat.filter(m => m.seq > since).slice(-60) });
    return;
  }
  if (p === '/api/chat' && req.method === 'POST') {
    const text = cleanText(body.text, 180);
    if (text.length < 1) { send(res, 400, { ok: false, error: 'empty' }); return; }
    if (!rateOk('chat:' + me.id, 1500)) { send(res, 429, { ok: false, error: 'rate-limit' }); return; }
    const msg = { seq: ++state.seq, id: me.id, name: me.name, color: me.color, text: text, t: nowMs() };
    state.chat.push(msg);
    if (state.chat.length > 200) state.chat.splice(0, state.chat.length - 200);
    state.stats.messages++;
    for (const c of sseClients) sseSend(c, 'chat', msg);
    scheduleSave();
    send(res, 200, { ok: true, message: msg, seq: state.seq });
    return;
  }
  if (p === '/api/events' && req.method === 'GET') {
    const since = Number(url.searchParams.get('since') || 0);
    send(res, 200, { ok: true, seq: state.seq, events: state.events.filter(e => e.seq > since && (e.to === '*' || e.to === me.id)).slice(-40) });
    return;
  }
  if (p === '/api/attack' && req.method === 'POST') {
    const target = state.players[String(body.targetId || '')];
    const plot = Number(body.plot);
    if (!target) { send(res, 404, { ok: false, error: 'no-target' }); return; }
    if (target.id === me.id) { send(res, 400, { ok: false, error: 'self' }); return; }
    if (!target.plots.includes(plot)) { send(res, 200, { ok: false, error: 'not-owned', message: 'این زمین دیگر در اختیار آن بازیکن نیست.' }); return; }
    if (!neighbors8(plot).some(n => me.plots.includes(n))) { send(res, 200, { ok: false, error: 'not-adjacent', message: 'برای حمله باید زمینی مجاور زمین هدف داشته باشی.' }); return; }
    if (!rateOk('attack:' + me.id, 8000)) { send(res, 429, { ok: false, error: 'rate-limit', message: 'سپاه در حال استراحت است؛ چند لحظه بعد دوباره تلاش کن.' }); return; }
    const rnd = () => crypto.randomInt(0, 1000) / 1000;
    const atk = Math.round((me.power || 0) * 0.55 + (me.level || 1) * 2 + 10 + rnd() * 20);
    const def = Math.round((target.defense || 0) * 0.55 + 12 + rnd() * 15);
    const win = atk > def;
    state.stats.attacks++;
    let text;
    if (win) {
      target.plots = target.plots.filter(x => x !== plot);
      if (target.plots.length && target.home === plot) target.home = target.plots[0];
      if (!target.plots.length) { target.home = -1; plotOwner.delete(plot); }
      me.plots.push(plot); plotOwner.set(plot, me.id);
      if (me.home < 0) me.home = plot;
      me.attacksWon++; target.attacksLost++;
      text = me.name + ' به قلمرو تو حمله کرد و زمین (' + (xOf(plot) + 1) + '، ' + (yOf(plot) + 1) + ') را گرفت. (قدرت حمله ' + atk + ' در برابر دفاع ' + def + ')';
      pushEvent(target.id, 'attack', text);
    } else {
      me.attacksLost++; target.attacksWon++;
      text = me.name + ' به قلمرو تو حمله کرد و شکست خورد. (قدرت حمله ' + atk + ' در برابر دفاع ' + def + ')';
      pushEvent(target.id, 'defense', text);
    }
    scheduleSave(); broadcastWorld();
    send(res, 200, { ok: true, win: win, plot: plot, attack: atk, defense: def, targetId: target.id, targetName: target.name, text: text, world: worldPayload() });
    return;
  }
  if (p === '/api/dragon' && req.method === 'GET') { send(res, 200, { ok: true, dragon: publicDragon() }); return; }
  if (p === '/api/dragon/attack' && req.method === 'POST') {
    tickDragon();
    const d = state.dragon;
    if (!d.alive) { send(res, 200, { ok: false, reason: 'dead', dragon: publicDragon() }); return; }
    if (!rateOk('dragon:' + me.id, 2500)) { send(res, 429, { ok: false, error: 'rate-limit', message: 'اژدها هنوز از ضربه قبلی در امان است؛ کمی صبر کن.' }); return; }
    const dmg = Math.round(clampNum(body.dmg, 1, 5000));
    d.hp = Math.max(0, d.hp - dmg);
    if (!d.contrib[me.id]) d.contrib[me.id] = { name: me.name, dmg: 0 };
    d.contrib[me.id].dmg += dmg; d.contrib[me.id].name = me.name;
    state.stats.dragonHits++;
    let slain = false;
    if (d.hp <= 0) {
      slain = true; d.alive = false; d.killedBy = me.name; d.killedAt = nowMs(); d.respawnAt = nowMs() + DRAGON_RESPAWN_MS; d.kills = (d.kills || 0) + 1;
      d.lvl += 1; d.maxHp = Math.round(d.maxHp * 1.25);
      pushEvent('*', 'dragon', me.name + ' اژدهای کهن (سطح ' + (d.lvl - 1) + ') را از پای درآورد!');
    }
    scheduleSave(); broadcastWorld();
    const rank = publicDragon().contrib.findIndex(c => c.id === me.id) + 1;
    send(res, 200, { ok: true, slain: slain, dmg: dmg, rank: rank, dragon: publicDragon(), world: worldPayload() });
    return;
  }
  // ================= v5: leagues + co-op raid rooms =================
  function tierOf(pts) { return pts >= 850 ? 4 : pts >= 500 ? 3 : pts >= 260 ? 2 : pts >= 100 ? 1 : 0; }
  function leagueRows() {
    const rows = [];
    for (const id in state.leagues) {
      const lg = state.leagues[id], pl = state.players[id];
      rows.push({ id: id, name: pl ? pl.name : (lg.name || 'فرمانروا'), color: pl ? pl.color : '#ffd23f', pts: lg.pts || 0, tier: lg.tier || 0, w: lg.w || 0, l: lg.l || 0, online: pl ? isOnline(pl) : false });
    }
    rows.sort((a, b) => b.pts - a.pts);
    rows.forEach((r, i) => { r.rank = i + 1; });
    return rows;
  }
  function raidPublic(room, viewerId) {
    if (!room) return null;
    return { code: room.code, boss: room.boss, size: room.size, hp: Math.max(0, Math.round(room.hp)), maxHp: room.maxHp, round: room.round, maxRound: room.maxRound, state: room.state, phase: room.phase || 0,
      members: room.members.map(m => ({ id: m.id, name: m.name, role: m.role, dmg: Math.round(m.dmg), me: !!viewerId && m.id === viewerId })), log: room.log.slice(-12) };
  }
  function raidBroadcast(room) { for (const c of sseClients) sseSend(c, 'raid', { room: raidPublic(room, c.id) }); }
  function raidPhase(hp, maxHp) { const r = hp / Math.max(1, maxHp); return r > 0.66 ? 0 : (r > 0.33 ? 1 : 2); }
  function tickRaids() {
    const now = nowMs(); let changed = false;
    for (const code in state.raids) {
      const room = state.raids[code];
      if (room.state === 'active' && now - (room.updated || now) > 20 * 60000) { room.state = 'lost'; room.log.push({ t: now, text: 'رِید به دلیل بی‌فعالیتی بسته شد.' }); changed = true; }
      if (now - (room.updated || now) > 6 * 3600000) { delete state.raids[code]; changed = true; }
    }
    if (changed) scheduleSave();
  }
  if (p === '/api/league' && req.method === 'GET') { send(res, 200, { ok: true, season: state.season, rows: leagueRows() }); return; }
  if (p === '/api/league/report' && req.method === 'POST') {
    let lg = state.leagues[me.id];
    if (!lg) lg = state.leagues[me.id] = { pts: 0, best: 0, tier: 0, w: 0, l: 0, name: me.name };
    lg.pts = Math.round(clampNum(body.pts, 0, 3000)); lg.tier = tierOf(lg.pts); lg.name = me.name;
    if (lg.pts > (lg.best || 0)) lg.best = lg.pts;
    if (body.win === true) lg.w = (lg.w || 0) + 1; else if (body.win === false) lg.l = (lg.l || 0) + 1;
    scheduleSave();
    const rows = leagueRows().slice(0, 20);
    for (const c of sseClients) sseSend(c, 'league', { season: state.season, rows: rows });
    send(res, 200, { ok: true, league: lg, rows: rows });
    return;
  }
  if (p === '/api/raid' && req.method === 'GET') {
    const room = state.raids[String(url.searchParams.get('code') || '').toUpperCase()];
    if (!room) { send(res, 404, { ok: false, error: 'no-room' }); return; }
    send(res, 200, { ok: true, room: raidPublic(room, me.id) });
    return;
  }
  if (p === '/api/raid/create' && req.method === 'POST') {
    let code = cleanText(body.code || '', 6).toUpperCase();
    if (!/^[A-Z0-9]{6}$/.test(code) || state.raids[code]) { code = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6); while (state.raids[code]) code = crypto.randomBytes(4).toString('hex').toUpperCase().slice(0, 6); }
    const boss = body.boss === 'dead' ? 'dead' : 'egg';
    const size = Math.round(clampNum(body.size, 4, 8));
    const maxHp = Math.round(clampNum(body.maxHp, 200, 40000));
    const room = state.raids[code] = { code: code, boss: boss, size: size, maxHp: maxHp, hp: maxHp, round: 0, maxRound: 14, state: 'active', phase: 0, host: me.id, created: nowMs(), updated: nowMs(),
      members: [{ id: me.id, name: me.name, role: 'shield', dmg: 0 }], log: [{ t: nowMs(), text: me.name + ' رِید را ساخت (' + size + ' نفر). کد دعوت: ' + code }] };
    scheduleSave(); raidBroadcast(room);
    send(res, 200, { ok: true, room: raidPublic(room, me.id) });
    return;
  }
  if (p === '/api/raid/join' && req.method === 'POST') {
    const room = state.raids[cleanText(body.code || '', 6).toUpperCase()];
    if (!room) { send(res, 404, { ok: false, error: 'no-room', message: 'اتاقی با این کد پیدا نشد.' }); return; }
    if (room.state !== 'active') { send(res, 200, { ok: false, error: 'ended', message: 'این رِید تمام شده است.' }); return; }
    if (!room.members.some(m => m.id === me.id)) {
      if (room.members.length >= room.size) { send(res, 200, { ok: false, error: 'full', message: 'ظرفیت این رِید پر است.' }); return; }
      room.members.push({ id: me.id, name: me.name, role: 'shield', dmg: 0 });
      room.log.push({ t: nowMs(), text: me.name + ' به رِید پیوست.' });
      room.updated = nowMs(); scheduleSave(); raidBroadcast(room);
    }
    send(res, 200, { ok: true, room: raidPublic(room, me.id) });
    return;
  }
  if (p === '/api/raid/attack' && req.method === 'POST') {
    const room = state.raids[cleanText(body.code || '', 6).toUpperCase()];
    if (!room) { send(res, 404, { ok: false, error: 'no-room' }); return; }
    if (room.state !== 'active') { send(res, 200, { ok: false, error: 'ended', room: raidPublic(room, me.id) }); return; }
    if (!rateOk('raid:' + me.id, 2500)) { send(res, 429, { ok: false, error: 'rate-limit', message: 'نوبت بعدی چند لحظه دیگر است.' }); return; }
    const role = ['shield', 'bow', 'cav'].indexOf(body.role) >= 0 ? body.role : 'shield';
    const dmg = Math.round(clampNum(body.dmg, 1, 5000));
    let mem = room.members.find(m => m.id === me.id);
    if (!mem) { mem = { id: me.id, name: me.name, role: role, dmg: 0 }; room.members.push(mem); }
    mem.role = role; mem.dmg += dmg;
    const ph = raidPhase(room.hp, room.maxHp);
    room.hp = Math.max(0, room.hp - dmg);
    room.round += 1;
    room.log.push({ t: nowMs(), text: 'راند ' + room.round + ': ' + me.name + ' با نقش ' + ({ shield: 'سپر', bow: 'کمان', cav: 'سواره' }[role] || role) + ' ضربه ' + dmg + ' زد.' });
    if (room.hp > 0) {
      for (let i = 0; i < room.members.length; i++) {
        const m = room.members[i]; if (m.id === me.id) continue;
        const ad = Math.round((14 + room.size * 3) * (0.9 + ((room.code.charCodeAt(i % 6) + room.round * 7 + i * 13) % 100) / 400));
        room.hp = Math.max(0, room.hp - ad); m.dmg += ad;
        if (room.hp <= 0) { room.log.push({ t: nowMs(), text: m.name + ' ضربه نهایی را زد!' }); break; }
      }
    }
    const np = raidPhase(room.hp, room.maxHp);
    if (np !== ph) { room.phase = np; room.log.push({ t: nowMs(), text: 'فاز ' + (np + 1) + ' آغاز شد!' }); }
    if (room.hp <= 0) { room.state = 'won'; room.log.push({ t: nowMs(), text: 'رِید با پیروزی تمام شد!' }); pushEvent('*', 'raid', me.name + ' رِید «' + (room.boss === 'egg' ? 'تخم اژدا' : 'لشکر مردگان') + '» را به پایان رساند!'); }
    else if (room.round >= room.maxRound) { room.state = 'lost'; room.log.push({ t: nowMs(), text: 'رِید شکست خورد.' }); }
    room.updated = nowMs(); scheduleSave(); raidBroadcast(room); broadcastWorld();
    send(res, 200, { ok: true, room: raidPublic(room, me.id) });
    return;
  }
  if (p === '/api/raid/leave' && req.method === 'POST') {
    const room = state.raids[cleanText(body.code || '', 6).toUpperCase()];
    if (room) { room.members = room.members.filter(m => m.id !== me.id); room.updated = nowMs(); if (!room.members.length) delete state.raids[room.code]; scheduleSave(); raidBroadcast(room); }
    send(res, 200, { ok: true });
    return;
  }
  if (p === '/api/stream' && req.method === 'GET') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive',
      'Access-Control-Allow-Origin': '*', 'X-Accel-Buffering': 'no'
    });
    res.write('retry: 4000\n\n');
    const client = { res: res, id: me.id };
    sseClients.add(client);
    sseSend(client, 'hello', { seq: state.seq, world: worldPayload() });
    const hb = setInterval(() => { try { res.write(': ping ' + nowMs() + '\n\n'); } catch (e) { /* ignore */ } }, 20000);
    req.on('close', () => { clearInterval(hb); sseClients.delete(client); });
    return;
  }
  send(res, 404, { ok: false, error: 'unknown-endpoint' });
}

// ---------------------------------------------------------------------
// Static files
// ---------------------------------------------------------------------
const MIME = { '.html': 'text/html; charset=utf-8', '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.json': 'application/json; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml', '.zip': 'application/zip' };
function serveStatic(req, res, url) {
  let rel = decodeURIComponent(url.pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(STATIC_DIR, rel));
  if (!file.startsWith(STATIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      if (rel === '/index.html') { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('index.html not found. Set STATIC_DIR to the folder that contains it.'); return; }
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('not found'); return;
    }
    const ext = path.extname(file).toLowerCase();
    if (ext === '.html') {
      // Inject the same-origin server hint so the game auto-connects when served by this server
      // (static hosts serve the file untouched and never trigger a probe).
      fs.readFile(file, 'utf8', (e2, html) => {
        if (e2) { res.writeHead(500); res.end('read error'); return; }
        const marker = '<script>window.__PIXEL_EMPIRE_SERVER__=' + JSON.stringify('') + '||location.origin;</script>';
        const out = html.includes('window.__PIXEL_EMPIRE_SERVER__=') ? html : html.replace('</head>', marker + '</head>');
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': Buffer.byteLength(out), 'Cache-Control': 'no-cache', 'Access-Control-Allow-Origin': '*' });
        res.end(out);
      });
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': rel === '/index.html' ? 'no-cache' : 'public, max-age=300', 'Access-Control-Allow-Origin': '*' });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------
// ================= v5: in-process scheduler (raid rooms, dragon respawn, league season rollover) =================
let leagueSeason = Math.floor(Date.now() / (30 * 86400000));
function startLeagueSeason() {
  if (!state.season) state.season = leagueSeason;
  if (state.season !== leagueSeason) {
    try {
      const f = path.join(path.dirname(DATA_FILE), 'data-league-s' + state.season + '.json');
      fs.writeFileSync(f, JSON.stringify({ season: state.season, archivedAt: nowMs(), leagues: state.leagues }));
      console.log('[league] season ' + state.season + ' archived to ' + f);
    } catch (e) { console.error('[league] archive failed:', e.message); }
    state.leagues = {}; state.season = leagueSeason; scheduleSave();
    for (const c of sseClients) sseSend(c, 'league', { season: state.season, rows: [] });
  }
}
function schedTick() { try { tickDragon(); tickRaids(); startLeagueSeason(); } catch (e) { console.error('[sched]', e && e.message); } }
const server = http.createServer((req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch (e) { res.writeHead(400); res.end('bad request'); return; }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch(err => { console.error('[api]', err && err.message); try { send(res, 500, { ok: false, error: 'server-error' }); } catch (e) { /* ignore */ } });
    return;
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  serveStatic(req, res, url);
});

loadState();
tickDragon();
setInterval(schedTick, 2500);
startLeagueSeason();
server.listen(PORT, HOST, () => {
  console.log('Pixel Empire server ' + VERSION + ' listening on http://' + HOST + ':' + PORT);
  console.log('  static dir : ' + STATIC_DIR);
  console.log('  data file  : ' + DATA_FILE);
  console.log('  telegram   : ' + (BOT_TOKEN ? 'BOT_TOKEN set (HMAC validation on)' : 'no BOT_TOKEN -> guest/dev auth only'));
  console.log('  guests     : ' + (ALLOW_GUESTS ? 'allowed' : 'disabled'));
});
process.on('SIGINT', () => { saveNow(); process.exit(0); });
process.on('SIGTERM', () => { saveNow(); process.exit(0); });
