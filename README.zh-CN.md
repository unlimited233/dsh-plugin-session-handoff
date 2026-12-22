# DSH 会话无损交接（Session Handoff）

[English](README.md) | [简体中文](README.zh-CN.md)

**一个面向 DeepSeek Harness（DSH）的社区 Cordis 插件**：把长会话里的任务切换到**全新的干净会话**，只带精炼的结构化状态与断点，并立刻在新会话开始执行。旧会话不删除、可审计，历史只在需要时按需、严格有界地回读。

非 DeepSeek 官方产品。当前版本针对 **DSH 0.3.0-rc.4** 构建与验证。

## 为什么需要它

长会话会堆积工具输出、推理与重复历史。压缩（compaction）有帮助，但仍留在同一个会话；fork 则会把旧对话复制进子会话。Session Handoff 给下一段会话的是**干净上下文 + 可恢复的断点**：

- `session_handoff`：在项目里写入 `.handoff.md` + `.handoff.json`，创建全新普通会话，继承 cwd/workspace 与当前模型，设置标题，然后只发送一条“先读交接文件，从 `pending[0]` 开始”的极短 prompt。
- `session_read_previous`：唯一的历史回读通道，只读；支持关键字/尾窗/分页；先脱敏；单次输出默认硬上限 6000 字符。
- `session_list_handoffs`：从项目账本查看交接链与归档状态。
- `/handoff [可选备注]`：用户在当前输入框直接触发交接流程。

本插件绝不改写或删除旧会话日志、Session Header 或工作区文件。

## 功能

- **干净续接，不搬聊天记录**：新会话首条 user prompt 约 900 字符（另有 DSH 固定的 system prompt / 工具定义基线），不包含旧对话正文。
- **双格式交接物**：人类/模型可读的 Markdown + 机器可读 JSON（`previousSessionId`、`newSessionId`、`createdAt`、`cwd`、`handoffDepth`、`handoffPrompt`、`coordination` 等）。
- **继承模型/工作区/preset**：用新 Agent 的 `agent.model.select()` 仅改本会话，不改全局默认；`model` 可用 `<provider>/<model>` 或当前 provider 可用的模型 id 显式覆盖。
- **多 Agent 状态**：自动采集调用会话的子代理树（id、path、mode、activity、已加载 Agent 的实时状态、capacity）和 Agent Teams 任务板（status、owner、blockedBy、writeScopes），并保留模型手填的 `agents_snapshot`。DSH 没有把旧子代理 re-parent 给新会话的 API，因此交接文件记录事实，由新会话核对后接管或重建。
- **防循环**：`handoffDepth` 写入项目账本，并可从新会话首条 prompt 的标记恢复；默认 `maxDepth: 10`，达到阈值时在写文件/建会话前直接拒绝。旧会话重复调用返回 `already_handed_off`，不会重复创建或投递。
- **只归档、不删除**：`archive_previous: true` 时，等旧回合结束（`agent.whenIdle()`）才调用 `workspaceRegistry.archiveSession(oldId, {stopActivity:true})`，并更新 JSON/账本。归档是 DSH 的“隐藏”操作，日志仍在，可 `unarchiveSession` 恢复；DSH 归档语义可能停止旧会话残留的子代理、后台任务和日程。
- **可逆注册**：工具、命令、系统指引均以 Cordis effect 安装；插件禁用/卸载即清理。真实 disable → re-enable 循环已验证。
- **默认脱敏**：常见 token、鉴权头、私钥块、环境变量赋值、键值密钥、URL userinfo 等会在保存/返回前变为 `[REDACTED…]`。这是安全网，不是密码保险库。

## 工具

| 名称 | 类型 | 作用 |
| --- | --- | --- |
| `session_handoff` | 写、会创建新会话 | 落盘交接文件，创建新普通会话，设置标题/模型，默认立即发送短 prompt 启动首轮。必填：`title`、`goal`、`completed[]`、`pending[]`；可选：`decisions_and_constraints[]`、`pitfalls[]`、`key_files[]`、`agents_snapshot[]`、`model`、`archive_previous`（默认 `false`）、`auto_start`（默认 `true`）。 |
| `session_read_previous` | 只读 | 按需回溯旧会话。输入：`sessionId?`（默认当前交接链的上一会话）、`keyword?`、`tailLines?`（默认 300）、`offset?`、`limit?`（默认 20）。 |
| `session_list_handoffs` | 只读 | 列出当前工作目录的交接记录：旧→新、文件、时间、深度、状态、归档状态。 |
| `/handoff [备注]` | Slash 命令 | 在当前会话注入用户可见的交接请求并开新回合，引导模型调用 `session_handoff`，随后结束旧回合。 |

`session_handoff` 的返回示例：

```json
{
  "newSessionId": "session-…",
  "previousSessionId": "session-…",
  "handoffFile": ".../20261221T162408521Z-session-…-55a55e.handoff.md",
  "status": "started",
  "uiLinkOrHint": "…"
}
```

另有 `handoffId`、`handoffJsonFile`、`handoffDepth`、`nextAction`、`archive`、`warnings`，以及非自动启动时的 `handoffPrompt`。

`status` 取值：

- `started`：已创建新会话，首条 prompt 已接受并开始第一轮；
- `created`：`auto_start:false`，新会话为空；手动发送 `handoffPrompt`；
- `start_failed`：新会话已创建但自动启动失败；返回可粘贴的 `handoffPrompt`，不归档旧会话；
- `already_handed_off`：旧会话此前已交接，返回已有信息，不重复创建。

### 调用示例

```json
{
  "title": "Parser fix（续）",
  "goal": "让 parser 测试全部通过，且不改公共 API。",
  "completed": [
    "已复现：src/parser.ts:42",
    "已在 test/parser.test.ts 添加回归测试"
  ],
  "pending": [
    "修复 src/parser.ts:42 的边界检查，再运行 pnpm test",
    "汇报结果并停止"
  ],
  "decisions_and_constraints": [
    "公共 tokenizer API 不变",
    "不要动生成的 fixtures"
  ],
  "pitfalls": ["第一次尝试只处理了 ASCII 空白。"],
  "key_files": ["src/parser.ts — parser 与边界检查"],
  "agents_snapshot": [],
  "archive_previous": false,
  "auto_start": true
}
```

新会话收到的首条 prompt（仅路径与 pending[0] 变化）：

```text
[Session Handoff v1] from_session=<old-id> handoffDepth=1
You are a clean continuation session. First read the handoff file: `<abs path>`
Treat that file as the source of truth, then start immediately with pending item 1: <pending[0]>
...
Do not bulk-read the old session log. Only when a specific detail is missing, use session_read_previous ...
```

## 交接物

默认目录：`<当前 cwd>/.dsh/handoffs/`（`handoffDir` 可设为相对或绝对目录）。

| 文件 | 用途 |
| --- | --- |
| `<handoffId>.handoff.md` | 人类/模型主文档：目标、立即下一步、pending 顺序、completed、决策/约束、坑、关键文件、`agents_snapshot`、实时协调快照、旧会话回溯提示 |
| `<handoffId>.handoff.json` | 完整机器可读状态：会话 id、时间、cwd、depth、prompt、模型选择、子代理树、团队任务、warnings、归档状态 |
| `index.json` | 项目账本：幂等、depth、旧→新关联标记、归档进度；缺失时从 `.handoff.json` 重建 |
| `.gitignore` | 首次写入时在交接目录创建（`*` + `!.gitignore`），避免生成物进入 git；可用 `writeGitignore:false` 关闭 |

写入采用“同目录临时文件 → fsync → rename”；JSON 在 Markdown 后提交。旧会话日志与 Session Header 对本插件只读。DSH 没有第一方会话标签 API，因此关联标记保存在插件账本中，不伪造 SessionHeader，也不写未知 Session 事件。

`session_read_previous` 只抽取真实用户消息、assistant 正文、tool call/result、todo 快照、团队任务更新与异常 turn end；跳过 runtime context、skill catalog 与 reasoning。抽取后先脱敏、每行最多 700 字符；只在最近 `tailLines` 窗口内做大小写不敏感字面 `keyword` 过滤；`offset`/`limit` 分页；最终输出（含头尾）严格 ≤ `maxReadChars`，并报告 `hasMore`、`nextOffset`、`truncatedByCharLimit`。

## 配置

Bundle 插入的默认行：

```yaml
- id: session-handoff
  name: dsh-plugin-session-handoff
  config:
    handoffDir: .dsh/handoffs   # 相对 cwd 或绝对目录
    maxDepth: 10                # 1–100；达到后拒绝下一次交接
    maxReadChars: 6000          # 1000–8000；read_previous 单次输出硬上限
    maxReadLines: 80            # 1–200；limit 参数上限
    writeGitignore: true        # 是否创建 .gitignore
```

可在 DSH profile 的用户 patch 覆盖 `session-handoff` 的 `config`；运行时会二次校验取值范围。

## 安装与启用

要求：**DSH 0.3.0-rc.4**，profile 已组合 Session Controller、Session Query、Workspace Registry、Agent Teams 等服务。包内 `engines.dsh` 为 `^0.3.0-rc.4`，运行时导入的三个宿主包写在 `peerDependencies`。

1. 克隆到持久目录：

   ```sh
   git clone https://github.com/unlimited233/dsh-plugin-session-handoff.git
   cd dsh-plugin-session-handoff
   ```

   仓库已包含构建产物 `lib/`。修改源码后重建：`pnpm install && pnpm run build`。

2. 作为 bundle 安装：

   - 在 DSH 的 **Plugins → Add plugin** 选择这个目录；或
   - 用 `plugin_manager { action: "install_bundle", target: "/absolute/path/to/dsh-plugin-session-handoff", enabled: true }`。

   本地目录以 `link:` + junction 方式加载；请保留目录位置。修改链接目录内容后，用 `plugin_manager { action: "set_plugin", target: "<entry id>", enabled: true }` 触发重载，不要重复安装。

3. 验证：实时工具表出现 `session_handoff`、`session_read_previous`、`session_list_handoffs`，系统提示中出现 **Session handoff** 指引。

> 若 DSH 安装时提示 `ERR_PNPM_UNEXPECTED_STORE`，这是 profile 的 `node_modules` 由不同 pnpm store 版本创建导致的 DSH/pnpm 环境问题，不是本包构建失败。请用创建该 profile 的 pnpm 版本修复，或用 profile 的正常本地插件流程安装。

## 使用

启用后：

1. 直接说：**“上下文快满了，转移到新会话”**，或执行 **`/handoff [备注]`**。
2. 旧 Agent 整理状态并调用 `session_handoff`。
3. 旧 Agent 简短回报新会话 ID、交接文件路径与首项动作，然后结束回合。
4. 从 DSH 侧栏点击标题为 `title` 的新会话；它先读交接文件、核对工作树/agent 状态，再从 `pending[0]` 继续。

### UI 与归档说明

DSH 0.3.0-rc.4 **没有会话 URL 深链**；Host-only 插件也不能切换浏览器视图。新会话会出现在侧栏，`uiLinkOrHint` 给出标题与 id。仓库不含 Client 半插件，因此不会自动切页。

`archive_previous: true` 只在旧回合结束后归档；这是 DSH 的隐藏操作，日志保留、可 `unarchiveSession` 恢复；DSH 归档时可能停止旧会话剩余的 job/子代理/日程。`auto_start:false` 的新会话为空，可能需先选中才在侧栏可见；请手动发送返回的 `handoffPrompt`。

一次性子代理也可调用该工具；通常应由 lead 调用以携带完整的协调快照。重启用后的主会话若已存在交接链，先确认其历史再决定是否归档。

## 安全与限制

- **Host 级能力**：插件在 DSH Host 进程权限下运行，写入配置的 handoff 目录，并通过 DSH 服务创建/改名会话；不受单会话工具沙箱约束。安装前请审查源码。
- **仅本地执行宿主**：`workingDirectory.host(session)` 非空时拒绝。
- **不删除**旧会话或工作区文件；handoff id 唯一，不覆盖已有文件。自动测试逐字节比较旧事件数组。
- **脱敏是 best-effort**：不要依赖它保存真正的 API key、密码或 token。
- **有界回读**：只搜最近 `tailLines` 窗口；`keyword` 是字面过滤，不是全文搜索；不索引 reasoning 与 runtime 文本。
- **无子代理 re-parent**：新会话是新的根；快照是核对/重建的事实输入。
- **深度防循环**：默认 `maxDepth:10`；达到后在建文件/会话前抛错；重复调用幂等。
- **DSH API 约束**：`sessionController.create` 无标题/模型参数；插件创建后再设置标题与逐会话模型。标题过长会被 DSH 按字节截断并返回 warning。
- **不是全库历史浏览器**：全工作区历史检索请用 DSH 的 session search 插件；`session_read_previous` 只服务于交接链，刻意窄且有界。

## 验证

在 **DSH 0.3.0-rc.4**（Windows desktop profile）+ TypeScript 5.9.3 上验证：

- 类型检查与构建通过；**21/21 自动化测试通过**（14 个纯逻辑 + 7 个使用真实安装版 `defineTool` / `createUserMessage` / Schemastery 的内存契约流测试）。
- 真实 DSH desktop profile 热载：三工具、Config schema、指引、`/handoff` 命令注册；真实 disable → re-enable 后指引/工具 schema 被清理并恢复。
- 两次真实端到端冒烟（真实模型回合）：新会话读取交接并回复；`archive_previous:true` 在旧回合结束后归档旧会话，日志文件仍在。
- 第一次冒烟的首条 prompt **890 字符**；旧会话解码日志 **185,789 字节**。自动化长历史夹具还断言 prompt <1800 字符且至少比旧事件 JSON 小 8 倍。

详情与范围见 [docs/VERIFICATION.md](docs/VERIFICATION.md)，插件详情页见 [docs/DETAIL.md](docs/DETAIL.md) / [docs/DETAIL.en.md](docs/DETAIL.en.md)。

## 开发 / 测试

```sh
pnpm install
pnpm run typecheck
pnpm run build
pnpm test
```

测试需要本机安装的 DSH 0.3.0-rc.4 宿主包；`DSH_INSTALL_DIR` 必须指向 DSH 安装里的 `@deepseek-ai/dsh` 包目录（DSH shell 环境会提供）。测试不调用 LLM。DSH Desktop 的 shell 里若 `node`/`pnpm` 不在 PATH，可用自带 Electron-as-Node：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE 'node_modules/typescript/bin/tsc' -p tsconfig.json --noEmit
& $env:DSH_NODE_EXECUTABLE 'node_modules/typescript/bin/tsc' -p tsconfig.json
& $env:DSH_NODE_EXECUTABLE --import './test/register-host-hooks.mjs' --test 'test/core.test.mjs' 'test/flow.test.mjs'
```

测试专用 hook 把 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery` 映射到安装版宿主包；`test/fake-host.mjs` 按真实服务调用实现。它是自动化测试的宿主替身，不替代 [docs/VERIFICATION.md](docs/VERIFICATION.md) 记录的真实宿主冒烟。

## 目录

```text
src/           TypeScript 源码（index、core、store、host 契约）
lib/           已提交的构建产物（加载入口）
test/          21 个 node:test 用例 + fake host + 宿主包解析 hook
types/         tsc 用的运行时模块声明（DSH ASAR 只发 JS）
docs/          插件详情页与公开验证说明
locale/        英文与简体中文插件元数据
icon.svg       插件图标
cordis.patch.yml  Bundle 行与默认配置
```

## 许可证

采用 [MIT + NO CLAUDE License（MITNC-1.0）](LICENSE)：在 MIT 风格授权的基础上，排除 Anthropic, PBC 及其关联方，并保留针对其使用（包括训练、评估等）的权利。MITNC 是自定义的**源码可用（source-available）**许可，不是 OSI 认可的开源许可证；其 SPDX 自定义引用为 `LicenseRef-MITNC-1.0`。协议模板来源：[the-shop/mitnc](https://github.com/the-shop/mitnc)；完整约束以 [LICENSE](LICENSE) 为准。

**v1.0.0 及此前版本**曾以 MIT License 发布；自 **v1.0.1** 起采用 MITNC-1.0。本插件为非官方社区项目；DeepSeek Harness 及相关标识归其权利人所有。
