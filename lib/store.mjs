import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { restoreReactionMenus, pruneReactionMenus } from './reaction-menu.js';
import { ErrorCodes, ReactionMenuError } from './errors.mjs';

export const MAX_SELECTIONS = 200;
/** Persisted groups are bounded so a hostile state file cannot grow without limit. */
export const MAX_STATE_GROUPS = 64;
/** Fail closed instead of writing an unbounded blob through a synchronous save. */
export const MAX_STATE_BYTES = 8 * 1024 * 1024;

const GROUP_PATTERN = /^[1-9]\d*$/;
const SELECTION_FIELDS = Object.freeze({
  at: 'number', groupId: 'id', menuId: 'text', messageId: 'id', userId: 'id',
  emojiId: 'id', emoji: 'short', label: 'text', status: 'status', revision: 'number',
});
const STATUSES = Object.freeze(['selected', 'cancelled']);

function emptyState() {
  return { version: 1, groups: {}, selections: [] };
}

function bounded(value, max) {
  const text = String(value);
  return text.length > max ? text.slice(0, max) : text;
}

/** Only known fields survive, each with a type and a length bound. */
function sanitizeSelection(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  if (typeof entry.menuId !== 'string' || !entry.menuId) return null;
  const clean = {};
  for (const [field, kind] of Object.entries(SELECTION_FIELDS)) {
    if (!Object.hasOwn(entry, field)) continue;
    const value = entry[field];
    if (value === undefined || value === null) continue;
    if (kind === 'number') {
      if (typeof value === 'number' && Number.isFinite(value)) clean[field] = value;
    } else if (kind === 'id') {
      if (typeof value === 'string' || typeof value === 'number') clean[field] = bounded(value, 32);
    } else if (kind === 'short') {
      if (typeof value === 'string') clean[field] = bounded(value, 16);
    } else if (kind === 'status') {
      if (STATUSES.includes(value)) clean[field] = value;
    } else if (typeof value === 'string') {
      clean[field] = bounded(value, 200);
    }
  }
  return clean;
}

export function createStore(statePath, { logger = console, now = () => Date.now() } = {}) {
  let state = emptyState();

  /** Only directories this store created are chmod'ed; a shared parent keeps its own mode. */
  function secureDir(dir) {
    const created = [];
    let cursor = dir;
    while (!fs.existsSync(cursor)) {
      created.push(cursor);
      const parent = path.dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    if (!created.length) return;
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new ReactionMenuError(ErrorCodes.STATE, '菜单状态目录无法创建', { cause: error });
    }
    for (const dir of created) {
      try { fs.chmodSync(dir, 0o700); } catch { /* best effort on non-POSIX */ }
    }
  }

  /** A symlinked state path would let the atomic rename overwrite somebody else's file. */
  function assertRegularTarget() {
    let info;
    try { info = fs.lstatSync(statePath); } catch (error) {
      if (error?.code === 'ENOENT') return;
      throw new ReactionMenuError(ErrorCodes.STATE, '菜单状态文件无法检查', { cause: error });
    }
    if (info.isSymbolicLink()) {
      const cause = Object.assign(new Error('菜单状态路径是符号链接：' + statePath), { code: 'ELOOP', path: statePath });
      throw new ReactionMenuError(ErrorCodes.STATE, '菜单状态文件不能是符号链接', { cause });
    }
    if (!info.isFile()) {
      const isDir = info.isDirectory();
      const cause = Object.assign(
        new Error('菜单状态路径是' + (isDir ? '目录' : '特殊文件') + '，不是普通文件：' + statePath),
        { code: isDir ? 'EISDIR' : 'EINVAL', path: statePath },
      );
      throw new ReactionMenuError(ErrorCodes.STATE, '菜单状态文件无法读取：路径不是普通文件', { cause });
    }
  }

  function load() {
    assertRegularTarget();
    let raw;
    try { raw = fs.readFileSync(statePath, 'utf8'); } catch (error) {
      if (error?.code === 'ENOENT') { state = emptyState(); return state; }
      throw new ReactionMenuError(ErrorCodes.STATE, '菜单状态文件无法读取', { cause: error });
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch {
      logger.warn?.('[qq-reaction-menu] 状态文件损坏，已按空状态启动', { statePath });
      state = emptyState();
      return state;
    }
    const groups = {};
    const source = parsed?.groups && typeof parsed.groups === 'object' ? parsed.groups : {};
    for (const [groupId, value] of Object.entries(source)) {
      if (!GROUP_PATTERN.test(groupId)) continue;
      if (Object.keys(groups).length >= MAX_STATE_GROUPS) break;
      const menus = restoreReactionMenus(value?.reactionMenus, { now: now() });
      if (menus.length) groups[groupId] = { reactionMenus: menus };
    }
    const selections = Array.isArray(parsed?.selections)
      ? parsed.selections.map(sanitizeSelection).filter(Boolean).slice(-MAX_SELECTIONS)
      : [];
    state = { version: 1, groups, selections };
    return state;
  }

  function save() {
    const dir = path.dirname(statePath);
    secureDir(dir);
    assertRegularTarget();
    const body = JSON.stringify(state, null, 2);
    if (Buffer.byteLength(body, 'utf8') > MAX_STATE_BYTES) {
      throw new ReactionMenuError(ErrorCodes.STATE, '菜单状态超过体积上限，拒绝写盘');
    }
    // Exclusive create with an unpredictable name: a planted symlink or file makes this fail.
    const temp = path.join(dir, '.menus-' + process.pid + '-' + randomBytes(8).toString('hex') + '.tmp');
    let fd;
    try {
      fd = fs.openSync(temp, 'wx', 0o600);
    } catch (error) {
      throw new ReactionMenuError(ErrorCodes.STATE, '菜单状态临时文件无法独占创建', { cause: error });
    }
    try {
      fs.writeFileSync(fd, body, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(temp, statePath);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* best effort */ }
      throw new ReactionMenuError(ErrorCodes.STATE, '菜单状态无法原子替换', { cause: error });
    }
    try { fs.chmodSync(statePath, 0o600); } catch { /* best effort */ }
  }

  function groupState(groupId) {
    const id = String(groupId);
    if (!GROUP_PATTERN.test(id)) throw new ReactionMenuError(ErrorCodes.CONFIG, '群号必须是正整数');
    if (!Object.hasOwn(state.groups, id)) state.groups[id] = { reactionMenus: [] };
    return state.groups[id];
  }

  function prune() {
    for (const [groupId, value] of Object.entries(state.groups)) {
      const menus = pruneReactionMenus(value, { now: now() });
      if (!menus.length) delete state.groups[groupId];
    }
    return state;
  }

  function recordSelection(entry) {
    const clean = sanitizeSelection(entry);
    if (!clean) return;
    state.selections.push(clean);
    if (state.selections.length > MAX_SELECTIONS) state.selections.splice(0, state.selections.length - MAX_SELECTIONS);
  }

  return {
    load, save, prune, groupState, recordSelection,
    get state() { return state; },
    /** Test seam: replace in-memory state without touching disk. */
    replace(next) { state = next; },
  };
}
