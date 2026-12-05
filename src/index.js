import { DurableObject } from 'cloudflare:workers';
import { countOpenSockets, makeCountMessage } from './protocol.js';
import { routeRequest } from './router.js';
import { parseContext, contextCount, savePeak, attachment, openSummary, PAGE_LABELS } from './peaks.js';
import { parseEvents, emptyDay, addBatch, emptyStore, readStore, pruneStore, selectDays, EVENT_DAILY_CAP, MAX_MESSAGE_CHARS, MAX_MESSAGES_PER_SOCKET, MAX_SECONDS_PER_SOCKET } from './events.js';

const AUDIENCE_KEY = 'audience-v1';
const AUDIENCE_FLUSH_MS = 10_000;

export class ViewerCounterRoom extends DurableObject {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/internal/audience') {
      // The admin dashboard asks for these; the page never does.
      await this.flushAudience();
      const store = this.audienceStore || readStore(await this.ctx.storage.get(AUDIENCE_KEY));
      const today = new Date().toISOString().slice(0, 10);
      return Response.json({ days: selectDays(store, today, url.searchParams.get('days')) }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (url.pathname === '/internal/peaks') {
      return Response.json({ peaks: await this.ctx.storage.get('peaks-v1') || [], current: openSummary(this.ctx.getWebSockets()) }, { headers: { 'Cache-Control': 'no-store' } });
    }
    if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', {
        status: 426,
        headers: { Upgrade: 'websocket' },
      });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    // Hibernatable acceptance keeps idle sockets connected without pinning the
    // Durable Object in memory. Attachments keep category state through hibernation.
    this.ctx.acceptWebSocket(server);
    try { await savePeak(this.ctx.storage, 'site', 'overall', 'All open pages', countOpenSockets(this.ctx.getWebSockets())); } catch { /* counting must not interrupt viewer connections */ }
    // Populate the new connection immediately; batch the room-wide update.
    try { server.send(makeCountMessage(countOpenSockets(this.ctx.getWebSockets()))); server.send('{"type":"capabilities","contexts":true,"pages":true,"events":true}'); } catch {}
    await this.scheduleBroadcast();

    return new Response(null, {
      status: 101,
      webSocket: client,
    });
  }

  async webSocketMessage(socket, message) {
    if (typeof message !== 'string' || message.length > MAX_MESSAGE_CHARS) return;
    let data; try { data = JSON.parse(message); } catch { return; }
    if (data.type === 'events') { await this.recordEvents(socket, parseEvents(message)); return; }
    const state = attachment(socket);
    if (data.type === 'page') {
      if (typeof data.page !== 'string' || !Object.hasOwn(PAGE_LABELS, data.page)) return;
      state.page = data.page;
      socket.serializeAttachment(state);
      try { await savePeak(this.ctx.storage, 'page', state.page, PAGE_LABELS[state.page], openSummary(this.ctx.getWebSockets()).pages[state.page] || 0); } catch {}
      return;
    }
    if (data.type === 'clear') { state.context = null; socket.serializeAttachment(state); return; }
    const context = parseContext(message);
    if (!context) return;
    state.context = context; socket.serializeAttachment(state);
    try { await savePeak(this.ctx.storage, context.kind, context.key, context.label, contextCount(this.ctx.getWebSockets(), context)); } catch {}
  }

  async webSocketClose() {
    await this.scheduleBroadcast();
  }

  /* In-page counts. Nothing is written per message: they are kept in memory and
     saved in one write every few seconds, and only while the object is awake. */
  async recordEvents(socket, batch) {
    if (!batch) return;
    // One connection is one page. What it has already added is kept with the
    // connection (counts only), so a page is counted once and cannot add more
    // than a page possibly could.
    const state = attachment(socket);
    const seen = state.audience || { messages: 0, seconds: 0, view: false };
    if (seen.messages >= MAX_MESSAGES_PER_SOCKET || seen.seconds >= MAX_SECONDS_PER_SOCKET) return;
    if (!this.audienceStore) this.audienceStore = readStore(await this.ctx.storage.get(AUDIENCE_KEY));
    const today = new Date().toISOString().slice(0, 10);
    const totals = this.audienceStore.days[today] || (this.audienceStore.days[today] = emptyDay(today));
    // The free allowance is never spent on events: past the cap they are dropped.
    if (totals.messages >= EVENT_DAILY_CAP) return;
    const seconds = Math.min(batch.seconds, MAX_SECONDS_PER_SOCKET - seen.seconds);
    const newView = seconds > 0 && !seen.view;
    addBatch(totals, { events: batch.events, seconds }, newView);
    seen.messages += 1;
    seen.seconds += seconds;
    seen.view = seen.view || newView;
    state.audience = seen;
    socket.serializeAttachment(state);
    this.audienceDirty = true;
    if (this.audienceFlushTimer) return;
    // A pending timer keeps the object in memory until the counts are saved;
    // hibernation would otherwise discard whatever has not been written yet.
    this.audienceFlushTimer = setTimeout(() => {
      this.audienceFlushTimer = null;
      this.flushAudience();
    }, AUDIENCE_FLUSH_MS);
  }

  async flushAudience() {
    if (!this.audienceDirty || !this.audienceStore) return;
    this.audienceDirty = false;
    pruneStore(this.audienceStore, new Date().toISOString().slice(0, 10));
    try {
      await this.ctx.storage.put(AUDIENCE_KEY, this.audienceStore);
    } catch {
      this.audienceDirty = true; // the next batch, alarm or read tries again
    }
  }

  // Durable Object alarms survive hibernation and guarantee a trailing update.
  async scheduleBroadcast() {
    if (await this.ctx.storage.getAlarm() === null) {
      await this.ctx.storage.setAlarm(Date.now() + 2500);
    }
  }

  async alarm() {
    this.broadcastCount();
    await this.flushAudience();
  }

  webSocketError(socket) {
    if (socket.readyState === WebSocket.OPEN) {
      try {
        socket.close(1011, 'Connection error.');
      } catch {
        // The runtime may already have closed the failed connection.
      }
    }
  }

  broadcastCount() {
    const sockets = this.ctx.getWebSockets();
    const message = makeCountMessage(countOpenSockets(sockets));

    for (const socket of sockets) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      try {
        socket.send(message);
      } catch {
        // A concurrent close is cleaned up by the runtime's close callback.
      }
    }
  }
}

export default {
  fetch: routeRequest,
};
