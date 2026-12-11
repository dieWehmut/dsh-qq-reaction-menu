# Provenance（来源与校验）

## Vendored 上游

- 来源仓库：<https://github.com/dieWehmut/qq-reaction-menu>
- 固定 commit：`a859d881d8304afa07d0d336aa90d5636a40d92f`（短写 `a859d88`，2026-12-08，"Extract standalone QQ reaction menu with a OneBot example"）
- 许可：MIT，零运行时依赖。上游核心本身抽取自 SurfCore 的 reaction-menu 开发版（见上游 README「来源与许可」）。
- 本地只读参考副本：`/root/dsh工作区/qq-reaction-menu`（`git log -1` 实测即上述 commit，工作区干净）。

## 逐字节副本与实测哈希

`lib/reaction-menu.js` 是上游 `src/reaction-menu.js` 的**逐字节副本**，未做任何修改，也不允许修改。2026-12-10 本机实测（`sha256sum` / `cmp` / `wc -c`）：

| 文件 | sha256 | 字节数 |
| --- | --- | --- |
| `dsh-qq-reaction-menu/lib/reaction-menu.js` | `d1984ca43f1293ad2625b9e3974edf43ad202a56e39adae0aeca3eff23993192` | 18199 |
| `qq-reaction-menu/src/reaction-menu.js`（上游） | `d1984ca43f1293ad2625b9e3974edf43ad202a56e39adae0aeca3eff23993192` | 18199 |

`cmp lib/reaction-menu.js ../qq-reaction-menu/src/reaction-menu.js` 无差异（IDENTICAL）。

`LICENSE` 为上游 MIT 原文，逐字节一致：

| 文件 | sha256 |
| --- | --- |
| `dsh-qq-reaction-menu/LICENSE` | `f1d37b662ad12bc08123bf1c06a60e5b3777efa699920cff741f2d591ad5f30b` |
| `qq-reaction-menu/LICENSE`（上游） | `f1d37b662ad12bc08123bf1c06a60e5b3777efa699920cff741f2d591ad5f30b` |

版权行：`Copyright (c) 2026 Derpyu520 and qq-bridge / QSH contributors`。

`test/upstream-menu.test.mjs` 来自上游 `test/menu.test.mjs`，**唯一改动是 import 路径**（`diff -u` 实测仅第 3 行一处）：

```diff
-import { canonicalEmojiId, prepareReactionMenu, createReactionMenu, registerReactionMenu, consumeReactionMenuEvent, restoreReactionMenus } from 'qq-reaction-menu';
+import { canonicalEmojiId, prepareReactionMenu, createReactionMenu, registerReactionMenu, consumeReactionMenuEvent, restoreReactionMenus } from '../lib/reaction-menu.js';
```

| 文件 | sha256 |
| --- | --- |
| `dsh-qq-reaction-menu/test/upstream-menu.test.mjs` | `59f90b471a5ccc573ecf8ce6d6441ffd66744b535a4eda725d312e41f392509d` |
| `qq-reaction-menu/test/menu.test.mjs`（上游） | `19f3e28d0855b8e637c87e7e28b2485b09defd8a35db382cc33dcd27c075c0cf` |

实测运行：`node --test --test-timeout=20000 test/upstream-menu.test.mjs` → tests 5 / pass 5 / fail 0。

## 新增文件清单与职责

以下文件为升级 DSH 插件时新增（非上游内容）：

| 文件 | 职责 |
| --- | --- |
| `package.json` | 插件包清单：name `dsh-qq-reaction-menu`、version 0.1.0、ESM、`dsh.bundle.patch` 指向 `cordis.patch.yml`、`files` 白名单、test/check/upstream:test 脚本；cordis 为可选 peer 依赖 |
| `index.js` | DSH Host 入口：re-export `Config`（standard-schema）与 `apply` / `inject` / `name`；导入不发消息、不开 socket |
| `cordis.patch.yml` | bundle 入口模板：insert 一行 `id: dsh-qq-reaction-menu`、`config: {}`（默认全关） |
| `icon.svg` | 插件图标 |
| `lib/config.mjs` | 配置层：`normalizeConfig` / `defaultConfig` / `normalizeEndpoint` / `resolveToken` / `Config`；默认 deny、loopback 端点策略、群白名单、TTL/重连参数校验 |
| `lib/errors.mjs` | 错误边界：`ErrorCodes`（CONFIG/GATEWAY/ALLOWLIST/MENU/STATE/PROCESS）、`ReactionMenuError`、`failure` / `toFailure`；不泄露令牌/堆栈/原始回执 |
| `lib/onebot.mjs` | OneBot HTTP 客户端 `createOneBotClient(config,{fetch,env})`：`ALLOWED_ACTIONS` 四动作白名单、Bearer 鉴权、超时、错误转 `GATEWAY` |
| `lib/store.mjs` | 持久化 `createStore(statePath,{logger,now})`：load/save/prune/groupState/recordSelection/state/replace；`MAX_SELECTIONS=200`；0700/0600 权限、temp+fsync+rename 原子写 |
| `lib/host.mjs` | Cordis 挂载与五个模型工具（send/list/selections/status/cancel）：白名单闸门、dryRun 默认、发送失败回滚、事件→选择记录→可选预设回复、统一失败包装 |
| `lib/listener.mjs` | 正向 WebSocket 只读监听 `createReactionListener(config,{onEvent,...})`：指数退避+抖动重连、令牌脱敏、全依赖可注入；从不发送写动作 |
| `test/config.test.mjs` | 配置层单测（默认值、端点策略、白名单、令牌解析、standard-schema） |
| `test/onebot.test.mjs` | OneBot 客户端单测：注入假 fetch 并以 throwing guard 替换 `globalThis.fetch`，确保不触真实网关 |
| `test/store.test.mjs` | 存储单测：临时目录、原子写、权限、损坏恢复、选择记录上限 |
| `test/listener.test.mjs` | 监听单测：假 WebSocket + 假定时器，验证只读、重连序列、脱敏 |
| `test/host.test.mjs` | 宿主集成单测：假 ctx/tools + 注入 fetch/listener，覆盖五工具与事件链路 |
| `README.md` | 使用文档：安装（加性复制）、配置全表、五工具契约、安全默认、启用示例、已知限制 |
| `CHANGELOG.md` | 版本记录：0.1.0 首版新增 Host 能力 |
| `PROVENANCE.md` | 本文件：来源、实测哈希、新增文件清单 |

上游 `examples/`（demo.mjs / onebot.mjs）与 `test/onebot-example.test.mjs` **未** vendored：其发送/回滚职责由 `lib/host.mjs` + `lib/onebot.mjs` 按 DSH 工具边界重新实现。

## 修改纪律

- `lib/reaction-menu.js` 必须与上游逐字节一致，任何升级须重新 vendored 并更新本文件的哈希与 commit。
- 上游仓库在本工作区为只读参考，不在其中写入。
