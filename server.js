'use strict';
/*
 * Melhores do Ano 2026
 * Servidor único, sem banco de dados. Sincronização em tempo real via SSE.
 *
 * Voto secreto: o servidor guarda quem votou em quem apenas para impedir voto
 * duplo e contar. Nenhum payload enviado aos clientes (telão ou celulares)
 * contém essa relação. O telão recebe só contagens e o resultado revelado.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
let QRCode = null;
try { QRCode = require('qrcode'); } catch (e) { console.warn('Pacote "qrcode" ausente. Rode: npm install'); }
const CATEGORIES = require('./categories');
const MODES = { natal2: 'Natal 2', zicasados: 'Zicasados' };
const modeOf = c => c.mode || 'natal2';
const modeCategories = mode => CATEGORIES.filter(c => modeOf(c) === mode);
const defaultEnabled = mode => modeCategories(mode).map(c => c.id);

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MAX_PLAYERS = 80;
const VOTING_MS = Number(process.env.VOTING_MS) || 45000;
const TEST_CAT = { id: '__teste__', title: 'Rodada de teste', emoji: '🧪', desc: 'Quem escolheria a melhor playlist para a festa? Esta rodada não vale pontos.' };
const REVEAL_DELAY = Number(process.env.REVEAL_DELAY) || 3400; // suspense antes do vencedor

/* ---------- estado ---------- */
function freshState(hostKey) {
  return {
    hostKey,
    phase: 'lobby',            // lobby | voting | reveal | final
    catIdx: -1,
    votingDeadline: null,
    playlist: [],              // ids das categorias desta rodada, em ordem
    mode: 'natal2',
    enabled: defaultEnabled('natal2'),
    enabledByMode: { natal2: defaultEnabled('natal2'), zicasados: defaultEnabled('zicasados') },
    allowSelfVote: false,
    players: {},               // id -> {id, token, name, photo(base64), ver}
    order: [],                 // ids na ordem de entrada
    votes: {},                 // catId -> { voterId: candidateId }  (nunca enviado aos clientes)
    results: {},               // catId -> { entries:[{id,n}], total, winners:[id] }
    finalStep: 0,
    revealShown: false
  };
}

let S;
function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    S = Object.assign(freshState(raw.hostKey), raw);
    // Preserva a seleção anterior ao introduzir os modos.
    if (!Object.hasOwn(MODES, S.mode)) S.mode = 'natal2';
    S.enabledByMode = Object.fromEntries(Object.keys(MODES).map(mode => [
      mode, Array.isArray(raw.enabledByMode?.[mode]) ? raw.enabledByMode[mode] : defaultEnabled(mode)
    ]));
    if (Array.isArray(raw.enabled)) S.enabledByMode[S.mode] = raw.enabled;
  } catch (e) {
    S = freshState(null);
  }
  if (process.env.HOST_KEY) S.hostKey = process.env.HOST_KEY;
  if (!S.hostKey) S.hostKey = crypto.randomBytes(4).toString('hex');
  const known = new Set([...CATEGORIES.map(c => c.id), TEST_CAT.id]);
  S.allowSelfVote = false;
  if (!Object.hasOwn(MODES, S.mode)) S.mode = 'natal2';
  for (const mode of Object.keys(MODES)) {
    const allowed = new Set(defaultEnabled(mode));
    S.enabledByMode[mode] = (S.enabledByMode[mode] || []).filter(id => allowed.has(id));
  }
  S.enabled = S.enabledByMode[S.mode].slice();
  S.playlist = S.playlist.filter(id => known.has(id));
  if (S.phase === 'reveal') S.revealShown = true;
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = STATE_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(S));
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) { console.error('Falha ao salvar:', e.message); }
  }, 250);
}

/* ---------- helpers ---------- */
function httpErr(status, msg) { const e = new Error(msg); e.status = status; return e; }
const catById = id => id === TEST_CAT.id ? TEST_CAT : CATEGORIES.find(c => c.id === id);
const currentCat = () => (S.catIdx >= 0 ? catById(S.playlist[S.catIdx]) || null : null);
const catPublic = (c, idx) => ({ id: c.id, num: idx + 1, total: S.playlist.length, title: c.title, desc: c.desc, emoji: c.emoji, test: c.id === TEST_CAT.id });
const pub = p => ({ id: p.id, name: p.name, ver: p.ver });

function hashStr(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
function rng(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled(arr, seedStr) {
  const a = arr.slice(); const r = rng(hashStr(seedStr));
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

function computeResult(catId) {
  const v = S.votes[catId] || {};
  const tally = {};
  for (const voter in v) { if (S.players[v[voter]]) tally[v[voter]] = (tally[v[voter]] || 0) + 1; }
  const entries = Object.entries(tally).map(([id, n]) => ({ id, n })).sort((a, b) => b.n - a.n);
  const total = entries.reduce((s, e) => s + e.n, 0);
  const max = entries.length ? entries[0].n : 0;
  const winners = max ? entries.filter(e => e.n === max).map(e => e.id) : [];
  return { entries, total, winners };
}

function resultView(catId) {
  const r = S.results[catId];
  if (!r) return null;
  const mapE = e => ({ ...pub(S.players[e.id]), n: e.n, pct: r.total ? Math.round(e.n * 100 / r.total) : 0 });
  const winners = r.winners.filter(id => S.players[id]).map(id => mapE(r.entries.find(e => e.id === id)));
  const others = r.entries.filter(e => !r.winners.includes(e.id) && S.players[e.id]).slice(0, 4).map(mapE);
  return { total: r.total, winners, others };
}

function ranking() {
  const stats = {};
  S.order.forEach(id => { stats[id] = { id, wins: 0, votes: 0, cats: [] }; });
  for (const catId of S.playlist) {
    if (catId === TEST_CAT.id) continue;
    const r = S.results[catId]; if (!r) continue;
    r.entries.forEach(e => { if (stats[e.id]) stats[e.id].votes += e.n; });
    r.winners.forEach(id => { if (stats[id]) { stats[id].wins++; stats[id].cats.push(catId); } });
  }
  return Object.values(stats).sort((a, b) =>
    b.wins - a.wins || b.votes - a.votes || S.players[a.id].name.localeCompare(S.players[b.id].name, 'pt-BR'));
}
const podiumSize = () => Math.min(3, S.order.length);

function finalView() {
  const ranked = ranking(); const n = podiumSize(); const step = S.finalStep;
  const podium = ranked.slice(0, n).map((r, i) => ({
    rank: i + 1, ...pub(S.players[r.id]), wins: r.wins, votes: r.votes,
    cats: r.cats.map(id => { const c = catById(id); return { title: c.title, emoji: c.emoji }; })
  })).filter(x => x.rank > n - step);
  const out = { podium, podiumSize: n };
  if (step >= n) {
    out.allWinners = S.playlist.filter(id => id !== TEST_CAT.id).map((id, i) => {
      const c = catById(id); const r = S.results[id];
      return { num: i + 1, title: c.title, emoji: c.emoji, winners: (r ? r.winners : []).filter(w => S.players[w]).map(w => pub(S.players[w])) };
    });
  }
  return out;
}

/* ---------- visões enviadas aos clientes ---------- */
function hostView() {
  const cat = currentCat();
  const v = cat ? (S.votes[cat.id] || {}) : {};
  const players = S.order.map(id => { const p = S.players[id]; return { ...pub(p), voted: !!v[id] }; });
  const voted = players.filter(p => p.voted).length;
  const out = {
    role: 'host', phase: S.phase, votingDeadline: S.votingDeadline, serverNow: Date.now(), total: players.length, voted, players,
    allVoted: players.length > 0 && voted >= players.length,
    allowSelfVote: S.allowSelfVote,
    mode: S.mode, modes: Object.entries(MODES).map(([id, label]) => ({ id, label })),
    categories: modeCategories(S.mode).map((c, i) => ({ id: c.id, num: i + 1, title: c.title, emoji: c.emoji, enabled: S.enabled.includes(c.id) })),
    enabledCount: S.enabled.length,
    cat: cat ? catPublic(cat, S.catIdx) : null,
    catIdx: S.catIdx, totalCats: S.playlist.length,
    revealShown: S.revealShown, finalStep: S.finalStep
  };
  if (S.phase === 'reveal' && cat) out.result = resultView(cat.id);
  if (S.phase === 'final') Object.assign(out, finalView());
  if (S.phase === 'reveal' && S.revealShown) out.prenda = P.view(null, true);
  return out;
}

function playerView(pid) {
  const me = pid && S.players[pid] ? pub(S.players[pid]) : null;
  const cat = currentCat();
  const out = {
    role: 'player', phase: S.phase, votingDeadline: S.votingDeadline, serverNow: Date.now(), me, total: S.order.length, catIdx: S.catIdx,
    revealShown: S.revealShown, finalStep: S.finalStep,
    cat: cat ? catPublic(cat, S.catIdx) : null, allowSelfVote: S.allowSelfVote
  };
  if (S.phase === 'voting' && cat) {
    const v = S.votes[cat.id] || {};
    out.voted = Object.keys(v).length;
    out.hasVoted = !!(me && v[me.id]);
    if (me && !out.hasVoted) {
      const ids = S.order.filter(id => id !== me.id);
      out.candidates = shuffled(ids, me.id + ':' + cat.id).map(id => pub(S.players[id]));
    }
  }
  if (S.phase === 'reveal' && cat && S.revealShown) out.result = resultView(cat.id);
  if (S.phase === 'final') Object.assign(out, finalView());
  // Só o próprio participante recebe os nomes de quem votou nele.
  const completedIdx = S.phase === 'reveal' && S.revealShown ? S.catIdx :
    (S.phase === 'voting' || S.phase === 'final' ? S.catIdx - (S.phase === 'voting' ? 1 : 0) : -1);
  const completedId = S.playlist[completedIdx];
  if (me && completedId && S.results[completedId]) {
    const c = catById(completedId);
    out.lastVoters = { title: c.title, test: c.id === TEST_CAT.id,
      names: Object.entries(S.votes[completedId] || {}).filter(([, target]) => target === me.id)
        .map(([voter]) => S.players[voter]?.name).filter(Boolean) };
  }
  if (S.phase === 'reveal' && S.revealShown) out.prenda = P.view(pid);
  return out;
}

/* ---------- SSE ---------- */
const clients = new Set();
function send(c, obj) { try { c.res.write('data: ' + JSON.stringify(obj) + '\n\n'); } catch (e) { clients.delete(c); } }
function broadcast() {
  let hv = null;
  for (const c of clients) {
    if (c.kind === 'host') { if (!hv) hv = hostView(); send(c, hv); }
    else send(c, playerView(c.pid));
  }
}
setInterval(() => { for (const c of clients) { try { c.res.write(': ping\n\n'); } catch (e) { clients.delete(c); } } }, 15000);

/* ---------- ações ---------- */
function auth(body) {
  const p = body && S.players[body.pid];
  if (!p || p.token !== body.token) throw httpErr(401, 'Sessão inválida. Recarregue a página.');
  return p;
}

function doJoin(body) {
  if (S.phase !== 'lobby') throw httpErr(403, 'A votação já começou.');
  const name = String(body.name || '').replace(/\s+/g, ' ').trim().slice(0, 24);
  if (!name) throw httpErr(400, 'Digite seu nome.');
  let existing = null;
  if (body.pid && S.players[body.pid] && S.players[body.pid].token === body.token) existing = S.players[body.pid];
  if (S.order.some(id => id !== (existing && existing.id) && S.players[id].name.toLowerCase() === name.toLowerCase()))
    throw httpErr(409, 'Já existe alguém com esse nome. Use um sobrenome ou apelido.');

  let photoB64 = null;
  if (body.photo) {
    const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(body.photo));
    if (!m) throw httpErr(400, 'Foto inválida.');
    const buf = Buffer.from(m[1], 'base64');
    if (buf.length > 600 * 1024 || buf[0] !== 0xFF || buf[1] !== 0xD8 || buf[2] !== 0xFF) throw httpErr(400, 'Foto inválida ou muito grande.');
    photoB64 = m[1];
  }
  if (!existing && !photoB64) throw httpErr(400, 'Tire ou escolha uma foto.');

  let p = existing;
  if (!p) {
    if (S.order.length >= MAX_PLAYERS) throw httpErr(403, 'Sala cheia.');
    const id = crypto.randomBytes(5).toString('hex');
    p = S.players[id] = { id, token: crypto.randomBytes(12).toString('hex'), name, photo: '', ver: '' };
    S.order.push(id);
  }
  p.name = name;
  if (photoB64) { p.photo = photoB64; p.ver = crypto.createHash('md5').update(photoB64).digest('hex').slice(0, 8); }
  return { id: p.id, token: p.token };
}

function doVote(body) {
  const p = auth(body);
  const cat = currentCat();
  if (S.phase !== 'voting' || !cat) throw httpErr(409, 'Essa votação já foi encerrada.');
  if (body.catIdx !== S.catIdx) throw httpErr(409, 'A categoria mudou. Aguarde.');
  if (S.votingDeadline && Date.now() >= S.votingDeadline) throw httpErr(409, 'O tempo de votação terminou.');
  const cand = S.players[body.candidateId];
  if (!cand) throw httpErr(400, 'Candidato inválido.');
  if (cand.id === p.id) throw httpErr(400, 'Não vale votar em você mesmo.');
  const v = S.votes[cat.id] || (S.votes[cat.id] = {});
  if (v[p.id]) return { ok: true };
  v[p.id] = cand.id;
}

function hostAction(action, b) {
  switch (action) {
    case 'start': {
      if (S.phase !== 'lobby') throw httpErr(409, 'Já iniciado.');
      if (S.order.length < 2) throw httpErr(400, 'Precisa de pelo menos 2 pessoas.');
      const list = CATEGORIES.filter(c => S.enabled.includes(c.id)).map(c => c.id);
      if (!list.length) throw httpErr(400, 'Selecione pelo menos uma categoria.');
      S.playlist = [TEST_CAT.id, ...list]; S.catIdx = 0; S.phase = 'voting'; S.votingDeadline = Date.now() + VOTING_MS;
      S.votes = {}; S.results = {}; S.prenda = null; S.finalStep = 0; S.revealShown = false;
      break;
    }
    case 'reveal': {
      const cat = currentCat();
      if (S.phase !== 'voting' || !cat) return;
      if (b.catIdx !== undefined && b.catIdx !== S.catIdx) return;
      const voted = Object.keys(S.votes[cat.id] || {}).length;
      if (!b.force && voted < S.order.length) throw httpErr(400, 'Ainda faltam votos.');
      if (voted < S.order.length && S.votingDeadline && Date.now() < S.votingDeadline)
        throw httpErr(409, 'Aguarde o tempo de votação terminar.');
      S.results[cat.id] = computeResult(cat.id);
      S.phase = 'reveal'; S.revealShown = false;
      const idx = S.catIdx;
      setTimeout(() => {
        if (S.phase === 'reveal' && S.catIdx === idx) { S.revealShown = true; P.begin(); save(); broadcast(); }
      }, REVEAL_DELAY);
      break;
    }
    case 'prenda-skip': {
      if (b.catIdx !== S.catIdx) throw httpErr(409, 'A categoria mudou.');
      P.skip();
      break;
    }
    case 'next': {
      if (S.phase !== 'reveal') return;
      if (!S.revealShown || !P.ready()) throw httpErr(409, 'Aguarde a etapa de prendas terminar.');
      if (b.catIdx !== undefined && b.catIdx !== S.catIdx) return;
      S.prenda = null;
      if (S.catIdx < S.playlist.length - 1) { S.catIdx++; S.phase = 'voting'; S.revealShown = false; S.votingDeadline = Date.now() + VOTING_MS; }
      else { S.phase = 'final'; S.finalStep = 0; S.votingDeadline = null; }
      break;
    }
    case 'finalstep': {
      if (S.phase !== 'final') return;
      if (b.from !== undefined && b.from !== S.finalStep) return;
      if (S.finalStep < podiumSize()) S.finalStep++;
      break;
    }
    case 'remove': {
      if (S.phase !== 'lobby') throw httpErr(409, 'Só dá para remover antes de começar.');
      if (S.players[b.id]) { delete S.players[b.id]; S.order = S.order.filter(id => id !== b.id); }
      break;
    }
    case 'settings': {
      if (S.phase !== 'lobby') throw httpErr(409, 'Só dá para mudar antes de começar.');
      if (b.mode !== undefined) {
        if (!Object.hasOwn(MODES, b.mode)) throw httpErr(400, 'Modo inválido.');
        if (b.mode !== S.mode) {
          S.enabledByMode[S.mode] = S.enabled.slice();
          S.mode = b.mode;
          S.enabled = S.enabledByMode[S.mode].slice();
        }
      }
      if (Array.isArray(b.enabled)) {
        S.enabled = defaultEnabled(S.mode).filter(id => b.enabled.includes(id));
        S.enabledByMode[S.mode] = S.enabled.slice();
      }
      S.allowSelfVote = false;
      break;
    }
    case 'reset': {
      if (b.mode === 'all') {
        const keep = S.hostKey;
        S = freshState(keep);
      } else {
        S.phase = 'lobby'; S.votingDeadline = null; S.catIdx = -1; S.playlist = []; S.votes = {}; S.results = {}; S.prenda = null; S.finalStep = 0; S.revealShown = false;
      }
      break;
    }
    default: throw httpErr(404, 'Ação desconhecida.');
  }
}

/* ---------- rede ---------- */
function lanUrls() {
  if (process.env.PUBLIC_URL) return [process.env.PUBLIC_URL.replace(/\/+$/, '')];
  const found = [];
  const ifs = os.networkInterfaces();
  for (const name in ifs) for (const i of ifs[name]) {
    if (i.family !== 'IPv4' || i.internal) continue;
    const ip = i.address;
    let rank = 3;
    if (ip.startsWith('192.168.')) rank = 0;
    else if (ip.startsWith('10.')) rank = 1;
    else if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) rank = 2;
    else if (ip.startsWith('169.254.')) rank = 4;
    found.push({ ip, rank });
  }
  found.sort((a, b) => a.rank - b.rank);
  const urls = found.map(f => `http://${f.ip}:${PORT}`);
  if (!urls.length) urls.push(`http://localhost:${PORT}`);
  return urls;
}

function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach(s => { const i = s.indexOf('='); if (i > 0) out[s.slice(0, i).trim()] = decodeURIComponent(s.slice(i + 1).trim()); });
  return out;
}
const isHost = req => parseCookies(req).hk === S.hostKey;

function readBody(req, limit = 3e6) {
  return new Promise((ok, ko) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > limit) { ko(httpErr(413, 'Corpo muito grande.')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => { try { ok(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (e) { ko(httpErr(400, 'JSON inválido.')); } });
    req.on('error', ko);
  });
}
function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function serveFile(res, file, type) {
  fs.readFile(path.join(PUBLIC_DIR, file), (err, buf) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(buf);
  });
}
function sse(req, res, kind, pid) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive', 'X-Accel-Buffering': 'no'
  });
  res.write('retry: 1500\n\n');
  const c = { res, kind, pid };
  clients.add(c);
  send(c, kind === 'host' ? hostView() : playerView(pid));
  req.on('close', () => clients.delete(c));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (req.method === 'GET') {
      if (p === '/') return serveFile(res, 'index.html', 'text/html; charset=utf-8');
      if (p === '/prendas-ui.js') return serveFile(res, 'prendas-ui.js', 'text/javascript; charset=utf-8');
      if (p === '/style.css') return serveFile(res, 'style.css', 'text/css; charset=utf-8');
      if (p === '/events') {
        const pid = url.searchParams.get('pid'); const token = url.searchParams.get('token');
        const ok = pid && S.players[pid] && S.players[pid].token === token;
        return sse(req, res, 'player', ok ? pid : null);
      }
      if (p === '/events/host') {
        if (!isHost(req)) { res.writeHead(401); return res.end(); }
        return sse(req, res, 'host', null);
      }
      if (p.startsWith('/photo/')) {
        const pl = S.players[p.slice(7)];
        if (!pl || !pl.photo) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=31536000, immutable' });
        return res.end(Buffer.from(pl.photo, 'base64'));
      }
      if (p === '/host') {
        const key = url.searchParams.get('key');
        if (key && key === S.hostKey) {
          res.writeHead(302, { 'Set-Cookie': `hk=${encodeURIComponent(S.hostKey)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`, Location: '/host' });
          return res.end();
        }
        if (isHost(req)) return serveFile(res, 'host.html', 'text/html; charset=utf-8');
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<meta name="viewport" content="width=device-width"><body style="font-family:system-ui;background:#07070b;color:#fff;padding:40px"><h2>Acesso restrito</h2><p>Abra o link de anfitrião mostrado no terminal onde o servidor está rodando.</p>');
      }
      if (p === '/api/host/info') {
        if (!isHost(req)) return json(res, 401, { error: 'Não autorizado' });
        // Hospedado na internet: usa o endereço público do próprio site.
        const h = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
        const hostname = h.replace(/:\d+$/, '');
        const isLocal = !h || hostname === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(hostname);
        if (!process.env.PUBLIC_URL && !isLocal) {
          const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
          return json(res, 200, { urls: [`${proto}://${h}`] });
        }
        return json(res, 200, { urls: lanUrls() });
      }
      if (p === '/api/qr.svg') {
        const u = url.searchParams.get('u') || '';
        if (!QRCode || !/^https?:\/\//.test(u) || u.length > 300) { res.writeHead(400); return res.end(); }
        const svg = await QRCode.toString(u, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0b0b10', light: '#ffffff' } });
        res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'public, max-age=3600' });
        return res.end(svg);
      }
      res.writeHead(404); return res.end('Not found');
    }

    if (req.method === 'POST') {
      const body = await readBody(req);
      if (p === '/api/join') { const r = doJoin(body); save(); broadcast(); return json(res, 200, r); }
      if (p === '/api/prenda') {
        const player = auth(body);
        P.action(player, body); save(); broadcast();
        return json(res, 200, { ok: true });
      }
      if (p === '/api/vote') { doVote(body); save(); broadcast(); return json(res, 200, { ok: true }); }
      if (p.startsWith('/api/host/')) {
        if (!isHost(req)) return json(res, 401, { error: 'Não autorizado' });
        hostAction(p.slice('/api/host/'.length), body);
        save(); broadcast();
        return json(res, 200, { ok: true });
      }
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) {
    if (!e.status) console.error(e);
    json(res, e.status || 500, { error: e.message || 'Erro interno' });
  }
});

const P = require('./prendas')({
  state: () => S, currentCat, publicPlayer: pub, save, broadcast
});
load();
P.recover();
let expiredVoting = null;
setInterval(() => {
  P.tick();
  if (S.phase === 'voting' && S.votingDeadline && Date.now() >= S.votingDeadline) {
    const key = S.catIdx + ':' + S.votingDeadline;
    if (expiredVoting !== key) { expiredVoting = key; broadcast(); }
  }
}, 250);
server.listen(PORT, '0.0.0.0', () => {
  const urls = lanUrls();
  console.log('\n  Melhores do Ano 2026 no ar\n');
  console.log('  ANFITRIÃO (abra no computador central):');
  console.log(`    http://localhost:${PORT}/host?key=${S.hostKey}\n`);
  console.log('  PARTICIPANTES (o QR code já mostra isso no telão):');
  urls.forEach(u => console.log('    ' + u));
  console.log('\n  Celulares precisam estar na mesma rede Wi-Fi do computador.\n');
});
