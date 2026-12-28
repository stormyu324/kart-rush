import fs from 'node:fs';
import assert from 'node:assert';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// 用法：node tests/server.test.mjs（需要 Node 20+）
// 把 cloudflare:workers 换成一个最小替身，就能在 Node 里直接测服务器逻辑
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kart-test-'));
fs.writeFileSync(path.join(tmp, 'stub.mjs'), 'export class DurableObject { constructor(ctx, env){ this.ctx = ctx; this.env = env; } }');
fs.writeFileSync(path.join(tmp, 'worker.mjs'), fs.readFileSync(path.join(root, 'src/index.js'), 'utf8').replace("from 'cloudflare:workers'", "from './stub.mjs'"));
const { RaceRoom, Hub, checkGhost, dailyCfg, shanghaiDay, TRACK_IDS, TRACK_PTS, default: worker } = await import(pathToFileURL(path.join(tmp, 'worker.mjs')));
let pass = 0; const ok = (c, m) => { assert.ok(c, m); pass++; };
// --- daily cfg parity with the client copy
const html = fs.readFileSync(path.join(root, 'public/kart/index.html'), 'utf8');
const src = html.match(/function dailyCfg\(day\)\{[\s\S]*?\n\}/)[0];
const clientCfg = new Function(src + '; return dailyCfg;')();
for (let i = 0; i < 800; i++) { const d = shanghaiDay(Date.UTC(2026, 0, 1) + i * 86400e3); assert.deepEqual(clientCfg(d), dailyCfg(d)); }
ok(true, 'daily parity'); const seen = new Set(); for (let i = 0; i < 60; i++) seen.add(dailyCfg(shanghaiDay(Date.UTC(2026,0,1)+i*864e5)).track); ok(seen.size >= 10, 'daily tracks vary: ' + seen.size);
ok(shanghaiDay(Date.UTC(2026, 11, 11, 16, 30)) === '2026-12-12', 'shanghai day rolls at 16:00 UTC');
// clientside TRACK ids order matches server
const ids = [...html.matchAll(/\{ id:'([a-z]+)', theme/g)].map(m => m[1]); assert.deepEqual(ids, TRACK_IDS); pass++;
// 控制点表和前端赛道一致
const grab = (a, b) => { const i = page.indexOf(a); assert.ok(i >= 0, a); return page.slice(i, page.indexOf(b, i) + b.length); };
const page = html.replace(/\r\n/g, '\n');
const tracks = new Function('const lerp = (a, b, t) => a + (b - a) * t;\n' + grab('function roundPoly', '\n}\n') + grab('const helix = (', '})();\n') + grab('const TRACKS = [', '\n];\n') + [...page.matchAll(/\nTRACKS\.push\([\s\S]*?\n\);/g)].map(m => m[0]).join('') + '\nreturn TRACKS;')();
assert.deepEqual(Object.fromEntries(tracks.map(t => [t.id, t.pts.map(p => [Math.round(p[0]) + 0, Math.round(p[2]) + 0])])), TRACK_PTS); pass++;
// --- ghost validation
// 沿控制点匀速跑 laps 圈；speed 是米/秒，用时由路程算出（所以一定和赛道长度相符）
const lapLen = track => { const P = TRACK_PTS[track]; return P.reduce((a, p, i) => { const q = P[(i + 1) % P.length]; return a + Math.hypot(q[0] - p[0], q[1] - p[1]); }, 0); };
function mkGhost(speed, { cc = 100, track = 'meadow', drv = 0, laps = 3 } = {}){
  const P = TRACK_PTS[track], total = lapLen(track) * laps, t = +(total / speed).toFixed(3), d = [];
  let i = 0, base = 0;
  for (let k = 0; k * 0.05 <= t; k++) {
    const s = Math.min(total, k * 0.05 * speed); let a, b, L;
    for (;;) { a = P[i % P.length]; b = P[(i + 1) % P.length]; L = Math.hypot(b[0] - a[0], b[1] - a[1]); if (s <= base + L || i >= P.length * laps - 1) break; base += L; i++; }
    const f = Math.min(1, (s - base) / L); d.push(+(a[0] + (b[0] - a[0]) * f).toFixed(1), 0, +(a[1] + (b[1] - a[1]) * f).toFixed(1), 0);
  }
  return { track, cc, drv, t, d, name:'测试' };
}
for (const track of TRACK_IDS) for (const cc of [50, 100, 150]) assert.equal(checkGhost(mkGhost(30, { cc, track })), null, track + cc);
ok(true, 'valid ghosts on every track');
const good = mkGhost(30);
ok(checkGhost({ ...good, t:good.t / 2 }) === '用时和录像对不上', 'tampered time');
ok(checkGhost(mkGhost(90)) === '移动速度不正常', 'too fast');
ok(checkGhost({ ...good, track:'x' }) === '赛道不对', 'bad track');
ok(checkGhost({ ...good, drv:9 }) === '车手不对', 'bad driver');
for (const cc of ['constructor', '__proto__', '100', 99, null]) assert.equal(checkGhost({ ...good, cc }), '难度不对'); pass++;
ok(checkGhost({ ...good, t:15, d:Array(1200).fill(0) }) === '没有跑完全程', 'stationary ghost');
ok(checkGhost(mkGhost(30, { laps:2 })) === '没有跑完全程', 'only two laps');
ok(checkGhost({ ...mkGhost(30, { track:'lava' }), track:'meadow' }) === '没有跑完全程', 'ghost of another track');
ok(checkGhost({ ...good, d:good.d.map((v, i, a) => i % 4 === 3 ? 0 : a[a.length - 4 - (i - i % 4) + i % 4]) }) === '没有跑完全程', 'reversed route');
// --- storage stub
function mkCtx(){ const m = new Map(); let alarm = null; const sockets = [];
  return { m, sockets, storage:{ get:async k => structuredClone(m.get(k)), put:async (k, v) => { m.set(k, structuredClone(v)); }, delete:async ks => { for (const k of [].concat(ks)) m.delete(k); },
    list:async ({ prefix = '', end, limit = 1e9 } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix) && (!end || k < end)).sort().slice(0, limit)),
    setAlarm:async t => { alarm = t; }, getAlarm:async () => alarm, deleteAlarm:async () => { alarm = null; } },
    get alarm(){ return alarm; }, blockConcurrencyWhile:f => f(), getWebSockets:() => sockets.filter(s => !s.closed), acceptWebSocket:s => sockets.push(s) }; }
const tick = () => new Promise(r => setTimeout(r, 0));
const hubCtx = mkCtx(); const hub = new Hub(hubCtx, {});
const call = async (path, body, method) => { const r = await hub.fetch(new Request('https://hub' + path, body !== undefined ? { method:'POST', body:typeof body === 'string' ? body : JSON.stringify(body) } : { method:method || 'GET' })); return { status:r.status, j:await r.json() }; };
let r = await call('/ghost', good);
ok(r.status === 200 && /^\d{8}[a-z0-9]{6}$/.test(r.j.id), 'ghost upload ' + JSON.stringify(r.j));
const gid = r.j.id; r = await call('/ghost/' + gid);
ok(r.status === 200 && r.j.t === good.t && r.j.d.length === good.d.length && r.j.name === '测试', 'ghost fetch');
ok(hubCtx.alarm, 'cleanup alarm scheduled');
r = await call('/ghost/20260101aaaaaa'); ok(r.status === 404, 'missing ghost 404');
r = await call('/ghost', { ...good, t:20 }); ok(r.status === 400, 'bad ghost rejected');
r = await call('/ghost', 'not json'); ok(r.status === 400, 'bad json');
// daily
const day = shanghaiDay(Date.now()), cfg = dailyCfg(day), tid = TRACK_IDS[cfg.track];
r = await call('/daily?pid=abcdefgh1'); ok(r.j.day === day && r.j.total === 0 && r.j.me === null && r.j.resetIn > 0 && r.j.resetIn <= 864e5, 'daily get');
const dg = v => mkGhost(v, { cc:cfg.cc, track:tid, drv:cfg.drv });
const sub = (pid, v, extra = {}) => call('/daily', { ...dg(v), day, pid, name:'P' + pid.slice(-1), ...extra });
r = await sub('abcdefgh1', 30); ok(r.status === 200 && r.j.rank === 1 && r.j.improved, 'first submit');
r = await sub('abcdefgh2', 32); ok(r.j.rank === 1 && r.j.total === 2, 'faster takes #1');
r = await sub('abcdefgh1', 26); ok(!r.j.improved && r.j.rank === 2 && r.j.best === dg(30).t, 'slower not improved');
r = await sub('abcdefgh1', 35); ok(r.j.improved && r.j.rank === 1 && r.j.total === 2, 'improve to #1');
r = await sub('abcdefgh3', 30, { drv:(cfg.drv + 1) % 6 }); ok(r.status === 400, 'wrong driver rejected');
r = await sub('abcdefgh3', 30, { day:'2020-01-01' }); ok(r.status === 400, 'old day rejected');
r = await call('/daily?pid=abcdefgh1'); ok(r.j.me.rank === 1 && r.j.top[0].ghost && r.j.top.length === 2, 'daily board');
r = await call('/ghost/' + r.j.top[0].ghost); ok(r.status === 200 && r.j.t === dg(35).t, 'daily ghost fetchable');
// 榜单满 200 人后：没进榜的人名次为空，但总人数和个人成绩照记
{ const c = mkCtx(), h = new Hub(c, {}); await tick();
  c.m.set('d:' + day, Array.from({ length:200 }, (_, i) => ({ pid:'seedplayer' + i, name:'S', t:20 + i / 1000, ghost:null }))); c.m.set('n:' + day, 200);
  const post = async v => (await h.fetch(new Request('https://hub/daily', { method:'POST', body:JSON.stringify({ ...dg(v), day, pid:'latecomer1' }) }))).json();
  let j = await post(30); ok(j.rank === null && j.total === 201 && j.best === dg(30).t && j.improved && j.size === 200, 'outside top 200');
  ok(![...c.m.keys()].some(k => k.startsWith('g:')), 'no ghost stored when outside board');
  j = await post(28); ok(!j.improved && j.total === 201 && j.best === dg(30).t, 'resubmit not counted twice');
  j = await (await h.fetch(new Request('https://hub/daily?pid=latecomer1'))).json(); ok(j.me.rank === null && j.me.t === dg(30).t && j.total === 201, 'daily get outside board'); }
// 对外路由：内部接口不可达
{ const env = { HUB:{ idFromName:n => n, get:() => hub }, ROOMS:null }, hit = (p, o) => worker.fetch(new Request('https://x/kart/api/' + p, o), env);
  const x = await hit('internal/room', { method:'POST', body:JSON.stringify({ code:'EVIL', n:5, phase:'lobby' }) }); ok(x.status === 404 && !hub.rooms.has('EVIL'), 'internal route blocked');
  ok((await hit('daily')).status === 200 && (await hit('ghost/' + gid)).status === 200, 'public routes still work'); }
// match
r = await call('/match'); const c1 = r.j.code; ok(/^Q[A-Z0-9]{4}$/.test(c1), 'match code');
r = await call('/match'); ok(r.j.code === c1, 'second matcher joins same pending room');
await call('/internal/room', { code:c1, n:6, phase:'lobby' });
r = await call('/match'); ok(r.j.code !== c1, 'full room skipped');
const c2 = r.j.code; await call('/internal/room', { code:c2, n:2, phase:'racing' }); await call('/internal/room', { code:c1, n:3, phase:'lobby' });
r = await call('/match'); ok(r.j.code === c1, 'lobby room with space preferred');
await call('/internal/room', { code:c1, n:0, phase:'lobby' }); ok(!hub.rooms.has(c1), 'empty room removed');
// 等待超过 3 分钟、Hub 被回收后重建，都还能匹配到同一个房间
{ const c = mkCtx(), h = new Hub(c, {}); await tick(); const now = Date.now();
  await h.setRoom('QWAIT', { n:1, phase:'lobby', t:now - 20 * 60e3 }); ok(await h.match(now) === 'QWAIT', 'long wait still matched');
  await h.allow(new Request('https://hub/'), now); const h2 = new Hub(c, {}); await tick();
  ok(await h2.match(now) === 'QWAIT' && h2.hits.get('local').n === 1, 'state survives eviction');
  await h2.setRoom('QGONE', { n:0, phase:'lobby', t:now - 16e3 }); await h2.match(now); ok(!h2.rooms.has('QGONE') && !c.m.has('r:QGONE'), 'pending room expires'); }
// rate limit
hub.hits.set('local', { h:Math.floor(Date.now() / 3600e3), n:60 }); r = await call('/ghost', good); ok(r.status === 429, 'rate limited');
// cleanup alarm deletes old ghosts
hubCtx.m.set('g:20200101:aaaaaa', {}); hubCtx.m.set('d:2020-01-01', []); await hub.alarm(); ok(!hubCtx.m.has('g:20200101:aaaaaa') && !hubCtx.m.has('d:2020-01-01') && hubCtx.m.has('d:' + day), 'cleanup');
for (let i = 0; i < 100; i++) hubCtx.m.set('g:20200101:' + i, {}); hubCtx.m.set('p:2020-01-01:abcdefgh1', 1); hubCtx.m.set('n:2020-01-01', 1);
let maxList = 0; const list0 = hubCtx.storage.list; hubCtx.storage.list = o => { if (o.prefix === 'g:') maxList = Math.max(maxList, o.limit); return list0(o); };
let runs = 0; while ([...hubCtx.m.keys()].some(k => k.startsWith('g:20200101')) && runs < 10) { await hub.alarm(); runs++; }
ok(runs === 4 && maxList <= 33 && !hubCtx.m.has('p:2020-01-01:abcdefgh1') && !hubCtx.m.has('n:2020-01-01'), 'batched cleanup');
// --- public room
const reports = []; const env = { HUB:{ idFromName:n => n, get:() => ({ fetch:async (u, o) => { reports.push(JSON.parse(o.body)); return new Response('{}'); } }) } };
const rc = mkCtx(); const room = new RaceRoom(rc, env); await new Promise(r => setTimeout(r, 0));
function mk(){ let att = {}; const s = { out:[], closed:false, send(x){ this.out.push(JSON.parse(x)); }, close(){ this.closed = true; }, serializeAttachment(a){ att = structuredClone(a); }, deserializeAttachment(){ return structuredClone(att); } }; rc.acceptWebSocket(s); return s; }
await room.fetch(new Request('https://x/kart/ws/QABCD', { headers:{ Upgrade:'websocket' } })).catch(() => {}); // WebSocketPair missing in node; code is saved first
ok(room.code === 'QABCD', 'room code saved');
rc.sockets.length = 0;
const a = mk(), b = mk();
await room.webSocketMessage(a, JSON.stringify({ t:'join', name:'A', pub:true }));
ok(room.pub && a.out[0].t === 'welcome' && a.out[0].pub === true && !room.autoAt, 'pub room, 1 player no auto');
ok(reports.at(-1).code === 'QABCD' && reports.at(-1).n === 1, 'reported to hub');
await room.webSocketMessage(b, JSON.stringify({ t:'join', name:'B' }));
ok(room.autoAt && rc.alarm === room.autoAt && a.out.at(-1).autoIn > 19000 && a.out.at(-1).autoIn <= 20000 && !('autoAt' in a.out.at(-1)), 'auto start scheduled at 2 players');
await room.webSocketMessage(b, JSON.stringify({ t:'emo', e:3 }));
ok(a.out.at(-1).t === 'emo' && a.out.at(-1).e === 3 && !b.out.some(m => m.t === 'emo'), 'emo relayed to others');
const before = a.out.length; await room.webSocketMessage(b, JSON.stringify({ t:'emo', e:2 })); ok(a.out.length === before, 'emo rate limited');
await room.webSocketMessage(b, JSON.stringify({ t:'emo', e:99 })); ok(a.out.length === before, 'bad emo ignored');
await room.webSocketClose(b); ok(!room.autoAt && !rc.alarm, 'auto start cancelled below 2');
const c = mk(); await room.webSocketMessage(c, JSON.stringify({ t:'join', name:'C' }));
await room.alarm(); ok(room.phase === 'racing' && c.out.some(m => m.t === 'start'), 'alarm starts race');
ok(reports.at(-1).phase === 'racing', 'racing reported');
// private room unaffected
const pc = mkCtx(); const pr = new RaceRoom(pc, env); await new Promise(r => setTimeout(r, 0));
const p1 = mk.call(null); pc.sockets.push(p1); rc.sockets.pop();
await pr.webSocketMessage(p1, JSON.stringify({ t:'join', name:'X' })); ok(!pr.pub && pr.settings.track === 0, 'private room default');
console.log('ALL', pass, 'CHECKS PASSED');
