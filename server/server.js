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
  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" });
  res.end("Mira Kart Online · stanze attive: " + rooms.size + "\n");
});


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
      for (const p of r.players.values()) { p.ready = false; p.set = false; p.fin = false; p.ch = ""; p.tr = ""; p.cu = ""; p.hd = ""; }
      broadcast(r, { t: "load", region: r.region, track: r.track, laps: r.laps, players: players(r).map((p) => ({ id: p.id, name: p.name })) });
      break;
    case "ready":
      if (r.phase !== "loading") return;
      c.ready = true; c.ch = String(m.ch || "").slice(0, 40); c.tr = String(m.tr || "").slice(0, 40); c.sk = m.sk | 0;
      c.cu = String(m.cu || "").slice(0, 160);     // aspetto del veicolo (vernice, neon, alettone...)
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
    case "hd": {    // clacson registrato (audio compresso in base64): lo ricevono gli altri, una volta per partita
      if (r.phase === "lobby") return;
      const hd = String(m.hd || "");
      if (hd.length < 100 || hd.length > 48000 || !/^[A-Za-z0-9+/=]+$/.test(hd)) return;
      c.hd = hd;
      broadcast(r, { t: "hd", id: c.id, hd }, c);
      break;
    }
    case "hn": {    // clacson suonato
      if (r.phase !== "racing") return;
      const now = Date.now();
      if (c.lastHonk && now - c.lastHonk < 400) return;
      c.lastHonk = now;
      broadcast(r, { t: "hn", id: c.id, fl: m.fl | 0 }, c);
      break;
    }
    case "qc": {    // chat rapida: solo il numero di una frase già pronta
      if (r.phase !== "racing") return;
      const n = m.fl | 0;
      if (n < 0 || n > 31) return;
      const now = Date.now();
      if (c.lastChat && now - c.lastChat < 1500) return;
      c.lastChat = now;
      broadcast(r, { t: "qc", id: c.id, fl: n }, c);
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
  broadcast(r, { t: "roster", players: players(r).map((p) => ({ id: p.id, name: p.name, ch: p.ch, tr: p.tr, sk: p.sk | 0, cu: p.cu || "" })) });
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
