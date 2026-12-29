'use strict';
// Starts the mic server (server.js, unchanged) and adds the Discord ranks bot (discord.js) to the same web server.
// Any error in the bot is only logged: the mic keeps working.
const http = require('http');
const crypto = require('crypto');
const KEY = process.env.MIC_API_KEY || '';
const log = (...a) => console.log(new Date().toISOString(), ...a);
const str = (v, max) => String(v == null ? '' : v).slice(0, max);
const uidOf = v => { const s = String(v == null ? '' : v); return /^\d{1,20}$/.test(s) ? s : null; };
function authed(req) {
  const a = Buffer.from(String(req.get('x-api-key') || '')), b = Buffer.from(KEY);
  return b.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b);
}
const hits = new Map();
function rate(key, limit, ms) {
  const now = Date.now();
  let h = hits.get(key);
  if (!h || now > h.reset) { h = { n: 0, reset: now + ms }; hits.set(key, h); }
  return ++h.n <= limit;
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (now > h.reset) hits.delete(k); }, 60000).unref();

const create = http.createServer;
let app = null, bot = null;
http.createServer = function (...a) {
  if (!app && typeof a[0] === 'function') {
    app = a[0]; http.createServer = create;
    // Discord sends button presses and commands here. It needs the untouched body, so it goes before express
    a[0] = (req, res) => (bot && bot.onHttp && req.method === 'POST' && req.url === '/discord' ? bot.onHttp(req, res) : app(req, res));
  }
  return create.apply(http, a);
};
require('./server.js');
try { bot = require('./discord.js')(app, { authed, rate, log, str, uidOf }); } catch (e) { log('discord module error', e && e.stack || e); }
