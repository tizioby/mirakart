// Mira Kart Online: server di stanze (zero dipendenze, solo Node.js 18+).
// Non calcola la fisica: tiene le stanze, sincronizza partenza e classifica e inoltra la posizione dei kart.
const http = require("http");
const crypto = require("crypto");

const PORT = process.env.PORT || 8080;
const MIN_VERSION = 1;                       // versioni del gioco più vecchie vengono rifiutate
const MAX_PLAYERS = 6;
const MIN_PLAYERS = parseInt(process.env.MIN_PLAYERS || "2", 10);   // per provare da soli: MIN_PLAYERS=1
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ";

const rooms = new Map();                     // codice -> stanza

const server = http.createServer((req, res) => {
  if (req.url && req.url.startsWith("/api/")) { handleApi(req, res); return; }
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end("Mira Kart Online · stanze attive: " + rooms.size + " · account: " + users.size + "\n");
});

// ======================= ACCOUNT, CLASSIFICA, PROFILI E AMICI (API JSON) =======================
// I dati stanno in un file JSON dentro DATA_DIR (predefinita ./data). Su Render gratis il disco si azzera a ogni
// riavvio/aggiornamento: per tenere gli account serve un "Disk" di Render (piano a pagamento) montato su DATA_DIR,
// oppure un database esterno. Le password non sono mai salvate: solo un hash scrypt con sale casuale.
const fs = require("fs");
const path = require("path");
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "users.json");
const users = new Map();           // id -> utente
const byEmail = new Map();         // email minuscola -> id
const byName = new Map();          // nome minuscolo -> id
const sessions = new Map();        // sha256(token) -> id
let saveTimer = null;

function loadUsers() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
    for (const u of d.users || []) { users.set(u.id, u); byEmail.set(u.email, u.id); byName.set(u.name.toLowerCase(), u.id); }
    for (const [h, id] of d.sessions || []) if (users.has(id)) sessions.set(h, id);
  } catch (e) { /* primo avvio */ }
}
function saveUsers() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = DATA_FILE + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify({ users: [...users.values()], sessions: [...sessions.entries()] }));
      fs.renameSync(tmp, DATA_FILE);
    } catch (e) { console.error("salvataggio account non riuscito", e.message); }
  }, 1500);
}
loadUsers();

const hits = new Map();            // limite di richieste per indirizzo
function limited(ip, kind, max, windowMs) {
  const k = kind + "|" + ip, now = Date.now();
  const a = (hits.get(k) || []).filter((t) => now - t < windowMs);
  a.push(now);
  hits.set(k, a);
  return a.length > max;
}
setInterval(() => { const now = Date.now(); for (const [k, a] of hits) if (!a.some((t) => now - t < 600000)) hits.delete(k); }, 300000).unref();

function sha(t) { return crypto.createHash("sha256").update(t).digest("hex"); }
function hashPw(pw, salt) { return crypto.scryptSync(pw, salt, 64).toString("hex"); }
function sendJson(res, code, obj) {
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(obj));
}
function cleanName(n) {
  n = String(n || "").normalize("NFC").replace(/\s+/g, " ").trim();
  if (n.length < 3 || n.length > 14) return null;
  if (!/^[\p{L}\p{N} _.\-]+$/u.test(n)) return null;
  return n;
}
const num = (v, lo, hi) => { v = Number(v); if (!Number.isFinite(v)) v = 0; return Math.max(lo, Math.min(hi, Math.round(v))); };
const str = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f<>"\\]/g, "").slice(0, n);

// Il profilo viene scritto dal gioco: lo ripulisco campo per campo (niente testo libero lungo).
function cleanProfile(p) {
  p = p && typeof p === "object" ? p : {};
  const out = {
    level: num(p.level, 1, 60), xp: num(p.xp, 0, 1e7), title: str(p.title, 40),
    races: num(p.races, 0, 1e6), wins: num(p.wins, 0, 1e6), cups: num(p.cups, 0, 1e6), cupGold: num(p.cupGold, 0, 1e6),
    deliveries: num(p.deliveries, 0, 1e6), rating: num(p.rating * 10, 0, 50) / 10, busRuns: num(p.busRuns, 0, 1e6), places: num(p.places, 0, 1e4),
    ch: str(p.ch, 24), tr: str(p.tr, 24), liveries: num(p.liveries, 0, 50), fav: str(p.fav, 24), col: num(p.col, 0, 7),
    records: [], gp: [], skins: [], vehicles: [], chars: [],
  };
  for (const r of Array.isArray(p.records) ? p.records.slice(0, 60) : []) out.records.push({ t: str(r.t, 24), ms: num(r.ms, 0, 36000000) });
  for (const g of Array.isArray(p.gp) ? p.gp.slice(0, 20) : []) out.gp.push({ c: str(g.c, 24), pts: num(g.pts, 0, 100000) });
  for (const k of ["skins", "vehicles", "chars"]) for (const v of Array.isArray(p[k]) ? p[k].slice(0, 60) : []) out[k].push(str(v, 24));
  return out;
}
function publicUser(u, withFriends) {
  const o = { name: u.name, profile: u.profile || cleanProfile({}), seen: u.seen || 0 };
  if (withFriends) o.friends = (u.friends || []).map((id) => users.get(id)).filter(Boolean).map((f) => ({ name: f.name, level: (f.profile || {}).level || 1, title: (f.profile || {}).title || "", fav: (f.profile || {}).fav || "", col: (f.profile || {}).col || 0 }));
  return o;
}
function authed(body) {
  const t = String((body && body.token) || "");
  if (t.length < 20) return null;
  const id = sessions.get(sha(t));
  return id ? users.get(id) : null;
}

function handleApi(req, res) {
  if (req.method === "OPTIONS") { sendJson(res, 204, {}); return; }
  const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress || "").split(",")[0].trim();
  const url = new URL(req.url, "http://x");
  const route = url.pathname;
  let raw = "";
  req.on("data", (d) => { raw += d; if (raw.length > 40000) req.destroy(); });
  req.on("end", () => {
    let body = {};
    if (req.method === "POST") { try { body = JSON.parse(raw || "{}"); } catch (e) { sendJson(res, 400, { error: "json" }); return; } }
    try { route_(req, res, ip, url, route, body); } catch (e) { console.error(e); sendJson(res, 500, { error: "server" }); }
  });
}

function route_(req, res, ip, url, route, body) {
  if (route === "/api/register" && req.method === "POST") {
    if (limited(ip, "reg", 6, 3600000)) return sendJson(res, 429, { error: "troppi" });
    const email = str(body.email, 120).trim().toLowerCase();
    const name = cleanName(body.name);
    const pw = String(body.password || "");
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]{2,}$/.test(email)) return sendJson(res, 400, { error: "email" });
    if (pw.length < 8 || pw.length > 100) return sendJson(res, 400, { error: "password" });
    if (!name) return sendJson(res, 400, { error: "nome" });
    if (byEmail.has(email)) return sendJson(res, 409, { error: "email_usata" });
    if (byName.has(name.toLowerCase())) return sendJson(res, 409, { error: "nome_usato" });
    const salt = crypto.randomBytes(16).toString("hex");
    const u = { id: crypto.randomBytes(8).toString("hex"), email, name, salt, hash: hashPw(pw, salt), created: Date.now(), seen: Date.now(), profile: cleanProfile(body.profile), friends: [] };
    users.set(u.id, u); byEmail.set(email, u.id); byName.set(name.toLowerCase(), u.id);
    const token = crypto.randomBytes(24).toString("hex");
    sessions.set(sha(token), u.id);
    saveUsers();
    return sendJson(res, 200, { token, me: publicUser(u, true) });
  }
  if (route === "/api/login" && req.method === "POST") {
    if (limited(ip, "login", 12, 600000)) return sendJson(res, 429, { error: "troppi" });
    const email = str(body.email, 120).trim().toLowerCase();
    const u = users.get(byEmail.get(email));
    const pw = String(body.password || "");
    // confronto sempre eseguito (anche con utente inesistente) per non rivelare quali email esistono
    const salt = u ? u.salt : "00";
    const h = Buffer.from(hashPw(pw, salt), "hex");
    const ok = u && crypto.timingSafeEqual(h, Buffer.from(u.hash, "hex"));
    if (!ok) return sendJson(res, 401, { error: "credenziali" });
    const token = crypto.randomBytes(24).toString("hex");
    sessions.set(sha(token), u.id);
    u.seen = Date.now();
    saveUsers();
    return sendJson(res, 200, { token, me: publicUser(u, true) });
  }
  if (route === "/api/logout" && req.method === "POST") {
    const t = String(body.token || "");
    if (t) sessions.delete(sha(t));
    saveUsers();
    return sendJson(res, 200, { ok: true });
  }
  if (route === "/api/me" && req.method === "POST") {
    const u = authed(body);
    if (!u) return sendJson(res, 401, { error: "sessione" });
    return sendJson(res, 200, { me: publicUser(u, true) });
  }
  if (route === "/api/profile" && req.method === "POST") {
    const u = authed(body);
    if (!u) return sendJson(res, 401, { error: "sessione" });
    if (limited(ip, "prof", 60, 600000)) return sendJson(res, 429, { error: "troppi" });
    u.profile = cleanProfile(body.profile);
    u.seen = Date.now();
    saveUsers();
    return sendJson(res, 200, { ok: true });
  }
  if (route === "/api/friend" && req.method === "POST") {
    const u = authed(body);
    if (!u) return sendJson(res, 401, { error: "sessione" });
    const f = users.get(byName.get(String(body.name || "").toLowerCase()));
    if (!f || f.id === u.id) return sendJson(res, 404, { error: "non_trovato" });
    u.friends = u.friends || [];
    const i = u.friends.indexOf(f.id);
    if (body.add && i < 0) { if (u.friends.length >= 100) return sendJson(res, 400, { error: "troppi_amici" }); u.friends.push(f.id); }
    if (!body.add && i >= 0) u.friends.splice(i, 1);
    saveUsers();
    return sendJson(res, 200, { me: publicUser(u, true) });
  }
  if (route === "/api/leaderboard" && req.method === "GET") {
    const by = url.searchParams.get("by") || "level";
    const key = { level: (p) => p.level * 1e7 + p.xp, wins: (p) => p.wins, deliveries: (p) => p.deliveries, bus: (p) => p.busRuns, cups: (p) => p.cupGold }[by] || ((p) => p.level * 1e7 + p.xp);
    const list = [...users.values()].map((u) => ({ name: u.name, profile: u.profile || cleanProfile({}) }));
    list.sort((a, b) => key(b.profile) - key(a.profile));
    return sendJson(res, 200, { list: list.slice(0, 50).map((x) => ({ name: x.name, level: x.profile.level, title: x.profile.title, xp: x.profile.xp, wins: x.profile.wins, deliveries: x.profile.deliveries, busRuns: x.profile.busRuns, cupGold: x.profile.cupGold, fav: x.profile.fav || "", col: x.profile.col || 0 })) });
  }
  if (route === "/api/search" && req.method === "GET") {
    const q = String(url.searchParams.get("q") || "").toLowerCase().trim().slice(0, 14);
    if (q.length < 2) return sendJson(res, 200, { list: [] });
    const list = [];
    for (const u of users.values()) if (u.name.toLowerCase().includes(q)) { list.push({ name: u.name, level: (u.profile || {}).level || 1, title: (u.profile || {}).title || "", fav: (u.profile || {}).fav || "", col: (u.profile || {}).col || 0 }); if (list.length >= 20) break; }
    return sendJson(res, 200, { list });
  }
  if (route === "/api/user" && req.method === "GET") {
    const u = users.get(byName.get(String(url.searchParams.get("name") || "").toLowerCase()));
    if (!u) return sendJson(res, 404, { error: "non_trovato" });
    return sendJson(res, 200, { user: publicUser(u, false) });
  }
  sendJson(res, 404, { error: "non_trovato" });
}

// ---------- WebSocket (RFC 6455, solo testo) ----------
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (!key) { socket.destroy(); return; }
  const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
  socket.setNoDelay(true);
  const c = { socket, buf: Buffer.alloc(0), frag: [], room: null, id: -1, name: "", alive: true, lastSeen: Date.now(), closed: false };
  socket.on("data", (d) => { c.buf = Buffer.concat([c.buf, d]); try { parse(c); } catch (e) { drop(c); } });
  socket.on("close", () => drop(c));
  socket.on("error", () => drop(c));
});

function parse(c) {
  for (;;) {
    const b = c.buf;
    if (b.length < 2) return;
    const fin = (b[0] & 0x80) !== 0, op = b[0] & 0x0f, masked = (b[1] & 0x80) !== 0;
    let len = b[1] & 0x7f, off = 2;
    if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (b.length < 10) return; len = b.readUInt32BE(6); off = 10; }
    if (len > 1 << 20) { drop(c); return; }
    const need = off + (masked ? 4 : 0) + len;
    if (b.length < need) return;
    let payload = b.subarray(off + (masked ? 4 : 0), need);
    if (masked) {
      const m = b.subarray(off, off + 4);
      const out = Buffer.alloc(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ m[i & 3];
      payload = out;
    } else payload = Buffer.from(payload);
    c.buf = b.subarray(need);
    if (op === 8) { drop(c); return; }
    if (op === 9) { frame(c, 10, payload); continue; }
    if (op === 10) { c.alive = true; c.lastSeen = Date.now(); continue; }
    if (op === 1 || op === 0) {
      c.frag.push(payload);
      if (fin) {
        const text = Buffer.concat(c.frag).toString("utf8");
        c.frag = [];
        c.lastSeen = Date.now();
        let msg = null;
        try { msg = JSON.parse(text); } catch (e) { /* ignora */ }
        if (msg && typeof msg.t === "string") { try { onMessage(c, msg); } catch (e) { console.error(e); } }
      }
    }
  }
}

function frame(c, op, payload) {
  if (c.closed || c.socket.destroyed) return;
  const len = payload.length;
  let head;
  if (len < 126) head = Buffer.from([0x80 | op, len]);
  else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeUInt32BE(len, 6); }
  c.socket.write(Buffer.concat([head, payload]));
}
function send(c, obj) { frame(c, 1, Buffer.from(JSON.stringify(obj), "utf8")); }
function sendRaw(c, text) { frame(c, 1, Buffer.from(text, "utf8")); }

// ---------- Stanze ----------
function newCode() {
  for (let n = 0; n < 200; n++) {
    let s = "";
    for (let i = 0; i < 4; i++) s += LETTERS[Math.floor(Math.random() * LETTERS.length)];
    if (!rooms.has(s)) return s;
  }
  return null;
}
function players(r) { return Array.from(r.players.values()); }
function broadcast(r, obj, except) {
  const text = JSON.stringify(obj);
  for (const p of r.players.values()) if (p !== except) sendRaw(p, text);
}
function lobbyMsg(r) {
  return {
    t: "lobby", room: r.code, host: r.host, region: r.region, track: r.track, laps: r.laps, phase: r.phase,
    players: players(r).map((p) => ({ id: p.id, name: p.name }))
  };
}
function cleanName(s) {
  s = String(s || "").replace(/[\u0000-\u001f<>"\\]/g, "").trim().slice(0, 14);
  return s || "Giocatore";
}
function uniqueName(r, name) {
  const taken = new Set(players(r).map((p) => p.name.toLowerCase()));
  if (!taken.has(name.toLowerCase())) return name;
  for (let i = 2; i < 20; i++) { const n = name.slice(0, 12) + " " + i; if (!taken.has(n.toLowerCase())) return n; }
  return name;
}

function onMessage(c, m) {
  if (m.t === "ping") { send(c, { t: "pong" }); return; }
  if (m.t === "create") {
    if (c.room) return;
    if ((m.ver | 0) < MIN_VERSION) { send(c, { t: "err", e: "ver" }); return; }
    const code = newCode();
    if (!code) { send(c, { t: "err", e: "busy" }); return; }
    const r = { code, players: new Map(), host: 0, region: m.region === "seregno" ? "seregno" : "mira", track: "", laps: 0, phase: "lobby", nextId: 0, created: Date.now() };
    rooms.set(code, r);
    join(r, c, m.name);
    return;
  }
  if (m.t === "join") {
    if (c.room) return;
    if ((m.ver | 0) < MIN_VERSION) { send(c, { t: "err", e: "ver" }); return; }
    const r = rooms.get(String(m.room || "").toUpperCase().trim());
    if (!r) { send(c, { t: "err", e: "nogame" }); return; }
    if (r.players.size >= MAX_PLAYERS) { send(c, { t: "err", e: "full" }); return; }
    if (r.phase !== "lobby") { send(c, { t: "err", e: "started" }); return; }
    join(r, c, m.name);
    return;
  }
  const r = c.room;
  if (!r) return;
  switch (m.t) {
    case "cfg":
      if (c.id !== r.host || r.phase !== "lobby") return;
      r.region = m.region === "seregno" ? "seregno" : "mira";
      r.track = String(m.track || "").slice(0, 40);
      r.laps = Math.max(0, Math.min(9, m.laps | 0));
      broadcast(r, lobbyMsg(r));
      break;
    case "start":
      if (c.id !== r.host || r.phase !== "lobby") return;
      if (r.players.size < MIN_PLAYERS) { send(c, { t: "err", e: "few" }); return; }
      if (!r.track) { send(c, { t: "err", e: "notrack" }); return; }
      r.phase = "loading";
      for (const p of r.players.values()) { p.ready = false; p.set = false; p.fin = false; p.ch = ""; p.tr = ""; }
      broadcast(r, { t: "load", region: r.region, track: r.track, laps: r.laps, players: players(r).map((p) => ({ id: p.id, name: p.name })) });
      break;
    case "ready":
      if (r.phase !== "loading") return;
      c.ready = true; c.ch = String(m.ch || "").slice(0, 40); c.tr = String(m.tr || "").slice(0, 40); c.sk = m.sk | 0;
      checkReady(r);
      break;
    case "set":
      if (r.phase !== "setup") return;
      c.set = true;
      checkSet(r);
      break;
    case "st": {
      if (r.phase !== "racing") return;
      m.id = c.id;
      broadcastRaw(r, m, c);
      break;
    }
    case "it": {    // oggetto usato: lo vedono tutti
      if (r.phase !== "racing") return;
      broadcast(r, { t: "it", id: c.id, fl: m.fl | 0 }, c);
      break;
    }
    case "fin":
      if (r.phase !== "racing" || c.fin) return;
      c.fin = true;
      broadcast(r, { t: "fin", id: c.id, ft: +m.ft || 0 }, c);
      checkEnd(r);
      break;
    case "back":    // torna alla sala d'attesa dopo la gara
      c.fin = true;
      checkEnd(r);
      break;
    case "leave":
      drop(c);
      break;
  }
}
function broadcastRaw(r, obj, except) { broadcast(r, obj, except); }

function join(r, c, name) {
  c.room = r;
  c.id = r.nextId++;
  c.name = uniqueName(r, cleanName(name));
  r.players.set(c.id, c);
  if (r.players.size === 1) r.host = c.id;
  send(c, { t: "joined", room: r.code, id: c.id });
  broadcast(r, lobbyMsg(r));
}
function checkReady(r) {
  if (r.phase !== "loading") return;
  for (const p of r.players.values()) if (!p.ready) return;
  r.phase = "setup";
  broadcast(r, { t: "roster", players: players(r).map((p) => ({ id: p.id, name: p.name, ch: p.ch, tr: p.tr, sk: p.sk | 0 })) });
}
function checkSet(r) {
  if (r.phase !== "setup") return;
  for (const p of r.players.values()) if (!p.set) return;
  r.phase = "racing";
  r.raceStart = Date.now();
  broadcast(r, { t: "go" });
}
function checkEnd(r) {
  if (r.phase !== "racing" && r.phase !== "setup" && r.phase !== "loading") return;
  if (r.phase === "racing") {
    for (const p of r.players.values()) if (!p.fin) return;
    r.phase = "lobby";
    broadcast(r, { t: "end" });
    broadcast(r, lobbyMsg(r));
  }
}
function drop(c) {
  if (c.closed) return;
  c.closed = true;
  try { c.socket.destroy(); } catch (e) { /* già chiuso */ }
  const r = c.room;
  if (!r) return;
  r.players.delete(c.id);
  c.room = null;
  if (r.players.size === 0) { rooms.delete(r.code); return; }
  if (r.host === c.id) r.host = players(r)[0].id;
  broadcast(r, { t: "left", id: c.id });
  if (r.phase === "lobby") broadcast(r, lobbyMsg(r));
  else {
    if (r.players.size < 1) { rooms.delete(r.code); return; }
    checkReady(r); checkSet(r); checkEnd(r);
    if (r.phase === "lobby") return;
  }
}

// ---------- Pulizia e battito ----------
setInterval(() => {
  const now = Date.now();
  for (const r of rooms.values()) {
    for (const p of players(r)) {
      if (now - p.lastSeen > 70000) { drop(p); continue; }
      frame(p, 9, Buffer.alloc(0));
    }
  }
  for (const [code, r] of rooms) if (r.players.size === 0) rooms.delete(code);
}, 20000);

server.listen(PORT, () => console.log("Mira Kart Online in ascolto sulla porta " + PORT));
