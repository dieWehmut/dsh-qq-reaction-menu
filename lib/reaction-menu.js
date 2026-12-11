// OneBot 表情回应菜单：纯数据与事件匹配，不访问网络或文件。
// 菜单必须绑定群与消息 id；不能把一个表情当成跨群、跨消息的命令。
export const MAX_REACTION_MENU_OPTIONS = 5;
export const MAX_REACTION_MENUS_PER_CONVERSATION = 30;
export const DEFAULT_REACTION_MENU_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_REACTION_MENU_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const SYSTEM_EMOJI_DISPLAY = new Map([
  ['76', '👍'], ['201', '👍'], ['66', '❤️'], ['319', '❤️'],
  ['124', '👌'], ['99', '👏'], ['79', '✌️'], ['32', '❓'],
]);

// Unicode 表情码点：LLBot 按 emoji_id 的长度区分系统表情与 Unicode 表情（实测 128077 = 👍），
// 因此 4 位以上的 id 可以直接还原成可见字符，菜单文字不再出现「[表情 128077]」这种数字串。
// 低于 0x1000 的码点不还原，避免把 QQ 系统表情 id 误显示成 ©、® 之类符号。
const UNICODE_EMOJI_PRESENTATION = /\p{Emoji_Presentation}/u;
const UNICODE_EMOJI_PICTOGRAPHIC = /\p{Extended_Pictographic}/u;

function unicodeEmojiDisplay(emojiId) {
  const text = String(emojiId ?? '');
  if (!/^\d{4,7}$/.test(text)) return '';
  const codePoint = Number(text);
  if (!Number.isSafeInteger(codePoint) || codePoint < 0x1000 || codePoint > 0x10FFFF) return '';
  let char = '';
  try {
    char = String.fromCodePoint(codePoint);
  } catch {
    return '';
  }
  if (UNICODE_EMOJI_PRESENTATION.test(char)) return char;
  // 需要变体选择符才按表情渲染的符号（❤️、✌️）补 U+FE0F，与系统表情映射表写法一致。
  if (UNICODE_EMOJI_PICTOGRAPHIC.test(char)) return char + '\uFE0F';
  return '';
}

function positiveId(value, name) {
  const text = String(value ?? '').trim();
  if (!/^[1-9]\d*$/.test(text)) throw new Error(`${name} 必须是正整数`);
  return String(BigInt(text));
}

export function canonicalEmojiId(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > 9_999_999_999) throw new Error('表情编号必须是非负整数');
    return String(value);
  }
  if (typeof value !== 'string') throw new Error('表情必须是 QQ 数字表情 id 或一个 Unicode emoji');
  const text = value.trim();
  if (!text) throw new Error('表情不能为空');
  if (/^\d{1,10}$/.test(text)) return String(BigInt(text));
  // LLBot 按字符串长度判断系统表情 / Unicode 表情，故不能直接传 "👍"。
  // 允许常见的 VS16 写法（❤️、✌️），仍只取第一个码点。
  const codepoints = Array.from(text);
  if (codepoints.length > 2 || (codepoints.length === 2 && codepoints[1] !== '\uFE0F')) {
    throw new Error('表情只能是一个 Unicode emoji（可带变体选择符），不能传文字或多个表情');
  }
  const codepoint = codepoints[0].codePointAt(0);
  if (!codepoint || (!UNICODE_EMOJI_PRESENTATION.test(codepoints[0]) && !UNICODE_EMOJI_PICTOGRAPHIC.test(codepoints[0]))) {
    throw new Error('普通文字不是可用的表情选项');
  }
  return String(codepoint);
}

const OBJECT_PROTOTYPE_KEYS = new Set([
  'constructor', '__defineGetter__', '__defineSetter__', 'hasOwnProperty',
  '__lookupGetter__', '__lookupSetter__', 'isPrototypeOf', 'propertyIsEnumerable',
  'toString', 'valueOf', '__proto__', 'toLocaleString',
]);

function isPlainActionPrototype(prototype) {
  if (prototype === null) return true;
  // vm 中普通对象的原型不属于当前 realm，不能按 Object.prototype 身份比较。
  // 原生 Object.prototype 的原型为 null；同时核对固有键，拒绝自定义原型与访问器。
  if (Object.getPrototypeOf(prototype) !== null) return false;
  const keys = Reflect.ownKeys(prototype);
  if (keys.length !== OBJECT_PROTOTYPE_KEYS.size || keys.some((key) => !OBJECT_PROTOTYPE_KEYS.has(key))) return false;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, key);
    if (!descriptor) return false;
    if (key === '__proto__') {
      if (Object.hasOwn(descriptor, 'value') || typeof descriptor.get !== 'function' || typeof descriptor.set !== 'function') return false;
    } else if (!Object.hasOwn(descriptor, 'value') || typeof descriptor.value !== 'function') return false;
  }
  const constructor = Object.getOwnPropertyDescriptor(prototype, 'constructor').value;
  // 反向描述符与原生函数签名防止伪造一个 null 原型的“Object.prototype”。
  return Object.getOwnPropertyDescriptor(constructor, 'prototype')?.value === prototype
    && Function.prototype.toString.call(constructor) === 'function Object() { [native code] }';
}

function normalizeReactionMenuAction(action) {
  if (action === undefined) return undefined;
  if (!action || typeof action !== 'object' || Array.isArray(action)) {
    throw new Error('action 必须是 reply 或 poke 对象');
  }
  if (!isPlainActionPrototype(Object.getPrototypeOf(action))) {
    throw new Error('action 必须是普通对象，且不能使用自定义原型或原型访问器');
  }
  const keys = Reflect.ownKeys(action);
  const descriptors = new Map();
  for (const key of keys) {
    if (typeof key !== 'string') throw new Error('action 只允许白名单字符串字段');
    const descriptor = Object.getOwnPropertyDescriptor(action, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new Error('action 只允许自有数据属性，不允许访问器');
    descriptors.set(key, descriptor);
  }
  const type = descriptors.get('type')?.value;
  if (type === 'reply') {
    if (keys.length !== 2 || !keys.includes('type') || !keys.includes('text')) {
      throw new Error('reply action 只允许 type 与 text 字段');
    }
    const text = descriptors.get('text').value;
    if (typeof text !== 'string' || text.length < 1 || text.length > 500 || !text.trim()) {
      throw new Error('reply action.text 必须是 1–500 字符的非空纯文本');
    }
    if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) {
      throw new Error('reply action.text 不能包含控制字符');
    }
    return { type: 'reply', text };
  }
  if (type === 'poke') {
    if (keys.some((key) => key !== 'type' && key !== 'targetUserId')) {
      throw new Error('poke action 只允许 type 与可选 targetUserId 字段');
    }
    const normalized = { type: 'poke' };
    if (descriptors.has('targetUserId')) {
      const targetUserId = descriptors.get('targetUserId').value;
      if (typeof targetUserId !== 'string') throw new Error('action.targetUserId 必须是正整数字符串');
      normalized.targetUserId = positiveId(targetUserId, 'action.targetUserId');
    }
    return normalized;
  }
  throw new Error('action.type 仅支持 reply 或 poke；不允许工具或命令');
}

export function normalizeReactionMenuOptions(input) {
  if (!Array.isArray(input) || input.length < 2 || input.length > MAX_REACTION_MENU_OPTIONS) {
    throw new Error(`表情菜单需要 2–${MAX_REACTION_MENU_OPTIONS} 个选项`);
  }
  const used = new Set();
  return input.map((raw, index) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`选项 ${index + 1} 格式无效`);
    const label = String(raw.label ?? '').trim();
    if (!label || label.length > 80 || /[\r\n]/.test(label)) throw new Error('每个选项需有不超过 80 字的单行文字');
    // 登记/恢复时 emojiId 是权威值；emoji 只是展示字符。
    // 系统表情 76 与 Unicode 👍(128077) 是两个不同协议 id，不能因展示相同而误判重复。
    const supplied = raw.emojiId ?? raw.emoji;
    const emojiId = canonicalEmojiId(supplied);
    if (used.has(emojiId)) throw new Error(`选项 ${index + 1} 的表情与其他选项重复`);
    used.add(emojiId);
    const original = typeof supplied === 'string' ? supplied.trim() : '';
    const emoji = original && !/^\d+$/.test(original) ? original : (SYSTEM_EMOJI_DISPLAY.get(emojiId) || unicodeEmojiDisplay(emojiId) || `[表情 ${emojiId}]`);
    const option = { index: index + 1, label, emoji, emojiId };
    // action 仅作为白名单数据随菜单持久化；由宿主决定是否处理；本模块不执行动作。
    const action = normalizeReactionMenuAction(raw.action);
    if (action !== undefined) option.action = action;
    return option;
  });
}

export function prepareReactionMenu({ title = '请选择一项', options } = {}) {
  const cleanTitle = String(title ?? '').trim();
  if (!cleanTitle || cleanTitle.length > 100 || /[\r\n]/.test(cleanTitle)) throw new Error('菜单标题需为 1–100 字的单行文字');
  const cleanOptions = normalizeReactionMenuOptions(options);
  const text = [
    cleanTitle,
    ...cleanOptions.map((option) => `${option.index}. ${option.emoji} ${option.label}`),
    // 明示回复文本；emojiId 仍用于匹配，展示与后续动作由宿主负责。
    ...cleanOptions.filter((option) => option.action?.type === 'reply')
      .map((option) => `选项 ${option.index} 的预设回复：${option.action.text}`),
    '点这条消息下对应的表情回应，我会按你的选择继续。',
  ].join('\n');
  return { title: cleanTitle, options: cleanOptions, text };
}

export function createReactionMenu({ key, messageId, title, options, menuId = '', now = Date.now(), ttlMs = DEFAULT_REACTION_MENU_TTL_MS }) {
  if (!Number.isFinite(now) || now <= 0) throw new Error('菜单创建时间无效');
  if (!/^group:[1-9]\d*$/.test(String(key))) throw new Error('表情菜单仅支持群聊');
  const id = String(messageId ?? '').trim();
  if (!/^-?[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) throw new Error('QQ 返回的消息 id 无效');
  const prepared = prepareReactionMenu({ title, options });
  const lifetime = Number(ttlMs);
  if (!Number.isFinite(lifetime) || lifetime < 60_000 || lifetime > MAX_REACTION_MENU_TTL_MS) {
    throw new Error('菜单有效期须在 1 分钟至 7 天之间');
  }
  return {
    key: String(key),
    id: String(menuId || `menu-${Math.round(now)}-${id}`),
    messageId: id,
    createdAt: Math.round(now),
    expiresAt: Math.round(now + lifetime),
    title: prepared.title,
    text: prepared.text,
    options: prepared.options,
    // 每次选择递增，取消删除对应版本；旧选择不能继续出站。
    revisionCounter: 0,
    selectionRevisions: {},
    handled: [],
  };
}

export function restoreReactionMenus(value, { now = Date.now() } = {}) {
  if (!Array.isArray(value)) return [];
  const restored = [];
  for (const [index, raw] of value.slice(0 - MAX_REACTION_MENUS_PER_CONVERSATION * 2).entries()) {
    try {
      const menu = createReactionMenu({
        key: raw?.key, messageId: raw?.messageId, title: raw?.title, options: raw?.options,
        menuId: raw?.id, now: raw?.createdAt, ttlMs: Number(raw?.expiresAt) - Number(raw?.createdAt),
      });
      // 缺少 revision 字段是旧版状态；显式 null、字符串或越界数字则是损坏状态。
      const revisionCounter = raw?.revisionCounter === undefined ? 0 : raw.revisionCounter;
      if (!Number.isSafeInteger(revisionCounter) || revisionCounter < 0) throw new Error('菜单修订计数无效');
      menu.revisionCounter = revisionCounter;
      menu.handled = Array.isArray(raw.handled)
        ? [...new Set(raw.handled.filter((item) => typeof item === 'string' && /^[1-9]\d*:\d{1,10}$/.test(item)))].slice(-200)
        : [];
      if (raw?.selectionRevisions !== undefined && (!raw.selectionRevisions || typeof raw.selectionRevisions !== 'object' || Array.isArray(raw.selectionRevisions))) {
        throw new Error('菜单选择修订表无效');
      }
      const rawRevisions = raw?.selectionRevisions;
      if (rawRevisions) {
        for (const marker of Object.keys(rawRevisions)) {
          if (!menu.handled.includes(marker)) throw new Error('菜单选择修订表含有无效或未选中的标记');
        }
      }
      for (const marker of menu.handled) {
        const revision = rawRevisions?.[marker] ?? 0;
        if (!Number.isSafeInteger(revision) || revision < 0 || revision > revisionCounter) throw new Error('菜单选择修订号无效');
        menu.selectionRevisions[marker] = revision;
      }
      if (menu.expiresAt > now) restored.push(menu);
    } catch (error) {
      // 保留既有的数组返回 API，同时不能让损坏的持久化状态无声消失。
      console.warn('[reaction-menu] 恢复菜单失败，已安全丢弃该菜单', {
        index,
        menuId: typeof raw?.id === 'string' || typeof raw?.id === 'number' ? raw.id : '',
        code: 'invalid-persisted-menu',
        error: error instanceof Error ? error.message : String(error),
        hint: '请重新创建表情菜单；若持续出现，请检查持久化 reactionMenus 状态',
      });
    }
  }
  return restored.slice(0 - MAX_REACTION_MENUS_PER_CONVERSATION);
}

export function pruneReactionMenus(state, { now = Date.now() } = {}) {
  const current = Array.isArray(state?.reactionMenus) ? state.reactionMenus : [];
  state.reactionMenus = current.filter((menu) => Number(menu?.expiresAt) > now).slice(0 - MAX_REACTION_MENUS_PER_CONVERSATION);
  return state.reactionMenus;
}

export function registerReactionMenu(state, menu, { now = Date.now() } = {}) {
  pruneReactionMenus(state, { now });
  if (state.reactionMenus.some((item) => item.key === menu.key && item.messageId === menu.messageId)) throw new Error('同一 QQ 消息不能重复登记菜单');
  state.reactionMenus.push(menu);
  state.reactionMenus = state.reactionMenus.slice(0 - MAX_REACTION_MENUS_PER_CONVERSATION);
  return menu;
}

// 同步完成匹配与去重；事件处理器在调用它之前不得 await。
export function consumeReactionMenuEvent(state, event, { now = Date.now(), selfId: optionsSelfId } = {}) {
  const eventSelfId = String(event?.self_id ?? '').trim();
  const effectiveSelfId = eventSelfId || String(optionsSelfId ?? '').trim();
  const userId = String(event?.user_id ?? '').trim();
  if (event?.post_type !== 'notice' || event?.notice_type !== 'group_msg_emoji_like') return { status: 'ignored' };
  if (typeof event.is_add !== 'boolean') return { status: 'ignored' };
  if (optionsSelfId != null && eventSelfId && String(optionsSelfId) !== eventSelfId) return { status: 'ignored' };
  if (effectiveSelfId && userId === effectiveSelfId) return { status: 'self' };
  let groupId;
  let actorId;
  let messageId;
  try {
    groupId = positiveId(event.group_id, 'group_id');
    actorId = positiveId(event.user_id, 'user_id');
    messageId = String(event.message_id ?? '');
    if (!/^-?[1-9]\d*$/.test(messageId)) return { status: 'ignored' };
  } catch { return { status: 'ignored' }; }
  const menus = pruneReactionMenus(state, { now });
  const menu = menus.find((item) => item.key === `group:${groupId}` && item.messageId === messageId);
  if (!menu) return { status: 'ignored' };
  const likes = Array.isArray(event.likes) ? event.likes : [];
  for (const like of likes.slice(0, 10)) {
    let emojiId;
    try { emojiId = canonicalEmojiId(like?.emoji_id); } catch { continue; }
    const option = menu.options.find((item) => item.emojiId === emojiId);
    if (!option) continue;
    const base = {
      key: `group:${groupId}`, menuId: menu.id, messageId,
      menuTitle: menu.title, userId: actorId, emojiId,
      isAdd: event.is_add === true, count: Number(like?.count) || 0,
      option: { ...option },
    };
    const marker = `${actorId}:${emojiId}`;
    const revisionFailure = (code, error) => ({
      status: 'error', ok: false, code, error,
      hint: '请重新创建表情菜单后再操作；旧选择不会被重复执行',
      ...base,
    });
    // 不做 Number(...) 强转：损坏、NaN、Infinity 或超界状态都必须安全拒绝。
    if (!Number.isSafeInteger(menu.revisionCounter) || menu.revisionCounter < 0) {
      return revisionFailure('invalid-revision-counter', '表情菜单修订计数不是非负安全整数');
    }
    if (!Array.isArray(menu.handled) || !menu.selectionRevisions || typeof menu.selectionRevisions !== 'object' || Array.isArray(menu.selectionRevisions)) {
      return revisionFailure('invalid-revision-state', '表情菜单选择状态无效');
    }
    const revisionDescriptor = Object.getOwnPropertyDescriptor(menu.selectionRevisions, marker);
    if (revisionDescriptor && !Object.hasOwn(revisionDescriptor, 'value')) {
      return revisionFailure('invalid-revision-state', '表情菜单选择修订号不能是访问器');
    }
    const selectionRevision = revisionDescriptor?.value ?? 0;
    if (!Number.isSafeInteger(selectionRevision) || selectionRevision < 0 || selectionRevision > menu.revisionCounter) {
      return revisionFailure('invalid-revision-state', '表情菜单选择修订号不是有效的安全整数');
    }
    // 重复添加不消耗新版本；有效取消也递增，使旧 action 的 revision 永久失效。
    if (base.isAdd && menu.handled.includes(marker)) return { status: 'duplicate', ...base, selectionRevision };
    if (menu.revisionCounter >= Number.MAX_SAFE_INTEGER) {
      return revisionFailure('revision-exhausted', '表情菜单修订号已达到 Number.MAX_SAFE_INTEGER，无法安全递增');
    }
    const nextRevision = menu.revisionCounter + 1;
    if (!base.isAdd) {
      const idx = menu.handled.indexOf(marker);
      if (idx !== -1) menu.handled.splice(idx, 1);
      delete menu.selectionRevisions[marker];
      menu.revisionCounter = nextRevision;
      // 返回旧选择 revision，供桥接精确撤销对应未读；计数器已递增，旧异步回执仍永久失效。
      return { status: 'cancelled', ...base, selectionRevision };
    }
    menu.revisionCounter = nextRevision;
    menu.selectionRevisions[marker] = nextRevision;
    menu.handled.push(marker);
    if (menu.handled.length > 200) {
      const removed = menu.handled.splice(0, menu.handled.length - 200);
      for (const removedMarker of removed) delete menu.selectionRevisions[removedMarker];
    }
    return { status: 'selected', ...base, selectionRevision: nextRevision };
  }
  return { status: 'ignored' };
}
