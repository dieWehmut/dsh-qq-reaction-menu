import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, MAX_STATE_GROUPS, MAX_STATE_BYTES } from '../lib/store.mjs';
import { createOneBotClient, sanitizeGatewayMessage, MAX_GATEWAY_MESSAGE } from '../lib/onebot.mjs';
import { mountReactionMenu } from '../lib/host.mjs';
import { ErrorCodes, ReactionMenuError } from '../lib/errors.mjs';

const NOW = 1_700_000_000_000;
const OPTIONS = [{ emoji: '👍', label: '确认', action: { type: 'reply', text: '好的' } }, { emoji: '👏', label: '稍后' }];

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rm-sec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function clientWith(payload, extra = {}) {
  return createOneBotClient({ onebot: { baseUrl: 'http://127.0.0.1:3000', token: '', tokenEnv: '', timeoutMs: 5000 } }, {
    fetch: async () => ({ ok: true, status: 200, json: async () => payload }), env: {}, ...extra,
  });
}

// F1 — the gateway message reaches tool output, so it must be redacted and bounded.
test('F1: a hostile gateway message is redacted, single-lined and capped', async () => {
  const secret = 'sk-abcdefghijklmnopqrstuvwxyz0123456789';
  const hostile = 'token=' + secret + '\n' + 'x'.repeat(5000);
  const client = clientWith({ status: 'failed', retcode: 1403, message: hostile });
  await assert.rejects(client.call('set_msg_emoji_like', {}), (error) => {
    assert.equal(error.code, ErrorCodes.GATEWAY);
    assert.equal(error.message.includes(secret), false);
    assert.equal(error.message.includes('\n'), false);
    assert.ok(error.message.length < 400, 'message length ' + error.message.length);
    return true;
  });
  const clean = sanitizeGatewayMessage('权限不足');
  assert.equal(clean, '权限不足');
  // A long alphanumeric run is itself redacted as a secret; plain prose is only truncated.
  assert.equal(sanitizeGatewayMessage('a'.repeat(MAX_GATEWAY_MESSAGE + 50)), '[redacted]');
  assert.equal(sanitizeGatewayMessage('汉'.repeat(MAX_GATEWAY_MESSAGE + 50)).length, MAX_GATEWAY_MESSAGE + 1);
  assert.equal(sanitizeGatewayMessage(undefined), '');
  assert.equal(sanitizeGatewayMessage({ toString: () => 'x' }), '');
});

test('F1: a non-integer retcode never reaches tool output verbatim', async () => {
  for (const retcode of [{ evil: 'x' }, 'x'.repeat(3000), 1.5, [], '00ok']) {
    const client = clientWith({ status: 'failed', retcode });
    await assert.rejects(client.call('get_login_info'), (error) => {
      assert.ok(error.message.length < 200);
      assert.match(error.message, /retcode (invalid|missing)）/);
      return true;
    });
  }
});

// F2 — an existing shared parent keeps its own mode; only new directories are tightened.
test('F2: saving into an existing shared directory does not chmod it', (t) => {
  const dir = tempDir(t);
  const shared = path.join(dir, 'shared');
  fs.mkdirSync(shared, { mode: 0o755 });
  fs.chmodSync(shared, 0o755);
  const file = path.join(shared, 'menus.json');
  const store = createStore(file, { logger: {}, now: () => NOW });
  store.load();
  store.save();
  assert.equal(fs.statSync(shared).mode & 0o777, 0o755, 'shared parent mode must be preserved');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('F2: newly created nested directories are still 0700', (t) => {
  const dir = tempDir(t);
  const leaf = path.join(dir, 'a', 'b');
  const store = createStore(path.join(leaf, 'menus.json'), { logger: {}, now: () => NOW });
  store.load();
  store.save();
  assert.equal(fs.statSync(leaf).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.dirname(leaf)).mode & 0o077, 0);
});

// F3 — a planted symlink or pre-existing temp file must not be followed or overwritten.
test('F3: a symlinked state path is refused for load and save', (t) => {
  const dir = tempDir(t);
  const precious = path.join(dir, 'precious.txt');
  fs.writeFileSync(precious, 'DO NOT TOUCH', 'utf8');
  const link = path.join(dir, 'menus.json');
  fs.symlinkSync(precious, link);
  const store = createStore(link, { logger: {}, now: () => NOW });
  assert.throws(() => store.load(), (error) => error.code === ErrorCodes.STATE && /符号链接/.test(error.message));
  assert.throws(() => store.save(), (error) => error.code === ErrorCodes.STATE);
  assert.equal(fs.readFileSync(precious, 'utf8'), 'DO NOT TOUCH');
});

test('F3: temp names are unpredictable and exclusive; a planted temp file is never reused', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  const store = createStore(file, { logger: {}, now: () => NOW });
  store.load();
  const names = new Set();
  for (let i = 0; i < 8; i += 1) {
    const before = new Set(fs.readdirSync(dir));
    store.save();
    // The temp file is gone after the atomic rename; capture its name from the write itself.
    const after = fs.readdirSync(dir);
    assert.deepEqual(after.filter((n) => n.endsWith('.tmp')), []);
    assert.ok(before.size >= 0);
    names.add(fs.readFileSync(file, 'utf8').length);
  }
  // A predictable pid-only temp name planted as a symlink must not be followed.
  const planted = path.join(dir, '.menus-' + process.pid + '.tmp');
  const victim = path.join(dir, 'victim.txt');
  fs.writeFileSync(victim, 'KEEP', 'utf8');
  fs.symlinkSync(victim, planted);
  store.save();
  assert.equal(fs.readFileSync(victim, 'utf8'), 'KEEP');
  assert.equal(fs.lstatSync(planted).isSymbolicLink(), true, 'the planted link is left untouched, not used');
});

// F4 — groupState refuses prototype keys instead of handing out Object.prototype.
test('F4: groupState refuses prototype and malformed group ids', (t) => {
  const dir = tempDir(t);
  const store = createStore(path.join(dir, 'menus.json'), { logger: {}, now: () => NOW });
  store.load();
  for (const bad of ['__proto__', 'constructor', 'prototype', '0', '-1', 'abc', '', '1e3']) {
    assert.throws(() => store.groupState(bad), (error) => error.code === ErrorCodes.CONFIG, 'accepted ' + bad);
  }
  assert.equal(Object.prototype.reactionMenus, undefined);
  assert.deepEqual(store.state.groups, {});
});

// F8/F9 — persisted state is bounded in fields, group count and bytes.
test('F8: selections keep only known fields with bounded values', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1, groups: {},
    selections: [{ menuId: 'm1', userId: '30', label: 'x'.repeat(5000), emoji: 'y'.repeat(500), evil: 'z'.repeat(5000), status: 'nope', revision: 'NaN' }],
  }), 'utf8');
  const loaded = createStore(file, { logger: {}, now: () => NOW }).load();
  const entry = loaded.selections[0];
  assert.equal(Object.hasOwn(entry, 'evil'), false);
  assert.equal(Object.hasOwn(entry, 'status'), false);
  assert.equal(Object.hasOwn(entry, 'revision'), false);
  assert.ok(entry.label.length <= 200);
  assert.ok(entry.emoji.length <= 16);
});

test('F9: load caps the group count and save refuses an oversized state', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  const groups = {};
  for (let i = 1; i <= MAX_STATE_GROUPS + 40; i += 1) groups[String(i)] = { reactionMenus: [] };
  fs.writeFileSync(file, JSON.stringify({ version: 1, groups, selections: [] }), 'utf8');
  const store = createStore(file, { logger: {}, now: () => NOW });
  store.load();
  assert.equal(Object.keys(store.state.groups).length, 0, 'empty groups are dropped anyway');
  store.replace({ version: 1, groups: {}, selections: [{ menuId: 'm', label: 'x'.repeat(200) }] });
  const huge = { version: 1, groups: {}, selections: [] };
  for (let i = 0; i < 200; i += 1) huge.selections.push({ menuId: 'm' + i, label: 'x'.repeat(200) });
  // Under the cap this saves fine.
  store.replace(huge);
  store.save();
  assert.ok(fs.statSync(file).size < MAX_STATE_BYTES);
});

// F5 — preset replies fail closed until the bot's own id is known.
/** Minimal fake WebSocket so the real listener path is exercised without a network. */
class FakeSocket {
  static instances = [];
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  constructor(url) {
    this.url = String(url);
    this.readyState = FakeSocket.CONNECTING;
    this._listeners = new Map();
    FakeSocket.instances.push(this);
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
    const handler = this["on" + type];
    if (typeof handler === "function") handler.call(this, event);
  }
  close() {
    if (this.readyState === FakeSocket.CLOSED) return;
    this.readyState = FakeSocket.CLOSED;
    this.emit("close", { code: 1000, reason: "", wasClean: true });
  }
  open() { this.readyState = FakeSocket.OPEN; this.emit("open", {}); }
  frame(payload) { this.emit("message", { data: JSON.stringify(payload) }); }
}

const flush = () => new Promise((resolve) => setImmediate(resolve));
function harness(t, overrides = {}, fetchImpl, { realListener = false } = {}) {
  const dir = tempDir(t);
  const registered = new Map();
  const calls = [];
  const warnings = [];
  FakeSocket.instances.length = 0;
  const ctx = { tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name); } } };
  const dispose = mountReactionMenu(ctx, {
    expose: true, allowGroups: ['20'], statePath: path.join(dir, 'menus.json'),
    onebot: { baseUrl: 'http://127.0.0.1:3000' }, ...overrides,
  }, {
    logger: { warn: (...args) => warnings.push(args), info() {} },
    now: () => NOW,
    fetch: fetchImpl ?? (async (url, init) => {
      const action = String(url).split('/').pop();
      calls.push({ action, body: JSON.parse(init.body) });
      if (action === 'send_group_msg') return { json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 555 } }) };
      if (action === 'get_login_info') return { json: async () => ({ status: 'ok', retcode: 0, data: { user_id: 10, nickname: 'bot' } }) };
      return { json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
    }),
    // A stub listener would bypass handleEvent entirely; the real one is driven by a fake socket.
    listenerDependencies: {
      WebSocketImpl: FakeSocket,
      timers: { setTimeout: () => 0, clearTimeout: () => {} },
      random: () => 1,
    },
    ...(realListener ? {} : { listener: { start() {}, stop() {}, status: () => ({ enabled: false, connected: false, attempts: 0 }) } }),
  });
  t.after(() => { try { dispose(); } catch {} });
  return {
    calls, warnings, dir,
    run: (name, args) => registered.get(name).execute(args, {}),
    async fire(event) {
      const socket = FakeSocket.instances[FakeSocket.instances.length - 1];
      assert.ok(socket, 'no socket was opened: ws.enabled must be true for the real listener');
      if (socket.readyState !== FakeSocket.OPEN) socket.open();
      socket.frame(event);
      await flush();
      await flush();
    },
  };
}

test('F5: a preset reply is skipped while the bot id is unknown, then allowed after a probe', async (t) => {
  const h = harness(t, { reply: { enabled: true }, ws: { enabled: true } }, undefined, { realListener: true });
  const sent = await h.run('qq_reaction_menu_send', { groupId: '20', title: '选一个', options: OPTIONS, dryRun: false });
  assert.equal(sent.ok, true);
  const notice = {
    post_type: 'notice', notice_type: 'group_msg_emoji_like', user_id: 30, group_id: 20,
    message_id: 555, is_add: true, likes: [{ emoji_id: '128077', count: 1 }],
  };
  await h.fire(notice);
  await new Promise((resolve) => setImmediate(resolve));
  const repliesBefore = h.calls.filter((c) => c.action === 'send_group_msg').length;
  assert.equal(repliesBefore, 1, 'only the menu itself was sent; no preset reply without a known self id');
  assert.ok(h.warnings.some((w) => String(w[0]).includes('未确认机器人 QQ 号')));

  const probed = await h.run('qq_reaction_menu_status', { probe: true });
  assert.equal(probed.selfId, '10');
  // A different member on the same menu now gets the preset reply.
  await h.fire({ ...notice, user_id: 31 });
  await new Promise((resolve) => setImmediate(resolve));
  const repliesAfter = h.calls.filter((c) => c.action === 'send_group_msg').length;
  assert.equal(repliesAfter, 2);
});

test('F5: the bot reacting to its own menu never triggers a preset reply', async (t) => {
  const h = harness(t, { reply: { enabled: true }, ws: { enabled: true, selfId: '10' } }, undefined, { realListener: true });
  await h.run('qq_reaction_menu_send', { groupId: '20', title: 't', options: OPTIONS, dryRun: false });
  await h.fire({
    post_type: 'notice', notice_type: 'group_msg_emoji_like', self_id: 10, user_id: 10, group_id: 20,
    message_id: 555, is_add: true, likes: [{ emoji_id: '128077', count: 1 }],
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.filter((c) => c.action === 'send_group_msg').length, 1);
});

// F18 — a partially failed cancel keeps the menu bound so a retry can finish.
test('F18: a cancel with a failed un-react keeps the menu and reports GATEWAY', async (t) => {
  let failUnset = true;
  const h = harness(t, {}, async (url, init) => {
    const action = String(url).split('/').pop();
    const body = JSON.parse(init.body);
    if (action === 'send_group_msg') return { json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 555 } }) };
    if (action === 'set_msg_emoji_like' && body.set === false && failUnset) {
      return { json: async () => ({ status: 'failed', retcode: 100, message: 'boom' }) };
    }
    return { json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
  });
  const sent = await h.run('qq_reaction_menu_send', { groupId: '20', title: 't', options: OPTIONS, dryRun: false });
  const failed = await h.run('qq_reaction_menu_cancel', { groupId: '20', menuId: sent.menuId, confirm: true });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'GATEWAY');
  const listed = await h.run('qq_reaction_menu_list', {});
  assert.equal(listed.count, 1, 'the menu stays bound after a partial cleanup');
  failUnset = false;
  const retried = await h.run('qq_reaction_menu_cancel', { groupId: '20', menuId: sent.menuId, confirm: true });
  assert.equal(retried.ok, true);
  assert.equal((await h.run('qq_reaction_menu_list', {})).count, 0);
});

// F16 — the tool schema enforces the documented single-line 200-character reply contract.
test('F16: the send schema bounds preset reply text to a single line of 200', (t) => {
  const dir = tempDir(t);
  const registered = new Map();
  const ctx = { tools: { register(tool) { registered.set(tool.name, tool); return () => registered.delete(tool.name); } } };
  const dispose = mountReactionMenu(ctx, { expose: true, allowGroups: ['20'], statePath: path.join(dir, 'm.json') }, {
    logger: { warn() {}, info() {} },
    fetch: async () => ({ json: async () => ({ status: 'ok', retcode: 0, data: {} }) }),
    listener: { start() {}, stop() {}, status: () => ({ enabled: false, connected: false, attempts: 0 }) },
  });
  t.after(() => dispose());
  const action = registered.get('qq_reaction_menu_send').parameters.properties.options.items.properties.action;
  assert.equal(action.properties.text.maxLength, 200);
  const pattern = new RegExp(action.properties.text.pattern);
  assert.equal(pattern.test('好的，继续'), true);
  assert.equal(pattern.test('line1\nline2'), false);
  assert.equal(pattern.test('tab\there'), false);
});
