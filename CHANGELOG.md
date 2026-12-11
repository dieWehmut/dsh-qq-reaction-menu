# Changelog

本文件记录 dsh-qq-reaction-menu 的版本变更。格式参考 Keep a Changelog，版本遵循语义化版本。

## 0.1.0 — 2026-12-10

首版：把上游独立库 [qq-reaction-menu](https://github.com/dieWehmut/qq-reaction-menu)（commit `a859d88`，MIT，零运行时依赖）升级为 DeepSeek Harness（DSH）插件。上游核心 `src/reaction-menu.js` 逐字节 vendored 为 `lib/reaction-menu.js`（sha256 校验见 PROVENANCE.md），未做任何修改。

### 新增的 Host 能力（上游库没有的部分）

- **Cordis 插件入口**（`index.js` + `lib/host.mjs`）：导出 `apply` / `inject`（依赖 `tools` 服务）/ `name` 与 standard-schema `Config`；经 `cordis.patch.yml` bundle 模板进入 profile，导入即安全（不发消息、不开 socket），卸载时注销工具、停监听、落盘状态。
- **五个模型工具**（仅 `expose=true` 时注册）：
  - `qq_reaction_menu_send`：发菜单 + 预贴表情，默认 `dryRun=true` 只预览；真发失败时逆序回滚已贴表情；
  - `qq_reaction_menu_list`：列有效菜单摘要（不含成员 id 与预设回复文本）；
  - `qq_reaction_menu_selections`：读选择记录（最新在前，limit 1–200 默认 20）；
  - `qq_reaction_menu_status`：插件状态，`probe=true` 才调 `get_login_info` 探活；
  - `qq_reaction_menu_cancel`：`confirm=true` 才执行，解绑菜单并撤掉机器人自己贴的表情，不删群消息。
- **配置层**（`lib/config.mjs`）：`normalizeConfig` / `defaultConfig` / `resolveToken` / `Config`。默认全关（`expose=false`、`allowGroups=[]`、`ws.enabled=false`、`reply.enabled=false`）；端点默认仅 loopback、禁内嵌凭证/query/fragment，远程需显式 `allowRemote=true`；令牌支持 `tokenEnv` 环境变量注入。
- **OneBot HTTP 客户端**（`lib/onebot.mjs`）：动作白名单只含 `send_group_msg` / `set_msg_emoji_like` / `get_login_info` / `get_group_list`；Bearer 鉴权、`AbortSignal.timeout` 超时、`redirect:'error'`；网关错误统一转 `GATEWAY` 失败，不泄露令牌与原始回执。
- **正向 WebSocket 监听**（`lib/listener.mjs`）：只收 `notice` 事件帧并交给注入的 `onEvent`，从不发送任何写动作；指数退避 + 等量抖动重连（`reconnectMs` / `maxReconnectMs`）；`access_token` 仅在连接时附加到 URL，日志与状态一律脱敏；全部依赖（WebSocket 实现、时钟、定时器、随机数）可注入。
- **持久化状态**（`lib/store.mjs`）：`statePath` 默认 `~/.local/share/dsh-qq-reaction-menu/menus.json`；按群保存菜单（恢复时经上游 `restoreReactionMenus` 校验，损坏菜单安全丢弃）、全局最近 200 条选择记录（`MAX_SELECTIONS=200`）；目录 0700、文件 0600，temp+fsync+rename 原子写；JSON 损坏按空状态启动并告警。
- **统一错误边界**（`lib/errors.mjs`）：`ErrorCodes`（CONFIG/GATEWAY/ALLOWLIST/MENU/STATE/PROCESS）、`ReactionMenuError`、`failure` / `toFailure`；工具失败统一 `{ok:false, code, message}`，不泄露令牌、堆栈或原始网关负载。
- **白名单与群聊闸门**：发送/取消/按群查询要求群号在 `allowGroups` 内；事件处理同样先过白名单；`ws.selfId`（或事件 `self_id`）用于忽略机器人自身的表情操作。
- **可选预设回复**：选项 `action:{type:"reply",text}` 命中且 `reply.enabled=true` 时才经 `send_group_msg` 发送固定文本；默认关闭。上游的 `poke` 动作描述可解析但宿主不执行。
- **测试**：vendored 上游核心测试 `test/upstream-menu.test.mjs`（仅改 import 路径）；新增 config / onebot / store / listener / host 单测，全部注入假 fetch / 假 WebSocket / 假时钟，不触真实网关。

### 与上游的行为差异

- 上游库是纯数据/事件匹配 + 内存示例；本插件补上了持久化、网关客户端、事件监听与模型工具面。
- 上游 `action.text` 校验上限为 500 字符（逐字节保留）；插件工具契约建议 ≤200 字单行，文档按契约口径书写并标注库上限。
- 上游示例的发送/回滚逻辑在 `lib/host.mjs` 中按 DSH 工具边界重新实现（失败返回结构化错误而非抛给模型）。
