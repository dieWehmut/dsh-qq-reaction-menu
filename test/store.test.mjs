import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStore, MAX_SELECTIONS } from '../lib/store.mjs';
import {
  createReactionMenu, registerReactionMenu, consumeReactionMenuEvent,
} from '../lib/reaction-menu.js';
import { ErrorCodes, ReactionMenuError } from '../lib/errors.mjs';

const NOW = 1_700_000_000_000;
const OPTIONS = [
  { label: '确认', emojiId: '128077', action: { type: 'reply', text: '好的，继续' } },
  { label: '稍后', emoji: '👏' },
];
const createdDirs = new Set();

/** Every test owns a private directory under os.tmpdir() and removes it afterwards. */
function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-rm-store-'));
  createdDirs.add(dir);
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    createdDirs.delete(dir);
  });
  return dir;
}

function makeMenu(overrides = {}) {
  return createReactionMenu({
    key: 'group:20', messageId: -42, title: '请选择一项', options: OPTIONS,
    now: NOW, ttlMs: 60_000, ...overrides,
  });
}

function reaction(overrides = {}) {
  return {
    post_type: 'notice', notice_type: 'group_msg_emoji_like', self_id: 10,
    user_id: 30, group_id: 20, message_id: -42,
    likes: [{ emoji_id: '128077', count: 1 }], is_add: true, ...overrides,
  };
}

function silentLogger() {
  const warnings = [];
  return { warnings, logger: { warn: (...args) => warnings.push(args) } };
}

function mode(target) {
  return fs.statSync(target).mode & 0o777;
}

test('load returns an empty state when the file does not exist', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'nested', 'menus.json');
  const { warnings, logger } = silentLogger();
  const store = createStore(file, { logger, now: () => NOW });
  assert.deepEqual(store.load(), { version: 1, groups: {}, selections: [] });
  assert.deepEqual(store.state, { version: 1, groups: {}, selections: [] });
  assert.equal(warnings.length, 0);
  // Loading must not create anything on disk.
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(path.dirname(file)), false);
});

test('corrupt JSON warns through the injected logger and starts from an empty state', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  fs.writeFileSync(file, '{ this is not json', 'utf8');
  const { warnings, logger } = silentLogger();
  const store = createStore(file, { logger, now: () => NOW });
  assert.deepEqual(store.load(), { version: 1, groups: {}, selections: [] });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0][0], /状态文件损坏/);
  assert.deepEqual(warnings[0][1], { statePath: file });
  // A later save repairs the file in place.
  store.save();
  const reopened = createStore(file, { logger, now: () => NOW });
  assert.deepEqual(reopened.load(), { version: 1, groups: {}, selections: [] });
  assert.equal(warnings.length, 1);
});

test('corrupt JSON also tolerates a logger without warn and the default console logger', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  fs.writeFileSync(file, 'not json at all', 'utf8');
  const noWarn = createStore(file, { logger: {}, now: () => NOW });
  assert.deepEqual(noWarn.load(), { version: 1, groups: {}, selections: [] });

  const mocked = t.mock.method(console, 'warn', () => {});
  const defaults = createStore(file, { now: () => NOW });
  assert.deepEqual(defaults.load(), { version: 1, groups: {}, selections: [] });
  assert.equal(mocked.mock.callCount(), 1);
  assert.match(mocked.mock.calls[0].arguments[0], /状态文件损坏/);
});

test('save creates the directory 0700 and the state file 0600', (t) => {
  const dir = tempDir(t);
  const leaf = path.join(dir, 'nested', 'deeper');
  const file = path.join(leaf, 'menus.json');
  const store = createStore(file, { logger: {}, now: () => NOW });
  store.load();
  store.groupState('20');
  store.save();
  assert.equal(mode(leaf), 0o700);
  assert.equal(mode(file), 0o600);
  // No group/other access leaks on the intermediate directory either.
  assert.equal(mode(path.dirname(leaf)) & 0o077, 0);
  assert.equal(mode(dir) & 0o077, 0);
  // Saving again keeps the modes and leaves no temporary file behind.
  store.save();
  assert.equal(mode(leaf), 0o700);
  assert.equal(mode(file), 0o600);
  assert.deepEqual(fs.readdirSync(leaf), ['menus.json']);
});

test('save tightens a pre-existing world-readable state file to 0600', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, groups: {}, selections: [] }), 'utf8');
  fs.chmodSync(file, 0o644);
  assert.equal(mode(file), 0o644);
  const store = createStore(file, { logger: {}, now: () => NOW });
  store.load();
  store.save();
  assert.equal(mode(file), 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['menus.json']);
});

test('save writes the exact serialized state and load reads it back', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  const store = createStore(file, { logger: {}, now: () => NOW });
  store.load();
  const menu = makeMenu();
  registerReactionMenu(store.groupState('20'), menu, { now: NOW });
  store.recordSelection({ menuId: menu.id, userId: '30', emojiId: '128077', at: NOW });
  store.save();
  assert.equal(fs.readFileSync(file, 'utf8'), JSON.stringify(store.state, null, 2));
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(parsed.version, 1);
  assert.deepEqual(Object.keys(parsed), ['version', 'groups', 'selections']);
});

test('a save/load round trip preserves menus, options, actions and selections', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  const writer = createStore(file, { logger: {}, now: () => NOW });
  writer.load();
  const menu = makeMenu();
  registerReactionMenu(writer.groupState('20'), menu, { now: NOW });
  const selected = consumeReactionMenuEvent(writer.groupState('20'), reaction(), { now: NOW, selfId: 10 });
  assert.equal(selected.status, 'selected');
  assert.equal(selected.selectionRevision, 1);
  writer.recordSelection({ menuId: menu.id, userId: '30', emojiId: '128077', revision: 1, at: NOW });
  const second = makeMenu({ key: 'group:21', messageId: 77, menuId: 'menu-second' });
  registerReactionMenu(writer.groupState('21'), second, { now: NOW });
  writer.save();

  const reader = createStore(file, { logger: {}, now: () => NOW + 1 });
  const loaded = reader.load();
  assert.deepEqual(loaded.groups, writer.state.groups);
  assert.deepEqual(loaded.selections, writer.state.selections);
  const restored = loaded.groups['20'].reactionMenus[0];
  assert.equal(restored.key, 'group:20');
  assert.equal(restored.messageId, '-42');
  assert.equal(restored.id, menu.id);
  assert.equal(restored.createdAt, NOW);
  assert.equal(restored.expiresAt, NOW + 60_000);
  assert.equal(restored.title, '请选择一项');
  assert.deepEqual(restored.options, menu.options);
  assert.deepEqual(restored.options[0].action, { type: 'reply', text: '好的，继续' });
  assert.deepEqual(restored.handled, ['30:128077']);
  assert.deepEqual(restored.selectionRevisions, { '30:128077': 1 });
  assert.equal(restored.revisionCounter, 1);
  // The restored menu still matches events and still deduplicates the same actor.
  const again = consumeReactionMenuEvent(loaded.groups['20'], reaction(), { now: NOW + 1, selfId: 10 });
  assert.equal(again.status, 'duplicate');
  assert.equal(again.selectionRevision, 1);
  assert.equal(loaded.groups['21'].reactionMenus[0].id, 'menu-second');
});

test('expired menus are dropped while loading, at and after expiresAt', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  const writer = createStore(file, { logger: {}, now: () => NOW });
  writer.load();
  registerReactionMenu(writer.groupState('20'), makeMenu(), { now: NOW });
  writer.save();

  const before = createStore(file, { logger: {}, now: () => NOW + 59_999 }).load();
  assert.equal(before.groups['20'].reactionMenus.length, 1);
  const atExpiry = createStore(file, { logger: {}, now: () => NOW + 60_000 }).load();
  assert.deepEqual(atExpiry.groups, {});
  const afterExpiry = createStore(file, { logger: {}, now: () => NOW + 60_001 }).load();
  assert.deepEqual(afterExpiry.groups, {});
  // Selections are history and survive menu expiry.
  assert.deepEqual(atExpiry.selections, []);
});

test('corrupt menu entries are discarded one by one without losing the healthy ones', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  const healthy = makeMenu();
  const broken = [
    null,
    'not-a-menu',
    { ...healthy, id: 'bad-key', key: 'private:20' },
    { ...healthy, id: 'bad-message', messageId: 0 },
    { ...healthy, id: 'bad-options', options: [{ label: '只有一个', emojiId: '128077' }] },
    { ...healthy, id: 'bad-revision', revisionCounter: -1 },
    { ...healthy, id: 'bad-revision-table', selectionRevisions: [] },
    { ...healthy, id: 'bad-marker', handled: ['30:128077'], selectionRevisions: { '99:128077': 1 } },
    { ...healthy, id: 'bad-ttl', createdAt: NOW, expiresAt: NOW + 1 },
  ];
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    groups: { '20': { reactionMenus: [broken[0], healthy, ...broken.slice(1)] } },
    selections: [],
  }), 'utf8');

  // The vendored library reports each discarded menu on console.warn directly.
  const mocked = t.mock.method(console, 'warn', () => {});
  const { warnings, logger } = silentLogger();
  const store = createStore(file, { logger, now: () => NOW + 1 });
  const loaded = store.load();
  assert.equal(loaded.groups['20'].reactionMenus.length, 1);
  assert.equal(loaded.groups['20'].reactionMenus[0].id, healthy.id);
  assert.equal(mocked.mock.callCount(), broken.length);
  for (const call of mocked.mock.calls) {
    assert.match(call.arguments[0], /恢复菜单失败/);
    assert.equal(call.arguments[1].code, 'invalid-persisted-menu');
  }
  // store's own logger is only used for whole-file corruption, not per-menu repairs.
  assert.equal(warnings.length, 0);
});

test('a group whose menus are all corrupt disappears instead of crashing the load', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  fs.writeFileSync(file, JSON.stringify({
    version: 1,
    groups: {
      '20': { reactionMenus: [null, { key: 'private:1' }] },
      '21': { reactionMenus: 'not-an-array' },
      '22': {},
      '0': { reactionMenus: [makeMenu()] },
      'abc': { reactionMenus: [makeMenu()] },
      '-1': { reactionMenus: [makeMenu()] },
    },
    selections: [],
  }), 'utf8');
  const mocked = t.mock.method(console, 'warn', () => {});
  const loaded = createStore(file, { logger: {}, now: () => NOW }).load();
  assert.deepEqual(loaded.groups, {});
  assert.ok(mocked.mock.callCount() >= 2);
});

test('load keeps only well-formed selection records and caps them at 200', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  const selections = Array.from({ length: 250 }, (_, i) => ({ menuId: 'm' + i, n: i }));
  selections.push(null, 5, 'text', { noMenuId: 1 }, { menuId: 7 }, []);
  fs.writeFileSync(file, JSON.stringify({ version: 1, groups: {}, selections }), 'utf8');
  const loaded = createStore(file, { logger: {}, now: () => NOW }).load();
  assert.equal(MAX_SELECTIONS, 200);
  assert.equal(loaded.selections.length, MAX_SELECTIONS);
  assert.equal(loaded.selections[0].menuId, 'm50');
  assert.equal(loaded.selections.at(-1).menuId, 'm249');
  assert.ok(loaded.selections.every((item) => typeof item.menuId === 'string'));
});

test('load tolerates missing or malformed top-level fields', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  const cases = ['null', '[]', '"text"', '42', '{}', '{"groups":null,"selections":null}', '{"groups":[],"selections":{}}'];
  for (const body of cases) {
    fs.writeFileSync(file, body, 'utf8');
    const loaded = createStore(file, { logger: {}, now: () => NOW }).load();
    assert.deepEqual(loaded, { version: 1, groups: {}, selections: [] }, 'body: ' + body);
  }
});

test('recordSelection keeps the newest 200 entries', (t) => {
  const dir = tempDir(t);
  const store = createStore(path.join(dir, 'menus.json'), { logger: {}, now: () => NOW });
  for (let i = 0; i < MAX_SELECTIONS; i += 1) store.recordSelection({ menuId: 'm' + i });
  assert.equal(store.state.selections.length, MAX_SELECTIONS);
  assert.equal(store.state.selections[0].menuId, 'm0');
  for (let i = MAX_SELECTIONS; i < MAX_SELECTIONS + 50; i += 1) store.recordSelection({ menuId: 'm' + i });
  assert.equal(store.state.selections.length, MAX_SELECTIONS);
  assert.equal(store.state.selections[0].menuId, 'm50');
  assert.equal(store.state.selections.at(-1).menuId, 'm249');
  // The cap survives a save/load round trip.
  store.save();
  const reloaded = createStore(path.join(dir, 'menus.json'), { logger: {}, now: () => NOW }).load();
  assert.deepEqual(reloaded.selections, store.state.selections);
});

test('prune drops expired menus and deletes groups left empty', (t) => {
  const dir = tempDir(t);
  const store = createStore(path.join(dir, 'menus.json'), { logger: {}, now: () => NOW });
  store.load();
  registerReactionMenu(store.groupState('20'), makeMenu(), { now: NOW });
  registerReactionMenu(store.groupState('21'), makeMenu({ key: 'group:21', messageId: 9, ttlMs: 604_800_000 }), { now: NOW });
  store.groupState('30'); // empty group created lazily
  assert.deepEqual(Object.keys(store.state.groups).sort(), ['20', '21', '30']);
  assert.deepEqual(store.prune(), store.state);
  // prune removes the lazily created empty group immediately; live menus stay.
  assert.deepEqual(Object.keys(store.state.groups).sort(), ['20', '21']);
  assert.equal(store.state.groups['20'].reactionMenus.length, 1);
  // Advance past the short TTL: group 20 empties out and is removed.
  const later = createStore(path.join(dir, 'menus.json'), { logger: {}, now: () => NOW + 60_001 });
  later.replace(JSON.parse(JSON.stringify(store.state)));
  later.prune();
  assert.deepEqual(Object.keys(later.state.groups), ['21']);
  assert.equal(later.state.groups['21'].reactionMenus.length, 1);
});

test('groupState is lazy, idempotent and keyed by the stringified group id', (t) => {
  const dir = tempDir(t);
  const store = createStore(path.join(dir, 'menus.json'), { logger: {}, now: () => NOW });
  const first = store.groupState(20);
  assert.deepEqual(first, { reactionMenus: [] });
  assert.equal(store.groupState('20'), first);
  assert.deepEqual(Object.keys(store.state.groups), ['20']);
});

test('replace swaps in-memory state without touching the disk', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'menus.json');
  const store = createStore(file, { logger: {}, now: () => NOW });
  store.load();
  registerReactionMenu(store.groupState('20'), makeMenu(), { now: NOW });
  store.save();
  const onDisk = fs.readFileSync(file, 'utf8');
  store.replace({ version: 1, groups: {}, selections: [{ menuId: 'injected' }] });
  assert.deepEqual(store.state.groups, {});
  assert.deepEqual(store.state.selections, [{ menuId: 'injected' }]);
  assert.equal(fs.readFileSync(file, 'utf8'), onDisk);
});

test('an unreadable state path raises a typed STATE error', (t) => {
  const dir = tempDir(t);
  const store = createStore(dir, { logger: {}, now: () => NOW });
  assert.throws(() => store.load(), (error) => {
    assert.ok(error instanceof ReactionMenuError);
    assert.equal(error.code, ErrorCodes.STATE);
    assert.match(error.message, /菜单状态文件无法读取/);
    assert.ok(error.cause);
    return true;
  });
});

test('every temporary directory created by this suite is cleaned up', () => {
  // t.after hooks of the preceding tests have already run.
  assert.deepEqual([...createdDirs], []);
  const leftovers = fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('dsh-rm-store-'));
  assert.deepEqual(leftovers, []);
});
