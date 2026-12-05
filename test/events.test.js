import test from 'node:test';
import assert from 'node:assert/strict';
import { parseEvents, emptyDay, addBatch, readStore, pruneStore, selectDays, EVENT_DAILY_CAP } from '../src/events.js';

test('a well-formed batch yields bounded counts and seconds', () => {
  assert.deepEqual(parseEvents('{"type":"events","e":{"chip:BinTV|Sky Sports F1":2,"fallback":1},"t":90}'), {
    events: { 'chip:BinTV|Sky Sports F1': 2, fallback: 1 }, seconds: 90
  });
  assert.deepEqual(parseEvents('{"type":"events","t":5}'), { events: {}, seconds: 5 });
});

test('anything else is rejected or dropped', () => {
  assert.equal(parseEvents('{"type":"events","e":{"chip:BinTV":101}}'), null);
  assert.equal(parseEvents('{"type":"events","e":{"chip:BinTV":0}}'), null);
  assert.equal(parseEvents('{"type":"events","e":{"chip:BinTV":-1}}'), null);
  assert.equal(parseEvents('{"type":"events","e":{"chip:BinTV":"1"}}'), null);
  assert.equal(parseEvents('{"type":"events","e":{"https://example.com":1}}'), null);
  assert.equal(parseEvents('{"type":"events","e":{"chip:":1}}'), null);
  assert.equal(parseEvents('{"type":"events","e":{"CHIP:BinTV":1}}'), null);
  assert.equal(parseEvents('{"type":"events","e":[1,2]}'), null);
  // An impossible time on a page is dropped; its counts are still kept.
  assert.deepEqual(parseEvents('{"type":"events","e":{"chip:BinTV":1},"t":43201}'), { events: { 'chip:BinTV': 1 }, seconds: 0 });
  assert.deepEqual(parseEvents('{"type":"events","t":43200}'), { events: {}, seconds: 43200 });
  assert.deepEqual(parseEvents('{"type":"events","e":{"chip:BinTV":1},"t":"90"}'), { events: { 'chip:BinTV': 1 }, seconds: 0 });
  assert.equal(parseEvents('{"type":"context","kind":"live","key":"x","label":"Race"}'), null);
  assert.equal(parseEvents('not json'), null);
  assert.equal(parseEvents(''), null);
  assert.equal(parseEvents(`{"type":"events","t":1,"e":{"chip:${'x'.repeat(895)}":1}}`), null);
});

test('a batch with too many keys is rejected as a whole', () => {
  const events = Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`chip:feed${i}`, 1]));
  assert.equal(parseEvents(JSON.stringify({ type: 'events', e: events })), null);
});

test('adding batches accumulates counts, seconds and messages', () => {
  const totals = emptyDay('2026-12-05');
  addBatch(totals, parseEvents('{"type":"events","e":{"chip:A":2},"t":30}'));
  addBatch(totals, parseEvents('{"type":"events","e":{"chip:A":1,"play:A":1}}'));
  assert.deepEqual(totals, { day: '2026-12-05', views: 1, seconds: 30, messages: 2, events: { 'chip:A': 3, 'play:A': 1 } });
  // Later messages from the same page add their time but not a second view.
  addBatch(totals, { events: {}, seconds: 90 }, false);
  assert.equal(totals.views, 1);
  assert.equal(totals.seconds, 120);
});

test('a stored object is cleaned on read and old days are pruned', () => {
  assert.deepEqual(readStore(null), { v: 1, days: {} });
  assert.deepEqual(readStore({ v: 2, days: {} }), { v: 1, days: {} });
  assert.deepEqual(readStore({ v: 1, days: [] }), { v: 1, days: {} });
  const store = readStore({ v: 1, days: {
    '2026-12-05': { day: '2026-12-05', views: 2, seconds: 60, messages: 3, events: { 'chip:A': 2, 'bad key': 1, 'play:B': 'x' } },
    'not-a-day': { views: 1 },
    '2026-11-01': { day: '2026-11-01', views: 1, seconds: 0, messages: 1, events: {} }
  } });
  assert.deepEqual(Object.keys(store.days), ['2026-12-05', '2026-11-01']);
  assert.deepEqual(store.days['2026-12-05'], { day: '2026-12-05', views: 2, seconds: 60, messages: 3, events: { 'chip:A': 2 } });
  pruneStore(store, '2026-12-05');
  assert.deepEqual(Object.keys(store.days), ['2026-12-05']);
});

test('the selected days are newest first and bounded', () => {
  const store = readStore({ v: 1, days: { '2026-12-04': { day: '2026-12-04', views: 1, seconds: 10, messages: 1, events: { 'chip:A': 1 } } } });
  const days = selectDays(store, '2026-12-05', 3);
  assert.deepEqual(days.map(day => day.day), ['2026-12-05', '2026-12-04', '2026-12-03']);
  assert.deepEqual(days[1].events, [['chip:A', 1]]);
  assert.equal(selectDays(store, '2026-12-05', 99).length, 14);
  assert.equal(selectDays(store, '2026-12-05', 'x').length, 7);
});

test('the daily cap is a small share of the free request allowance', () => {
  assert.equal(EVENT_DAILY_CAP / 20, 5000); // incoming messages are billed 20:1
});
