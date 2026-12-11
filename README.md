# dsh-qq-reaction-menu

QQ 群「表情回应菜单」的 DeepSeek Harness（DSH）插件：机器人向群里发一条带 2–5 个选项的菜单消息，并预先替每个选项点上对应的表情回应；群友直接点这条消息下的表情即完成选择，插件通过 OneBot 网关的 `group_msg_emoji_like` 通知收到选择结果。

- **不是投票统计**：不做票数汇总、不设截止时间计票，只是把「点表情」变成一次结构化的选择事件。
- **不限制一人一项**：同一个人可以点多个选项；同一选项重复点按去重处理（返回 `duplicate`），取消表情后可以重新选择。
- **只支持群聊**：私聊一律不支持，菜单必须绑定 `group:<群号>` 与具体消息 id。
- **默认全关（default-deny）**：不开放模型工具、不连 WebSocket、不发消息、不点表情，全部需要显式配置开启。

核心逻辑 vendored 自上游独立库 [qq-reaction-menu](https://github.com/dieWehmut/qq-reaction-menu)（commit `a859d88`，MIT，零运行时依赖），逐字节保留于 `lib/reaction-menu.js`。来源、校验哈希与新增文件清单见 [PROVENANCE.md](PROVENANCE.md)，版本记录见 [CHANGELOG.md](CHANGELOG.md)。

## 安装

运行要求：Node.js ≥ 22（`package.json` 的 `engines`），对 `cordis ^3.0.0` 为可选 peer 依赖，无其它运行时依赖。

本插件以本地目录 bundle 的形式进入 profile。profile 由 pnpm 管理，`dependencies` 里存在 `link:` 规格（如 `link:/root/.dsh/plugins/...`）：

> **禁止在 profile 目录里运行 `npm install` / `pnpm add` / `pnpm install`。** 这些命令会重写依赖解析，破坏既有 `link:` 规格，可能连带损坏其它插件。

正确做法是**加性复制**（只新增，不改动既有内容）：

1. 把插件目录复制到 profile 的 `node_modules` 下（目录名与包名一致）：

   ```bash
   cp -a /root/dsh工作区/dsh-qq-reaction-menu "$DSH_PROFILE_DIR/node_modules/dsh-qq-reaction-menu"
   ```

   ``$DSH_PROFILE_DIR`` 是 profile 启动的 Harness 注入的环境变量；本机 web profile 对应 `/root/.dsh/profiles/web`。
2. 在 profile 的 `package.json` 里**只新增**两处（其余内容原样保留）：
   - `dependencies` 增加 `"dsh-qq-reaction-menu": "link:<插件目录绝对路径>"`（或指向上一步复制出的目录）；
   - `dsh.profile.bundles` 数组追加 `"dsh-qq-reaction-menu"`。
3. 重启 Harness / 重新加载 profile 使 bundle 生效。也可在 Web GUI 的 **Plugins → Add plugin** 里选择本地目录安装。

包自带的 `cordis.patch.yml` 是 bundle 入口模板（`dsh.bundle.patch` 指向它），插入一行 `id: dsh-qq-reaction-menu`、`config: {}` 的空配置——装上即生效，但保持默认全关。不要把包内路径粘进 profile 的全局 patch 文件。

## 配置项全表

配置经 `lib/config.mjs` 的 `normalizeConfig(input)` 校验（`Config` 为 standard-schema 封装），非法值在插件挂载时报 `CONFIG` 错误。全部键与默认值如下（与 `defaultConfig` 逐一核对）：

| 配置键 | 类型 / 约束 | 默认值 | 含义 |
| --- | --- | --- | --- |
| `expose` | boolean | `false` | 是否向模型注册 5 个 `qq_reaction_menu_*` 工具。false 时工具完全不可见 |
| `allowGroups` | 字符串群号数组，≤64 项，每项正整数，自动去重 | `[]` | 群白名单。发送/取消/按群查询与事件处理都要求群号在内；空数组等于全部拒绝 |
| `onebot.baseUrl` | URL，仅 `http:`/`https:`；禁止内嵌凭证、query、fragment；默认仅 loopback（`127.0.0.1`、`::1`、`localhost`、`[::1]`） | `http://127.0.0.1:3000` | OneBot HTTP API 地址，写动作（发消息、贴表情）与探活走这里 |
| `onebot.token` | 字符串 ≤512 字符 | `''` | HTTP `Authorization: Bearer` 令牌明文；优先于 `tokenEnv`。建议改用 `tokenEnv` 避免明文入配置 |
| `onebot.tokenEnv` | 合法环境变量名，≤128 字符 | `''` | 从该环境变量读取 HTTP 令牌；令牌值不进入工具输出与日志 |
| `onebot.allowRemote` | boolean | `false` | 显式允许 `onebot.baseUrl` 指向非 loopback 地址 |
| `onebot.timeoutMs` | 整数 1000–300000 | `15000` | 单次 HTTP 调用超时（毫秒），经 `AbortSignal.timeout` 生效 |
| `ws.enabled` | boolean | `false` | 是否连接 OneBot 正向 WebSocket 接收事件。不开则收不到任何选择 |
| `ws.url` | URL，仅 `ws:`/`wss:`；其余约束同 `onebot.baseUrl` | `ws://127.0.0.1:3001` | 正向 WebSocket 地址 |
| `ws.token` | 字符串 ≤512 字符 | `''` | WS 鉴权令牌明文；连接时以 `access_token` 查询参数附加，日志与状态里一律脱敏 |
| `ws.tokenEnv` | 合法环境变量名，≤128 字符 | `''` | 从该环境变量读取 WS 令牌 |
| `ws.allowRemote` | boolean | `false` | 显式允许 `ws.url` 指向非 loopback 地址 |
| `ws.selfId` | 正整数字符串，≤32 字符 | `''` | 机器人自己的 QQ 号。用于把机器人自身的表情操作判为 `self` 忽略；留空时退回事件里的 `self_id` |
| `ws.reconnectMs` | 整数 500–60000 | `5000` | 断线重连基准间隔（毫秒），指数退避 + 等量抖动 |
| `ws.maxReconnectMs` | 整数 1000–600000，且 ≥ `ws.reconnectMs` | `60000` | 重连间隔上限（毫秒） |
| `menu.ttlMs` | 整数 60000–604800000 | `86400000`（24 小时） | 菜单默认有效期；`qq_reaction_menu_send` 可用 `ttlMs` 参数按菜单覆盖 |
| `reply.enabled` | boolean | `false` | 是否在选择命中带 `action:{type:"reply"}` 的选项时自动发送预设回复文本。默认永不自动回复 |
| `statePath` | 绝对路径字符串，≤4096 字符 | `~/.local/share/dsh-qq-reaction-menu/menus.json`（运行时展开为绝对路径） | 菜单与选择记录的持久化文件。目录 0700、文件 0600，temp+fsync+rename 原子写 |

令牌解析顺序（`resolveToken`）：`token` 明文优先，其次 `tokenEnv` 指向的环境变量，都没有则不带鉴权。

## 模型工具

`expose=true` 时注册以下 5 个工具。所有工具返回 JSON；失败统一为 `{ok:false, code, message}`，`code` 取值 `CONFIG` / `GATEWAY` / `ALLOWLIST` / `MENU` / `STATE` / `PROCESS`（见 `lib/errors.mjs`），不泄露令牌、原始网关回执或堆栈。

### 1. `qq_reaction_menu_send` — 发送菜单

| 参数 | 必填 | 说明 |
| --- | --- | --- |
| `groupId` | 是 | 字符串群号（正整数），必须在 `allowGroups` 内 |
| `title` | 是 | 菜单标题，单行 1–100 字 |
| `options` | 是 | 2–5 项，每项 `{emoji, label, action?}`：`emoji` 为 QQ 数字表情 id 或单个 Unicode emoji（可带 VS16）；`label` 单行 ≤80 字；`emojiId` 按协议 id 去重（76 与 128077 都显示 👍 但属不同 id，不算重复）；`action` 仅支持 `{type:"reply", text}`，`text` 为非空纯文本、不含控制字符（上游库上限 500 字符；本插件契约建议 ≤200 字单行） |
| `ttlMs` | 否 | 整数 60000–604800000；缺省用 `menu.ttlMs` |
| `dryRun` | 否 | **默认 `true`** |

副作用与行为：
- `dryRun=true`（默认）：只做校验并返回将要发送的菜单文本与选项，**不发消息、不点表情、不登记菜单**。返回 `{ok, dryRun:true, groupId, title, text, options}`。
- `dryRun=false`：真发。先 `send_group_msg` 发菜单文本，再对每个选项 `set_msg_emoji_like(set:true)` 预贴表情，全部成功后登记菜单并落盘。任一贴表情失败会逆序撤销已贴上的表情并抛 `GATEWAY` 错误——**已发出的文本消息可能仍留在群里**（不猜消息 id、不删消息、不自动重试）。返回 `{ok, dryRun:false, groupId, menuId, messageId, text, expiresAt, options}`；`messageId` 为网关返回值（允许负数）。

### 2. `qq_reaction_menu_list` — 列出有效菜单（只读）

参数：`groupId`（可选，字符串群号；传入时必须在白名单内）。不传时列出白名单内所有群。

返回 `{ok, count, menus:[{menuId, groupId, messageId, title, expiresAt, optionCount, selectionCount}]}`。列表前先清理过期菜单；摘要不含群成员 id 与预设回复文本。

### 3. `qq_reaction_menu_selections` — 读取选择记录（只读）

参数：`groupId`（可选，白名单校验同上）、`menuId`（可选）、`limit`（可选，整数 1–200，默认 20）。

返回 `{ok, count, selections:[{at, groupId, menuId, messageId, userId, emojiId, emoji, label, status, revision}]}`，最新在前。`status` 为 `selected` 或 `cancelled`；`revision` 是选择版本号（取消后再选会得到新版本）。不传 `groupId` 时只返回白名单内群的记录；全局最多保留最近 200 条（`MAX_SELECTIONS`）。

### 4. `qq_reaction_menu_status` — 插件状态（只读）

参数：`probe`（可选，boolean，默认 `false`）。**只有 `probe=true` 才调用 `get_login_info` 向网关探活**，否则不产生任何网络请求。

返回 `{ok, expose, allowGroups, replyEnabled, ws:{enabled, connected, attempts}, menus, selections, gateway}`：
- `gateway`：未探活为 `"not-probed"`；探活成功为 `"ok"` 并附 `selfId`、`nickname`；失败为 `"unreachable"` 并附 `message`。
- `menus` / `selections`：当前登记的菜单总数与选择记录条数。

### 5. `qq_reaction_menu_cancel` — 取消菜单

参数：`groupId`（必填，白名单内）、`menuId`（必填）、`confirm`（必填，**必须为 `true`**，schema 为 `const: true`）。

副作用：解绑菜单（从状态中移除并落盘），并对每个选项 `set_msg_emoji_like(set:false)` 撤掉机器人自己预贴的表情；**不删除群里那条消息**。返回 `{ok, groupId, menuId, removed:true, cleaned, cleanupFailed}`：`cleaned` 为成功撤销的 `emojiId` 列表，`cleanupFailed` 为撤销失败的列表（失败不阻断解绑）。找不到菜单时报 `MENU` 错误。

## 安全默认（default-deny）

| 防线 | 默认行为 |
| --- | --- |
| `expose=false` | 模型工具不注册，模型完全看不到本插件 |
| `allowGroups=[]` | 没有任何群被授权；发送、取消、按群查询、事件处理全部拒绝 |
| `ws.enabled=false` | 不建立 WebSocket 连接，不接收任何事件 |
| `reply.enabled=false` | 即使命中带 `action` 的选项也不自动发回复 |
| `send` 的 `dryRun=true` | 默认只预览文本，不发消息、不点表情 |
| 仅 loopback | `onebot.baseUrl` / `ws.url` 默认只允许本机地址，远程需显式 `allowRemote=true`；URL 禁止内嵌凭证与 query/fragment |
| 动作白名单 | OneBot 客户端只允许 `send_group_msg`、`set_msg_emoji_like`、`get_login_info`、`get_group_list` 四个动作（`ALLOWED_ACTIONS`），其余在出网前拒绝 |
| 仅群聊 | `key` 必须形如 `group:123`；私聊、频道等一律不支持 |
| 令牌 hygiene | 令牌调用时解析，不进入工具输出；WS 日志与状态里的 `access_token` 一律脱敏 |
| 状态文件权限 | 目录 0700、文件 0600，原子写（temp+fsync+rename） |

导入 bundle（`index.js`）本身不发消息、不开 socket；只有 `ws.enabled=true` 才启动监听，且监听器只收事件、从不主动调用写动作。

## 启用步骤示例

1. 按上文「安装」把 bundle 加性复制进 profile 并加入 `bundles`。
2. 在 profile 的 `cordis.patch.yml` 里用**同 id 覆盖行**给出配置（保留文件里其它插件的行，不要整文件重写）：

   ```yaml
   - id: dsh-qq-reaction-menu
     config:
       expose: true
       allowGroups:
         - "123456789"          # 换成实际授权的群号
       onebot:
         baseUrl: http://127.0.0.1:3000
         tokenEnv: ONEBOT_HTTP_TOKEN   # 令牌放环境变量，不写明文
       ws:
         enabled: true
         url: ws://127.0.0.1:3001
         tokenEnv: ONEBOT_WS_TOKEN
         selfId: "10001"        # 机器人自己的 QQ 号
       menu:
         ttlMs: 86400000
       reply:
         enabled: false         # 需要预设回复时才显式打开
   ```

3. 重启 / 重载 profile。先用 `qq_reaction_menu_status`（`probe=true`）确认网关可达、`ws.connected=true`。
4. 先 `qq_reaction_menu_send` 默认 `dryRun` 预览文本；确认无误且用户明确要求真发时才 `dryRun=false`。
5. 用 `qq_reaction_menu_list` / `qq_reaction_menu_selections` 查看菜单与选择；不再需要时 `qq_reaction_menu_cancel`（`confirm=true`）。

## 已知限制

- **仅群聊**：菜单 key 只接受 `group:<正整数群号>`；私聊一律不支持。
- **选项 2–5 个**：`label` 单行 ≤80 字，标题单行 ≤100 字；`emojiId` 去重；不支持 ZWJ/多码点组合 emoji（单码点 + 可选 VS16 除外）。
- **每群最多 30 个菜单**：超出时最旧的被挤出（`MAX_REACTION_MENUS_PER_CONVERSATION`）；同一消息不能重复登记菜单。
- **TTL 1 分钟–7 天**（60000–604800000ms），默认 24 小时；过期菜单在事件匹配与列表前被清理，过期后点表情不再产生选择。
- **依赖网关扩展**：OneBot 实现必须支持 `set_msg_emoji_like` 动作与 `group_msg_emoji_like` 通知（如 LLOneBot/LLBot 一类），这不是所有 OneBot v11 实现的标准功能；通知须携带布尔 `is_add`。
- **选择记录有界**：全局最近 200 条；每菜单最近 200 个 `用户:表情` 去重标记。
- **预设回复**：`action` 只支持 `{type:"reply", text}` 且需 `reply.enabled=true` 才发送；上游库的 `poke` 动作描述虽可解析，但本插件宿主不执行。
- **失败语义**：发送中途失败会尽力回滚已贴表情，但已发出的文本消息可能仍在群里；超时场景下网关是否已执行不可知，插件不猜消息 id、不删消息、不自动重试。
- **状态文件损坏**：JSON 解析失败时按空状态启动并告警；损坏的单个菜单在恢复时安全丢弃。

## 测试

```bash
node --test --test-timeout=20000 test/*.test.mjs   # 全部测试
node --test --test-timeout=20000 test/upstream-menu.test.mjs   # 仅上游核心测试
```

所有测试使用注入的假 fetch / 假 WebSocket / 假时钟，不访问真实 QQ 网关，不发送真实消息。上游核心测试 `test/upstream-menu.test.mjs` 与上游 `test/menu.test.mjs` 仅差 import 路径（见 PROVENANCE.md）。

## 许可

MIT，与上游一致，见 [LICENSE](LICENSE)。
