import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Exercise the actual room class in Node with the platform APIs represented by mocks.
const source = (await readFile(new URL('../src/index.js', import.meta.url), 'utf8'))
  .replace("import { DurableObject } from 'cloudflare:workers';", 'class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }')
  .replace("'./protocol.js'", `'${new URL('../src/protocol.js', import.meta.url).href}'`)
  .replace("'./peaks.js'", `'${new URL('../src/peaks.js', import.meta.url).href}'`)
  .replace("'./events.js'", `'${new URL('../src/events.js', import.meta.url).href}'`)
  .replace("'./router.js'", `'${new URL('../src/router.js', import.meta.url).href}'`);
const { ViewerCounterRoom } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);

test('joins get immediate count and one persistent alarm batches joins and departures', async () => {
  const old = { Response: globalThis.Response, WebSocketPair: globalThis.WebSocketPair, WebSocket: globalThis.WebSocket };
  globalThis.WebSocket = { OPEN: 1 };
  globalThis.WebSocketPair = class { constructor() { this[0] = {}; this[1] = { readyState: 1, messages: [], send(m) { this.messages.push(JSON.parse(m)); } }; } };
  globalThis.Response = class { constructor(body, options) { this.body = body; Object.assign(this, options); } };
  try {
    const sockets = []; let alarm = null, alarmsSet = 0; const records = new Map();
    const ctx = { acceptWebSocket(s) { sockets.push(s); }, getWebSockets() { return sockets; }, storage: {
      async getAlarm() { return alarm; }, async setAlarm(at) { alarm = at; alarmsSet++; }, async get(k) { return records.get(k); }, async put(k,v) { records.set(k,v); }, async transaction(fn) { return fn(this); }
    } };
    let room = new ViewerCounterRoom(ctx, {});
    const request = { url: 'https://counter.example/ws', headers: new Headers({ Upgrade: 'websocket' }) };
    for (let i = 0; i < 10; i++) await room.fetch(request);
    assert.equal(alarmsSet, 1);
    assert.deepEqual(sockets.map(s => s.messages[0].count), [1,2,3,4,5,6,7,8,9,10]);
    sockets[0].readyState = 3; await room.webSocketClose();
    assert.equal(alarmsSet, 1);
    // New object instance represents a hibernated object being awakened for its alarm.
    room = new ViewerCounterRoom(ctx, {}); alarm = null; await room.alarm();
    for (const s of sockets.slice(1)) assert.equal(s.messages.at(-1).count, 9);
    await room.webSocketClose(); assert.equal(alarmsSet, 2);
  } finally { Object.assign(globalThis, old); }
});

test('context messages track matching open pages and clear without changing global sockets', async () => {
  const old = globalThis.WebSocket; globalThis.WebSocket = { OPEN: 1 };
  try {
    const makeSocket = () => ({readyState:1, value:null, serializeAttachment(v) { this.value=v; }, deserializeAttachment() { return this.value; }});
    const sockets = [makeSocket(),makeSocket()]; const map = new Map();
    const storage = {get:async k => structuredClone(map.get(k)), put:async(k,v)=>map.set(k,structuredClone(v)), transaction:async fn=>fn(storage)};
    const room = new ViewerCounterRoom({ getWebSockets:()=>sockets, storage }, {});
    const msg = JSON.stringify({type:'context',kind:'replay',key:'2026:1:race',label:'Race'});
    await room.webSocketMessage(sockets[0],msg); await room.webSocketMessage(sockets[1],msg);
    assert.equal(map.get('peaks-v1')[0].peak,2);
    await room.webSocketMessage(sockets[0],'{"type":"clear"}');
    assert.equal(sockets[0].deserializeAttachment().context,null); assert.equal(sockets[0].readyState,1);
  } finally { globalThis.WebSocket = old; }
});

test('page counts and peaks preserve session context and exclude closed sockets', async () => {
  const sock = () => ({readyState:1, value:null, serializeAttachment(v){this.value=v}, deserializeAttachment(){return this.value}});
  const sockets = [sock(), sock()]; const map = new Map();
  const storage = {get:async k=>structuredClone(map.get(k)),put:async(k,v)=>map.set(k,structuredClone(v)),transaction:async fn=>fn(storage)};
  const room = new ViewerCounterRoom({getWebSockets:()=>sockets,storage}, {});
  await room.webSocketMessage(sockets[0], JSON.stringify({type:'page',page:'cockpit'}));
  await room.webSocketMessage(sockets[1], JSON.stringify({type:'page',page:'cockpit'}));
  await room.webSocketMessage(sockets[0], JSON.stringify({type:'context',kind:'live',key:'race',label:'Race'}));
  assert.equal(map.get('peaks-v1').find(x=>x.kind==='page').peak, 2);
  sockets[1].readyState = 3;
  const response = await room.fetch({url:'https://counter.internal/internal/peaks'});
  const data = await response.json();
  assert.deepEqual(data.current, {total:1,unclassified:0,pages:{cockpit:1}});
  assert.equal(sockets[0].value.context.kind, 'live');
});

const memoryStorage = () => {
  const map = new Map(); const counts = { get: 0, put: 0 };
  return { map, counts, get: async k => { counts.get++; return structuredClone(map.get(k)); }, put: async (k, v) => { counts.put++; map.set(k, structuredClone(v)); } };
};
const today = () => new Date().toISOString().slice(0, 10);
const eventSocket = () => ({ readyState: 1, value: null, serializeAttachment(v) { this.value = v; }, deserializeAttachment() { return this.value; } });

test('in-page counts are merged in memory and written once, never per message', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const storage = memoryStorage();
  const room = new ViewerCounterRoom({ getWebSockets: () => [], storage }, {});
  const socket = eventSocket();
  await room.webSocketMessage(socket, JSON.stringify({ type: 'events', e: { 'chip:BinTV|Sky Sports F1': 2, 'play:BinTV|Sky Sports F1': 1 }, t: 30 }));
  await room.webSocketMessage(socket, JSON.stringify({ type: 'events', e: { 'fail:PPV|Apple TV': 1 } }));
  assert.equal(storage.counts.put, 0);
  assert.equal(storage.counts.get, 1); // the stored day is read once, not once per message
  t.mock.timers.tick(10_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.counts.put, 1);
  const day = storage.map.get('audience-v1').days[today()];
  assert.deepEqual(day.events, { 'chip:BinTV|Sky Sports F1': 2, 'play:BinTV|Sky Sports F1': 1, 'fail:PPV|Apple TV': 1 });
  assert.equal(day.seconds, 30);
  assert.equal(day.views, 1);
  assert.equal(day.messages, 2);
  assert.deepEqual(socket.value.audience, { messages: 2, seconds: 30, view: true }); // only what this page already added
});

test('a long visit keeps its whole time, counts as one view, and a page cannot add more than a page could', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const storage = memoryStorage();
  const room = new ViewerCounterRoom({ getWebSockets: () => [], storage }, {});
  const socket = eventSocket();
  const other = eventSocket();
  // Three hours on one page, reported in three messages.
  for (const seconds of [1500, 3600, 5700]) {
    await room.webSocketMessage(socket, JSON.stringify({ type: 'events', e: { 'play:BinTV': 1 }, t: seconds }));
  }
  // A second page with a short visit.
  await room.webSocketMessage(other, JSON.stringify({ type: 'events', t: 120 }));
  const saved = async () => {
    t.mock.timers.tick(10_000);
    await new Promise(resolve => setImmediate(resolve));
    return storage.map.get('audience-v1').days[today()];
  };
  let day = await saved();
  assert.equal(day.seconds, 10920);
  assert.equal(day.views, 2);
  assert.equal(day.messages, 4);
  // The same page keeps talking: it is counted up to eight messages, then nothing more is added.
  for (let i = 0; i < 20; i += 1) await room.webSocketMessage(socket, JSON.stringify({ type: 'events', e: { 'chip:BinTV': 1 }, t: 600 }));
  day = await saved();
  assert.equal(day.seconds, 13920);
  assert.equal(day.views, 2);
  assert.equal(day.messages, 9);
  assert.deepEqual(socket.value.audience, { messages: 8, seconds: 13800, view: true });
  // A message beyond the per-page limit is ignored before it reaches storage.
  const quiet = memoryStorage();
  const strict = new ViewerCounterRoom({ getWebSockets: () => [], storage: quiet }, {});
  const spammer = eventSocket();
  spammer.serializeAttachment({ page: null, context: null, audience: { messages: 8, seconds: 0, view: true } });
  await strict.webSocketMessage(spammer, JSON.stringify({ type: 'events', e: { 'chip:BinTV': 1 }, t: 60 }));
  assert.equal(quiet.counts.get, 0);
  t.mock.timers.tick(10_000);
  await new Promise(resolve => setImmediate(resolve));
});

test('malformed, oversized and foreign event messages are ignored without touching storage', async () => {
  const storage = memoryStorage();
  const room = new ViewerCounterRoom({ getWebSockets: () => [], storage }, {});
  const socket = eventSocket();
  const bad = [
    JSON.stringify({ type: 'events', e: { 'bad key!': 1 } }),
    JSON.stringify({ type: 'events', e: { 'chip:BinTV': 9999 } }),
    JSON.stringify({ type: 'events', e: { 'chip:BinTV': 1.5 } }),
    JSON.stringify({ type: 'events', e: Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`chip:feed${i}`, 1])) }),
    JSON.stringify({ type: 'events', t: 99999 }),
    JSON.stringify({ type: 'events', t: -5 }),
    JSON.stringify({ type: 'events' }),
    JSON.stringify({ type: 'page', page: 'cockpit', e: { 'chip:BinTV': 1 } }).replace('"page"', '"pagex"'),
    `{"type":"events","e":{"chip:${'x'.repeat(900)}":1}}`
  ];
  for (const message of bad) await room.webSocketMessage(socket, message);
  assert.equal(storage.counts.get, 0);
  assert.equal(storage.counts.put, 0);
});

test('the daily cap stops events from being kept', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const storage = memoryStorage();
  storage.map.set('audience-v1', { v: 1, days: { [today()]: { day: today(), views: 0, seconds: 0, messages: 100000, events: { fallback: 5 } } } });
  const room = new ViewerCounterRoom({ getWebSockets: () => [], storage }, {});
  await room.webSocketMessage(eventSocket(), JSON.stringify({ type: 'events', e: { 'chip:BinTV': 1 }, t: 60 }));
  await room.alarm();
  assert.deepEqual(storage.map.get('audience-v1').days[today()].events, { fallback: 5 });
  assert.equal(storage.map.get('audience-v1').days[today()].messages, 100000);
  t.mock.timers.tick(10_000);
});

test('a failed write is retried by the next alarm', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const map = new Map(); let fail = true;
  const storage = { get: async k => structuredClone(map.get(k)), put: async (k, v) => { if (fail) throw new Error('storage unavailable'); map.set(k, structuredClone(v)); } };
  const room = new ViewerCounterRoom({ getWebSockets: () => [], storage }, {});
  await room.webSocketMessage(eventSocket(), JSON.stringify({ type: 'events', e: { 'chip:BinTV': 1 } }));
  t.mock.timers.tick(10_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(map.size, 0);
  fail = false;
  await room.alarm();
  assert.equal(map.get('audience-v1').days[today()].events['chip:BinTV'], 1);
});

test('the audience read returns the days asked for, newest first, with sorted counts', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const storage = memoryStorage();
  const room = new ViewerCounterRoom({ getWebSockets: () => [], storage }, {});
  await room.webSocketMessage(eventSocket(), JSON.stringify({ type: 'events', e: { 'play:A': 1, 'chip:B': 3, 'fail:C': 2 }, t: 45 }));
  const response = await room.fetch({ url: 'https://counter.internal/internal/audience?days=3' });
  const data = await response.json();
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(data.days.length, 3);
  assert.deepEqual(data.days.map(day => day.day), [today(), new Date(Date.now() - 86400_000).toISOString().slice(0, 10), new Date(Date.now() - 2 * 86400_000).toISOString().slice(0, 10)]);
  assert.deepEqual(data.days[0].events, [['chip:B', 3], ['fail:C', 2], ['play:A', 1]]);
  assert.equal(data.days[0].seconds, 45);
  assert.deepEqual(data.days[1], { day: data.days[1].day, views: 0, seconds: 0, messages: 0, events: [] });
  assert.equal(storage.counts.put, 1); // the read saved the pending counts without waiting for the timer
  t.mock.timers.tick(10_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(storage.counts.put, 1);
});

test('the connection still receives its count and capabilities after the change', async () => {
  const old = { Response: globalThis.Response, WebSocketPair: globalThis.WebSocketPair, WebSocket: globalThis.WebSocket };
  globalThis.WebSocket = { OPEN: 1 };
  globalThis.WebSocketPair = class { constructor() { this[0] = {}; this[1] = { readyState: 1, messages: [], send(m) { this.messages.push(JSON.parse(m)); } }; } };
  globalThis.Response = class { constructor(body, options) { this.body = body; Object.assign(this, options); } };
  try {
    const sockets = []; const records = new Map();
    const ctx = { acceptWebSocket(s) { sockets.push(s); }, getWebSockets() { return sockets; }, storage: {
      async getAlarm() { return null; }, async setAlarm() {}, async get(k) { return records.get(k); }, async put(k, v) { records.set(k, v); }, async transaction(fn) { return fn(this); }
    } };
    const room = new ViewerCounterRoom(ctx, {});
    await room.fetch({ url: 'https://counter.example/ws', headers: new Headers({ Upgrade: 'websocket' }) });
    assert.deepEqual(sockets[0].messages[0], { type: 'count', count: 1 });
    assert.deepEqual(sockets[0].messages[1], { type: 'capabilities', contexts: true, pages: true, events: true });
  } finally { Object.assign(globalThis, old); }
});
