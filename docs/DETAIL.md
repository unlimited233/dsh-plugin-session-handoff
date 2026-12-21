# 会话无损交接（Session Handoff）

把一个较长的会话切换到**全新的干净会话**，只迁移事实与断点；旧会话、旧日志和未完成的多 Agent 状态都按可回溯的方式保留下来。

## 它做什么

- **`session_handoff`**：把模型整理的目标、已完成结果、按顺序的待办、约束、踩坑、关键文件、`agents_snapshot` 以及自动采集的子代理树 / Agent Teams 任务板写入 `.dsh/handoffs/`；随后创建全新的普通会话，继承当前 cwd 和当前模型，设置标题，并（默认）立刻发送一条只指向交接文件的短指令，让新会话从 `pending[0]` 开工。
- **`session_read_previous`**：只读、有界的历史检索。支持 `sessionId`、`keyword`、`tailLines`、`offset`、`limit`；默认指向当前交接链的上一会话；单次返回受 `maxReadChars`（默认 6000，最多 8000）硬限制。
- **`session_list_handoffs`**：列出当前工作目录下记录过的交接链（旧会话 → 新会话、文件、时间、深度、归档状态）。
- **`/handoff [可选备注]`**：用户主动触发的快捷命令，会在当前会话里生成一条模型可见的交接请求并开新回合，引导 Agent 调用 `session_handoff`。
- **系统提示指引**：常驻所有会话的简短行为规则（何时交接、只传事实、交接后立即停止旧会话、新会话先读文件并核对现场、不得复制密钥）。

## 交接物

默认目录 `<cwd>/.dsh/handoffs/`，可用 `handoffDir` 改为别的相对或绝对目录。

| 文件 | 作用 |
| --- | --- |
| `<handoffId>.handoff.md` | 人类与模型阅读的主文件；带“从这里开始”的下一步、完成/待办、约束、坑、文件、agent 表、实时协调快照、旧会话回溯提示 |
| `<handoffId>.handoff.json` | 机器可读完整状态：`previousSessionId`、`newSessionId`、`createdAt`、`cwd`、`handoffDepth`、`handoffPrompt`、`coordination` 等 |
| `index.json` | 项目内交接链账本；记录旧会话 → 新会话的关联、深度、归档状态，用于幂等与防循环 |
| `.gitignore` | 首次写入时在交接目录创建（默认 `*`），避免生成物进入 git；可用 `writeGitignore: false` 关闭 |

所有 JSON/Markdown 与账本均用“写同目录临时文件 → fsync → rename”的原子替换；旧会话日志与工作区既有文件不会被本插件改写或删除。

## 快速使用

1. 在 **Settings → Plugins** 或插件管理里启用「会话无损交接」。
2. 直接对 Agent 说：**“上下文快满了，转移到新会话”**，或在输入框执行 **`/handoff 重点核对一下测试结果`**。
3. Agent 调用 `session_handoff` 后，旧会话会给出新会话 ID、交接文件路径和下一步第一件事，然后立即结束回合。
4. 从侧栏点击新会话（标题就是 `title` 指定的标题）。新会话第一轮会先读交接文件，再验证现场并继续。

> DSH 0.3.0-rc.4 没有会话 URL 深链；Host 插件不能直接切换浏览器当前视图。新会话会自动出现在侧栏，工具返回的 `uiLinkOrHint` 会明确提示点击标题。若 `auto_start=false`，新会话是空白会话，可能需先在新建会话处选中它再粘贴 `handoffPrompt`。

## 配置

在 `cordis.patch.yml` 的 `session-handoff` 行里设置：

```yaml
- id: session-handoff
  name: dsh-plugin-session-handoff
  config:
    handoffDir: .dsh/handoffs   # 相对 cwd 或绝对路径
    maxDepth: 10                # 1–100；达到该深度后拒绝下一次自动交接
    maxReadChars: 6000          # 1000–8000；session_read_previous 单次输出硬上限
    maxReadLines: 80            # 1–200；limit 参数上限
    writeGitignore: true        # 是否在交接目录创建/保留 .gitignore
```

## 安全与边界

- **绝不删除会话**。`archive_previous: true` 只会在旧会话当前回合结束后调用 DSH 归档（隐藏、可 `unarchiveSession` 恢复），并会按 DSH 归档语义停止旧会话残留的子代理/后台任务/日程；日志仍在。
- **没有第一方“会话标签”API**。关联标记保存在插件自己的 `index.json` / 交接 JSON 中，不伪造 SessionHeader、不写未知 Session 事件。
- **脱敏在落盘与返回前发生**：常见密钥形态（`sk-…`、Bearer、JWT、私钥块、`*_API_KEY=…`、`password=…`、`api_key: "…"`、URL userinfo 等）会替换为 `[REDACTED…]`，并通过 warnings 给出数量。不要把交接物当作正式的密文保险库；高度敏感材料请直接不要放入。
- **只支持本地执行宿主**：检测到远程 execution host 时会拒绝；因为交接文件写在宿主进程可访问的本地目录。
- **交接深度**：由账本 + 新会话首条提示里的 `[Session Handoff v1]` 标记共同恢复；默认最多链到 10 层。到达上限会直接拒绝且不产生新会话、不写交接文件。
- **幂等**：同一个旧会话已有交接记录时，再次调用返回 `already_handed_off` 和原交接信息，不会再创建会话或再投递首条消息。
- **不是全量历史迁移**：新会话的引导 prompt 不包含旧聊天；只有 `session_read_previous` 的命中片段会按需进入上下文。检索只覆盖最近 `tailLines` 行的候选窗口，页面长度受 `maxReadChars` 限制，返回会明确 `hasMore` / `nextOffset` / `truncatedByCharLimit`。
- **子代理无法跨会话重新挂载**：DSH 没有 re-parent 接口；交接文件保存子代理 ID/path/状态和团队任务板，新会话需要按清单核对、接管或重建。
- **`auto_start=false`** 时不会自动投递 prompt；返回的 `handoffPrompt` 和交接 JSON 里保存了可直接发送的文本。
- **中文/英文 UI 元数据**：`locale/en.json`、`locale/zh.json` 与 `icon.svg` 由插件管理器读取；本包没有自定义 Client UI。

## 回滚 / 卸载

1. 先 `session_list_handoffs` 确认链，并保留 `.dsh/handoffs/`（若需要追溯）。
2. 在插件管理里关闭或移除 **Session Handoff**（或 `plugin_manager remove_bundle dsh-plugin-session-handoff`）。
3. 旧会话如已归档，可在归档列表或 `unarchiveSession` 恢复；插件不会删除任何会话或工作区文件。
4. 若要彻底清理生成物，可手动删除 `.dsh/handoffs/`（其中是交接记录，不是会话日志）；这对 DSH 会话本身无损。
5. 重装/重新启用后，`index.json`（或恢复扫描 `.handoff.json`）会继续识别交接链与深度。
