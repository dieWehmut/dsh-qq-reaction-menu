import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { ErrorCodes, ReactionMenuError } from './errors.mjs';

const dataDir = resolve(homedir(), '.local/share/dsh-qq-reaction-menu');
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_GROUPS = 64;

export const defaultConfig = Object.freeze({
  /** Model tools stay hidden until an operator opts in. */
  expose: false,
  allowGroups: Object.freeze([]),
  onebot: Object.freeze({
    baseUrl: 'http://127.0.0.1:3000',
    token: '',
    tokenEnv: '',
    allowRemote: false,
    timeoutMs: 15000,
  }),
  ws: Object.freeze({
    enabled: false,
    url: 'ws://127.0.0.1:3001',
    token: '',
    tokenEnv: '',
    allowRemote: false,
    selfId: '',
    reconnectMs: 5000,
    maxReconnectMs: 60000,
  }),
  menu: Object.freeze({ ttlMs: 24 * 60 * 60 * 1000 }),
  /** Preset replies are never sent unless an operator turns this on. */
  reply: Object.freeze({ enabled: false }),
  statePath: resolve(dataDir, 'menus.json'),
});

function fail(message) {
  throw new ReactionMenuError(ErrorCodes.CONFIG, message);
}

function bool(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail(name + ' 必须是布尔值');
  return value;
}

function integer(value, fallback, name, min, max) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    fail(name + ' 必须是 ' + min + '–' + max + ' 之间的整数');
  }
  return value;
}

function text(value, fallback, name, max = 4096) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string' || value.length > max) fail(name + ' 必须是不超过 ' + max + ' 字符的字符串');
  return value;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost', '[::1]']);

/** Endpoint policy mirrors the upstream adapter: no credentials or query in the URL. */
export function normalizeEndpoint(raw, fallback, name, allowRemote) {
  const value = text(raw, fallback, name);
  let url;
  try { url = new URL(value); } catch { fail(name + ' 不是合法 URL'); }
  const schemes = name.startsWith('ws') ? ['ws:', 'wss:'] : ['http:', 'https:'];
  if (!schemes.includes(url.protocol)) fail(name + ' 协议必须是 ' + schemes.join(' 或 '));
  if (url.username || url.password) fail(name + ' 不允许内嵌凭证');
  // An empty ? or # leaves url.search/url.hash as '' and used to slip past this check.
  if (value.includes('?') || value.includes('#')) fail(name + ' 不允许 query 或 fragment');
  if (!allowRemote && !LOOPBACK.has(url.hostname)) fail(name + ' 默认只允许本机地址；确需远程请显式设置 allowRemote=true');
  // Strip every trailing slash: '//' used to produce a doubled action path.
  let normalized = url.toString();
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return normalized;
}

function groupList(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > MAX_GROUPS) fail('allowGroups 必须是不超过 ' + MAX_GROUPS + ' 项的数组');
  const out = [];
  for (const item of value) {
    const id = String(item ?? '').trim();
    if (!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(Number(id))) fail('allowGroups 含无效群号：' + id);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function section(raw, name) {
  if (raw === undefined) return {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail(name + ' 必须是对象');
  return raw;
}

export function normalizeConfig(input) {
  const raw = input === undefined || input === null ? {} : input;
  if (typeof raw !== 'object' || Array.isArray(raw)) fail('插件配置必须是对象');
  const onebotRaw = section(raw.onebot, 'onebot');
  const wsRaw = section(raw.ws, 'ws');
  const menuRaw = section(raw.menu, 'menu');
  const replyRaw = section(raw.reply, 'reply');
  const onebotAllowRemote = bool(onebotRaw.allowRemote, defaultConfig.onebot.allowRemote, 'onebot.allowRemote');
  const wsAllowRemote = bool(wsRaw.allowRemote, defaultConfig.ws.allowRemote, 'ws.allowRemote');
  const statePath = text(raw.statePath, defaultConfig.statePath, 'statePath');
  if (!isAbsolute(statePath)) fail('statePath 必须是绝对路径');
  const config = {
    expose: bool(raw.expose, defaultConfig.expose, 'expose'),
    allowGroups: groupList(raw.allowGroups),
    onebot: {
      baseUrl: normalizeEndpoint(onebotRaw.baseUrl, defaultConfig.onebot.baseUrl, 'onebot.baseUrl', onebotAllowRemote),
      token: text(onebotRaw.token, '', 'onebot.token', 512),
      tokenEnv: text(onebotRaw.tokenEnv, '', 'onebot.tokenEnv', 128),
      allowRemote: onebotAllowRemote,
      timeoutMs: integer(onebotRaw.timeoutMs, defaultConfig.onebot.timeoutMs, 'onebot.timeoutMs', 1000, 300000),
    },
    ws: {
      enabled: bool(wsRaw.enabled, defaultConfig.ws.enabled, 'ws.enabled'),
      url: normalizeEndpoint(wsRaw.url, defaultConfig.ws.url, 'ws.url', wsAllowRemote),
      token: text(wsRaw.token, '', 'ws.token', 512),
      tokenEnv: text(wsRaw.tokenEnv, '', 'ws.tokenEnv', 128),
      allowRemote: wsAllowRemote,
      selfId: text(wsRaw.selfId, '', 'ws.selfId', 32),
      reconnectMs: integer(wsRaw.reconnectMs, defaultConfig.ws.reconnectMs, 'ws.reconnectMs', 500, 60000),
      maxReconnectMs: integer(wsRaw.maxReconnectMs, defaultConfig.ws.maxReconnectMs, 'ws.maxReconnectMs', 1000, 600000),
    },
    menu: { ttlMs: integer(menuRaw.ttlMs, defaultConfig.menu.ttlMs, 'menu.ttlMs', 60000, MAX_TTL_MS) },
    reply: { enabled: bool(replyRaw.enabled, defaultConfig.reply.enabled, 'reply.enabled') },
    statePath: resolve(statePath),
  };
  if (config.ws.maxReconnectMs < config.ws.reconnectMs) fail('ws.maxReconnectMs 不能小于 ws.reconnectMs');
  if (config.ws.selfId && !/^[1-9]\d*$/.test(config.ws.selfId)) fail('ws.selfId 必须是正整数');
  for (const [name, value] of [['onebot.tokenEnv', config.onebot.tokenEnv], ['ws.tokenEnv', config.ws.tokenEnv]]) {
    if (value && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) fail(name + ' 必须是合法环境变量名');
  }
  return config;
}

/** Resolve secrets at call time; environment values never enter tool output. */
export function resolveToken(section, env = process.env) {
  if (section.token) return section.token;
  if (section.tokenEnv && env[section.tokenEnv]) return String(env[section.tokenEnv]);
  return '';
}

export const Config = Object.freeze({
  '~standard': Object.freeze({
    version: 1,
    vendor: 'dsh-qq-reaction-menu',
    validate(input) {
      try {
        return { value: normalizeConfig(input) };
      } catch (error) {
        return { issues: [{ message: error instanceof ReactionMenuError ? error.message : '插件配置无效' }] };
      }
    },
  }),
});
