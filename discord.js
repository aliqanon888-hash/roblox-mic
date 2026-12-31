'use strict';
// Discord <-> map ranks. Runs only when DISCORD_TOKEN is set, so the mic server is never affected by it.
// - no extra packages: small REST + gateway client
// - POST /gov (same key as /roblox) is used by the map
// - the bot creates the ministry roles, links accounts with a code and keeps the ranks in sync
const API = process.env.DISCORD_API_BASE || 'https://discord.com/api/v10';
const TOKEN = (process.env.DISCORD_TOKEN || '').trim().replace(/^Bot\s+/i, '');
const crypto = require('crypto');
// public key of the Discord application (not a secret): proves that a request to /discord really is from Discord
const PUBLIC_KEY = process.env.DISCORD_PUBLIC_KEY || '59164ce7d44e42a1d51563c65532e2d52d57f5a4944248cfd0f764719513c7c9';
const WS = globalThis.WebSocket || require('ws');
const PERMS = String((1n << 28n) | (1n << 10n) | (1n << 11n)); // manage roles, view, send

// ranks, lowest first: the order must be the same as GovConfig.GRADES in the map
const GRADES = {
  police: ['مسؤول اعلانات الداخلية', 'مستجد', 'جندي', 'جندي اول', 'عريف', 'وكيل رقيب', 'رقيب', 'رقيب اول', 'رئيس رقباء', 'ملازم', 'ملازم اول', 'نقيب', 'رائد', 'مقدم', 'عقيد', 'عميد', 'لواء', 'فريق', 'فريق اول', 'جنرال', 'مسؤول شؤون الداخلية', 'نائب وزير الداخلية', 'وزير الداخلية'],
  ems: ['مسعف', 'ممرض', 'دكتور', 'بروفيسور', 'جراح', 'مسؤول المسعفين', 'نائب وزير الصحة', 'وزير الصحة'],
  justice: ['محامي تحت التدريب', 'محامي', 'محامي متمكن', 'محامي متمرس', 'محامي خبير', 'طالب كلية القضاة', 'قاضي', 'قاضي متمكن', 'قاضي متمرس', 'قاضي خبير', 'قاضي محترف', 'قاضي محكمة عليا', 'مستشار وزير العدل', 'نائب وزير العدل', 'وزير العدل'],
};
const VERSION = 2; // of the list above. A map server that still runs an older list must not read or change ranks
const ORDER = ['police', 'ems', 'justice'];
// everyone in a ministry gets this role next to his rank
const SECTOR = { police: 'منسوبي وزارة الداخلية', ems: 'منسوبي وزارة الصحة', justice: 'منسوبي وزارة العدل' };
// an extra job that can be held together with a rank: giving a rank never takes it away
const SIDE = { police: [1], ems: [], justice: [] };
// used by the command that creates missing roles, top to bottom
const LOOK = { police: ['👮', 0x3498db], ems: ['🩺', 0xe91e63], justice: ['⚖️', 0x2e8b6f] };
const LAYOUT = ['justice', 'ems', 'police'].flatMap(s => [
  ...GRADES[s].map((n, i) => ({ rank: [s, i + 1], name: LOOK[s][0] + ' | 『' + n + '』', color: LOOK[s][1] })).reverse(),
  { sector: s, name: LOOK[s][0] + ' | 『' + SECTOR[s] + '』', color: LOOK[s][1], hoist: true },
]);

// "👮 | 『فـريـق أول』" -> "فريق اول": symbols, colours, long letters and hidden marks do not matter
const norm = s => String(s).split('|').pop().normalize('NFKC').replace(/[\u0610-\u061A\u0640\u064B-\u065F\u0670\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '')
  .replace(/[أإآٱ]/g, 'ا').replace(/ؤ/g, 'و').replace(/[ةہە]/g, 'ه').replace(/[ىی]/g, 'ي').replace(/ک/g, 'ك').replace(/[^\u0621-\u064A ]/g, ' ').replace(/\s+/g, ' ').trim();
const byName = new Map();
for (const s of ORDER) GRADES[s].forEach((n, i) => byName.set(norm(n), { s, g: i + 1 }));
for (const s of ORDER) byName.set(norm(SECTOR[s]), { s, g: 0 });

module.exports = function attach(app, h) {
  const { authed, rate, log, str, uidOf } = h;
  const D = { app: null, guild: null, guilds: new Set(), ready: false, user: null };
  const codes = new Map();   // code -> { uid, name, exp }
  const linked = new Map();  // roblox uid -> { d, tag, exp }   waiting for the map to pick it up
  const unlinked = new Map(); // discord id -> exp
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  // ---------- REST ----------
  // Discord sometimes blocks the shared Render address for a while (429 without retry_after): wait instead of asking again and again
  let blockedUntil = 0;
  const blockedError = () => { const e = new Error('Discord blocks this server address for now'); e.status = 429; e.blocked = true; return e; };
  async function rest(method, path, body, reason, tries = 6) {
    let last = 0, info = '';
    const answer = path.startsWith('/interactions/'); // must be tried anyway, the user is waiting
    if (!answer && Date.now() < blockedUntil) throw blockedError();
    for (let i = 0; i < tries; i++) {
      const headers = { Authorization: 'Bot ' + TOKEN, 'User-Agent': `DiscordBot (${process.env.RENDER_EXTERNAL_URL || 'https://discord.com'}, 1.0)` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (reason) headers['X-Audit-Log-Reason'] = encodeURIComponent(reason);
      const r = await fetch(API + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(15000) });
      if (r.status === 429) {
        const j = await r.json().catch(() => ({}));
        if (!Number(j.retry_after)) {
          const s = Math.min(300, Math.max(30, Number(r.headers.get('retry-after')) || 60));
          if (Date.now() >= blockedUntil) log('discord: address blocked, waiting', s, 's, asked for', r.headers.get('retry-after'));
          blockedUntil = Date.now() + s * 1000;
          if (!answer || i >= 2) throw blockedError();
          await sleep(500);
          continue;
        }
        last = 429; info = 'wait ' + j.retry_after;
        await sleep(Math.min(30, Number(j.retry_after) || 1) * 1000 + 100);
        continue;
      }
      if (r.status >= 500) { last = r.status; info = (await r.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 120); await sleep(700 * (i + 1)); continue; }
      const text = await r.text();
      const j = text ? JSON.parse(text) : null;
      if (!r.ok) { const e = new Error('discord ' + r.status + ' ' + (j && j.message)); e.status = r.status; e.code = j && j.code; throw e; }
      return j;
    }
    const e = new Error(`too many retries, last answer ${last} ${info}`);
    e.status = last;
    throw e;
  }

  // ---------- reading over the gateway ----------
  // the gateway connection is not affected by the block above, so roles and members are read from it; REST is only the backup
  const gRoles = new Map(); // guild id -> Map(role id -> role), kept up to date by events
  let gw = null, nonce = 0, askTimer = null, askedAt = 0, queue = new Map(); // queue: member id -> [resolve, reject]
  const waiting = new Map(); // nonce -> { got, left }
  function flush() {
    askTimer = null; askedAt = Date.now();
    const part = [...queue].slice(0, 100);
    for (const [id] of part) queue.delete(id);
    if (queue.size) askTimer = setTimeout(flush, 600);
    const n = 'm' + (++nonce), all = new Map(part);
    const fail = () => { waiting.delete(n); for (const w of all.values()) w.no(new Error('no answer from the gateway')); };
    if (!gw || !part.length) return fail();
    waiting.set(n, { all, timer: setTimeout(fail, 4000) });
    gw(8, { guild_id: D.guild, user_ids: [...all.keys()], limit: 0, nonce: n });
  }
  function ask(id) { // -> member, or null when Discord does not know him
    if (!gw) return Promise.reject(new Error('gateway is off'));
    let w = queue.get(id);
    if (!w) { w = {}; w.p = new Promise((yes, no) => { w.yes = yes; w.no = no; }); queue.set(id, w); }
    if (!askTimer) askTimer = setTimeout(flush, Math.max(40, askedAt + 600 - Date.now()));
    return w.p;
  }
  function onChunk(d) {
    const w = waiting.get(d.nonce);
    if (!w) return;
    for (const m of d.members || []) { const x = w.all.get(m.user.id); if (x) { x.yes(m); w.all.delete(m.user.id); } }
    if ((d.chunk_index || 0) + 1 < (d.chunk_count || 1)) return;
    clearTimeout(w.timer); waiting.delete(d.nonce);
    for (const x of w.all.values()) x.yes(null);
  }

  // ---------- roles ----------
  let rolesAt = 0, rolesP = null, table = null;
  function roles(force) {
    if (!force && rolesP && Date.now() - rolesAt < 30000) return rolesP;
    rolesAt = Date.now();
    const known = !force && gRoles.get(D.guild);
    rolesP = (known ? Promise.resolve([...known.values()]) : rest('GET', `/guilds/${D.guild}/roles`)).then(list => {
      list.sort((a, b) => b.position - a.position);
      table = { list, info: new Map(), rank: {}, sector: {} }; // info: role id -> { s, g }
      for (const s of ORDER) table.rank[s] = {};
      for (const r of list) {
        const x = !r.managed && byName.get(norm(r.name));
        if (!x) continue;
        if (x.g === 0) { table.info.set(r.id, x); if (!table.sector[x.s]) table.sector[x.s] = r.id; }
        else { table.info.set(r.id, x); if (!table.rank[x.s][x.g]) table.rank[x.s][x.g] = r.id; }
      }
      return table;
    });
    rolesP.catch(() => { rolesP = null; });
    return rolesP;
  }
  let told = '';
  async function report() {
    const t = await roles(), miss = [], under = [];
    const me = await ask(D.user).catch(() => null);
    const top = me ? Math.max(0, ...t.list.filter(r => me.roles.includes(r.id)).map(r => r.position)) : Infinity;
    let n = 0;
    for (const x of LAYOUT) {
      const id = x.sector ? t.sector[x.sector] : t.rank[x.rank[0]][x.rank[1]];
      if (!id) { miss.push(norm(x.name)); continue; }
      n++;
      if (t.list.find(r => r.id === id).position >= top) under.push(norm(x.name));
    }
    const text = `${n}/${LAYOUT.length}` + (miss.length ? ' missing: ' + miss.join(', ') : '') + (under.length ? ' above the bot: ' + under.join(', ') : '') + (me ? '' : ' (bot position unknown)');
    if (text !== told) { told = text; log('discord: ranks connected', text); }
  }
  let reportTimer = null;
  const later = () => { clearTimeout(reportTimer); reportTimer = setTimeout(() => report().catch(e => log('discord: report', e.message)), 4000); if (reportTimer.unref) reportTimer.unref(); };
  const members = new Map(); // id -> { at, m }
  async function member(id, force) {
    const c = members.get(id);
    if (!force && c && Date.now() - c.at < 12000) return c.m;
    let m = await ask(id).catch(() => null);
    if (m) { members.set(id, { at: Date.now(), m }); return m; }
    // "not found" takes a rank away, so it is only believed from REST
    try { m = await rest('GET', `/guilds/${D.guild}/members/${id}`); } catch (e) {
      if (e.status === 404 && (e.code === 10007 || e.code === 10013)) m = null; else throw e;
    }
    members.set(id, { at: Date.now(), m });
    return m;
  }
  // one rank for a member. last = the sector he already has in the map (a newly given sector wins)
  function best(m, t, last) {
    const top = {};
    for (const id of (m && m.roles) || []) { const x = t.info.get(id); if (x && x.g > 0 && x.g > (top[x.s] || 0)) top[x.s] = x.g; }
    const have = ORDER.filter(s => top[s]);
    if (!have.length) return null;
    const s = have.find(x => x !== last) || have[0];
    return { s, g: top[s] };
  }
  // keep only this rank (and its ministry role); every other role of the member stays as it is
  async function setRank(id, want, m, t) {
    const side = r => { const x = t.info.get(r); return want && x.s === want.s && SIDE[x.s].includes(x.g); };
    const keep = m.roles.filter(r => !t.info.has(r) || side(r));
    if (want) {
      const r = t.rank[want.s][want.g];
      if (!r) return false;
      keep.push(r);
      if (t.sector[want.s]) keep.push(t.sector[want.s]);
    }
    const a = [...new Set(keep)].sort().join(), b = [...m.roles].sort().join();
    if (a === b) return true;
    const x = await rest('PATCH', `/guilds/${D.guild}/members/${id}`, { roles: [...new Set(keep)] }, 'map rank');
    members.set(id, { at: Date.now(), m: x && x.roles ? x : { ...m, roles: [...new Set(keep)] } });
    return true;
  }

  let building = false;
  async function build() {
    if (building) return 'الرتب تنشئ الحين، انتظر شوي';
    building = true;
    try {
      let t = await roles(true);
      const ids = [];
      let made = 0;
      const fresh = new Set();
      for (const x of LAYOUT) {
        let id = x.sector ? t.sector[x.sector] : t.rank[x.rank[0]][x.rank[1]];
        if (!id) {
          const r = await rest('POST', `/guilds/${D.guild}/roles`, { name: x.name, permissions: '0', color: x.color || 0, hoist: !!x.hoist, mentionable: false }, 'ministry roles');
          id = r.id;
          fresh.add(id);
          made++;
        }
        if (id) ids.push(id);
      }
      // every new role goes right under the one before it in the list
      t = await roles(true);
      const me = await rest('GET', `/guilds/${D.guild}/members/${D.user}`);
      const topPos = Math.max(0, ...t.list.filter(r => me.roles.includes(r.id)).map(r => r.position));
      let moved = true;
      if (made) {
        const mine = t.list.filter(r => r.id !== D.guild && r.position < topPos); // high -> low
        const rest_ = mine.filter(r => !fresh.has(r.id)).map(r => r.id);
        ids.forEach((id, k) => {
          if (!fresh.has(id) || !mine.some(r => r.id === id)) return;
          const up = rest_.indexOf(ids[k - 1]), down = rest_.indexOf(ids[k + 1]);
          rest_.splice(up >= 0 ? up + 1 : down >= 0 ? down : rest_.length, 0, id);
        });
        const n = rest_.length;
        try { await rest('PATCH', `/guilds/${D.guild}/roles`, rest_.map((id, i) => ({ id, position: n - i })), 'ministry roles'); } catch (e) { moved = false; log('discord: positions', e.message); }
        await roles(true);
      }
      return made ? `تم إنشاء ${made} رتبة ✅\nأي عضو مربوط تعطيه رتبة منها توصله بالماب خلال دقيقة.` + (moved ? '' : '\nما قدرت أرتبها، ارفع رتبة البوت فوق بإعدادات السيرفر.') : 'كل الرتب موجودة من قبل ✅';
    } finally { building = false; }
  }

  // ---------- list of linked players ----------
  // the map keeps the real list; this copy is only in memory and the map sends it again after a restart
  const dir = new Map();   // roblox uid -> { d, n: character, u: roblox username }
  let dirReady = false;
  const users = new Map(); // discord id -> { at, u: username, g: display name }
  const PAGE = 10;
  const plain = v => String(v || '').normalize('NFKC').toLowerCase().replace(/[\u064B-\u0652\u0640]/g, '').replace(/[أإآ]/g, 'ا').replace(/ة/g, 'ه').replace(/ى/g, 'ي').replace(/\s+/g, ' ').trim();
  const safe = v => String(v || '؟').replace(/([\\*_`~|<>@#\[\]()])/g, '\\$1');
  const code_ = v => '`' + String(v || '؟').replace(/`/g, '') + '`';
  const asking = new Map(); // discord id -> request on its way
  function lookup(ids) { // fills in the Discord usernames
    const q = ids.filter(d => !asking.has(d) && (!users.has(d) || Date.now() - users.get(d).at > 6 * 3600000));
    const one = async d => {
      try {
        let u;
        const m = await member(d);
        u = m ? m.user : await rest('GET', `/users/${d}`);
        users.set(d, { at: Date.now(), u: u.username, g: u.global_name || '' });
      } catch (e) { if (e.status === 404) users.set(d, { at: Date.now(), u: '', g: '' }); else if (!e.blocked) log('discord: user', e.message); }
    };
    if (q.length) { const all = Promise.all(q.map(d => one(d).then(() => asking.delete(d)))); for (const d of q) asking.set(d, all); for (const d of ids) if (!users.has(d) && !asking.has(d)) asking.set(d, all); }
    return Promise.all(ids.map(d => asking.get(d)));
  }
  // names are asked for ahead of time, so the list can answer at once
  const warm = () => { if (D.ready && D.guild) lookup([...new Set([...dir.values()].map(x => x.d))]).catch(() => {}); };
  setInterval(warm, 60000).unref();
  async function listPage(page, query) {
    const q = plain(query).replace(/^@/, ''), id = (String(query).match(/^<@!?(\d+)>$/) || [])[1];
    let late = false;
    let all = [...dir].map(([uid, x]) => ({ uid, ...x }));
    if (q) {
      const ids = [...new Set(all.map(x => x.d))];
      await Promise.race([lookup(ids), sleep(1200)]); // Discord waits 3 seconds for the answer
      late = ids.some(d => !users.has(d));
      all = all.filter(x => {
        const u = users.get(x.d) || {};
        return id ? x.d === id : x.d === q || x.uid === q || [x.n, x.u, u.u, u.g].some(v => plain(v).includes(q));
      });
    }
    all.sort((a, b) => plain(a.n || a.u).localeCompare(plain(b.n || b.u), 'ar'));
    const pages = Math.max(1, Math.ceil(all.length / PAGE));
    page = Math.min(Math.max(0, page | 0), pages - 1);
    const show = all.slice(page * PAGE, page * PAGE + PAGE);
    await Promise.race([lookup(show.map(x => x.d)), sleep(600)]);
    const lines = show.map((x, k) => {
      const u = users.get(x.d);
      return `**${page * PAGE + k + 1}. ${safe(x.n || 'بدون شخصية')}**\n🎮 روبلوكس: ${code_(x.u)}\n💬 ديسكورد: ${u && u.u ? code_(u.u) + ' · ' : ''}<@${x.d}>`;
    });
    const none = !dirReady ? 'اللائحة ما وصلت من الماب للحين. خل أحد يدخل الماب، وجرب بعد دقيقة.' : q ? 'ما لقيت أحد بهالاسم.' : 'ما فيه أحد رابط حسابه للحين.';
    const b = (label, p, off) => ({ type: 2, style: 2, label, custom_id: `dl:${p}:${query}`, disabled: off });
    const row = [b('السابق', page - 1, page <= 0), b('التالي', page + 1, page >= pages - 1), { type: 2, style: 1, label: 'بحث', emoji: { name: '🔎' }, custom_id: 'dlfind' }];
    if (q) row.push({ type: 2, style: 2, label: 'عرض الكل', custom_id: 'dlall' });
    return {
      embeds: [{ title: q ? `🔎 نتائج البحث: ${safe(query)}` : '🔗 المربوطين بالماب', color: 0x793de6, description: lines.join('\n\n') || none, footer: { text: `العدد: ${all.length} · صفحة ${page + 1} من ${pages}` + (late ? ' · يوزرات ديسكورد تتحمل، أعد البحث بعد شوي' : '') } }],
      components: [{ type: 1, components: row }], allowed_mentions: { parse: [] },
    };
  }
  // Answers directly (4 = new message, 7 = change this one). The "thinking" answers go through /webhooks,
  // and Discord blocks that address for the shared Render IP (429 without retry_after).
  async function showList(i, type, page, query) {
    let data;
    try { data = await listPage(page, String(query || '').replace(/\s+/g, ' ').trim().slice(0, 40)); } catch (e) { log('discord: list', e.message); data = { content: 'صار خطأ، جرب مرة ثانية.' }; }
    return reply(i, type, type === 4 ? { ...data, flags: 64 } : data);
  }

  // ---------- commands ----------
  const COMMANDS = [
    { name: 'ربط', description: 'اربط حسابك بالماب بالكود اللي يطلع لك من F1', options: [{ type: 3, name: 'الكود', description: 'الكود من داخل الماب', required: true, min_length: 6, max_length: 10 }] },
    { name: 'فك-الربط', description: 'يفك ربط حسابك بالماب' },
    { name: 'انشاء-الرتب', description: 'ينشئ رتب الوزارات (للإدارة)', default_member_permissions: String(1n << 28n) },
    { name: 'لوحة-الربط', description: 'يرسل لوحة ربط الحساب بهالروم (للإدارة)', default_member_permissions: String(1n << 28n) },
    { name: 'المربوطين', description: 'لائحة كل اللي رابطين حساباتهم بالماب مع بحث (للإدارة)', default_member_permissions: String(1n << 28n), options: [{ type: 3, name: 'بحث', description: 'اسم شخصية أو يوزر روبلوكس أو يوزر ديسكورد', required: false, max_length: 40 }] },
  ].map(c => ({ type: 1, contexts: [0], ...c }));
  // 40060 = Discord already took the first try, so it is fine
  const reply = async (i, type, data) => i.http ? i.http({ type, data }) : rest('POST', `/interactions/${i.id}/${i.token}/callback`, { type, data }).catch(e => { if (e.code !== 40060) throw e; });
  const say = (i, content) => reply(i, 4, { content, flags: 64, allowed_mentions: { parse: [] } });
  function link(i, raw) {
    const u = i.member.user;
    if (!rate('dlink:' + u.id, 6, 60000)) return say(i, 'محاولات كثيرة، انتظر دقيقة');
    const code = String(raw || '').trim().toUpperCase();
    const c = codes.get(code);
    if (!c || c.exp < Date.now()) return say(i, 'الكود غلط أو انتهى. ادخل الماب واضغط F1 ثم ديسكورد وخذ كود جديد.');
    codes.delete(code);
    linked.set(c.uid, { d: u.id, tag: u.global_name || u.username, exp: Date.now() + 15 * 60000 });
    unlinked.delete(u.id);
    members.delete(u.id);
    return say(i, `الكود صحيح ✅ الحساب: **${c.name.replace(/[*_`~|<>@]/g, '')}**\nخلك داخل الماب، ويطلع لك تأكيد الربط خلال نص دقيقة.`);
  }
  async function onInteraction(i) {
    if (i.guild_id !== D.guild || !i.member) return;
    const manager = (BigInt(i.member.permissions) & ((1n << 28n) | (1n << 3n))) !== 0n;
    if (i.type === 2) {
      if (i.data.name === 'ربط') return link(i, i.data.options && i.data.options[0] && i.data.options[0].value);
      if (i.data.name === 'فك-الربط') { unlinked.set(i.member.user.id, Date.now() + 24 * 3600000); return say(i, 'تم. الربط ينفك أول ما تكون داخل الماب، وتنشال رتب الوزارات من حسابك هنا.'); }
      if (!manager) return say(i, 'هذا الأمر للإدارة فقط');
      if (i.data.name === 'المربوطين') return showList(i, 4, 0, i.data.options && i.data.options[0] && i.data.options[0].value);
      if (i.data.name === 'لوحة-الربط') {
        // the panel is the answer itself, so nothing has to be sent to Discord
        return reply(i, 4, {
          embeds: [{ title: '🔗 ربط حسابك بالماب', color: 0x793de6, description: '1. ادخل الماب واضغط **F1** ثم **ديسكورد**.\n2. انسخ الكود اللي يطلع لك.\n3. اضغط الزر تحت واكتب الكود.\n\nبعد الربط، أي رتبة تجيك هنا توصلك بالماب.' }],
          components: [{ type: 1, components: [{ type: 2, style: 1, label: 'ربط الحساب', emoji: { name: '🔗' }, custom_id: 'gov_link' }] }],
        });
      }
      if (i.data.name === 'انشاء-الرتب') {
        const job = build().catch(e => {
          log('discord: build', e.message);
          return e.status === 403 ? 'ما عندي صلاحية. عطني Manage Roles وارفع رتبتي فوق، وجرب مرة ثانية.' : 'صار خطأ، جرب مرة ثانية.';
        });
        return say(i, await Promise.race([job, sleep(1800).then(() => 'الرتب تنشئ الحين ⏳ اكتب الأمر مرة ثانية بعد دقيقة عشان تشوف النتيجة.')]));
      }
    } else if (i.type === 3 && i.data.custom_id === 'gov_link') {
      return reply(i, 9, { custom_id: 'gov_code', title: 'ربط الحساب', components: [{ type: 1, components: [{ type: 4, custom_id: 'code', label: 'الكود من داخل الماب', style: 1, min_length: 6, max_length: 10, required: true }] }] });
    } else if (/^dl/.test(i.data.custom_id || '')) {
      if (!manager) return say(i, 'هذا الأمر للإدارة فقط');
      const c = i.data.custom_id;
      if (i.type === 5) return showList(i, 7, 0, i.data.components[0].components[0].value);
      if (c === 'dlfind') return reply(i, 9, { custom_id: 'dlq', title: 'بحث بالمربوطين', components: [{ type: 1, components: [{ type: 4, custom_id: 'q', label: 'اسم شخصية / يوزر روبلوكس / يوزر ديسكورد', style: 1, min_length: 1, max_length: 40, required: true }] }] });
      const m = c.match(/^dl:(-?\d+):([^]*)$/);
      return showList(i, 7, m ? Number(m[1]) : 0, m ? m[2] : '');
    } else if (i.type === 5 && i.data.custom_id === 'gov_code') {
      return link(i, i.data.components[0].components[0].value);
    }
  }

  // ---------- answers over HTTP ----------
  // Discord calls POST /discord and the answer goes back in the same request: works even while our address is blocked
  const key = crypto.createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(PUBLIC_KEY, 'hex')]), format: 'der', type: 'spki' });
  D.onHttp = (req, res) => {
    const parts = [];
    let size = 0, sent = false;
    const send = (code, o) => { if (sent) return; sent = true; res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
    req.on('error', () => {});
    req.on('data', c => { size += c.length; if (size > 300000) { send(413, { error: 'big' }); req.destroy(); } else parts.push(c); });
    req.on('end', async () => {
      if (sent) return;
      const raw = Buffer.concat(parts);
      let i;
      try {
        const sig = Buffer.from(String(req.headers['x-signature-ed25519'] || ''), 'hex');
        const ok = sig.length === 64 && crypto.verify(null, Buffer.concat([Buffer.from(String(req.headers['x-signature-timestamp'] || '')), raw]), key, sig);
        if (!ok) return send(401, { error: 'signature' });
        i = JSON.parse(raw);
      } catch (e) { return send(401, { error: 'signature' }); }
      if (i.type === 1) return send(200, { type: 1 });
      i.http = o => send(200, o);
      try {
        if (!D.guild) return await say(i, 'البوت يشتغل الحين، جرب بعد ثواني.');
        await onInteraction(i);
      } catch (e) { log('discord: http', e.message); }
      if (!sent) await say(i, 'صار خطأ، جرب مرة ثانية.');
    });
  };
  // tells Discord to use the address above; tried again until it works. Until then the gateway is used as before
  let hooked = false, hooking = false;
  async function hook() {
    const base = (process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
    if (hooked || hooking || !base || !D.ready) return;
    hooking = true;
    try { await rest('PATCH', '/applications/@me', { interactions_endpoint_url: base + '/discord' }, undefined, 2); hooked = true; log('discord: answers over http are on'); } catch (e) { if (!e.blocked) log('discord: http setup', e.message); }
    hooking = false;
  }
  setInterval(hook, 60000).unref();

  // ---------- gateway ----------
  let backoff = 3000, stopped = false;
  function pickGuild() {
    const want = (process.env.DISCORD_GUILD || '').trim();
    const g = want ? (D.guilds.has(want) ? want : null) : D.guilds.size === 1 ? [...D.guilds][0] : null;
    if (!want && D.guilds.size > 1) log('discord: the bot is in more than one server, set DISCORD_GUILD');
    if (g === D.guild) return;
    D.guild = g; rolesP = null; members.clear();
    if (g) rest('PUT', `/applications/${D.app}/guilds/${g}/commands`, COMMANDS).then(() => log('discord: commands ready')).catch(e => { log('discord: commands', e.message); if (e.blocked) setTimeout(() => { if (D.guild === g) { D.guild = null; pickGuild(); } }, 120000).unref(); });
  }
  async function connect() {
    let ws, beat = null, seq = null, acked = true;
    const again = () => { D.ready = false; if (stopped) return; setTimeout(connect, backoff + Math.random() * 1000); backoff = Math.min(backoff * 2, 60000); };
    try {
      ws = new WS('wss://gateway.discord.gg/?v=10&encoding=json');
    } catch (e) {
      log('discord: connect', e.message);
      return again();
    }
    const send = (op, d) => { if (ws.readyState === 1) ws.send(JSON.stringify({ op, d })); };
    ws.addEventListener('message', ev => {
      let p; try { p = JSON.parse(ev.data); } catch (e) { return; }
      if (p.s) seq = p.s;
      if (p.op === 10) {
        clearInterval(beat);
        beat = setInterval(() => { if (!acked) { ws.close(4000); return; } acked = false; send(1, seq); }, p.d.heartbeat_interval);
        send(2, { token: TOKEN, intents: 1, properties: { os: 'linux', browser: 'roblox-mic', device: 'roblox-mic' }, presence: { status: 'online', afk: false, since: null, activities: [{ name: 'ذا بروس', type: 0 }] } });
      } else if (p.op === 11) acked = true;
      else if (p.op === 1) send(1, seq);
      else if (p.op === 7 || p.op === 9) ws.close(4000);
      else if (p.op === 0) {
        if (p.t === 'READY') {
          backoff = 3000;
          gw = send;
          D.app = p.d.application.id; D.user = p.d.user.id; D.guilds = new Set(p.d.guilds.map(x => x.id)); D.guild = null; D.ready = true;
          log('discord: online', p.d.user.username, 'servers', D.guilds.size);
          pickGuild();
          hook();
        } else if (p.t === 'GUILD_CREATE') { D.guilds.add(p.d.id); if (Array.isArray(p.d.roles)) { gRoles.set(p.d.id, new Map(p.d.roles.map(r => [r.id, r]))); rolesAt = 0; } pickGuild(); later(); }
        else if (p.t === 'GUILD_MEMBERS_CHUNK') onChunk(p.d);
        else if (p.t === 'GUILD_DELETE' && !p.d.unavailable) { D.guilds.delete(p.d.id); pickGuild(); }
        else if (/^GUILD_ROLE_/.test(p.t)) {
          rolesAt = 0;
          const g = gRoles.get(p.d.guild_id);
          if (g) { if (p.t === 'GUILD_ROLE_DELETE') g.delete(p.d.role_id); else if (p.d.role) g.set(p.d.role.id, p.d.role); }
          later();
        }
        else if (p.t === 'INTERACTION_CREATE') onInteraction(p.d).catch(e => log('discord: interaction', e.message));
      }
    });
    ws.addEventListener('error', () => {});
    ws.addEventListener('close', ev => {
      clearInterval(beat);
      if (gw === send) gw = null;
      if ([4004, 4010, 4011, 4012, 4013, 4014].includes(ev.code)) { stopped = true; D.ready = false; log('discord: closed', ev.code, 'check the bot settings'); return; }
      log('discord: closed', ev.code, 'reconnecting');
      again();
    });
  }

  // ---------- map endpoint ----------
  app.post('/gov', async (req, res) => {
    if (!authed(req)) return res.status(401).json({ error: 'unauthorized' });
    if (!rate('gov:' + (req.ip || 'x'), 60, 1000)) return res.status(429).json({ error: 'rate' });
    const b = req.body || {};
    const on = !!TOKEN && D.ready && !!D.guild;
    try {
      if (b.action === 'code') {
        const uid = uidOf(b.uid), code = str(b.code, 10).toUpperCase();
        if (!uid || !/^[A-Z0-9]{6,10}$/.test(code)) return res.status(400).json({ error: 'bad' });
        for (const [c, x] of codes) if (x.uid === uid || x.exp < Date.now()) codes.delete(c);
        codes.set(code, { uid, name: str(b.name, 60) || uid, exp: Date.now() + 10 * 60000 });
        return res.json({ ok: true, on });
      }
      // list of linked players: { add: { uid: { d, n, u } }, remove: [uid], reset: first part, done: last part }
      if (b.action === 'dir') {
        if (b.reset === true) { dir.clear(); dirReady = false; }
        for (const u of Array.isArray(b.remove) ? b.remove.slice(0, 500) : []) dir.delete(String(u));
        for (const [u, x] of Object.entries(b.add && typeof b.add === 'object' ? b.add : {}).slice(0, 500)) {
          const d = uidOf(x && x.d);
          if (uidOf(u) && d) dir.set(u, { d, n: str(x.n, 60), u: str(x.u, 30) });
        }
        if (b.done === true) dirReady = true;
        warm();
        return res.json({ ok: true, on, dir: dirReady, count: dir.size });
      }
      if (!on) return res.json({ ok: true, on: false });
      const old = b.v !== VERSION;
      if (b.action === 'set') {
        if (old) return res.json({ ok: true, on: true, done: false });
        const d = uidOf(b.d), s = ORDER.includes(b.s) ? b.s : null, g = Number(b.g) || 0;
        if (!d || (s && !GRADES[s][g - 1])) return res.status(400).json({ error: 'bad' });
        const t = await roles(), m = await member(d, true);
        if (!m) return res.json({ ok: true, on: true, done: false });
        const done = await setRank(d, s ? { s, g } : null, m, t);
        return res.json({ ok: true, on: true, done });
      }
      if (b.action === 'sync') {
        const out = { ok: true, on: true, dir: dirReady, linked: {}, unlinked: [], ranks: {} };
        const now = Date.now();
        for (const u of Array.isArray(b.drop) ? b.drop.slice(0, 120) : []) linked.delete(String(u)); // the map refused this link
        const links = b.links && typeof b.links === 'object' ? Object.entries(b.links).slice(0, 120) : [];
        for (const [uid, x] of links) { const l = linked.get(uid); if (l && x && x.d === l.d) linked.delete(uid); }
        for (const u of Array.isArray(b.uids) ? b.uids.slice(0, 120) : []) { const l = linked.get(String(u)); if (l) { if (l.exp < now) linked.delete(String(u)); else out.linked[u] = { d: l.d, tag: l.tag }; } }
        // no answer from Discord: linking still works, and the map keeps the ranks it has
        const t = old ? null : await roles().catch(e => { if (!e.blocked) log('discord: roles', e.message); return null; });
        const q = links.slice();
        // all at once, so many players still need only one question
        if (t) await Promise.all(links.map(([, l]) => { const d = uidOf(l && l.d); return d && !unlinked.has(d) ? member(d).catch(() => {}) : null; }));
        const work = async () => {
          for (let x; (x = q.shift());) {
            const [uid, l] = x;
            const d = uidOf(l && l.d);
            if (!uidOf(uid) || !d) continue;
            if (unlinked.has(d)) { out.unlinked.push(uid); unlinked.delete(d); continue; }
            if (!t) continue;
            try {
              const m = await member(d);
              const r = best(m, t, l.s);
              // the role of his rank does not exist in Discord (deleted / not created yet): do not take the rank away
              if (!r && l.s && !(t.rank[l.s] && t.rank[l.s][Number(l.g)])) continue;
              out.ranks[uid] = r || false;
              if (r && m) setRank(d, r, m, t).catch(e => { if (!e.blocked) log('discord: tidy', e.message); });
            } catch (e) { if (!e.blocked) log('discord: member', e.message); } // no answer = the map keeps the rank
          }
        };
        await Promise.all([work(), work(), work(), work(), work()]);
        return res.json(out);
      }
      return res.status(400).json({ error: 'unknown-action' });
    } catch (e) {
      log('gov error', b.action, e && e.message);
      return res.status(502).json({ error: 'discord' });
    }
  });
  // invite link: only while the bot is not in a server yet
  app.get('/bot', (req, res) => {
    const page = t => res.type('html').send(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><body dir="rtl" style="font:18px system-ui;background:#101215;color:#fff;display:grid;place-items:center;height:100vh;margin:0;text-align:center"><p>${t}</p>`);
    if (!TOKEN) return page('البوت مو مفعّل: ما فيه DISCORD_TOKEN بإعدادات Render');
    if (stopped) return page('التوكن غلط، انسخه من جديد من صفحة البوت');
    if (!D.ready) return page('البوت يشتغل الحين، حدّث الصفحة بعد ثواني');
    if (D.guilds.size) return page('البوت شغال وداخل السيرفر ✅');
    res.redirect(`https://discord.com/oauth2/authorize?client_id=${D.app}&scope=bot+applications.commands&permissions=${PERMS}`);
  });

  if (TOKEN) connect(); else log('discord: DISCORD_TOKEN is not set, ranks bot is off');
  return D;
};
module.exports.norm = norm;
