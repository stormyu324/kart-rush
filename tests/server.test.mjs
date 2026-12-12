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
const { RaceRoom, Hub, checkGhost, dailyCfg, shanghaiDay, TRACK_IDS } = await import(pathToFileURL(path.join(tmp, 'worker.mjs')));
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
// --- ghost validation
function mkGhost(t, speed, cc = 100, track = 'meadow', drv = 0){ const d = []; const n = Math.round(t / 0.05); const R = 120; for (let i = 0; i < n; i++) { const a = speed * i * 0.05 / R; d.push(+(R*Math.cos(a)).toFixed(1), 0, +(R*Math.sin(a)).toFixed(1), +a.toFixed(2)); } return { track, cc, drv, t, d, name:'测试' }; }
ok(checkGhost(mkGhost(60, 30)) === null, 'valid ghost: ' + checkGhost(mkGhost(60, 30)));
ok(checkGhost({ ...mkGhost(60, 30), t:30 }) === '用时和录像对不上', 'tampered time');
ok(checkGhost(mkGhost(60, 90)) === '移动速度不正常', 'too fast');
ok(checkGhost({ ...mkGhost(60, 30), track:'x' }) === '赛道不对', 'bad track');
ok(checkGhost({ ...mkGhost(60, 30), drv:9 }) === '车手不对', 'bad driver');
// --- storage stub
function mkCtx(){ const m = new Map(); let alarm = null; const sockets = [];
  return { m, sockets, storage:{ get:async k => structuredClone(m.get(k)), put:async (k, v) => { m.set(k, structuredClone(v)); }, delete:async ks => { for (const k of [].concat(ks)) m.delete(k); },
    list:async ({ prefix = '', end, limit = 1e9 } = {}) => new Map([...m].filter(([k]) => k.startsWith(prefix) && (!end || k < end)).sort().slice(0, limit)),
    setAlarm:async t => { alarm = t; }, getAlarm:async () => alarm, deleteAlarm:async () => { alarm = null; } },
    get alarm(){ return alarm; }, blockConcurrencyWhile:f => f(), getWebSockets:() => sockets.filter(s => !s.closed), acceptWebSocket:s => sockets.push(s) }; }
const hubCtx = mkCtx(); const hub = new Hub(hubCtx, {});
const call = async (path, body, method) => { const r = await hub.fetch(new Request('https://hub' + path, body !== undefined ? { method:'POST', body:typeof body === 'string' ? body : JSON.stringify(body) } : { method:method || 'GET' })); return { status:r.status, j:await r.json() }; };
let r = await call('/ghost', mkGhost(60, 30));
ok(r.status === 200 && /^\d{8}[a-z0-9]{6}$/.test(r.j.id), 'ghost upload ' + JSON.stringify(r.j));
const gid = r.j.id; r = await call('/ghost/' + gid);
ok(r.status === 200 && r.j.t === 60 && r.j.d.length === 4800 && r.j.name === '测试', 'ghost fetch');
ok(hubCtx.alarm, 'cleanup alarm scheduled');
r = await call('/ghost/20260101aaaaaa'); ok(r.status === 404, 'missing ghost 404');
r = await call('/ghost', { ...mkGhost(60, 30), t:20 }); ok(r.status === 400, 'bad ghost rejected');
r = await call('/ghost', 'not json'); ok(r.status === 400, 'bad json');
// daily
const day = shanghaiDay(Date.now()), cfg = dailyCfg(day), tid = TRACK_IDS[cfg.track];
r = await call('/daily?pid=abcdefgh1'); ok(r.j.day === day && r.j.total === 0 && r.j.me === null && r.j.resetIn > 0 && r.j.resetIn <= 864e5, 'daily get');
const sub = (pid, t, extra = {}) => call('/daily', { ...mkGhost(t, 30, cfg.cc, tid, cfg.drv), day, pid, name:'P' + pid.slice(-1), ...extra });
r = await sub('abcdefgh1', 70); ok(r.status === 200 && r.j.rank === 1 && r.j.improved, 'first submit');
r = await sub('abcdefgh2', 65); ok(r.j.rank === 1 && r.j.total === 2, 'faster takes #1');
r = await sub('abcdefgh1', 80); ok(!r.j.improved && r.j.rank === 2 && r.j.best === 70, 'slower not improved');
r = await sub('abcdefgh1', 60); ok(r.j.improved && r.j.rank === 1 && r.j.total === 2, 'improve to #1');
r = await sub('abcdefgh3', 60, { drv:(cfg.drv + 1) % 6 }); ok(r.status === 400, 'wrong driver rejected');
r = await sub('abcdefgh3', 60, { day:'2020-01-01' }); ok(r.status === 400, 'old day rejected');
r = await call('/daily?pid=abcdefgh1'); ok(r.j.me.rank === 1 && r.j.top[0].ghost && r.j.top.length === 2, 'daily board');
r = await call('/ghost/' + r.j.top[0].ghost); ok(r.status === 200 && r.j.t === 60, 'daily ghost fetchable');
// match
r = await call('/match'); const c1 = r.j.code; ok(/^Q[A-Z0-9]{4}$/.test(c1), 'match code');
r = await call('/match'); ok(r.j.code === c1, 'second matcher joins same pending room');
await call('/internal/room', { code:c1, n:6, phase:'lobby' });
r = await call('/match'); ok(r.j.code !== c1, 'full room skipped');
const c2 = r.j.code; await call('/internal/room', { code:c2, n:2, phase:'racing' }); await call('/internal/room', { code:c1, n:3, phase:'lobby' });
r = await call('/match'); ok(r.j.code === c1, 'lobby room with space preferred');
await call('/internal/room', { code:c1, n:0, phase:'lobby' }); ok(!hub.rooms.has(c1), 'empty room removed');
// rate limit
hub.hits.set('local', { h:Math.floor(Date.now() / 3600e3), n:60 }); r = await call('/ghost', mkGhost(60, 30)); ok(r.status === 429, 'rate limited');
// cleanup alarm deletes old ghosts
hubCtx.m.set('g:20200101:aaaaaa', {}); hubCtx.m.set('d:2020-01-01', []); await hub.alarm(); ok(!hubCtx.m.has('g:20200101:aaaaaa') && !hubCtx.m.has('d:2020-01-01') && hubCtx.m.has('d:' + day), 'cleanup');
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
ok(room.autoAt && rc.alarm === room.autoAt && a.out.at(-1).autoAt === room.autoAt, 'auto start scheduled at 2 players');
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
