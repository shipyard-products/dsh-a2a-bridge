# 常驻 A2A + MCP Bridge

`mesh` 为支持 MCP Streamable HTTP 的客户端提供统一入口。Python、Go、Node.js 等 Agent 通过 A2A v0.3 JSON-RPC 接入，框架自行实现 A2A 服务和任务持久化。

```json
{
  "example": {
    "url": "https://agent.example.com/a2a",
    "tokenEnv": "EXAMPLE_AGENT_TOKEN"
  }
}
```

将配置保存为 `peers.json`，通过服务管理器注入所需环境变量，再启动：

```sh
node bin/a2a-bridge.mjs mesh --config peers.json
```

MCP 地址为 `http://127.0.0.1:41412/mcp`。远程访问用 `--host` 指定监听地址，设置 `A2A_BRIDGE_TOKEN`，并在 TLS 反向代理后提供服务。该模式属于单一信任域，共享 Bridge 凭据的客户端可访问同一组 Agent。每个 Agent 的上游凭据单独配置。Agent Card 默认从同源 `/.well-known/agent-card.json` 读取，可通过同源 `cardUrl` 覆盖。

调用 `a2a_list_agents` 查注册名称，`a2a_agent_card` 查能力。通过 `a2a_send` 发送文本消息，得到远端任务或直接回复。保留 `agent`、`task.id` 和 `contextId`，用 `a2a_task_get` 查询状态和产物，用 `a2a_task_cancel` 请求取消。遇到 `input-required` 时，可携带原任务 ID 和上下文 ID 发送后续消息。审批权限由执行任务的 Agent 校验。

桥接采用轮询，单次上游请求最多等待 10 秒。超时后，先向上游确认请求是否已受理。调用者可传稳定的 `messageId`，是否去重由上游决定。当前支持 JSON 响应，SSE、Webhook、A2A v1.0 和多租户授权属于后续扩展。已有桌面入口仍可独立使用，常驻 `mesh` 不依赖 QMD 或桌面 CLI。

在安装 Python 3、Go 和 Node.js 22+ 的开发机上运行跨语言联调：

```sh
node examples/mesh/smoke.mjs
```

脚本用临时端口启动三个独立进程，验证 Python 与 Go 两端的发现、派发、状态、产物与取消，并经同一个 MCP 入口完成 Go → Python → Go 的产物接力。示例 Agent 使用内存存储和回环监听，适用于本地互操作验证。

`mesh` 的核心使用 TypeScript，由 Node.js 22.18+ 原生加载。Codex 可将它注册为远程 MCP 服务。在 Codex 的 `config.toml` 中加入：

```toml
[mcp_servers.a2a_mesh]
url = "http://127.0.0.1:41412/mcp"
```

启用 Bearer 鉴权时，在该配置段增加 `bearer_token_env_var = "A2A_MESH_CLIENT_TOKEN"`，并通过 Codex 进程的环境注入令牌。服务端与客户端分别配置凭据。

## Codex、AGY 与 Grok 会话接力

用独立的非 root 服务账户运行 Bridge。通过服务管理器注入 `A2A_BRIDGE_TOKEN`，并将 `A2A_HANDOFF_DIR` 指向该账户专用的持久目录。目录仅供一个 Bridge 进程写入。外部客户端统一访问 TLS 反代后的 `https://bridge.example.com/mcp`。共享 Bearer 凭据的客户端属于同一信任域。

- Codex 使用前面的 `config.toml` 配置并替换 URL。
- AGY 使用 `agy mcp add --type http --header "Authorization: Bearer TOKEN" a2a_mesh https://bridge.example.com/mcp`。
- Grok CLI 使用 `grok mcp add --transport http --header "Authorization: Bearer TOKEN" a2a_mesh https://bridge.example.com/mcp`。将客户端认证配置保存在受保护的用户配置中。

首次交接调用 `handoff_create(summary, nextAction)`。后续会话携带同一个 `handoffId` 调用 `handoff_resume`，读取已确认的进展与下一步。接手后用返回的 `revision` 调用 `handoff_update`。若另一会话先写入，服务器拒绝旧版本更新，接手方重新读取再提交。记录只应包含交接摘要、任务引用和下一步，避免输入凭据和完整对话。A2A 上下文 ID 仍归各远端 Agent 所有。
