import test from 'node:test';
import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import {
  defaultConfig, normalizeConfig, normalizeEndpoint, resolveToken, Config,
} from '../lib/config.mjs';
import { ErrorCodes, ReactionMenuError } from '../lib/errors.mjs';

const DEFAULT_STATE_PATH = resolve(homedir(), '.local/share/dsh-qq-reaction-menu/menus.json');
const MAX_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 604800000

/** Every rejection must be a typed CONFIG error, never a bare TypeError. */
function assertConfigError(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof ReactionMenuError, 'expected ReactionMenuError, got ' + error);
    assert.equal(error.code, ErrorCodes.CONFIG);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('defaults keep every outbound surface switched off', () => {
  const config = normalizeConfig({});
  assert.equal(config.expose, false);
  assert.deepEqual(config.allowGroups, []);
  assert.equal(config.ws.enabled, false);
  assert.equal(config.reply.enabled, false);
  assert.equal(config.onebot.allowRemote, false);
  assert.equal(config.ws.allowRemote, false);
  assert.equal(config.onebot.baseUrl, 'http://127.0.0.1:3000');
  assert.equal(config.ws.url, 'ws://127.0.0.1:3001');
  assert.equal(config.onebot.token, '');
  assert.equal(config.onebot.tokenEnv, '');
  assert.equal(config.ws.token, '');
  assert.equal(config.ws.tokenEnv, '');
  assert.equal(config.ws.selfId, '');
  assert.equal(config.onebot.timeoutMs, 15000);
  assert.equal(config.ws.reconnectMs, 5000);
  assert.equal(config.ws.maxReconnectMs, 60000);
  assert.equal(config.menu.ttlMs, 24 * 60 * 60 * 1000);
  assert.equal(config.statePath, DEFAULT_STATE_PATH);
  assert.deepEqual(config, normalizeConfig(undefined));
  assert.deepEqual(config, normalizeConfig(null));
});

test('defaultConfig is frozen and matches the normalized empty input', () => {
  assert.ok(Object.isFrozen(defaultConfig));
  assert.ok(Object.isFrozen(defaultConfig.onebot));
  assert.ok(Object.isFrozen(defaultConfig.ws));
  assert.ok(Object.isFrozen(defaultConfig.allowGroups));
  assert.equal(defaultConfig.expose, false);
  assert.deepEqual(defaultConfig.allowGroups, []);
  assert.equal(defaultConfig.ws.enabled, false);
  assert.equal(defaultConfig.reply.enabled, false);
  assert.equal(defaultConfig.statePath, DEFAULT_STATE_PATH);
  assert.deepEqual(normalizeConfig({}), JSON.parse(JSON.stringify(defaultConfig)));
});

test('non-object configuration input is rejected', () => {
  for (const bad of ['config', 42, 0, true, false, [], [1, 2], () => ({}), Symbol('x'), 10n]) {
    assertConfigError(() => normalizeConfig(bad), /插件配置必须是对象/);
  }
});

test('non-object sections are rejected', () => {
  assertConfigError(() => normalizeConfig({ onebot: 'http://127.0.0.1:3000' }), /onebot 必须是对象/);
  assertConfigError(() => normalizeConfig({ ws: [] }), /ws 必须是对象/);
  assertConfigError(() => normalizeConfig({ menu: 5 }), /menu 必须是对象/);
  assertConfigError(() => normalizeConfig({ reply: true }), /reply 必须是对象/);
  assertConfigError(() => normalizeConfig({ onebot: null }), /onebot 必须是对象/);
});

test('boolean switches refuse non-boolean values', () => {
  assertConfigError(() => normalizeConfig({ expose: 'yes' }), /expose 必须是布尔值/);
  assertConfigError(() => normalizeConfig({ ws: { enabled: 1 } }), /ws\.enabled 必须是布尔值/);
  assertConfigError(() => normalizeConfig({ reply: { enabled: 'false' } }), /reply\.enabled 必须是布尔值/);
  assertConfigError(() => normalizeConfig({ onebot: { allowRemote: 0 } }), /onebot\.allowRemote 必须是布尔值/);
  const on = normalizeConfig({ expose: true, ws: { enabled: true }, reply: { enabled: true } });
  assert.equal(on.expose, true);
  assert.equal(on.ws.enabled, true);
  assert.equal(on.reply.enabled, true);
});

test('onebot.baseUrl accepts only http/https', () => {
  assert.equal(normalizeConfig({ onebot: { baseUrl: 'http://127.0.0.1:3000' } }).onebot.baseUrl, 'http://127.0.0.1:3000');
  assert.equal(normalizeConfig({ onebot: { baseUrl: 'https://127.0.0.1:3443' } }).onebot.baseUrl, 'https://127.0.0.1:3443');
  for (const bad of ['ws://127.0.0.1:3000', 'wss://127.0.0.1:3000', 'ftp://127.0.0.1:3000', 'file:///tmp/x']) {
    assertConfigError(() => normalizeConfig({ onebot: { baseUrl: bad } }), /onebot\.baseUrl 协议必须是 http: 或 https:/);
  }
  assertConfigError(() => normalizeConfig({ onebot: { baseUrl: 'not a url' } }), /onebot\.baseUrl 不是合法 URL/);
  assertConfigError(() => normalizeConfig({ onebot: { baseUrl: '' } }), /onebot\.baseUrl 不是合法 URL/);
  assertConfigError(() => normalizeConfig({ onebot: { baseUrl: 123 } }), /onebot\.baseUrl 必须是不超过/);
});

test('ws.url accepts only ws/wss', () => {
  assert.equal(normalizeConfig({ ws: { url: 'ws://127.0.0.1:3001' } }).ws.url, 'ws://127.0.0.1:3001');
  assert.equal(normalizeConfig({ ws: { url: 'wss://127.0.0.1:3001' } }).ws.url, 'wss://127.0.0.1:3001');
  for (const bad of ['http://127.0.0.1:3001', 'https://127.0.0.1:3001', 'ftp://127.0.0.1:3001']) {
    assertConfigError(() => normalizeConfig({ ws: { url: bad } }), /ws\.url 协议必须是 ws: 或 wss:/);
  }
  assertConfigError(() => normalizeConfig({ ws: { url: 'garbage' } }), /ws\.url 不是合法 URL/);
});

test('embedded credentials are refused in both endpoints', () => {
  assertConfigError(() => normalizeConfig({ onebot: { baseUrl: 'http://user:pass@127.0.0.1:3000' } }), /onebot\.baseUrl 不允许内嵌凭证/);
  assertConfigError(() => normalizeConfig({ onebot: { baseUrl: 'http://user@127.0.0.1:3000' } }), /onebot\.baseUrl 不允许内嵌凭证/);
  assertConfigError(() => normalizeConfig({ ws: { url: 'ws://user:pass@127.0.0.1:3001' } }), /ws\.url 不允许内嵌凭证/);
});

test('query strings and fragments are refused in both endpoints', () => {
  assertConfigError(() => normalizeConfig({ onebot: { baseUrl: 'http://127.0.0.1:3000/?token=x' } }), /onebot\.baseUrl 不允许 query 或 fragment/);
  assertConfigError(() => normalizeConfig({ onebot: { baseUrl: 'http://127.0.0.1:3000/#frag' } }), /onebot\.baseUrl 不允许 query 或 fragment/);
  assertConfigError(() => normalizeConfig({ ws: { url: 'ws://127.0.0.1:3001/?access_token=x' } }), /ws\.url 不允许 query 或 fragment/);
  assertConfigError(() => normalizeConfig({ ws: { url: 'ws://127.0.0.1:3001/#frag' } }), /ws\.url 不允许 query 或 fragment/);
});

test('a single trailing slash is stripped so action paths stay clean', () => {
  assert.equal(normalizeConfig({ onebot: { baseUrl: 'http://127.0.0.1:3000/' } }).onebot.baseUrl, 'http://127.0.0.1:3000');
  assert.equal(normalizeConfig({ ws: { url: 'ws://127.0.0.1:3001/' } }).ws.url, 'ws://127.0.0.1:3001');
  assert.equal(normalizeEndpoint('http://127.0.0.1:3000/', 'http://127.0.0.1:3000', 'onebot.baseUrl', false), 'http://127.0.0.1:3000');
});

test('remote endpoints need an explicit allowRemote opt-in', () => {
  assertConfigError(() => normalizeConfig({ onebot: { baseUrl: 'http://10.0.0.5:3000' } }), /onebot\.baseUrl 默认只允许本机地址/);
  assertConfigError(() => normalizeConfig({ onebot: { baseUrl: 'https://example.com:3000' } }), /默认只允许本机地址/);
  assertConfigError(() => normalizeConfig({ ws: { url: 'ws://10.0.0.5:3001' } }), /ws\.url 默认只允许本机地址/);
  const remote = normalizeConfig({
    onebot: { baseUrl: 'https://example.com:3000', allowRemote: true },
    ws: { url: 'wss://example.com:3001', allowRemote: true },
  });
  assert.equal(remote.onebot.baseUrl, 'https://example.com:3000');
  assert.equal(remote.ws.url, 'wss://example.com:3001');
  assert.equal(remote.onebot.allowRemote, true);
  assert.equal(remote.ws.allowRemote, true);
  // allowRemote is per-section: opting in for HTTP must not open the socket.
  assertConfigError(() => normalizeConfig({
    onebot: { baseUrl: 'https://example.com:3000', allowRemote: true },
    ws: { url: 'wss://example.com:3001' },
  }), /ws\.url 默认只允许本机地址/);
});

test('loopback spellings are accepted without allowRemote', () => {
  for (const host of ['127.0.0.1', 'localhost', '[::1]']) {
    assert.equal(
      normalizeConfig({ onebot: { baseUrl: 'http://' + host + ':3000' } }).onebot.baseUrl,
      'http://' + host + ':3000',
    );
  }
  assert.equal(normalizeConfig({ ws: { url: 'ws://[::1]:3001' } }).ws.url, 'ws://[::1]:3001');
  assert.equal(normalizeConfig({ ws: { url: 'ws://localhost:3001' } }).ws.url, 'ws://localhost:3001');
});

test('allowGroups deduplicates, trims and stringifies group ids', () => {
  assert.deepEqual(normalizeConfig({ allowGroups: [123, '123', ' 123 ', 456, '456'] }).allowGroups, ['123', '456']);
  assert.deepEqual(normalizeConfig({ allowGroups: [] }).allowGroups, []);
  assert.deepEqual(normalizeConfig({ allowGroups: ['9007199254740991'] }).allowGroups, ['9007199254740991']);
});

test('allowGroups rejects malformed or unsafe group numbers', () => {
  for (const bad of ['0', '-1', '1.5', 'abc', '', ' ', '0123', '1e3', '12a', null, undefined, {}, '99999999999999999999', 0, -5, 1.5, NaN]) {
    assertConfigError(() => normalizeConfig({ allowGroups: [bad] }), /allowGroups 含无效群号/);
  }
  assertConfigError(() => normalizeConfig({ allowGroups: '123' }), /allowGroups 必须是不超过 64 项的数组/);
  assertConfigError(() => normalizeConfig({ allowGroups: { 0: '123' } }), /allowGroups 必须是不超过 64 项的数组/);
});

test('allowGroups caps the list at 64 entries before deduplication', () => {
  const exactly64 = Array.from({ length: 64 }, (_, i) => String(i + 1));
  assert.equal(normalizeConfig({ allowGroups: exactly64 }).allowGroups.length, 64);
  assertConfigError(() => normalizeConfig({ allowGroups: [...exactly64, '65'] }), /allowGroups 必须是不超过 64 项的数组/);
  // 65 raw entries are refused even though they would dedupe down to one.
  assertConfigError(() => normalizeConfig({ allowGroups: Array(65).fill('123') }), /allowGroups 必须是不超过 64 项的数组/);
});

test('menu.ttlMs accepts the 1 minute to 7 day window inclusive', () => {
  assert.equal(normalizeConfig({ menu: { ttlMs: 60000 } }).menu.ttlMs, 60000);
  assert.equal(normalizeConfig({ menu: { ttlMs: MAX_TTL_MS } }).menu.ttlMs, 604800000);
  assert.equal(normalizeConfig({ menu: { ttlMs: 86400000 } }).menu.ttlMs, 86400000);
  for (const bad of [59999, 604800001, 0, -1, 60000.5, '60000', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assertConfigError(() => normalizeConfig({ menu: { ttlMs: bad } }), /menu\.ttlMs 必须是 60000–604800000 之间的整数/);
  }
});

test('onebot.timeoutMs and ws reconnect delays stay inside their integer windows', () => {
  assert.equal(normalizeConfig({ onebot: { timeoutMs: 1000 } }).onebot.timeoutMs, 1000);
  assert.equal(normalizeConfig({ onebot: { timeoutMs: 300000 } }).onebot.timeoutMs, 300000);
  for (const bad of [999, 300001, 1500.5, '15000']) {
    assertConfigError(() => normalizeConfig({ onebot: { timeoutMs: bad } }), /onebot\.timeoutMs 必须是 1000–300000 之间的整数/);
  }
  assert.equal(normalizeConfig({ ws: { reconnectMs: 500, maxReconnectMs: 1000 } }).ws.reconnectMs, 500);
  assert.equal(normalizeConfig({ ws: { reconnectMs: 60000, maxReconnectMs: 600000 } }).ws.maxReconnectMs, 600000);
  assertConfigError(() => normalizeConfig({ ws: { reconnectMs: 499 } }), /ws\.reconnectMs 必须是 500–60000 之间的整数/);
  assertConfigError(() => normalizeConfig({ ws: { reconnectMs: 60001 } }), /ws\.reconnectMs 必须是 500–60000 之间的整数/);
  assertConfigError(() => normalizeConfig({ ws: { maxReconnectMs: 999 } }), /ws\.maxReconnectMs 必须是 1000–600000 之间的整数/);
  assertConfigError(() => normalizeConfig({ ws: { maxReconnectMs: 600001 } }), /ws\.maxReconnectMs 必须是 1000–600000 之间的整数/);
});

test('ws.maxReconnectMs must not be smaller than ws.reconnectMs', () => {
  assertConfigError(() => normalizeConfig({ ws: { reconnectMs: 5000, maxReconnectMs: 1000 } }), /ws\.maxReconnectMs 不能小于 ws\.reconnectMs/);
  assertConfigError(() => normalizeConfig({ ws: { reconnectMs: 60000, maxReconnectMs: 59999 } }), /ws\.maxReconnectMs 不能小于 ws\.reconnectMs/);
  const equal = normalizeConfig({ ws: { reconnectMs: 5000, maxReconnectMs: 5000 } });
  assert.equal(equal.ws.reconnectMs, equal.ws.maxReconnectMs);
});

test('statePath must be absolute and is normalized', () => {
  assertConfigError(() => normalizeConfig({ statePath: 'menus.json' }), /statePath 必须是绝对路径/);
  assertConfigError(() => normalizeConfig({ statePath: './state/menus.json' }), /statePath 必须是绝对路径/);
  assertConfigError(() => normalizeConfig({ statePath: '' }), /statePath 必须是绝对路径/);
  assertConfigError(() => normalizeConfig({ statePath: 42 }), /statePath 必须是不超过/);
  assert.equal(normalizeConfig({ statePath: '/tmp/rm-state/menus.json' }).statePath, '/tmp/rm-state/menus.json');
  assert.equal(normalizeConfig({ statePath: '/tmp/rm-state/../rm-state/menus.json' }).statePath, '/tmp/rm-state/menus.json');
});

test('tokenEnv must be a legal environment variable name', () => {
  for (const section of ['onebot', 'ws']) {
    for (const bad of ['1BAD', 'BAD-NAME', 'BAD NAME', 'BAD.NAME', 'BAD$', '中文', 'A=B']) {
      assertConfigError(() => normalizeConfig({ [section]: { tokenEnv: bad } }), new RegExp(section + '\\.tokenEnv 必须是合法环境变量名'));
    }
    assert.equal(normalizeConfig({ [section]: { tokenEnv: 'MY_TOKEN_1' } })[section].tokenEnv, 'MY_TOKEN_1');
    assert.equal(normalizeConfig({ [section]: { tokenEnv: '_PRIVATE' } })[section].tokenEnv, '_PRIVATE');
    assert.equal(normalizeConfig({ [section]: { tokenEnv: '' } })[section].tokenEnv, '');
  }
});

test('ws.selfId must be a positive integer string', () => {
  assert.equal(normalizeConfig({ ws: { selfId: '10001' } }).ws.selfId, '10001');
  assert.equal(normalizeConfig({ ws: { selfId: '' } }).ws.selfId, '');
  for (const bad of ['0', '-1', 'abc', '1.5', ' 12 ']) {
    assertConfigError(() => normalizeConfig({ ws: { selfId: bad } }), /ws\.selfId 必须是正整数/);
  }
});

test('secret and identifier fields enforce their length caps', () => {
  assertConfigError(() => normalizeConfig({ onebot: { token: 'x'.repeat(513) } }), /onebot\.token 必须是不超过 512 字符的字符串/);
  assertConfigError(() => normalizeConfig({ ws: { token: 'x'.repeat(513) } }), /ws\.token 必须是不超过 512 字符的字符串/);
  assertConfigError(() => normalizeConfig({ onebot: { tokenEnv: 'X'.repeat(129) } }), /onebot\.tokenEnv 必须是不超过 128 字符的字符串/);
  assertConfigError(() => normalizeConfig({ ws: { selfId: '1'.repeat(33) } }), /ws\.selfId 必须是不超过 32 字符的字符串/);
  assert.equal(normalizeConfig({ onebot: { token: 'x'.repeat(512) } }).onebot.token.length, 512);
});

test('resolveToken prefers the literal token, then the environment, then empty', () => {
  const env = { RM_TOKEN: 'from-env', EMPTY: '' };
  assert.equal(resolveToken({ token: 'literal', tokenEnv: 'RM_TOKEN' }, env), 'literal');
  assert.equal(resolveToken({ token: '', tokenEnv: 'RM_TOKEN' }, env), 'from-env');
  assert.equal(resolveToken({ token: '', tokenEnv: 'MISSING' }, env), '');
  assert.equal(resolveToken({ token: '', tokenEnv: 'EMPTY' }, env), '');
  assert.equal(resolveToken({ token: '', tokenEnv: '' }, env), '');
  assert.equal(resolveToken({}, env), '');
  assert.equal(resolveToken({ tokenEnv: 'RM_TOKEN' }, {}), '');
  // Numbers from the environment are stringified, never returned raw.
  assert.equal(resolveToken({ tokenEnv: 'NUM' }, { NUM: 12345 }), '12345');
});

test('Config exposes a standard-schema v1 validator', () => {
  assert.ok(Object.isFrozen(Config));
  const standard = Config['~standard'];
  assert.equal(standard.version, 1);
  assert.equal(standard.vendor, 'dsh-qq-reaction-menu');
  assert.equal(typeof standard.validate, 'function');

  const ok = standard.validate({ expose: true, allowGroups: [123, '123'], menu: { ttlMs: 60000 } });
  assert.deepEqual(Object.keys(ok), ['value']);
  assert.equal(ok.value.expose, true);
  assert.deepEqual(ok.value.allowGroups, ['123']);
  assert.equal(ok.value.menu.ttlMs, 60000);
  assert.equal(ok.issues, undefined);

  for (const bad of [{ expose: 'yes' }, { allowGroups: ['0'] }, { menu: { ttlMs: 59999 } }, { statePath: 'relative.json' }, 'nope', []]) {
    const result = standard.validate(bad);
    assert.deepEqual(Object.keys(result), ['issues']);
    assert.ok(Array.isArray(result.issues));
    assert.equal(result.issues.length, 1);
    assert.equal(typeof result.issues[0].message, 'string');
    assert.ok(result.issues[0].message.length > 0);
    assert.equal(result.value, undefined);
  }
  assert.match(standard.validate({ menu: { ttlMs: 59999 } }).issues[0].message, /menu\.ttlMs/);
  assert.match(standard.validate('nope').issues[0].message, /插件配置必须是对象/);
});
