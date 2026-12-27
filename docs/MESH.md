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
node bin/a2a-bridge.mjs mesh --config peers.json --handoff-dir ./handoffs
```

MCP 地址为 `http://127.0.0.1:41412/mcp`，健康探针为无需鉴权的 `GET /healthz`。远程访问用 `--host` 指定监听地址，设置 `A2A_BRIDGE_TOKEN`，并在 TLS 反向代理后提供服务。该模式属于单一信任域，共享 Bridge 凭据的客户端可访问同一组 Agent。每个 Agent 的上游凭据单独配置。Agent Card 默认从同源 `/.well-known/agent-card.json` 读取（404 时自动回退 `/.well-known/agent.json`），也可通过同源 `cardUrl` 覆盖。

调用 `a2a_list_agents` 查注册名称，`a2a_agent_card` 查能力。通过 `a2a_send` 发送文本消息，得到远端任务或直接回复。保留 `agent`、`task.id` 和 `contextId`，用 `a2a_task_get` 查询状态和产物，用 `a2a_task_cancel` 请求取消。遇到 `input-required` 时，可携带原任务 ID 和上下文 ID 发送后续消息。审批权限由执行任务的 Agent 校验。

桥接采用轮询，单次上游请求最多等待 10 秒。超时后，先向上游确认请求是否已受理。调用者可传稳定的 `messageId`，是否去重由上游决定。当前支持 JSON 响应（兼容 MCP 协议版本 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`），SSE、Webhook、A2A v1.0 和多租户授权属于后续扩展。已有桌面入口仍可独立使用，常驻 `mesh` 不依赖 QMD 或桌面 CLI。

`lib/mesh.mjs` 与 `lib/handoff.mjs` 为纯 Node.js ESM（`>=22`），零第三方运行时依赖，通过 `npm pack` 安装到 `node_modules` 后可直接运行。

在安装 Python 3、Go 和 Node.js 22+ 的开发机上运行跨语言联调：

```sh
node examples/mesh/smoke.mjs
```

脚本用临时端口启动三个独立进程，验证 Python 与 Go 两端的发现、派发、状态、产物与取消，并经同一个 MCP 入口完成 Go → Python → Go 的产物接力。示例 Agent 使用内存存储和回环监听，适用于本地互操作验证。

## 部署模板

- 容器镜像：[`Dockerfile`](../Dockerfile)（非 root `10001:10001`、自带 `/healthz` 健康检查）
- Kubernetes 清单：[`deploy/k8s/mesh-deployment.yaml`](../deploy/k8s/mesh-deployment.yaml)（单写入者 `Recreate`、只读根文件系统、Secret 注入 `A2A_BRIDGE_TOKEN`）
- Fluxgate 反代：[`deploy/fluxgate/Fluxgatefile.mesh.example`](../deploy/fluxgate/Fluxgatefile.mesh.example)（ACME DNS-01 + Vault KV v2 证书共享）
- macOS 常驻 LaunchAgent：[`deploy/launchd/plus.svc.a2a-mesh-local.plist.example`](../deploy/launchd/plus.svc.a2a-mesh-local.plist.example)

## Codex、AGY 与 Grok 会话接力

用独立的非 root 服务账户运行 Bridge。通过服务管理器注入 `A2A_BRIDGE_TOKEN`，并将 `A2A_HANDOFF_DIR` 或 `--handoff-dir` 指向该账户专用的持久目录（目录仅供一个 Bridge 进程写入）。外部客户端统一访问 TLS 反代后的 `https://bridge.example.com/mcp`，本机常驻模式访问 `http://127.0.0.1:41412/mcp`。共享 Bearer 凭据的客户端属于同一信任域。

- **Codex**：在 `config.toml` 中配置 `[mcp_servers.a2a_mesh]`（`url = "https://bridge.example.com/mcp"`，推荐用 `bearer_token_env_var = "A2A_MESH_CLIENT_TOKEN"` 从进程环境注入，或在受保护的用户配置中使用 `[mcp_servers.a2a_mesh.http_headers]` 设置 `Authorization`）。
- **AGY**：`agy mcp add --type http --header "Authorization: Bearer <TOKEN>" a2a_mesh https://bridge.example.com/mcp`
- **Grok CLI**：`grok mcp add --transport http --header "Authorization: Bearer <TOKEN>" a2a_mesh https://bridge.example.com/mcp`

启用 `--handoff-dir` / `A2A_HANDOFF_DIR` 后暴露 4 个交接工具（所有字符串字段自动经过 `redactSecrets` 脱敏）：

1. **`handoff_create(summary, nextAction, ...)`**：创建共享交接记录，可选元数据 `title`、`fromAgent`、`targetAgent`、`status`（`open` / `in_progress` / `blocked` / `done`）、`cwd`、`branch`、`a2aTaskRef`（`{ agent, taskId, contextId? }`）。
2. **`handoff_list(status?, targetAgent?, limit?)`**：按最近更新时间倒序检索交接列表，无需手动复制 UUID。
3. **`handoff_resume(handoffId)`**：按 ID 读取完整交接上下文、当前 `revision` 与接力 `history`。
4. **`handoff_update(handoffId, revision, summary, nextAction, ...)`**：带乐观锁 `revision` 更新进展；未传入的可选元数据自动保留上一版本值。若另一会话已先写入，服务器拒绝旧版本更新，接手方重新 `handoff_resume` 后再提交。

记录只应包含交接摘要、任务引用和下一步，避免输入凭据和完整对话。A2A 上下文 ID 仍归各远端 Agent 所有。
