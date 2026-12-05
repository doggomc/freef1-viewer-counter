// Anonymous in-page totals: counts of what happened in a page, never who did it.
// A page sends a few short `events` messages over the socket it already holds.
// Each message is bounded here; anything else is ignored.

export const MAX_MESSAGE_CHARS = 900;
export const MAX_KEYS = 40;
export const MAX_COUNT = 100;
export const MAX_SECONDS = 43_200; // twelve hours, the same cap the page uses
export const MAX_MESSAGES_PER_SOCKET = 8; // a page sends at most six
export const MAX_SECONDS_PER_SOCKET = 43_200;
export const EVENT_DAILY_CAP = 100_000; // messages per day: at most 5% of the free request allowance
export const RETENTION_DAYS = 14;
export const MAX_EVENT_KEYS = 300;

// `type` or `type:label`, where the label is a provider and feed name.
const KEY = /^[a-z]{1,12}(?::[A-Za-z0-9 ._|-]{1,64})?$/;

export function parseEvents(message) {
  if (typeof message !== 'string' || message.length === 0 || message.length > MAX_MESSAGE_CHARS) return null;
  let value;
  try { value = JSON.parse(message); } catch { return null; }
  if (!value || typeof value !== 'object' || value.type !== 'events') return null;

  const events = {};
  const source = value.e;
  if (source && typeof source === 'object' && !Array.isArray(source)) {
    const keys = Object.keys(source);
    if (keys.length > MAX_KEYS) return null;
    for (const key of keys) {
      const count = source[key];
      if (!KEY.test(key) || !Number.isSafeInteger(count) || count < 1 || count > MAX_COUNT) continue;
      events[key] = count;
    }
  }

  const seconds = Number.isSafeInteger(value.t) && value.t > 0 && value.t <= MAX_SECONDS ? value.t : 0;
  if (!Object.keys(events).length && !seconds) return null;
  return { events, seconds };
}

export function emptyDay(day) {
  return { day, views: 0, seconds: 0, messages: 0, events: {} };
}

/**
 * Merge one message into a day's totals. `newView` is false when the same page
 * has already been counted, so several messages from one visit are one view.
 */
export function addBatch(totals, batch, newView = true) {
  totals.messages += 1;
  if (batch.seconds) {
    totals.seconds += batch.seconds;
    if (newView) totals.views += 1;
  }
  for (const [key, count] of Object.entries(batch.events)) {
    if (Object.hasOwn(totals.events, key)) totals.events[key] += count;
    else if (Object.keys(totals.events).length < MAX_EVENT_KEYS) totals.events[key] = count;
  }
  return totals;
}

export function emptyStore() {
  return { v: 1, days: {} };
}

/** The stored object, or an empty one when it is missing or not shaped as expected. */
export function readStore(stored) {
  if (!stored || typeof stored !== 'object' || stored.v !== 1 || !stored.days || typeof stored.days !== 'object' || Array.isArray(stored.days)) return emptyStore();
  const store = emptyStore();
  for (const [day, totals] of Object.entries(stored.days)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !totals || typeof totals !== 'object') continue;
    const clean = emptyDay(day);
    for (const field of ['views', 'seconds', 'messages']) {
      const number = Number(totals[field]);
      if (Number.isSafeInteger(number) && number >= 0) clean[field] = number;
    }
    if (totals.events && typeof totals.events === 'object' && !Array.isArray(totals.events)) {
      for (const [key, count] of Object.entries(totals.events)) {
        if (KEY.test(key) && Number.isSafeInteger(count) && count > 0 && Object.keys(clean.events).length < MAX_EVENT_KEYS) clean.events[key] = count;
      }
    }
    store.days[day] = clean;
  }
  return store;
}

/** Drop days older than the retention window. */
export function pruneStore(store, today) {
  const oldest = new Date(`${today}T00:00:00Z`).getTime() - RETENTION_DAYS * 86400_000;
  for (const day of Object.keys(store.days)) {
    if (!(new Date(`${day}T00:00:00Z`).getTime() >= oldest)) delete store.days[day];
  }
  return store;
}

/** The days asked for, newest first, with each day's events as sorted [key, count] pairs. */
export function selectDays(store, today, count) {
  const wanted = Math.min(RETENTION_DAYS, Math.max(1, Math.floor(Number(count) || 7)));
  const base = new Date(`${today}T00:00:00Z`).getTime();
  const days = [];
  for (let offset = 0; offset < wanted; offset += 1) {
    const day = new Date(base - offset * 86400_000).toISOString().slice(0, 10);
    const totals = store.days[day] || emptyDay(day);
    days.push({
      day,
      views: totals.views,
      seconds: totals.seconds,
      messages: totals.messages,
      events: Object.entries(totals.events).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 100)
    });
  }
  return days;
}
