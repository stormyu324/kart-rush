// 卡丁狂飙 · 联网对战服务器
// 每个房间对应一个 Durable Object（RaceRoom），负责大厅状态和实时转发比赛数据。
// 另有一个全局 Durable Object（Hub），负责幽灵车分享、每日挑战排行榜和快速匹配。
import { DurableObject } from 'cloudflare:workers';

const MAX_PLAYERS = 6;
const TRACK_COUNT = 14;
const DRIVER_COUNT = 8; // 6 位基础车手 + 2 位解锁车手
const CCS = [50, 100, 150];
// 和前端 TRACKS 的顺序一致
export const TRACK_IDS = ['meadow', 'lava', 'snow', 'neon', 'desert', 'rainbow', 'wuhan', 'sf', 'giza', 'paris', 'wall', 'fuji', 'aurora', 'mine'];
const CC_MAX = { 50:33, 100:40, 150:47 }; // 和前端 CCS[cc].max 一致
const EMO_COUNT = 8;
const AUTO_START_MS = 20000;
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const GHOST_KEEP_DAYS = 30, BOARD_KEEP_DAYS = 60, BOARD_SIZE = 200;

// 北京时间的日期，如 2026-12-12（每日挑战按北京时间零点切换）
export const shanghaiDay = ms => new Date(ms + 8 * 3600e3).toISOString().slice(0, 10);
// 每日挑战的赛道、难度、车手由日期决定；前端 dailyCfg 必须和这里完全一致
export function dailyCfg(day){
  let h = 2166136261;
  for (const ch of day) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
  h >>>= 0;
  return { day, track:h % 14, cc:[100, 150][(h >>> 8) % 2], drv:(h >>> 12) % 6, laps:3 };
}
const cleanName = n => String(n || '').replace(/[<>&"'\u0000-\u001f]/g, '').trim().slice(0, 12) || '车手';

// 幽灵车数据：每 0.05 秒一组 [x, y, z, 朝向]。做基础校验，挡住直接改成绩的作弊
export function checkGhost(g){
  if (!g || typeof g !== 'object') return '数据格式不对';
  if (!TRACK_IDS.includes(g.track)) return '赛道不对';
  if (!CC_MAX[g.cc]) return '难度不对';
  if (!Number.isInteger(g.drv) || g.drv < 0 || g.drv >= DRIVER_COUNT) return '车手不对';
  if (typeof g.t !== 'number' || !(g.t >= 15 && g.t <= 400)) return '用时不对';
  const d = g.d;
  if (!Array.isArray(d) || d.length % 4 || d.length < 80 || d.length > 40000) return '录像数据不对';
  for (const x of d) if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > 1e5) return '录像数据不对';
  const n = d.length / 4, want = g.t / 0.05;
  if (Math.abs(n - want) > Math.max(10, want * 0.03)) return '用时和录像对不上';
  const cap = CC_MAX[g.cc] * 1.6 * 0.05 * 1.15; // 加速状态下 0.05 秒内最多能跑多远（水平）
  let jumps = 0, dist = 0;
  for (let i = 4; i < d.length; i += 4) {
    const s = Math.hypot(d[i] - d[i - 4], d[i + 2] - d[i - 2]);
    if (s > cap) { if (++jumps > 8) return '移动速度不正常'; } // 掉出赛道重生会瞬移，允许少量
    else dist += s;
  }
  if (dist / g.t > CC_MAX[g.cc] * 1.4) return '平均速度不正常';
  return null;
}
const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers:{ 'content-type':'application/json; charset=utf-8', 'cache-control':'no-store' } });
const rand = (n, chars = 'abcdefghijkmnpqrstuvwxyz23456789') => { let s = ''; const a = crypto.getRandomValues(new Uint8Array(n)); for (const x of a) s += chars[x % chars.length]; return s; };

export class RaceRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.settings = { track: 0, cc: 100, ai: true, elim: false };
    this.phase = 'lobby';
    this.hostId = null;
    this.seq = 0;
    this.code = null;   // 房间号
    this.pub = false;   // 快速匹配进来的公开房间
    this.autoAt = null; // 公开房间自动开赛的时间
    ctx.blockConcurrencyWhile(async () => {
      const meta = await ctx.storage.get('meta');
      if (meta) Object.assign(this, meta);
      if (typeof this.settings.elim !== 'boolean') this.settings.elim = false; // 旧房间数据没有这个字段
    });
  }

  async save() {
    await this.ctx.storage.put('meta', { settings: this.settings, phase: this.phase, hostId: this.hostId, seq: this.seq, code: this.code, pub: this.pub, autoAt: this.autoAt });
  }

  // 已加入的玩家（排除正在断开的连接）
  players(exclude) {
    return this.ctx.getWebSockets()
      .filter(ws => ws !== exclude)
      .map(ws => ws.deserializeAttachment())
      .filter(a => a && a.id)
      .sort((a, b) => a.joined - b.joined);
  }

  async fetch(request) {
    if (request.headers.get('Upgrade') !== 'websocket') return new Response('expected websocket', { status: 426 });
    const code = new URL(request.url).pathname.split('/').pop().toUpperCase();
    if (!this.code && /^[A-Z0-9]{4,8}$/.test(code)) { this.code = code; await this.save(); }
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({});
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    const me = ws.deserializeAttachment() || {};

    switch (m.t) {
      case 'join': {
        if (me.id) return;
        const list = this.players(ws);
        if (list.length >= MAX_PLAYERS) return this.reject(ws, '房间已满（最多 6 人）');
        if (this.phase === 'racing' && list.length) return this.reject(ws, '比赛正在进行，请等这一场结束后再加入');
        if (!list.length) {
          this.phase = 'lobby';
          // 第一个进来的人决定这是不是公开房间；公开房间随机选赛道、默认电脑补位
          this.pub = !!m.pub;
          if (this.pub) this.settings = { track: Math.floor(Math.random() * TRACK_COUNT), cc: 100, ai: true, elim: false };
        }
        const taken = new Set(list.map(p => p.driver));
        let driver = Number.isInteger(m.driver) && m.driver >= 0 && m.driver < DRIVER_COUNT ? m.driver : 0;
        if (taken.has(driver)) driver = [0, 1, 2, 3, 4, 5].find(d => !taken.has(d));
        const att = { id: 'p' + (++this.seq), name: cleanName(m.name), driver, joined: Date.now() };
        ws.serializeAttachment(att);
        if (!this.hostId || !list.some(p => p.id === this.hostId)) this.hostId = att.id;
        await this.save();
        ws.send(JSON.stringify({ t: 'welcome', id: att.id, pub: this.pub }));
        await this.syncAuto();
        this.lobby();
        await this.report();
        break;
      }
      case 'driver': {
        if (!me.id || this.phase !== 'lobby') return;
        const d = m.driver;
        const taken = new Set(this.players().filter(p => p.id !== me.id).map(p => p.driver));
        if (Number.isInteger(d) && d >= 0 && d < DRIVER_COUNT && !taken.has(d)) { me.driver = d; ws.serializeAttachment(me); }
        this.lobby();
        break;
      }
      case 'settings': {
        if (me.id !== this.hostId || this.phase !== 'lobby' || !m.settings) return;
        const s = m.settings;
        if (Number.isInteger(s.track) && s.track >= 0 && s.track < TRACK_COUNT) this.settings.track = s.track;
        if (CCS.includes(s.cc)) this.settings.cc = s.cc;
        if (typeof s.ai === 'boolean') this.settings.ai = s.ai;
        if (typeof s.elim === 'boolean') this.settings.elim = s.elim;
        await this.save();
        this.lobby();
        break;
      }
      case 'start': {
        if (me.id !== this.hostId || this.phase !== 'lobby') return;
        await this.startRace();
        break;
      }
      case 'back': {
        if (me.id !== this.hostId) return;
        this.phase = 'lobby';
        await this.save();
        this.broadcast({ t: 'back' });
        await this.syncAuto();
        this.lobby();
        await this.report();
        break;
      }
      // 表情：只转发编号，限制频率
      case 'emo': {
        if (!me.id || !Number.isInteger(m.e) || m.e < 0 || m.e >= EMO_COUNT) return;
        const now = Date.now();
        if (me.emoT && now - me.emoT < 1200) return;
        me.emoT = now; ws.serializeAttachment(me);
        this.broadcast({ t: 'emo', id: me.id, e: m.e }, ws);
        break;
      }
      // 比赛中的实时数据：原样转发给其他人
      case 's':
      case 'ev':
      case 'finish': {
        if (!me.id) return;
        m.id = me.id;
        this.broadcast(m, ws);
        break;
      }
    }
  }

  async startRace() {
    this.phase = 'racing'; this.autoAt = null;
    await this.ctx.storage.deleteAlarm();
    await this.save();
    const ps = this.players();
    const used = new Set(ps.map(p => p.driver));
    const grid = [];
    if (this.settings.ai) for (let d = 0; d < 6 && grid.length + ps.length < MAX_PLAYERS; d++) if (!used.has(d)) grid.push({ nid: 'ai' + d, driver: d, name: null });
    for (const p of ps) grid.push({ nid: p.id, driver: p.driver, name: p.name });
    this.broadcast({ t: 'start', settings: this.settings, grid, host: this.hostId });
    await this.report();
  }

  // 公开房间：人数够 2 人后倒计时自动开赛，人数不够就取消
  async syncAuto(exclude) {
    if (!this.pub || this.phase !== 'lobby') return;
    const n = this.players(exclude).length;
    if (n >= 2 && !this.autoAt) { this.autoAt = Date.now() + AUTO_START_MS; await this.ctx.storage.setAlarm(this.autoAt); await this.save(); }
    else if (n < 2 && this.autoAt) { this.autoAt = null; await this.ctx.storage.deleteAlarm(); await this.save(); }
  }

  async alarm() {
    if (this.pub && this.phase === 'lobby' && this.autoAt && this.players().length) await this.startRace();
  }

  // 告诉 Hub 这个公开房间现在几个人、在不在比赛，用于快速匹配
  async report(exclude) {
    if (!this.pub || !this.code || !this.env.HUB) return;
    try {
      const hub = this.env.HUB.get(this.env.HUB.idFromName('global'));
      await hub.fetch('https://hub/internal/room', { method: 'POST', body: JSON.stringify({ code: this.code, n: this.players(exclude).length, phase: this.phase }) });
    } catch {}
  }

  reject(ws, msg) {
    try { ws.send(JSON.stringify({ t: 'error', msg })); ws.close(4000, 'rejected'); } catch {}
  }

  async webSocketClose(ws) { await this.leave(ws); }
  async webSocketError(ws) { await this.leave(ws); }

  async leave(ws) {
    const me = ws.deserializeAttachment() || {};
    try { ws.close(1000, 'bye'); } catch {}
    if (!me.id) return;
    ws.serializeAttachment({});
    const rest = this.players(ws);
    if (this.hostId === me.id) this.hostId = rest.length ? rest[0].id : null;
    if (!rest.length) this.phase = 'lobby';
    await this.save();
    this.broadcast({ t: 'left', id: me.id, host: this.hostId }, ws);
    await this.syncAuto(ws);
    this.lobby(ws);
    await this.report(ws);
  }

  lobby(exclude) {
    this.broadcast({ t: 'lobby', players: this.players(exclude), host: this.hostId, settings: this.settings, phase: this.phase, pub: this.pub, autoAt: this.autoAt }, exclude);
  }

  broadcast(msg, exclude) {
    const s = JSON.stringify(msg);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === exclude) continue;
      const a = ws.deserializeAttachment();
      if (!a || !a.id) continue;
      try { ws.send(s); } catch {}
    }
  }
}

// ---------- Hub：幽灵车分享、每日挑战、快速匹配 ----------
export class Hub extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.rooms = new Map(); // 公开房间：code -> { n, phase, t }，只放内存，丢了会在房间下次变化时补上
    this.hits = new Map();  // 每个 IP 每小时的上传次数
  }

  async fetch(request) {
    const url = new URL(request.url), path = url.pathname, now = Date.now();
    try {
      if (path === '/internal/room' && request.method === 'POST') {
        const r = JSON.parse(await request.text());
        if (!r || !r.code) return json({ ok: false }, 400);
        if (r.n > 0) this.rooms.set(r.code, { n: r.n, phase: r.phase, t: now }); else this.rooms.delete(r.code);
        return json({ ok: true });
      }
      if (path === '/match' && request.method === 'GET') return json({ code: this.match(now) });
      if (path === '/ghost' && request.method === 'POST') {
        const g = await this.body(request); if (g.error) return json(g, 400);
        if (!this.allow(request, now)) return json({ error: '上传太频繁了，过一会儿再试' }, 429);
        const err = checkGhost(g); if (err) return json({ error: err }, 400);
        const id = await this.putGhost(g, now);
        return json({ id });
      }
      const gm = path.match(/^\/ghost\/(\d{8}[a-z0-9]{6})$/);
      if (gm && request.method === 'GET') {
        const g = await this.ctx.storage.get('g:' + gm[1].slice(0, 8) + ':' + gm[1].slice(8));
        return g ? json(g) : json({ error: '这个挑战已经过期或不存在' }, 404);
      }
      if (path === '/daily' && request.method === 'GET') return json(await this.daily(now, url.searchParams.get('pid')));
      if (path === '/daily' && request.method === 'POST') {
        const g = await this.body(request); if (g.error) return json(g, 400);
        if (!this.allow(request, now)) return json({ error: '提交太频繁了，过一会儿再试' }, 429);
        return this.submitDaily(g, now);
      }
      return json({ error: 'not found' }, 404);
    } catch (e) {
      return json({ error: '服务器出错了' }, 500);
    }
  }

  async body(request) {
    const text = await request.text();
    if (text.length > 300000) return { error: '数据太大' };
    try { return JSON.parse(text) || { error: '数据格式不对' }; } catch { return { error: '数据格式不对' }; }
  }

  allow(request, now) {
    const ip = request.headers.get('cf-connecting-ip') || 'local', h = Math.floor(now / 3600e3);
    const e = this.hits.get(ip);
    if (!e || e.h !== h) { this.hits.set(ip, { h, n: 1 }); if (this.hits.size > 5000) this.hits.clear(); return true; }
    return ++e.n <= 60;
  }

  async putGhost(g, now) {
    const day = shanghaiDay(now).replace(/-/g, ''), r = rand(6);
    await this.ctx.storage.put('g:' + day + ':' + r, { track: g.track, cc: g.cc, drv: g.drv, t: +g.t.toFixed(3), name: cleanName(g.name), d: g.d, at: now });
    await this.ensureCleanup(now);
    return day + r;
  }

  match(now) {
    let best = null;
    for (const [code, r] of this.rooms) {
      if (now - r.t > 180000) { this.rooms.delete(code); continue; }
      const fresh = r.n === 0 && now - r.t < 15000; // 刚分配出去、第一个人还在连接中
      if (r.phase !== 'lobby' || r.n >= MAX_PLAYERS || (r.n === 0 && !fresh)) continue;
      if (!best || r.n > best.r.n) best = { code, r };
    }
    if (best) { best.r.t = now; return best.code; }
    let code; do code = 'Q' + rand(4, ROOM_CHARS); while (this.rooms.has(code));
    this.rooms.set(code, { n: 0, phase: 'lobby', t: now });
    return code;
  }

  async daily(now, pid) {
    const day = shanghaiDay(now), cfg = dailyCfg(day);
    const board = (await this.ctx.storage.get('d:' + day)) || [];
    const i = pid ? board.findIndex(e => e.pid === pid) : -1;
    const next = Date.parse(day + 'T00:00:00+08:00') + 86400e3;
    return { day, cfg, total: board.length, top: board.slice(0, 20).map(e => ({ name: e.name, t: e.t, ghost: e.ghost })),
      me: i >= 0 ? { rank: i + 1, t: board[i].t } : null, resetIn: next - now };
  }

  async submitDaily(g, now) {
    const today = shanghaiDay(now), late = shanghaiDay(now - 5 * 60e3);
    if (g.day !== today && g.day !== late) return json({ error: '这一期每日挑战已经结束了' }, 400);
    const cfg = dailyCfg(g.day);
    if (g.track !== TRACK_IDS[cfg.track] || g.cc !== cfg.cc || g.drv !== cfg.drv) return json({ error: '赛道、难度或车手和今天的挑战不一致' }, 400);
    if (typeof g.pid !== 'string' || !/^[a-z0-9]{8,32}$/.test(g.pid)) return json({ error: '玩家编号不对' }, 400);
    const err = checkGhost(g); if (err) return json({ error: err }, 400);
    const key = 'd:' + g.day, board = (await this.ctx.storage.get(key)) || [];
    const old = board.find(e => e.pid === g.pid), t = +g.t.toFixed(3);
    let improved = false;
    if (!old || t < old.t) {
      improved = true;
      const ghost = await this.putGhost(g, now);
      if (old) Object.assign(old, { t, name: cleanName(g.name), ghost }); else board.push({ pid: g.pid, name: cleanName(g.name), t, ghost });
      board.sort((a, b) => a.t - b.t);
      board.length = Math.min(board.length, BOARD_SIZE);
      await this.ctx.storage.put(key, board);
    }
    const i = board.findIndex(e => e.pid === g.pid);
    return json({ improved, rank: i >= 0 ? i + 1 : null, best: i >= 0 ? board[i].t : null, total: board.length,
      top: board.slice(0, 20).map(e => ({ name: e.name, t: e.t, ghost: e.ghost })) });
  }

  // 每 6 小时清理一次过期的幽灵车和排行榜
  async ensureCleanup(now) {
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(now + 6 * 3600e3);
  }

  async alarm() {
    const now = Date.now(), cut = d => shanghaiDay(now - d * 86400e3);
    const g = await this.ctx.storage.list({ prefix: 'g:', end: 'g:' + cut(GHOST_KEEP_DAYS).replace(/-/g, ''), limit: 1000 });
    if (g.size) await this.ctx.storage.delete([...g.keys()].slice(0, 128));
    const b = await this.ctx.storage.list({ prefix: 'd:', end: 'd:' + cut(BOARD_KEEP_DAYS), limit: 128 });
    if (b.size) await this.ctx.storage.delete([...b.keys()]);
    if (g.size > 128 || (await this.ctx.storage.list({ prefix: 'g:', limit: 1 })).size) await this.ctx.storage.setAlarm(now + (g.size > 128 ? 1000 : 6 * 3600e3));
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const api = url.pathname.match(/^\/kart\/api\/([a-z]+(?:\/[A-Za-z0-9]+)?)$/);
    if (api) return env.HUB.get(env.HUB.idFromName('global')).fetch(new Request('https://hub/' + api[1] + url.search, request));
    const m = url.pathname.match(/^\/kart\/ws\/([A-Za-z0-9]{4,8})$/);
    if (m) return env.ROOMS.get(env.ROOMS.idFromName(m[1].toUpperCase())).fetch(request);
    return new Response('Not found', { status: 404 });
  },
};
