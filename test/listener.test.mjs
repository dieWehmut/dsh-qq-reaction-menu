/**
 * Unit tests for lib/listener.mjs. Everything is injected: a minimal fake
 * WebSocket class and fake timers. No real gateway, no real network, no real
 * reconnect waits. The listener is read-only: it must never send anything.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createReactionListener } from '../lib/listener.mjs';
import { normalizeConfig } from '../lib/config.mjs';

const flush = () => new Promise((resolve) => setImmediate(resolve));
const BASE_URL = 'ws://127.0.0.1:3001';
const SECRET = 'SECRET_TOKEN_123';

const ev = (p = {}) => ({
  post_type: 'notice', notice_type: 'group_msg_emoji_like', self_id: 10,
  user_id: 30, group_id: 20, message_id: -42, likes: [{ emoji_id: '128077', count: 1 }],
  is_add: true, ...p,
});

function makeConfig(patch = {}) {
  return normalizeConfig({ ws: { enabled: true, reconnectMs: 1000, maxReconnectMs: 8000, ...patch } });
}

/** Minimal fake WebSocket supporting addEventListener AND on* handlers. */
class FakeWebSocket {
  static instances = [];
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url) {
    this.url = String(url);
    this.readyState = FakeWebSocket.CONNECTING;
    this.sent = [];
    this.closeCalls = 0;
    this._listeners = new Map();
    this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
    FakeWebSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type) ?? [];
    const i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  }
  emit(type, event = {}) {
    for (const fn of [...(this._listeners.get(type) ?? [])]) fn(event);
    const handler = this['on' + type];
    if (typeof handler === 'function') handler.call(this, event);
  }
  send(data) { this.sent.push(data); }
  close(code = 1000, reason = '') {
    this.closeCalls += 1;
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('close', { code, reason, wasClean: true });
  }
  simulateOpen() { this.readyState = FakeWebSocket.OPEN; this.emit('open', {}); }
  simulateMessage(data) { this.emit('message', { data }); }
  simulateFailure(error) {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit('error', { error });
    this.emit('close', { code: 1006, wasClean: false });
  }
}

/** Legacy fake without addEventListener: forces the on* binding path. */
class LegacyFakeWebSocket extends FakeWebSocket {
  constructor(url) { super(url); this.addEventListener = undefined; }
}

function createFakeTimers() {
  const created = [];
  const pending = new Map();
  let seq = 0;
  const api = {
    created,
    setTimeout(fn, ms) {
      const id = ++seq;
      const timer = { id, ms, unrefCalled: false, unref() { this.unrefCalled = true; } };
      created.push(timer);
      pending.set(id, { fn });
      return timer;
    },
    clearTimeout(handle) {
      const id = handle && typeof handle === 'object' ? handle.id : handle;
      pending.delete(id);
    },
    fireNext() {
      const entry = pending.entries().next();
      if (entry.done) return false;
      const [id, { fn }] = entry.value;
      pending.delete(id);
      fn();
      return true;
    },
    fireAll() { let n = 0; while (api.fireNext()) n += 1; return n; },
    get pendingCount() { return pending.size; },
    delays() { return created.map((t) => t.ms); },
  };
  return api;
}

function createLogger() {
  const warnings = [];
  return {
    warnings,
    warn: (...args) => warnings.push(args.map(String).join(' ')),
    info() {}, error() {}, debug() {},
  };
}

function setup({ config, onEvent, random = () => 1, env = {}, WebSocketImpl = FakeWebSocket } = {}) {
  FakeWebSocket.instances.length = 0;
  const timers = createFakeTimers();
  const logger = createLogger();
  const events = [];
  let clock = 1_700_000_000_000;
  const listener = createReactionListener(config ?? makeConfig(), {
    onEvent: onEvent ?? (async (event) => { events.push(event); }),
    logger, WebSocketImpl, now: () => clock, timers, env, random,
  });
  return {
    listener, timers, logger, events,
    sockets: FakeWebSocket.instances,
    last: () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1],
    setClock: (v) => { clock = v; },
  };
}

test('enabled=false: start opens no socket, stop stays safe, defaults never touch network', () => {
  const s = setup({ config: makeConfig({ enabled: false }) });
  s.listener.start(); s.listener.start();
  assert.equal(s.sockets.length, 0);
  const st = s.listener.status();
  assert.equal(st.enabled, false); assert.equal(st.connected, false); assert.equal(st.stopped, true);
  assert.equal(st.attempts, 0); assert.equal(st.url, BASE_URL);
  s.listener.stop(); s.listener.stop();
  assert.equal(s.sockets.length, 0);
  // Default dependencies (real global WebSocket) must not connect while disabled.
  const bare = createReactionListener(normalizeConfig({}), { onEvent: async () => {} });
  bare.start();
  assert.equal(bare.status().enabled, false);
  assert.equal(bare.status().attempts, 0);
  bare.stop();
});

test('missing onEvent throws a CONFIG ReactionMenuError', () => {
  assert.throws(() => createReactionListener(makeConfig(), {}), (err) => err.name === 'ReactionMenuError' && err.code === 'CONFIG');
  assert.throws(() => createReactionListener(makeConfig()), (err) => err.code === 'CONFIG');
});

test('normal frames: JSON parsed and handed to onEvent; counters and lastEventAt correct; never sends', async () => {
  const s = setup();
  s.listener.start();
  assert.equal(s.sockets.length, 1);
  const sock = s.last();
  assert.equal(new URL(sock.url).searchParams.get('access_token'), null);
  sock.simulateOpen();
  assert.equal(s.listener.status().connected, true);
  s.setClock(1_700_000_000_123);
  sock.simulateMessage(JSON.stringify(ev()));
  await flush();
  assert.deepEqual(s.events, [ev()]);
  let st = s.listener.status();
  assert.equal(st.frames, 1); assert.equal(st.parseErrors, 0); assert.equal(st.handlerErrors, 0);
  assert.equal(st.lastEventAt, 1_700_000_000_123);
  // Binary frame (ArrayBuffer view) decodes too.
  sock.simulateMessage(new TextEncoder().encode(JSON.stringify(ev({ user_id: 31 }))));
  await flush();
  assert.equal(s.events.length, 2); assert.equal(s.events[1].user_id, 31);
  st = s.listener.status();
  assert.equal(st.frames, 2);
  assert.deepEqual(sock.sent, []); // read-only: nothing ever sent
  s.listener.stop();
});

test('bad JSON: warn + parseErrors counter, no throw, connection survives', () => {
  const s = setup();
  s.listener.start(); s.last().simulateOpen();
  assert.doesNotThrow(() => s.last().simulateMessage('{oops not json'));
  const st = s.listener.status();
  assert.equal(st.parseErrors, 1); assert.equal(st.frames, 1); assert.equal(st.connected, true);
  assert.equal(s.events.length, 0);
  assert.ok(s.logger.warnings.some((w) => w.includes('JSON')));
  s.last().simulateMessage(JSON.stringify(ev()));
  assert.equal(s.events.length, 1);
  s.listener.stop();
});

test('onEvent synchronous throw is caught, counted, and does not break the connection', () => {
  let calls = 0;
  const s = setup({ onEvent: () => { calls += 1; if (calls === 1) throw new Error('handler boom'); } });
  s.listener.start(); s.last().simulateOpen();
  assert.doesNotThrow(() => s.last().simulateMessage(JSON.stringify(ev())));
  let st = s.listener.status();
  assert.equal(st.handlerErrors, 1); assert.equal(st.connected, true);
  s.last().simulateMessage(JSON.stringify(ev()));
  st = s.listener.status();
  assert.equal(st.handlerErrors, 1); assert.equal(st.frames, 2);
  assert.ok(s.logger.warnings.some((w) => w.includes('onEvent')));
  s.listener.stop();
});

test('onEvent async rejection is caught and counted', async () => {
  const s = setup({ onEvent: async () => { throw new Error('async boom'); } });
  s.listener.start(); s.last().simulateOpen();
  s.last().simulateMessage(JSON.stringify(ev()));
  await flush();
  const st = s.listener.status();
  assert.equal(st.handlerErrors, 1); assert.equal(st.connected, true);
  assert.ok(st.lastError.includes('async boom'));
  s.listener.stop();
});

test('reconnect backoff grows exponentially and never exceeds maxReconnectMs; open resets it', () => {
  const s = setup({ random: () => 1 });
  s.listener.start();
  for (let i = 0; i < 6; i += 1) {
    s.last().simulateFailure(new Error('down'));
    assert.equal(s.listener.status().connected, false);
    assert.equal(s.timers.pendingCount, 1);
    assert.ok(s.timers.fireNext());
  }
  assert.deepEqual(s.timers.delays(), [1000, 2000, 4000, 8000, 8000, 8000]);
  assert.ok(s.timers.delays().every((d) => d <= 8000));
  const st = s.listener.status();
  assert.equal(st.attempts, 7); assert.equal(st.reconnects, 6);
  assert.equal(s.sockets.length, 7);
  // A successful open resets the backoff to the base delay.
  s.last().simulateOpen();
  s.last().simulateFailure(new Error('down again'));
  assert.equal(s.timers.delays().at(-1), 1000);
  s.listener.stop();
});

test('backoff jitter: random=0 yields half intervals, still bounded', () => {
  const s = setup({ random: () => 0 });
  s.listener.start();
  for (let i = 0; i < 5; i += 1) { s.last().simulateFailure(new Error('x')); s.timers.fireNext(); }
  assert.deepEqual(s.timers.delays(), [500, 1000, 2000, 4000, 4000]);
  assert.ok(s.timers.delays().every((d) => d >= 500 && d <= 8000));
  s.listener.stop();
});

test('stop cancels pending reconnect; no reconnect afterwards; start reopens', () => {
  const s = setup();
  s.listener.start();
  s.last().simulateFailure(new Error('down'));
  assert.equal(s.timers.pendingCount, 1);
  s.listener.stop();
  assert.equal(s.timers.pendingCount, 0);
  const st = s.listener.status();
  assert.equal(st.stopped, true); assert.equal(st.connected, false); assert.equal(st.attempts, 1);
  assert.equal(s.timers.fireAll(), 0);
  assert.equal(s.sockets.length, 1); // nothing new opened
  // start() reopens after stop().
  s.listener.start();
  assert.equal(s.sockets.length, 2);
  assert.equal(s.listener.status().stopped, false);
  assert.equal(s.listener.status().attempts, 2);
  s.last().simulateOpen();
  assert.equal(s.listener.status().connected, true);
  s.listener.stop();
});

test('start/stop are idempotent; stop closes an open socket exactly once', () => {
  const s = setup();
  s.listener.start(); s.listener.start();
  assert.equal(s.sockets.length, 1);
  assert.equal(s.listener.status().attempts, 1);
  s.last().simulateOpen();
  const sock = s.last();
  s.listener.stop(); s.listener.stop();
  assert.equal(sock.closeCalls, 1);
  assert.equal(s.listener.status().stopped, true);
  assert.equal(s.listener.status().connected, false);
  s.listener.start();
  assert.equal(s.sockets.length, 2);
  s.listener.stop();
});

test('status and logs never leak access_token (tokenEnv and direct token)', () => {
  const s = setup({ config: makeConfig({ tokenEnv: 'RM_LISTENER_TEST_TOKEN' }), env: { RM_LISTENER_TEST_TOKEN: SECRET } });
  s.listener.start();
  const sock = s.last();
  assert.equal(new URL(sock.url).searchParams.get('access_token'), SECRET);
  let st = s.listener.status();
  assert.equal(st.url, BASE_URL);
  assert.ok(!JSON.stringify(st).includes(SECRET));
  sock.simulateFailure(new Error('handshake failed for ' + BASE_URL + '/?access_token=' + SECRET));
  st = s.listener.status();
  assert.ok(!st.lastError.includes(SECRET));
  assert.ok(st.lastError.includes('[redacted]'));
  assert.ok(!s.logger.warnings.join('\n').includes(SECRET));
  assert.ok(!JSON.stringify(s.listener.status()).includes(SECRET));
  s.listener.stop();

  const d = setup({ config: makeConfig({ token: 'DIRECT_SECRET' }) });
  d.listener.start();
  assert.equal(new URL(d.last().url).searchParams.get('access_token'), 'DIRECT_SECRET');
  assert.equal(d.listener.status().url, BASE_URL);
  assert.ok(!JSON.stringify(d.listener.status()).includes('DIRECT_SECRET'));
  d.listener.stop();
});

test('listener strips a user-supplied access_token query and re-adds the resolved one', () => {
  const raw = { ws: { enabled: true, url: BASE_URL + '/?access_token=OLD&x=1', token: 'NEW_SECRET', reconnectMs: 1000, maxReconnectMs: 8000 } };
  const s = setup({ config: raw });
  s.listener.start();
  const params = new URL(s.last().url).searchParams;
  assert.equal(params.get('access_token'), 'NEW_SECRET');
  assert.ok(!s.last().url.includes('OLD'));
  const stUrl = s.listener.status().url;
  assert.ok(stUrl.startsWith(BASE_URL));
  assert.ok(!stUrl.includes('access_token'));
  assert.ok(!stUrl.includes('OLD'));
  assert.ok(!JSON.stringify(s.listener.status()).includes('NEW_SECRET'));
  s.listener.stop();
});

test('every reconnect timer is unref-ed; timers without unref still work', () => {
  const s = setup();
  s.listener.start();
  for (let i = 0; i < 3; i += 1) { s.last().simulateFailure(new Error('x')); s.timers.fireNext(); }
  s.listener.stop();
  assert.ok(s.timers.created.length >= 3);
  assert.ok(s.timers.created.every((t) => t.unrefCalled));
  // A timer implementation returning a bare id (no unref) must not crash.
  const pending = new Map(); let id = 0;
  const plainTimers = {
    setTimeout(fn, ms) { id += 1; pending.set(id, fn); return id; },
    clearTimeout(handle) { pending.delete(handle); },
  };
  const logger = createLogger();
  const listener = createReactionListener(makeConfig(), {
    onEvent: async () => {}, logger, WebSocketImpl: FakeWebSocket, timers: plainTimers, random: () => 1,
  });
  assert.doesNotThrow(() => { listener.start(); FakeWebSocket.instances.at(-1).simulateFailure(new Error('x')); listener.stop(); });
  assert.equal(pending.size, 0);
});

test('WebSocket constructor throw is caught and enters backoff', () => {
  class ThrowingWebSocket { constructor() { throw new Error('construct fail'); } }
  const s = setup({ WebSocketImpl: ThrowingWebSocket });
  assert.doesNotThrow(() => s.listener.start());
  assert.equal(s.listener.status().attempts, 1);
  assert.equal(s.timers.pendingCount, 1);
  assert.ok(s.timers.fireNext());
  assert.equal(s.listener.status().attempts, 2);
  assert.ok(s.logger.warnings.length >= 1);
  s.listener.stop();
});

test('legacy on* binding path works when addEventListener is absent', async () => {
  const s = setup({ WebSocketImpl: LegacyFakeWebSocket });
  s.listener.start();
  const sock = s.last();
  assert.equal(typeof sock.onmessage, 'function');
  sock.simulateOpen();
  assert.equal(s.listener.status().connected, true);
  sock.simulateMessage(JSON.stringify(ev()));
  await flush();
  assert.deepEqual(s.events, [ev()]);
  sock.simulateFailure(new Error('down'));
  assert.equal(s.timers.pendingCount, 1);
  s.listener.stop();
});

test('frames from stopped or stale sockets are ignored', async () => {
  const s = setup();
  s.listener.start();
  const first = s.last();
  first.simulateOpen();
  first.simulateFailure(new Error('down'));
  s.timers.fireNext();
  const second = s.last();
  second.simulateOpen();
  // Stale socket (replaced by reconnect) must not deliver.
  first.simulateMessage(JSON.stringify(ev({ user_id: 99 })));
  await flush();
  assert.equal(s.events.length, 0);
  second.simulateMessage(JSON.stringify(ev()));
  await flush();
  assert.equal(s.events.length, 1);
  assert.equal(s.listener.status().frames, 1);
  // After stop, even the current socket is ignored.
  s.listener.stop();
  second.simulateMessage(JSON.stringify(ev()));
  await flush();
  assert.equal(s.events.length, 1);
  assert.equal(s.listener.status().frames, 1);
});

test('status exposes exactly the documented fields', () => {
  const s = setup();
  s.listener.start(); s.last().simulateOpen(); s.listener.stop();
  assert.deepEqual(Object.keys(s.listener.status()).sort(), [
    'attempts', 'connected', 'enabled', 'frames', 'handlerErrors',
    'lastError', 'lastEventAt', 'parseErrors', 'reconnects', 'stopped', 'url',
  ]);
});
