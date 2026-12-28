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
// 各赛道控制点的 [x, z]，和前端 TRACKS 的 pts 一致（tests/server.test.mjs 会核对）。录像必须按顺序经过它们
export const TRACK_PTS = {
  meadow: [[40,0],[150,0],[205,-25],[225,-85],[200,-150],[150,-165],[115,-130],[120,-90],[100,-40],[95,0],[90,40],[60,75],[0,90],[-70,110],[-140,80],[-160,20],[-120,-20],[-150,-70],[-110,-110],[-50,-90],[-60,-40],[-40,0]],
  lava: [[80,0],[160,0],[215,-40],[225,-110],[175,-165],[100,-172],[40,-135],[-10,-85],[-60,-35],[-125,-15],[-172,-50],[-148,-92],[-180,-136],[-148,-178],[-90,-160],[-45,-105],[-35,-55],[-90,0],[-75,40],[-35,35],[0,15],[40,3]],
  snow: [[-90,-90],[-40,-40],[0,0],[50,50],[110,90],[170,110],[230,80],[250,25],[208,-25],[255,-72],[210,-122],[150,-115],[90,-75],[45,-40],[0,0],[-50,50],[-110,85],[-170,100],[-235,70],[-250,20],[-205,-30],[-252,-80],[-210,-128],[-150,-125]],
  neon: [[-30,0],[128,0],[150,-22],[150,-58],[172,-80],[188,-80],[210,-102],[210,-178],[188,-200],[122,-200],[100,-178],[100,-162],[78,-140],[62,-140],[40,-118],[40,-92],[40,-48],[40,-32],[40,12],[40,38],[40,82],[40,88],[62,110],[88,110],[110,132],[110,158],[88,180],[-48,180],[-70,158],[-70,132],[-92,110],[-108,110],[-130,88],[-130,22],[-108,0]],
  desert: [[20,0],[150,0],[215,-30],[238,-80],[202,-120],[235,-158],[185,-208],[110,-215],[65,-170],[70,-100],[78,-30],[80,30],[60,85],[0,115],[-80,100],[-135,40],[-110,-20],[-165,-75],[-130,-140],[-60,-125],[-45,-60],[-20,-12]],
  rainbow: [[0,0],[110,0],[200,0],[257,-23],[280,-80],[257,-137],[200,-160],[143,-137],[120,-80],[143,-23],[200,0],[257,-23],[280,-80],[288,-170],[240,-235],[290,-290],[225,-330],[110,-300],[20,-240],[-60,-275],[-140,-232],[-165,-150],[-170,-60],[-150,30],[-100,58],[-50,24]],
  wuhan: [[170,60],[170,-40],[140,-100],[205,-135],[215,-190],[170,-232],[105,-210],[95,-150],[40,-115],[-80,-110],[-150,-120],[-210,-80],[-220,-10],[-180,45],[-135,70],[-115,115],[-80,125],[80,125],[130,110]],
  sf: [[-120,130],[-120,60],[-120,-200],[-120,-260],[-80,-320],[0,-340],[70,-300],[45,-262],[100,-235],[140,-200],[140,60],[140,110],[110,170],[60,200],[28,186],[0,212],[-28,186],[-56,212],[-90,192],[-118,180]],
  giza: [[-40,150],[90,150],[170,120],[255,60],[275,-40],[220,-110],[150,-140],[75,-140],[-75,-140],[-120,-150],[-170,-190],[-260,-170],[-320,-100],[-330,0],[-285,55],[-235,32],[-195,78],[-145,58],[-100,120]],
  paris: [[0,-160],[-80,-160],[-125,-200],[-170,-218],[-215,-200],[-228,-160],[-215,-120],[-170,-104],[-160,-50],[-150,0],[-140,50],[-100,110],[-30,150],[50,150],[120,150],[190,150],[240,120],[250,60],[235,0],[230,-60],[200,-110],[150,-90],[110,-140],[60,-160]],
  wall: [[0,0],[90,0],[150,-40],[170,-110],[120,-160],[40,-150],[-10,-200],[-80,-230],[-160,-200],[-200,-130],[-160,-70],[-220,-20],[-190,50],[-120,95],[-60,140],[30,125],[-10,78],[-85,48],[-70,5]],
  fuji: [[-60,110],[80,110],[170,80],[215,10],[200,-70],[150,-130],[80,-150],[20,-120],[-40,-140],[-120,-130],[-190,-90],[-215,-20],[-185,45],[-130,20],[-60,-10],[40,-10],[120,20],[150,45],[110,70],[0,66],[-100,68],[-140,85],[-120,112]],
  aurora: [[0,0],[120,0],[190,-40],[205,-110],[160,-165],[85,-160],[45,-115],[0,-145],[-55,-190],[-135,-175],[-190,-115],[-200,-50],[-160,0],[-100,20],[-50,15]],
  mine: [[0,0],[100,0],[160,-40],[172,-110],[122,-155],[52,-135],[20,-82],[-30,-62],[-92,-102],[-152,-82],[-172,-20],[-142,40],[-82,62],[-30,42]],
};
const LAPS = 3;            // 计时赛和每日挑战都是 3 圈
const CHECK_R = 55;        // 离控制点多近算经过（米）：留够抄近道、飞出赛道的余量
const CC_MAX = { 50:33, 100:40, 150:47 }; // 和前端 CCS[cc].max 一致
const EMO_COUNT = 8;
const AUTO_START_MS = 20000;
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const GHOST_KEEP_DAYS = 30, BOARD_KEEP_DAYS = 60, BOARD_SIZE = 200;
const ROOM_KEEP_MS = 24 * 3600e3, ROOM_PENDING_MS = 15000;
const PID_RE = /^[a-z0-9]{8,32}$/;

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
  if (!CCS.includes(g.cc)) return '难度不对';
  if (!Number.isInteger(g.drv) || g.drv < 0 || g.drv >= DRIVER_COUNT) return '车手不对';
  if (typeof g.t !== 'number' || !(g.t >= 15 && g.t <= 400)) return '用时不对';
  const d = g.d;
  if (!Array.isArray(d) || d.length % 4 || d.length < 80 || d.length > 40000) return '录像数据不对';
  for (const x of d) if (typeof x !== 'number' || !Number.isFinite(x) || Math.abs(x) > 1e5) return '录像数据不对';
  const n = d.length / 4, want = g.t / 0.05;
  if (Math.abs(n - want) > Math.max(10, want * 0.03)) return '用时和录像对不上';
  const cap = CC_MAX[g.cc] * 1.6 * 0.05 * 1.15; // 加速状态下 0.05 秒内最多能跑多远（水平）
  const pts = TRACK_PTS[g.track], need = pts.length * LAPS + 1; // 从起点出发，跑满 3 圈回到起点
  let jumps = 0, dist = 0, hit = 0;
  const pass = i => { while (hit < need) { const p = pts[hit % pts.length]; if (Math.hypot(d[i] - p[0], d[i + 2] - p[1]) > CHECK_R) break; hit++; } };
  pass(0);
  for (let i = 4; i < d.length; i += 4) {
    const s = Math.hypot(d[i] - d[i - 4], d[i + 2] - d[i - 2]);
    if (s > cap) { if (++jumps > 8) return '移动速度不正常'; } // 掉出赛道重生会瞬移，允许少量
    else dist += s;
    pass(i);
  }
  if (dist / g.t > CC_MAX[g.cc] * 1.4) return '平均速度不正常';
  if (hit < need) return '没有跑完全程';
  const lap = pts.reduce((a, p, i) => { const q = pts[(i + 1) % pts.length]; return a + Math.hypot(q[0] - p[0], q[1] - p[1]); }, 0);
  if (dist < lap * LAPS * 0.7) return '没有跑完全程';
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
    this.broadcast({ t: 'lobby', players: this.players(exclude), host: this.hostId, settings: this.settings, phase: this.phase, pub: this.pub,
      autoIn: this.autoAt ? Math.max(0, this.autoAt - Date.now()) : null }, exclude); // 发剩余时间，不受玩家本机时钟影响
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
    this.rooms = new Map(); // 公开房间：code -> { n, phase, t }
    this.hits = new Map();  // 每个 IP 每小时的上传次数
    // Hub 空闲后会被回收、内存清空，所以两份数据都要存一份
    ctx.blockConcurrencyWhile(async () => {
      for (const [k, r] of await ctx.storage.list({ prefix: 'r:' })) this.rooms.set(k.slice(2), r);
      for (const [ip, e] of (await ctx.storage.get('hits')) || []) this.hits.set(ip, e);
    });
  }

  async fetch(request) {
    const url = new URL(request.url), path = url.pathname, now = Date.now();
    try {
      if (path === '/internal/room' && request.method === 'POST') {
        const r = JSON.parse(await request.text());
        if (!r || !r.code) return json({ ok: false }, 400);
        if (r.n > 0) await this.setRoom(r.code, { n: r.n, phase: r.phase, t: now }); else await this.dropRoom(r.code);
        return json({ ok: true });
      }
      if (path === '/match' && request.method === 'GET') return json({ code: await this.match(now) });
      if (path === '/ghost' && request.method === 'POST') {
        const g = await this.body(request); if (g.error) return json(g, 400);
        if (!(await this.allow(request, now))) return json({ error: '上传太频繁了，过一会儿再试' }, 429);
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
        if (!(await this.allow(request, now))) return json({ error: '提交太频繁了，过一会儿再试' }, 429);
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

  async allow(request, now) {
    const ip = request.headers.get('cf-connecting-ip') || 'local', h = Math.floor(now / 3600e3);
    const e = this.hits.get(ip);
    if (e && e.h === h && e.n >= 60) return false;
    if (e && e.h === h) e.n++;
    else {
      for (const [k, o] of this.hits) if (o.h !== h) this.hits.delete(k);
      if (this.hits.size >= 5000) this.hits.clear();
      this.hits.set(ip, { h, n: 1 });
    }
    await this.ctx.storage.put('hits', [...this.hits]);
    return true;
  }

  async setRoom(code, r) { this.rooms.set(code, r); await this.ctx.storage.put('r:' + code, r); }
  async dropRoom(code) { this.rooms.delete(code); await this.ctx.storage.delete('r:' + code); }

  async putGhost(g, now) {
    const day = shanghaiDay(now).replace(/-/g, ''), r = rand(6);
    await this.ctx.storage.put('g:' + day + ':' + r, { track: g.track, cc: g.cc, drv: g.drv, t: +g.t.toFixed(3), name: cleanName(g.name), d: g.d, at: now });
    await this.ensureCleanup(now);
    return day + r;
  }

  async match(now) {
    let best = null;
    for (const [code, r] of [...this.rooms]) {
      // 有人的房间只在人数或状态变化时上报，等再久也要保留；刚分配、没人连上的很快作废
      if (now - r.t > (r.n > 0 ? ROOM_KEEP_MS : ROOM_PENDING_MS)) { await this.dropRoom(code); continue; }
      if (r.phase !== 'lobby' || r.n >= MAX_PLAYERS) continue;
      if (!best || r.n > best.r.n) best = { code, r };
    }
    if (best) { await this.setRoom(best.code, { ...best.r, t: now }); return best.code; }
    let code; do code = 'Q' + rand(4, ROOM_CHARS); while (this.rooms.has(code));
    await this.setRoom(code, { n: 0, phase: 'lobby', t: now });
    return code;
  }

  // 榜单只留前 200 名；'p:日期:玩家' 记每个人当天的最好成绩，'n:日期' 记总参加人数
  async daily(now, pid) {
    const day = shanghaiDay(now), cfg = dailyCfg(day);
    const board = (await this.ctx.storage.get('d:' + day)) || [];
    const i = pid ? board.findIndex(e => e.pid === pid) : -1;
    const mine = i < 0 && PID_RE.test(pid || '') ? await this.ctx.storage.get('p:' + day + ':' + pid) : undefined;
    const total = Math.max(board.length, (await this.ctx.storage.get('n:' + day)) || 0);
    const next = Date.parse(day + 'T00:00:00+08:00') + 86400e3;
    return { day, cfg, total, size: BOARD_SIZE, top: board.slice(0, 20).map(e => ({ name: e.name, t: e.t, ghost: e.ghost })),
      me: i >= 0 ? { rank: i + 1, t: board[i].t } : mine !== undefined ? { rank: null, t: mine } : null, resetIn: next - now };
  }

  async submitDaily(g, now) {
    const today = shanghaiDay(now), late = shanghaiDay(now - 5 * 60e3);
    if (g.day !== today && g.day !== late) return json({ error: '这一期每日挑战已经结束了' }, 400);
    const cfg = dailyCfg(g.day);
    if (g.track !== TRACK_IDS[cfg.track] || g.cc !== cfg.cc || g.drv !== cfg.drv) return json({ error: '赛道、难度或车手和今天的挑战不一致' }, 400);
    if (typeof g.pid !== 'string' || !PID_RE.test(g.pid)) return json({ error: '玩家编号不对' }, 400);
    const err = checkGhost(g); if (err) return json({ error: err }, 400);
    const key = 'd:' + g.day, mineKey = 'p:' + g.day + ':' + g.pid, board = (await this.ctx.storage.get(key)) || [];
    const prev = await this.ctx.storage.get(mineKey), t = +g.t.toFixed(3);
    let total = (await this.ctx.storage.get('n:' + g.day)) || 0;
    const improved = prev === undefined || t < prev;
    if (prev === undefined) await this.ctx.storage.put('n:' + g.day, ++total);
    if (improved) {
      await this.ctx.storage.put(mineKey, t);
      const old = board.find(e => e.pid === g.pid);
      if (old || board.length < BOARD_SIZE || t < board[board.length - 1].t) { // 进不了榜就不用存录像
        const ghost = await this.putGhost(g, now);
        if (old) Object.assign(old, { t, name: cleanName(g.name), ghost }); else board.push({ pid: g.pid, name: cleanName(g.name), t, ghost });
        board.sort((a, b) => a.t - b.t);
        board.length = Math.min(board.length, BOARD_SIZE);
        await this.ctx.storage.put(key, board);
      }
    }
    const i = board.findIndex(e => e.pid === g.pid);
    return json({ improved, rank: i >= 0 ? i + 1 : null, best: improved ? t : prev, total: Math.max(total, board.length), size: BOARD_SIZE,
      top: board.slice(0, 20).map(e => ({ name: e.name, t: e.t, ghost: e.ghost })) });
  }

  // 每 6 小时清理一次过期的幽灵车和排行榜
  async ensureCleanup(now) {
    if (!(await this.ctx.storage.getAlarm())) await this.ctx.storage.setAlarm(now + 6 * 3600e3);
  }

  async alarm() {
    const now = Date.now(), cut = d => shanghaiDay(now - d * 86400e3), boardCut = cut(BOARD_KEEP_DAYS);
    let more = false;
    // 一条录像可能有几万个数字，每批少读一些，免得超出内存上限
    for (const [prefix, end, batch] of [['g:', cut(GHOST_KEEP_DAYS).replace(/-/g, ''), 32], ['d:', boardCut, 32], ['p:', boardCut, 127], ['n:', boardCut, 127]]) {
      const keys = [...(await this.ctx.storage.list({ prefix, end: prefix + end, limit: batch + 1 })).keys()];
      if (keys.length) await this.ctx.storage.delete(keys.slice(0, batch));
      if (keys.length > batch) more = true;
    }
    const left = more || (await this.ctx.storage.list({ prefix: 'g:', limit: 1 })).size || (await this.ctx.storage.list({ prefix: 'n:', limit: 1 })).size;
    if (left) await this.ctx.storage.setAlarm(now + (more ? 1000 : 6 * 3600e3));
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const api = url.pathname.match(/^\/kart\/api\/(match|daily|ghost(?:\/[A-Za-z0-9]+)?)$/); // 只放行对外接口，Hub 的 internal/* 仅供房间调用
    if (api) return env.HUB.get(env.HUB.idFromName('global')).fetch(new Request('https://hub/' + api[1] + url.search, request));
    const m = url.pathname.match(/^\/kart\/ws\/([A-Za-z0-9]{4,8})$/);
    if (m) return env.ROOMS.get(env.ROOMS.idFromName(m[1].toUpperCase())).fetch(request);
    return new Response('Not found', { status: 404 });
  },
};
