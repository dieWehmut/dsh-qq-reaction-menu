import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mountReactionMenu } from '../lib/host.mjs';

function harness(configOverrides = {}, { fetchImpl, listener } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-host-'));
  const registered = new Map();
  const calls = [];
  const ctx = {
    tools: {
      register(tool) {
        registered.set(tool.name, tool);
        return () => registered.delete(tool.name);
      },
    },
  };
  const fakeFetch = fetchImpl ?? (async (url, init) => {
    const action = String(url).split('/').pop();
    calls.push({ action, body: JSON.parse(init.body), headers: init.headers });
    if (action === 'send_group_msg') return { json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 4242 } }) };
    if (action === 'get_login_info') return { json: async () => ({ status: 'ok', retcode: 0, data: { user_id: 999, nickname: 'bot' } }) };
    return { json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
  });
  const stubListener = listener ?? {
    start() { this.started = (this.started ?? 0) + 1; },
    stop() { this.stopped = (this.stopped ?? 0) + 1; },
    status() { return { enabled: false, connected: false, attempts: 0, url: 'ws://127.0.0.1:3001' }; },
  };
  const config = {
    expose: true, allowGroups: ['866863654'], statePath: path.join(dir, 'menus.json'),
    onebot: { baseUrl: 'http://127.0.0.1:3000' }, ...configOverrides,
  };
  let onEvent;
  const dispose = mountReactionMenu(ctx, config, {
    fetch: fakeFetch,
    logger: { warn() {}, info() {} },
    listenerDependencies: { onEvent: (event) => onEvent(event) },
    listener: stubListener,
  });
  return {
    dir, registered, calls, dispose, stubListener,
    setEventHandler(handler) { onEvent = handler; },
    async run(toolName, args) {
      const tool = registered.get(toolName);
      assert.ok(tool, 'tool not registered: ' + toolName);
      return tool.execute(args, {});
    },
    cleanup() { try { dispose(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

const OPTIONS = [
  { emoji: '👍', label: '确认' },
  { emoji: '👏', label: '稍后' },
];

test('默认配置不注册任何工具、不启动监听', () => {
  const h = harness({ expose: false, allowGroups: [] });
  assert.equal(h.registered.size, 0);
  assert.equal(h.stubListener.started, undefined);
  h.cleanup();
});

test('expose=true 注册五个工具，dispose 全部注销', () => {
  const h = harness();
  assert.deepEqual([...h.registered.keys()].sort(), [
    'qq_reaction_menu_cancel', 'qq_reaction_menu_list', 'qq_reaction_menu_selections',
    'qq_reaction_menu_send', 'qq_reaction_menu_status',
  ]);
  h.dispose();
  assert.equal(h.registered.size, 0);
  h.cleanup();
});

test('send 默认 dryRun：不发任何请求，只回预览文本', async () => {
  const h = harness();
  const result = await h.run('qq_reaction_menu_send', { groupId: '866863654', title: '要不要继续', options: OPTIONS });
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(h.calls.length, 0);
  assert.match(result.text, /1\. 👍 确认/);
  assert.match(result.text, /2\. 👏 稍后/);
  h.cleanup();
});

test('send dryRun=false：先发消息再逐个预设表情，落盘可恢复', async () => {
  const h = harness();
  const result = await h.run('qq_reaction_menu_send', { groupId: '866863654', title: '要不要继续', options: OPTIONS, dryRun: false });
  assert.equal(result.ok, true);
  assert.equal(result.messageId, '4242');
  assert.deepEqual(h.calls.map((c) => c.action), ['send_group_msg', 'set_msg_emoji_like', 'set_msg_emoji_like']);
  assert.equal(h.calls[1].body.set, true);
  assert.equal(h.calls[1].body.message_id, 4242);
  const saved = JSON.parse(fs.readFileSync(path.join(h.dir, 'menus.json'), 'utf8'));
  assert.equal(saved.groups['866863654'].reactionMenus.length, 1);
  const mode = fs.statSync(path.join(h.dir, 'menus.json')).mode & 0o777;
  assert.equal(mode, 0o600);
  h.cleanup();
});

test('白名单外的群在发请求前就被拒绝', async () => {
  const h = harness();
  const result = await h.run('qq_reaction_menu_send', { groupId: '123456', title: 't', options: OPTIONS, dryRun: false });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'ALLOWLIST');
  assert.equal(h.calls.length, 0);
  h.cleanup();
});

test('私聊/非法群号被拒绝', async () => {
  const h = harness();
  const result = await h.run('qq_reaction_menu_send', { groupId: '0', title: 't', options: OPTIONS, dryRun: false });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'CONFIG');
  assert.equal(h.calls.length, 0);
  h.cleanup();
});

test('表情预设中途失败：补偿已点表情且不激活菜单', async () => {
  let count = 0;
  const h = harness({}, { fetchImpl: async (url, init) => {
    const action = String(url).split('/').pop();
    if (action === 'send_group_msg') return { json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 777 } }) };
    count += 1;
    if (count === 1) return { json: async () => ({ status: 'ok', retcode: 0, data: {} }) };
    return { json: async () => ({ status: 'failed', retcode: 100, message: 'boom' }) };
  } });
  const result = await h.run('qq_reaction_menu_send', { groupId: '866863654', title: 't', options: OPTIONS, dryRun: false });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'GATEWAY');
  const listed = await h.run('qq_reaction_menu_list', {});
  assert.equal(listed.count, 0);
  h.cleanup();
});

test('list 与 selections 只读，不发请求', async () => {
  const h = harness();
  await h.run('qq_reaction_menu_send', { groupId: '866863654', title: 't', options: OPTIONS, dryRun: false });
  const before = h.calls.length;
  const listed = await h.run('qq_reaction_menu_list', {});
  assert.equal(listed.count, 1);
  assert.equal(listed.menus[0].groupId, '866863654');
  const selections = await h.run('qq_reaction_menu_selections', {});
  assert.equal(selections.ok, true);
  assert.equal(selections.count, 0);
  assert.equal(h.calls.length, before);
  h.cleanup();
});

test('selections limit 越界被拒', async () => {
  const h = harness();
  const bad = await h.run('qq_reaction_menu_selections', { limit: 999 });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'CONFIG');
  h.cleanup();
});

test('status 默认不探活，probe=true 才调用 get_login_info', async () => {
  const h = harness();
  const plain = await h.run('qq_reaction_menu_status', {});
  assert.equal(plain.gateway, 'not-probed');
  assert.equal(h.calls.length, 0);
  const probed = await h.run('qq_reaction_menu_status', { probe: true });
  assert.equal(probed.gateway, 'ok');
  assert.equal(probed.selfId, '999');
  assert.deepEqual(h.calls.map((c) => c.action), ['get_login_info']);
  h.cleanup();
});

test('cancel 必须 confirm=true；确认后撤回表情并解绑', async () => {
  const h = harness();
  const sent = await h.run('qq_reaction_menu_send', { groupId: '866863654', title: 't', options: OPTIONS, dryRun: false });
  const refused = await h.run('qq_reaction_menu_cancel', { groupId: '866863654', menuId: sent.menuId });
  assert.equal(refused.ok, false);
  const done = await h.run('qq_reaction_menu_cancel', { groupId: '866863654', menuId: sent.menuId, confirm: true });
  assert.equal(done.ok, true);
  assert.equal(done.cleaned.length, 2);
  const listed = await h.run('qq_reaction_menu_list', {});
  assert.equal(listed.count, 0);
  const unsetCalls = h.calls.filter((c) => c.action === 'set_msg_emoji_like' && c.body.set === false);
  assert.equal(unsetCalls.length, 2);
  h.cleanup();
});

test('cancel 未知菜单 id 报错且不发请求', async () => {
  const h = harness();
  const before = h.calls.length;
  const result = await h.run('qq_reaction_menu_cancel', { groupId: '866863654', menuId: 'nope', confirm: true });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MENU');
  assert.equal(h.calls.length, before);
  h.cleanup();
});

test('工具输出不含 token', async () => {
  const h = harness({ onebot: { baseUrl: 'http://127.0.0.1:3000', token: 'super-secret-token' } });
  const probed = await h.run('qq_reaction_menu_status', { probe: true });
  assert.equal(JSON.stringify(probed).includes('super-secret-token'), false);
  assert.equal(h.calls[0].headers.authorization, 'Bearer super-secret-token');
  h.cleanup();
});

test('ws.enabled=true 时启动监听，dispose 时停止', () => {
  const h = harness({ ws: { enabled: true } });
  assert.equal(h.stubListener.started, 1);
  h.dispose();
  assert.equal(h.stubListener.stopped, 1);
  h.cleanup();
});
