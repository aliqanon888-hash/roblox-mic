'use strict';
// Roblox external mic server v2.3
// - /roblox is protected by MIC_API_KEY (when the env var is set)
// - audio is P2P (WebRTC); the server only links peers that are allowed to hear each other
// - positions/gains are computed here and sent privately to each socket (no codes / positions leak)
// - 90s grace period so a backgrounded phone tab does not lock the player
// - voice notes can be fetched by Roblox (to be saved permanently) and replayed from Roblox's copy
// - every player has his own radio volume (the slider on the in-game radio)
const express = require('express');
const http = require('http');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 10000;
const API_KEY = process.env.MIC_API_KEY || '';
const MAX_DIST = 50;
const LINK_ON = 62;
const LINK_OFF = 78;
const GRACE_MS = 90 * 1000;
const STALE_USER_MS = 5 * 60 * 1000;
const NOTE_TTL = 6 * 3600 * 1000;
const NOTE_MAX_CHARS = 900000;
const NOTE_TOTAL_MAX = 100 * 1024 * 1024;
const NOTES_PER_USER = 25;

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1.5e6, pingInterval: 10000, pingTimeout: 30000 });
app.use(express.json({ limit: '1.5mb' }));

const log = (...a) => console.log(new Date().toISOString(), ...a);
if (!API_KEY) log('WARN: MIC_API_KEY is not set -> /roblox is NOT protected');
if (process.env.TURN_URL && !process.env.TURN_USERNAME) log('WARN: TURN_URL set but TURN_USERNAME missing');

// ---------- helpers ----------
const hits = new Map();
function rate(key, limit, windowMs) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || now > h.reset) { h = { n: 0, reset: now + windowMs }; hits.set(key, h); }
  h.n++;
  return h.n <= limit;
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now > h.reset) hits.delete(k); }, 60000);

function authed(req) {
  if (!API_KEY) return true;
  const a = Buffer.from(String(req.get('x-api-key') || ''));
  const b = Buffer.from(API_KEY);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const uidOf = v => { const s = String(v == null ? '' : v); return /^\d{1,20}$/.test(s) ? s : null; };
const fin = v => (typeof v === 'number' && isFinite(v)) ? v : null;

function iceServers() {
  const list = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  const raw = process.env.TURN_URL;
  if (raw) {
    const urls = raw.split(/[\s,]+/).filter(Boolean).map(u => /^turns?:/i.test(u) ? u : 'turn:' + u);
    const e = { urls };
    if (process.env.TURN_USERNAME) e.username = process.env.TURN_USERNAME;
    if (process.env.TURN_CREDENTIAL) e.credential = process.env.TURN_CREDENTIAL;
    list.push(e);
  }
  return list;
}

// ---------- state ----------
const codes = {};   // code -> { userId, username, socketId, deviceId, mobile, everConnected, lastSeen }
const users = {};   // userId -> code
const state = {};   // userId -> { pos, jobId, ts }
const levels = {};
const muted = {};
const activeCalls = {};
const radioChannels = {};
const radioTalking = {};
const radioVolume = {}; // userId -> 0..1.5 (1 = normal)
const links = new Map(); // key -> { a, b } (socket ids)
const notes = new Map(); // id -> { audio, owner, target, ts, size }
const pending = {};  // userId -> [{ voiceId, targetId, duration }]
let noteBytes = 0;

const liveSock = e => (e && e.socketId) ? io.sockets.sockets.get(e.socketId) : null;
const linkKey = (a, b) => a < b ? a + '|' + b : b + '|' + a;

function connInfo(userId) {
  const e = codes[users[userId]];
  if (!e) return { connected: false, away: 0 };
  if (liveSock(e)) return { connected: true, away: 0 };
  const secs = e.everConnected ? Math.floor((Date.now() - e.lastSeen) / 1000) : 0;
  if (e.everConnected && Date.now() - e.lastSeen < GRACE_MS) return { connected: true, away: secs };
  return { connected: false, away: secs };
}

function removeLinksFor(socketId) {
  for (const [key, l] of links) {
    if (l.a === socketId || l.b === socketId) {
      links.delete(key);
      const other = l.a === socketId ? l.b : l.a;
      const s = io.sockets.sockets.get(other);
      if (s) s.emit('peer-remove', { id: socketId });
    }
  }
}

function endCallFor(userId) {
  const other = activeCalls[userId];
  delete activeCalls[userId];
  if (other) delete activeCalls[other];
}

function expireCode(code, ev) {
  const e = codes[code];
  if (!e) return;
  const s = liveSock(e);
  if (s) {
    removeLinksFor(s.id);
    if (ev) s.emit(ev);
    s.data.userId = null;
    s.data.code = null;
  }
  delete codes[code];
  if (users[e.userId] === code) delete users[e.userId];
}

function fullLeave(userId, ev) {
  const code = users[userId];
  if (code) expireCode(code, ev || 'force-disconnect');
  delete users[userId];
  delete state[userId];
  delete levels[userId];
  delete muted[userId];
  delete radioChannels[userId];
  delete radioTalking[userId];
  delete radioVolume[userId];
  delete pending[userId];
  endCallFor(userId);
}

function computeNearby(group) {
  const per = {};
  const socketsInGroup = new Set();
  const live = {};
  for (const id of group) {
    const s = liveSock(codes[users[id]]);
    if (s) { live[id] = s; socketsInGroup.add(s.id); per[id] = []; }
  }
  const ids = Object.keys(live);
  const want = new Map();
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      const A = ids[i], B = ids[j];
      const pa = state[A] && state[A].pos, pb = state[B] && state[B].pos;
      if (!pa || !pb) continue;
      const dist = Math.hypot(pa.x - pb.x, pa.y - pb.y, pa.z - pb.z);
      const call = activeCalls[A] === B || activeCalls[B] === A;
      const sameRadio = !!radioChannels[A] && radioChannels[A] === radioChannels[B];
      // courtroom microphone: whoever is on it is heard at full volume by everyone in the same hall
      const sameHall = !!state[A].hall && state[A].hall === state[B].hall && state[A].jobId === state[B].jobId;
      const hall = sameHall && (state[A].pa || state[B].pa);
      const key = linkKey(live[A].id, live[B].id);
      const thr = links.has(key) ? LINK_OFF : LINK_ON;
      if (!(dist < thr || call || sameRadio || hall)) continue;
      want.set(key, { a: live[A].id, b: live[B].id });
      const mk = (me, other) => {
        const radioTalk = sameRadio && !!radioTalking[other];
        const near = dist < MAX_DIST ? Math.pow(1 - dist / MAX_DIST, 1.3) : 0;
        let g = near, m = 'near';
        if (call) { g = 1; m = 'call'; }
        else if (hall && state[other].pa) { g = 1; m = 'hall'; }
        else if (radioTalk) {
          // the slider only changes the radio: someone standing next to you is still heard normally
          const v = radioVolume[me];
          g = Math.max(near, v === undefined ? 1 : v);
          m = 'radio';
        } else if (!near && sameRadio) { m = 'radio-idle'; }
        if (muted[other]) g = 0;
        per[me].push({ s: live[other].id, u: other, n: codes[users[other]].username, d: Math.round(dist), g: +g.toFixed(3), m, lv: +(levels[other] || 0).toFixed(2) });
      };
      mk(A, B);
      mk(B, A);
    }
  }
  // diff links among sockets of this group only
  for (const [key, l] of links) {
    if (socketsInGroup.has(l.a) && socketsInGroup.has(l.b) && !want.has(key)) {
      links.delete(key);
      const sa = io.sockets.sockets.get(l.a), sb = io.sockets.sockets.get(l.b);
      if (sa) sa.emit('peer-remove', { id: l.b });
      if (sb) sb.emit('peer-remove', { id: l.a });
    }
  }
  for (const [key, l] of want) {
    if (!links.has(key)) {
      links.set(key, l);
      const sa = io.sockets.sockets.get(l.a), sb = io.sockets.sockets.get(l.b);
      if (sa) sa.emit('peer-add', { id: l.b, initiator: l.a < l.b });
      if (sb) sb.emit('peer-add', { id: l.a, initiator: l.b < l.a });
    }
  }
  for (const id of ids) {
    live[id].emit('nearby', { o: per[id], ch: radioChannels[id] || 0, call: activeCalls[id] || 0, md: MAX_DIST });
  }
}

function dropNote(id) {
  const n = notes.get(id);
  if (n) { noteBytes -= n.size; notes.delete(id); }
}

// ---------- Roblox endpoint ----------
app.post('/roblox', (req, res) => {
  if (!authed(req)) return res.status(401).json({ error: 'unauthorized' });
  const ip = req.ip || 'x';
  if (!rate('rb:' + ip, 80, 1000)) return res.status(429).json({ error: 'rate' });
  const body = req.body || {};
  const action = body.action;
  try {
    switch (action) {
      case 'register': {
        const code = str(body.code, 6).toUpperCase();
        const uid = uidOf(body.userId);
        if (!/^[A-Z0-9]{6}$/.test(code) || !uid) return res.status(400).json({ error: 'bad' });
        const old = users[uid];
        if (old && old !== code) expireCode(old, 'code-expired');
        const ex = codes[code];
        if (ex && ex.userId !== uid) return res.status(409).json({ error: 'code-taken' });
        if (!ex) {
          codes[code] = { userId: uid, username: str(body.username, 50), socketId: null, deviceId: null, mobile: !!body.mobile, everConnected: false, lastSeen: 0 };
        } else {
          ex.username = str(body.username, 50) || ex.username;
          ex.mobile = !!body.mobile;
        }
        users[uid] = code;
        log('register', uid, code, body.mobile ? 'mobile' : '');
        return res.json({ status: 'ok' });
      }
      case 'leave': {
        const uid = uidOf(body.userId);
        if (uid) { fullLeave(uid, 'force-disconnect'); log('leave', uid); }
        return res.json({ status: 'ok' });
      }
      case 'mute': {
        const uid = uidOf(body.userId);
        if (!uid) return res.status(400).json({ error: 'bad' });
        muted[uid] = !!body.muted;
        const s = liveSock(codes[users[uid]]);
        if (s) s.emit('set-mute', muted[uid]);
        return res.json({ status: 'ok' });
      }
      case 'radio': {
        const uid = uidOf(body.userId);
        const ch = Math.floor(Number(body.channel) || 0);
        if (!uid || ch < 0 || ch > 999) return res.status(400).json({ error: 'bad' });
        if (ch) radioChannels[uid] = ch; else delete radioChannels[uid];
        radioTalking[uid] = false;
        return res.json({ status: 'ok' });
      }
      case 'radio-talk': {
        const uid = uidOf(body.userId);
        if (!uid) return res.status(400).json({ error: 'bad' });
        if (radioChannels[uid]) radioTalking[uid] = !!body.talking;
        return res.json({ status: 'ok' });
      }
      case 'radio-volume': {
        const uid = uidOf(body.userId);
        const v = fin(body.volume);
        if (!uid || v === null) return res.status(400).json({ error: 'bad' });
        radioVolume[uid] = Math.max(0, Math.min(1.5, v));
        return res.json({ status: 'ok' });
      }
      case 'call-start': {
        const a = uidOf(body.userId), b = uidOf(body.targetId);
        if (!a || !b || a === b) return res.status(400).json({ error: 'bad' });
        endCallFor(a); endCallFor(b);
        activeCalls[a] = b; activeCalls[b] = a;
        return res.json({ status: 'ok' });
      }
      case 'call-end': {
        const a = uidOf(body.userId);
        if (a) endCallFor(a);
        return res.json({ status: 'ok' });
      }
      case 'voice-record-start': {
        const s = liveSock(codes[users[uidOf(body.userId)]]);
        if (s) s.emit('start-voice-record');
        return res.json({ status: 'ok' });
      }
      case 'voice-record-stop': {
        const s = liveSock(codes[users[uidOf(body.userId)]]);
        if (s) s.emit('stop-voice-record', { targetId: uidOf(body.targetId) });
        return res.json({ status: 'ok' });
      }
      case 'voice-fetch': {
        // Roblox asks for the audio right after upload so it can save a permanent copy
        const n = notes.get(str(body.voiceId, 64));
        if (!n) return res.json({ status: 'ok', found: false });
        return res.json({ status: 'ok', found: true, audio: n.audio, owner: n.owner, target: n.target });
      }
      case 'voice-play': {
        const uid = uidOf(body.userId);
        const s = liveSock(codes[users[uid]]);
        const id = str(body.voiceId, 64);
        if (!s) return res.json({ status: 'ok', found: true, connected: false });
        if (body.missing) { s.emit('voice-missing'); return res.json({ status: 'ok', found: false }); }
        let audio = null;
        if (typeof body.audio === 'string' && body.audio.startsWith('data:audio/') && body.audio.length <= NOTE_MAX_CHARS) {
          audio = body.audio; // supplied by Roblox (permanent copy / admin playback)
        } else {
          const n = notes.get(id);
          if (n && (n.owner === uid || n.target === uid)) audio = n.audio;
        }
        if (!audio) return res.json({ status: 'ok', found: false });
        s.emit('play-voice-note', { audio, id });
        log('voice-play', uid, id.slice(0, 8), audio.slice(5, 20), audio.length);
        return res.json({ status: 'ok', found: true });
      }
      case 'update': {
        const list = Array.isArray(body.players) ? body.players.slice(0, 120) : [];
        const jobId = str(body.jobId, 64) || 'default';
        const v2 = body.v === 2;
        const now = Date.now();
        const group = [], ids = [], unregistered = [];
        for (const p of list) {
          const id = uidOf(p && p.userId);
          const x = fin(p && p.pos && p.pos.x), y = fin(p && p.pos && p.pos.y), z = fin(p && p.pos && p.pos.z);
          if (!id || x === null || y === null || z === null) continue;
          const st = state[id] || (state[id] = {});
          st.pos = { x, y, z }; st.jobId = jobId; st.ts = now;
          st.hall = Math.floor(Number(p.hall) || 0); st.pa = !!p.pa && Math.floor(Number(p.pa) || 0) === st.hall;
          ids.push(id);
          if (users[id]) group.push(id); else unregistered.push(id);
        }
        computeNearby(group);
        const connected = {}, away = {}, lv = {};
        for (const id of ids) {
          const ci = connInfo(id);
          connected[id] = ci.connected;
          if (ci.away > 0) away[id] = ci.away;
          lv[id] = muted[id] ? 0 : (levels[id] || 0);
        }
        const readyVoices = {};
        for (const id of ids) {
          const q = pending[id];
          if (q && q.length) {
            readyVoices[id] = v2 ? q.splice(0) : q.splice(0).pop();
            if (!q.length) delete pending[id];
          }
        }
        return res.json({ status: 'ok', connected, away, levels: lv, readyVoices, unregistered });
      }
      default:
        return res.status(400).json({ error: 'unknown-action' });
    }
  } catch (e) {
    log('roblox error', action, e && e.stack || e);
    return res.status(500).json({ error: 'server' });
  }
});

// ---------- sockets ----------
io.on('connection', (socket) => {
  const ip = String(socket.handshake.headers['x-forwarded-for'] || socket.handshake.address || '').split(',')[0].trim();

  socket.on('join', (data) => {
    if (!rate('join:' + ip, 25, 60000)) return socket.emit('error-msg', 'محاولات كثيرة، انتظر دقيقة ثم حاول');
    const code = str(typeof data === 'string' ? data : data && data.code, 6).trim().toUpperCase();
    const deviceId = str(data && data.deviceId, 80) || socket.id;
    const e = codes[code];
    if (!e) return socket.emit('error-msg', 'الكود غير صحيح أو انتهى. ارجع للعبة وخذ كود جديد');
    const cur = liveSock(e);
    if (cur && cur.id !== socket.id) {
      if (e.deviceId && e.deviceId !== deviceId) return socket.emit('error-msg', 'هذا الكود مستخدم من جهاز آخر');
      removeLinksFor(cur.id);
      cur.emit('replaced');
      cur.data.userId = null; cur.data.code = null;
      cur.disconnect(true);
    }
    if (e.deviceId && e.deviceId !== deviceId && !cur) {
      // same code from a different device after the old one dropped: allow only after grace expired
      if (e.everConnected && Date.now() - e.lastSeen < GRACE_MS) return socket.emit('error-msg', 'هذا الكود مستخدم من جهاز آخر');
    }
    e.socketId = socket.id;
    e.deviceId = deviceId;
    e.everConnected = true;
    e.lastSeen = Date.now();
    e.mobile = !!(data && data.mobile);
    socket.data.code = code;
    socket.data.userId = e.userId;
    log('join', e.userId, e.mobile ? 'mobile' : 'pc');
    socket.emit('joined', { userId: e.userId, username: e.username, ice: iceServers(), md: MAX_DIST, mute: !!muted[e.userId] });
  });

  socket.on('voice-level', (lv) => {
    const uid = socket.data.userId;
    if (!uid) return;
    const n = Number(lv);
    levels[uid] = isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
  });

  socket.on('signal', (msg) => {
    const uid = socket.data.userId;
    if (!uid || !msg || typeof msg.to !== 'string') return;
    if (!links.has(linkKey(socket.id, msg.to))) return;
    let size = 0;
    try { size = JSON.stringify(msg.data).length; } catch (e) { return; }
    if (size > 20000) return;
    const t = io.sockets.sockets.get(msg.to);
    if (t) t.emit('signal', { from: socket.id, data: msg.data });
  });

  socket.on('peer-retry', (msg) => {
    if (!socket.data.userId || !msg || typeof msg.id !== 'string') return;
    const key = linkKey(socket.id, msg.id);
    if (links.has(key)) {
      links.delete(key);
      const t = io.sockets.sockets.get(msg.id);
      if (t) t.emit('peer-remove', { id: socket.id });
    }
  });

  socket.on('upload-voice-note', (d) => {
    const uid = socket.data.userId;
    if (!uid || !d) return;
    if (!rate('note:' + uid, 4, 10000)) return socket.emit('note-error', 'بطيء شوي');
    const audio = typeof d.audio === 'string' ? d.audio : '';
    const target = uidOf(d.targetId);
    if (!target || !audio.startsWith('data:audio/') || audio.length > NOTE_MAX_CHARS) return socket.emit('note-error', 'الرسالة الصوتية طويلة');
    const duration = Math.max(1, Math.min(120, Math.round(Number(d.duration) || 1)));
    const id = 'v_' + crypto.randomBytes(9).toString('hex');
    // per-user cap
    const mine = [...notes.entries()].filter(([, n]) => n.owner === uid);
    while (mine.length >= NOTES_PER_USER) { dropNote(mine.shift()[0]); }
    notes.set(id, { audio, owner: uid, target, ts: Date.now(), size: audio.length });
    noteBytes += audio.length;
    while (noteBytes > NOTE_TOTAL_MAX && notes.size) { dropNote(notes.keys().next().value); }
    (pending[uid] = pending[uid] || []).push({ voiceId: id, targetId: target, duration });
    socket.emit('note-saved', { id });
  });

  socket.on('note-play-failed', (d) => {
    const uid = socket.data.userId;
    if (!uid || !rate('npf:' + uid, 5, 10000)) return;
    log('voice-play FAILED', uid, str(d && d.id, 10), str(d && d.why, 120));
  });

  socket.on('disconnect', () => {
    removeLinksFor(socket.id);
    const code = socket.data.code;
    const e = code && codes[code];
    if (e && e.socketId === socket.id) {
      e.socketId = null;
      e.lastSeen = Date.now();
      levels[e.userId] = 0;
      log('disconnect', e.userId);
    }
  });
});

// ---------- housekeeping ----------
setInterval(() => {
  const now = Date.now();
  for (const [id, n] of notes) if (now - n.ts > NOTE_TTL) dropNote(id);
  for (const uid of Object.keys(state)) {
    if (now - (state[uid].ts || 0) > STALE_USER_MS) { log('stale user removed', uid); fullLeave(uid, 'force-disconnect'); }
  }
}, 60000);

app.get('/health', (req, res) => res.json({ ok: true, users: Object.keys(users).length, sockets: io.engine.clientsCount, links: links.size, notes: notes.size }));

const INDEX = path.join(__dirname, 'public', 'index.html');
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.type('html').send(fs.readFileSync(INDEX, 'utf8'));
});

process.on('uncaughtException', (e) => log('uncaughtException', e && e.stack || e));
process.on('unhandledRejection', (e) => log('unhandledRejection', e && e.stack || e));
process.on('SIGTERM', () => {
  log('SIGTERM');
  io.emit('server-restart');
  setTimeout(() => process.exit(0), 800);
});

server.listen(PORT, () => log('mic server v2.3 listening on', PORT));
