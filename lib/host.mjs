import {
  prepareReactionMenu, createReactionMenu, registerReactionMenu, consumeReactionMenuEvent, pruneReactionMenus,
} from './reaction-menu.js';
import { normalizeConfig } from './config.mjs';
import { createOneBotClient, sanitizeGatewayMessage } from './onebot.mjs';
import { createStore } from './store.mjs';
import { createReactionListener } from './listener.mjs';
import { ErrorCodes, ReactionMenuError, failure, toFailure } from './errors.mjs';

export const name = 'dsh-qq-reaction-menu';
export const inject = Object.freeze(['tools']);

const output = {
  schema: {
    type: 'object',
    required: ['ok'],
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      code: { type: 'string' },
      message: { type: 'string' },
      dryRun: { type: 'boolean' },
    },
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

const GROUP_PATTERN = /^[1-9]\d*$/;
const REPLY_COOLDOWN_MS = 3000;
/** Preset reply text is bounded here even though the vendored library allows 500. */
const MAX_REPLY_TEXT = 200;

function requireGroup(config, groupId) {
  const id = String(groupId ?? '').trim();
  if (!GROUP_PATTERN.test(id) || !Number.isSafeInteger(Number(id))) {
    throw new ReactionMenuError(ErrorCodes.CONFIG, 'groupId 必须是正整数群号（表情菜单只支持群聊）');
  }
  if (!config.allowGroups.includes(id)) {
    throw new ReactionMenuError(ErrorCodes.ALLOWLIST, '群 ' + id + ' 不在 allowGroups 白名单内');
  }
  return id;
}

/** Menu summaries never carry member ids or preset reply text. */
function summarizeMenu(menu, selections) {
  return {
    menuId: menu.id,
    groupId: menu.key.slice('group:'.length),
    messageId: menu.messageId,
    title: menu.title,
    expiresAt: menu.expiresAt,
    optionCount: menu.options.length,
    selectionCount: selections.filter((item) => item.menuId === menu.id && item.status === 'selected').length,
  };
}

export function mountReactionMenu(ctx, rawConfig, dependencies = {}) {
  const config = normalizeConfig(rawConfig);
  const logger = dependencies.logger ?? console;
  const now = dependencies.now ?? (() => Date.now());
  const store = dependencies.store ?? createStore(config.statePath, { logger, now });
  const client = dependencies.client ?? createOneBotClient(config, dependencies);
  const lifetime = new AbortController();
  const disposers = [];
  /** Filled by a successful probe; preset replies stay off until the bot's own id is known. */
  let knownSelfId = config.ws.selfId || '';
  const replyCooldown = new Map();

  store.load();
  store.prune();

  function persist() {
    try { store.save(); } catch (error) {
      logger.warn?.('[qq-reaction-menu] 菜单状态落盘失败', { code: error?.code });
    }
  }

  async function handleEvent(event) {
    const groupId = String(event?.group_id ?? '').trim();
    if (!GROUP_PATTERN.test(groupId)) return;
    if (!config.allowGroups.includes(groupId)) return;
    const state = store.state.groups[groupId];
    if (!state) return;
    const result = consumeReactionMenuEvent(state, event, { now: now(), selfId: knownSelfId || undefined });
    if (!['selected', 'cancelled', 'duplicate', 'error'].includes(result.status)) return;
    if (result.status === 'selected' || result.status === 'cancelled') {
      store.recordSelection({
        at: now(), groupId, menuId: result.menuId, messageId: result.messageId,
        userId: result.userId, emojiId: result.emojiId, emoji: result.option?.emoji ?? '',
        label: result.option?.label ?? '', status: result.status,
        revision: result.selectionRevision ?? 0,
      });
    }
    persist();
    if (result.status !== 'selected') return;
    const reply = result.option?.action;
    if (!config.reply.enabled || reply?.type !== 'reply' || !reply.text) return;
    // Without a known self id the bot's own reaction could be replayed as a member choice.
    if (!knownSelfId) {
      logger.warn?.('[qq-reaction-menu] 未确认机器人 QQ 号，预设回复已跳过');
      return;
    }
    // The vendored dedup window is bounded; a cooldown keeps one member from spamming replies.
    const cooldownKey = result.menuId + ':' + result.userId;
    const last = replyCooldown.get(cooldownKey) ?? 0;
    if (now() - last < REPLY_COOLDOWN_MS) return;
    replyCooldown.set(cooldownKey, now());
    if (replyCooldown.size > 500) {
      for (const [key, at] of replyCooldown) if (now() - at > REPLY_COOLDOWN_MS) replyCooldown.delete(key);
    }
    try {
      await client.call('send_group_msg', {
        group_id: Number(groupId),
        message: [{ type: 'text', data: { text: reply.text } }],
      }, { signal: lifetime.signal });
    } catch (error) {
      logger.warn?.('[qq-reaction-menu] 预设回复发送失败', { code: error?.code });
    }
  }

  const listener = dependencies.listener ?? createReactionListener(config, {
    onEvent: handleEvent, logger, ...(dependencies.listenerDependencies ?? {}),
  });

  async function sendMenu(args, signal) {
    const groupId = requireGroup(config, args?.groupId);
    const prepared = prepareReactionMenu({ title: args?.title, options: args?.options });
    const ttlMs = args?.ttlMs === undefined ? config.menu.ttlMs : args.ttlMs;
    if (args?.dryRun !== false) {
      return {
        ok: true, dryRun: true, groupId, title: prepared.title, text: prepared.text,
        options: prepared.options.map((option) => ({ index: option.index, emoji: option.emoji, emojiId: option.emojiId, label: option.label })),
      };
    }
    const data = await client.call('send_group_msg', {
      group_id: Number(groupId), message: [{ type: 'text', data: { text: prepared.text } }],
    }, { signal });
    const menu = createReactionMenu({
      key: 'group:' + groupId, messageId: data?.message_id, title: prepared.title, options: prepared.options, now: now(), ttlMs,
    });
    const attached = [];
    try {
      for (const option of menu.options) {
        await client.call('set_msg_emoji_like', { message_id: Number(menu.messageId), emoji_id: option.emojiId, set: true }, { signal });
        attached.push(option.emojiId);
      }
    } catch (cause) {
      const cleanupFailed = [];
      for (const emojiId of attached.reverse()) {
        try {
          await client.call('set_msg_emoji_like', { message_id: Number(menu.messageId), emoji_id: emojiId, set: false }, { signal });
        } catch { cleanupFailed.push(emojiId); }
      }
      throw new ReactionMenuError(ErrorCodes.GATEWAY,
        '菜单未激活（已发出的文本可能仍在群里）：' + (cause?.message ?? '表情预设失败')
        + (cleanupFailed.length ? '；未能撤回的表情：' + cleanupFailed.join(',') : ''), { cause });
    }
    registerReactionMenu(store.groupState(groupId), menu);
    persist();
    return {
      ok: true, dryRun: false, groupId, menuId: menu.id, messageId: menu.messageId,
      text: menu.text, expiresAt: menu.expiresAt,
      options: menu.options.map((option) => ({ index: option.index, emoji: option.emoji, emojiId: option.emojiId, label: option.label })),
    };
  }

  function listMenus(args) {
    store.prune();
    const filter = args?.groupId === undefined ? null : requireGroup(config, args.groupId);
    const menus = [];
    for (const [groupId, state] of Object.entries(store.state.groups)) {
      if (filter && groupId !== filter) continue;
      if (!filter && !config.allowGroups.includes(groupId)) continue;
      for (const menu of pruneReactionMenus(state, { now: now() })) menus.push(summarizeMenu(menu, store.state.selections));
    }
    return { ok: true, count: menus.length, menus };
  }

  function listSelections(args) {
    const filter = args?.groupId === undefined ? null : requireGroup(config, args.groupId);
    const limit = args?.limit === undefined ? 20 : args.limit;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new ReactionMenuError(ErrorCodes.CONFIG, 'limit 必须是 1–200 的整数');
    }
    const rows = store.state.selections.filter((item) => {
      if (filter && item.groupId !== filter) return false;
      if (args?.menuId && item.menuId !== String(args.menuId)) return false;
      return filter !== null || config.allowGroups.includes(item.groupId);
    });
    const selections = rows.slice(-limit).reverse();
    return { ok: true, count: selections.length, selections };
  }

  async function cancelMenu(args, signal) {
    if (args?.confirm !== true) throw new ReactionMenuError(ErrorCodes.CONFIG, '必须显式 confirm=true 才能取消菜单');
    const groupId = requireGroup(config, args?.groupId);
    const menuId = String(args?.menuId ?? '').trim();
    const state = store.state.groups[groupId];
    const menus = state ? pruneReactionMenus(state, { now: now() }) : [];
    const menu = menus.find((item) => item.id === menuId);
    if (!menu) throw new ReactionMenuError(ErrorCodes.MENU, '找不到菜单 ' + menuId);
    const cleaned = [];
    const failed = [];
    for (const option of menu.options) {
      try {
        await client.call('set_msg_emoji_like', { message_id: Number(menu.messageId), emoji_id: option.emojiId, set: false }, { signal });
        cleaned.push(option.emojiId);
      } catch { failed.push(option.emojiId); }
    }
    if (failed.length) {
      // Keep the binding so a retry can finish the cleanup instead of leaving live reactions unbound.
      persist();
      throw new ReactionMenuError(ErrorCodes.GATEWAY, '部分表情撤回失败，菜单仍然有效，请重试取消（' + failed.length + ' 个未撤回）');
    }
    state.reactionMenus = menus.filter((item) => item.id !== menuId);
    if (!state.reactionMenus.length) delete store.state.groups[groupId];
    persist();
    return { ok: true, groupId, menuId, removed: true, cleaned, cleanupFailed: failed };
  }

  async function status(args, signal) {
    store.prune();
    const listenerStatus = listener.status();
    const base = {
      ok: true,
      expose: config.expose,
      allowGroups: [...config.allowGroups],
      replyEnabled: config.reply.enabled,
      ws: { enabled: listenerStatus.enabled, connected: listenerStatus.connected, attempts: listenerStatus.attempts },
      menus: Object.values(store.state.groups).reduce((total, state) => total + state.reactionMenus.length, 0),
      selections: store.state.selections.length,
    };
    if (args?.probe !== true) return { ...base, gateway: 'not-probed' };
    try {
      const info = await client.call('get_login_info', {}, { signal });
      const probed = String(info?.user_id ?? '');
      if (/^[1-9]\d*$/.test(probed)) knownSelfId = probed;
      return { ...base, gateway: 'ok', selfId: probed, nickname: String(info?.nickname ?? '').slice(0, 64) };
    } catch (error) {
      return { ...base, gateway: 'unreachable', message: sanitizeGatewayMessage(error?.message) || '探活失败' };
    }
  }

  function guarded(operation) {
    return async (args, exec) => {
      if (lifetime.signal.aborted) return failure(ErrorCodes.PROCESS, '插件已停用');
      const signal = exec?.signal ? AbortSignal.any([lifetime.signal, exec.signal]) : lifetime.signal;
      try {
        return await operation(args ?? {}, signal);
      } catch (error) {
        if (signal.aborted) return failure(ErrorCodes.PROCESS, '操作已取消');
        return toFailure(error);
      }
    };
  }

  let dispose;
  try {
    if (config.expose) {
      disposers.push(ctx.tools.register({
        name: 'qq_reaction_menu_send',
        description: '在 QQ 群发一条表情回应菜单（2–5 个选项），群友点表情即完成选择。默认 dryRun=true 只预览文本，不发消息也不点表情；只有用户明确要求真发时才设 dryRun=false。群号必须在 allowGroups 白名单内，仅支持群聊。',
        parameters: {
          type: 'object',
          required: ['groupId', 'title', 'options'],
          additionalProperties: false,
          properties: {
            groupId: { type: 'string', description: '群号，必须在插件 allowGroups 白名单内' },
            title: { type: 'string', description: '菜单标题，单行' },
            options: {
              type: 'array', minItems: 2, maxItems: 5,
              items: {
                type: 'object', required: ['emoji', 'label'], additionalProperties: false,
                properties: {
                  emoji: { type: 'string', description: 'QQ 数字表情 id 或一个 Unicode emoji' },
                  label: { type: 'string', description: '选项文字，单行不超过 80 字' },
                  action: {
                    type: 'object', required: ['type', 'text'], additionalProperties: false,
                    properties: {
                      type: { type: 'string', const: 'reply' },
                      text: { type: 'string', maxLength: MAX_REPLY_TEXT, pattern: '^[^\\r\\n\\t]+$', description: '预设回复正文，单行不超过 200 字' },
                    },
                  },
                },
              },
            },
            ttlMs: { type: 'integer', minimum: 60000, maximum: 604800000 },
            dryRun: { type: 'boolean', default: true },
          },
        },
        output,
        execute: guarded(sendMenu),
      }));
      disposers.push(ctx.tools.register({
        name: 'qq_reaction_menu_list',
        description: '列出当前有效的表情回应菜单（只读，不发消息）。不传 groupId 时列出白名单内所有群。',
        parameters: { type: 'object', additionalProperties: false, properties: { groupId: { type: 'string' } } },
        output,
        execute: guarded(async (args) => listMenus(args)),
      }));
      disposers.push(ctx.tools.register({
        name: 'qq_reaction_menu_selections',
        description: '读取群友已经做出的表情选择（只读）。可按群号与菜单 id 过滤，limit 默认 20、最多 200，最新在前。',
        parameters: {
          type: 'object', additionalProperties: false,
          properties: { groupId: { type: 'string' }, menuId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 200, default: 20 } },
        },
        output,
        execute: guarded(async (args) => listSelections(args)),
      }));
      disposers.push(ctx.tools.register({
        name: 'qq_reaction_menu_status',
        description: '查看表情菜单插件状态：是否开放工具、群白名单、监听连接、菜单与选择数量。probe=true 时才向 OneBot 探活（只读 get_login_info）。',
        parameters: { type: 'object', additionalProperties: false, properties: { probe: { type: 'boolean', default: false } } },
        output,
        execute: guarded(status),
      }));
      disposers.push(ctx.tools.register({
        name: 'qq_reaction_menu_cancel',
        description: '取消一个表情菜单：解绑并撤回机器人自己点上的表情，不删除群里那条消息。必须 confirm=true，且群号在白名单内。',
        parameters: {
          type: 'object', required: ['groupId', 'menuId', 'confirm'], additionalProperties: false,
          properties: { groupId: { type: 'string' }, menuId: { type: 'string' }, confirm: { type: 'boolean', const: true } },
        },
        output,
        execute: guarded(cancelMenu),
      }));
    }
    if (config.ws.enabled) listener.start();
  } catch (error) {
    for (const unregister of disposers.reverse()) {
      try { unregister(); } catch { /* already gone */ }
    }
    try { listener.stop(); } catch { /* never started */ }
    throw error;
  }

  dispose = () => {
    lifetime.abort();
    for (const unregister of disposers.reverse()) {
      try { unregister(); } catch { /* already gone */ }
    }
    try { listener.stop(); } catch (error) { logger.warn?.('[qq-reaction-menu] 监听停止失败', { code: error?.code }); }
    persist();
  };
  return dispose;
}

export function apply(ctx, config) {
  ctx.effect(() => mountReactionMenu(ctx, config));
}
