import test from 'node:test';
import assert from 'node:assert/strict';
import { createOneBotClient, ALLOWED_ACTIONS } from '../lib/onebot.mjs';
import { normalizeConfig } from '../lib/config.mjs';
import { ErrorCodes, ReactionMenuError } from '../lib/errors.mjs';

/**
 * Every test injects a fake fetch AND replaces globalThis.fetch with a throwing
 * guard, so no test can reach a real OneBot gateway (127.0.0.1:3000/3001).
 */
function guardNetwork(t) {
  return t.mock.method(globalThis, 'fetch', () => {
    throw new Error('real fetch must never be called by these tests');
  });
}

function okPayload(data = { user_id: 10001, nickname: 'bot' }) {
  return { status: 'ok', retcode: 0, data };
}

function jsonResponse(payload, { ok = true, status = 200 } = {}) {
  return { ok, status, json: async () => payload };
}

/** Records every request and replies with a successful OneBot envelope. */
function recordingFetch(payload = okPayload()) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return jsonResponse(payload);
  };
  return { calls, impl };
}

function clientWith(impl, onebot = {}, env = {}) {
  return createOneBotClient(normalizeConfig({ onebot }), { fetch: impl, env });
}

function assertGatewayError(promise, pattern) {
  return assert.rejects(promise, (error) => {
    assert.ok(error instanceof ReactionMenuError, 'expected ReactionMenuError, got ' + error);
    assert.equal(error.code, ErrorCodes.GATEWAY);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('ALLOWED_ACTIONS is the frozen four-action whitelist', () => {
  assert.deepEqual(ALLOWED_ACTIONS, ['send_group_msg', 'set_msg_emoji_like', 'get_login_info', 'get_group_list']);
  assert.ok(Object.isFrozen(ALLOWED_ACTIONS));
});

test('a call posts JSON to baseUrl + "/" + action and returns payload.data', async (t) => {
  guardNetwork(t);
  const { calls, impl } = recordingFetch(okPayload({ message_id: -42 }));
  const client = clientWith(impl, { baseUrl: 'http://127.0.0.1:3000', token: 'secret-token' });
  const data = await client.call('send_group_msg', { group_id: 123, message: 'hi' });
  assert.deepEqual(data, { message_id: -42 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:3000/send_group_msg');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers.authorization, 'Bearer secret-token');
  assert.equal(calls[0].init.body, JSON.stringify({ group_id: 123, message: 'hi' }));
  assert.equal(calls[0].init.redirect, 'error');
  assert.ok(calls[0].init.signal instanceof AbortSignal);
  assert.equal(calls[0].init.signal.aborted, false);
});

test('every whitelisted action builds its own path under the configured base URL', async (t) => {
  guardNetwork(t);
  const { calls, impl } = recordingFetch();
  const client = clientWith(impl, { baseUrl: 'http://127.0.0.1:3000/' });
  for (const action of ALLOWED_ACTIONS) await client.call(action, {});
  assert.deepEqual(calls.map((c) => c.url), [
    'http://127.0.0.1:3000/send_group_msg',
    'http://127.0.0.1:3000/set_msg_emoji_like',
    'http://127.0.0.1:3000/get_login_info',
    'http://127.0.0.1:3000/get_group_list',
  ]);
  assert.ok(calls.every((c) => c.init.method === 'POST' && c.init.redirect === 'error'));
});

test('no token means no authorization header at all', async (t) => {
  guardNetwork(t);
  const { calls, impl } = recordingFetch();
  const client = clientWith(impl, { token: '', tokenEnv: '' }, { UNUSED: 'x' });
  await client.call('get_login_info');
  assert.deepEqual(calls[0].init.headers, { 'content-type': 'application/json' });
  assert.equal(Object.hasOwn(calls[0].init.headers, 'authorization'), false);
  assert.equal(calls[0].init.body, '{}');
});

test('the token can come from the injected environment, never from process.env', async (t) => {
  guardNetwork(t);
  const { calls, impl } = recordingFetch();
  const client = clientWith(impl, { tokenEnv: 'RM_ONEBOT_TOKEN' }, { RM_ONEBOT_TOKEN: 'env-token' });
  await client.call('get_group_list');
  assert.equal(calls[0].init.headers.authorization, 'Bearer env-token');

  const missing = recordingFetch();
  const noEnv = clientWith(missing.impl, { tokenEnv: 'RM_ONEBOT_TOKEN' }, {});
  await noEnv.call('get_group_list');
  assert.equal(Object.hasOwn(missing.calls[0].init.headers, 'authorization'), false);

  // A literal token wins over the environment variable.
  const both = recordingFetch();
  await clientWith(both.impl, { token: 'literal', tokenEnv: 'RM_ONEBOT_TOKEN' }, { RM_ONEBOT_TOKEN: 'env-token' })
    .call('get_login_info');
  assert.equal(both.calls[0].init.headers.authorization, 'Bearer literal');
});

test('params default to an empty object and are serialized verbatim', async (t) => {
  guardNetwork(t);
  const { calls, impl } = recordingFetch();
  const client = clientWith(impl);
  await client.call('get_login_info');
  assert.equal(calls[0].init.body, '{}');
  const params = { message_id: -42, emoji_id: '128077', set: true, nested: { a: [1, 2] } };
  await client.call('set_msg_emoji_like', params);
  assert.equal(calls[1].init.body, JSON.stringify(params));
});

test('actions outside the whitelist are refused before any request is made', async (t) => {
  guardNetwork(t);
  const { calls, impl } = recordingFetch();
  const client = clientWith(impl, { token: 'secret-token' });
  for (const action of ['send_private_msg', 'set_group_ban', 'delete_msg', 'get_msg', 'send_msg', '', 'SEND_GROUP_MSG', 'get_login_info/../../x']) {
    await assert.rejects(client.call(action, {}), (error) => {
      assert.ok(error instanceof ReactionMenuError);
      assert.equal(error.code, ErrorCodes.CONFIG);
      assert.match(error.message, /不允许的 OneBot 动作/);
      return true;
    });
  }
  await assert.rejects(client.call(undefined), (error) => error.code === ErrorCodes.CONFIG);
  await assert.rejects(client.call(null), (error) => error.code === ErrorCodes.CONFIG);
  assert.equal(calls.length, 0, 'the fake fetch must never be reached for a refused action');
});

test('a failed OneBot envelope raises GATEWAY with the retcode and message', async (t) => {
  guardNetwork(t);
  const cases = [
    { status: 'failed', retcode: 1403, message: '权限不足' },
    { status: 'failed', retcode: 100 },
    { status: 'ok', retcode: 1 },
    { status: 'ok', retcode: -1 },
    { status: 'async', retcode: 1 },
    { retcode: 0 },
    { status: 'ok' },
    {},
    null,
    'ok',
  ];
  for (const payload of cases) {
    const { calls, impl } = recordingFetch(payload);
    const client = clientWith(impl);
    await assertGatewayError(client.call('set_msg_emoji_like', {}), /set_msg_emoji_like 失败（retcode /);
    assert.equal(calls.length, 1);
  }
  const detailed = recordingFetch({ status: 'failed', retcode: 1403, message: '权限不足' });
  await assertGatewayError(clientWith(detailed.impl).call('set_msg_emoji_like'), /retcode 1403）：权限不足/);
  const missing = recordingFetch({ status: 'failed' });
  await assertGatewayError(clientWith(missing.impl).call('get_login_info'), /retcode missing/);
});

test('a non-JSON body raises GATEWAY and keeps the parse error as cause', async (t) => {
  guardNetwork(t);
  const impl = async () => ({
    ok: true,
    status: 200,
    json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
  });
  const client = clientWith(impl);
  await assert.rejects(client.call('get_login_info'), (error) => {
    assert.ok(error instanceof ReactionMenuError);
    assert.equal(error.code, ErrorCodes.GATEWAY);
    assert.match(error.message, /OneBot 返回非 JSON（get_login_info）/);
    assert.ok(error.cause instanceof SyntaxError);
    return true;
  });
});

test('a rejected fetch raises GATEWAY and keeps the transport error as cause', async (t) => {
  guardNetwork(t);
  const impl = async () => { throw new TypeError('fetch failed'); };
  const client = clientWith(impl);
  await assert.rejects(client.call('get_group_list'), (error) => {
    assert.ok(error instanceof ReactionMenuError);
    assert.equal(error.code, ErrorCodes.GATEWAY);
    assert.match(error.message, /OneBot 网关不可达或超时（get_group_list）/);
    assert.ok(error.cause instanceof TypeError);
    assert.equal(error.cause.message, 'fetch failed');
    return true;
  });
});

test('redirect: "error" is always passed to fetch so a redirect cannot leak the token', async (t) => {
  guardNetwork(t);
  const { calls, impl } = recordingFetch();
  const client = clientWith(impl, { token: 'secret-token' });
  await client.call('get_login_info');
  await client.call('send_group_msg', { group_id: 1, message: 'x' });
  assert.deepEqual(calls.map((c) => c.init.redirect), ['error', 'error']);
});

test('an already aborted caller signal is not swallowed', async (t) => {
  guardNetwork(t);
  const controller = new AbortController();
  const reason = new DOMException('caller cancelled', 'AbortError');
  controller.abort(reason);
  const seen = [];
  // A fetch-like fake honours the signal, exactly as the real fetch does.
  const impl = async (url, init) => {
    seen.push(init);
    if (init.signal.aborted) throw init.signal.reason;
    return jsonResponse(okPayload());
  };
  const client = clientWith(impl);
  await assert.rejects(client.call('get_login_info', {}, { signal: controller.signal }), (error) => {
    assert.equal(error, reason, 'the original abort reason must surface, not a GATEWAY wrapper');
    assert.equal(error.name, 'AbortError');
    assert.equal(error instanceof ReactionMenuError, false);
    return true;
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].signal.aborted, true);
});

test('a caller abort mid-flight surfaces the abort instead of a GATEWAY error', async (t) => {
  guardNetwork(t);
  const controller = new AbortController();
  const impl = (url, init) => new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const client = clientWith(impl);
  const pending = client.call('get_login_info', {}, { signal: controller.signal });
  const reason = new DOMException('caller stop', 'AbortError');
  const timer = setTimeout(() => controller.abort(reason), 20);
  try {
    await assert.rejects(pending, (error) => {
      assert.equal(error, reason);
      assert.equal(error instanceof ReactionMenuError, false);
      return true;
    });
  } finally {
    clearTimeout(timer);
  }
});

test('the caller signal is combined with the request timeout', async (t) => {
  guardNetwork(t);
  const controller = new AbortController();
  const { calls, impl } = recordingFetch();
  const client = clientWith(impl, { timeoutMs: 1000 });
  await client.call('get_login_info', {}, { signal: controller.signal });
  const signal = calls[0].init.signal;
  assert.ok(signal instanceof AbortSignal);
  assert.equal(signal.aborted, false);
  controller.abort();
  assert.equal(signal.aborted, true, 'aborting the caller signal must abort the combined signal');
});

test('the configured timeout aborts the request and is reported as GATEWAY', async (t) => {
  guardNetwork(t);
  const impl = (url, init) => new Promise((resolve, reject) => {
    const signal = init.signal;
    if (signal.aborted) { reject(signal.reason); return; }
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const client = clientWith(impl, { timeoutMs: 1000 });
  const started = Date.now();
  await assert.rejects(client.call('get_login_info'), (error) => {
    assert.ok(error instanceof ReactionMenuError);
    assert.equal(error.code, ErrorCodes.GATEWAY);
    assert.match(error.message, /OneBot 网关不可达或超时（get_login_info）/);
    assert.equal(error.cause?.name, 'TimeoutError');
    return true;
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 900, 'timeout fired too early: ' + elapsed + 'ms');
  assert.ok(elapsed < 5000, 'timeout fired too late: ' + elapsed + 'ms');
});

test('without an injected fetch the client uses globalThis.fetch', async (t) => {
  const guard = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:3000/get_login_info');
    assert.equal(init.method, 'POST');
    return jsonResponse(okPayload({ user_id: 7 }));
  });
  const client = createOneBotClient(normalizeConfig({}), { env: {} });
  assert.deepEqual(await client.call('get_login_info'), { user_id: 7 });
  assert.equal(guard.mock.callCount(), 1);
});

test('a successful envelope without data resolves to undefined', async (t) => {
  guardNetwork(t);
  const { impl } = recordingFetch({ status: 'ok', retcode: 0 });
  const client = clientWith(impl);
  assert.equal(await client.call('set_msg_emoji_like', { message_id: 1, emoji_id: '76', set: true }), undefined);
});

test('the real global fetch is never touched across the whole suite', async (t) => {
  const guard = guardNetwork(t);
  const { calls, impl } = recordingFetch();
  const client = clientWith(impl, { token: 'secret-token' });
  await client.call('get_login_info');
  await assert.rejects(client.call('send_private_msg'));
  assert.equal(calls.length, 1);
  assert.equal(guard.mock.callCount(), 0);
});
