# 04. API 接口契约设计（04-api-design.md）

> 修订版（已解决评审 B01、C03、C04、C05、M02、M07）。所有 REST 响应为 `application/json; charset=utf-8`，SSE 为 `text/event-stream; charset=utf-8`。后端仅监听 `127.0.0.1`，仅放行本机前端开发源（`http://127.0.0.1:5173` / `http://localhost:5173`）CORS。

## 1. 端点总览

| 方法 | 路径 | 用途 |
| :--- | :--- | :--- |
| `GET` | `/api/health` | 健康检查与数据源/Key 就绪状态 |
| `GET` | `/api/tasks` | 读取 `codebase/config/tasks.yaml` 任务白名单 |
| `GET` | `/api/sessions` | 获取会话列表（合并 `live-db` 与 `sample`，使用 `live:`/`sample:` 前缀避免 ID 冲突） |
| `GET` | `/api/sessions/:id` | 获取单个完整脱敏 `TraceSession` 详情 |
| `GET` | `/api/sessions/:id/export` | 导出经 `TraceSanitizer` 脱敏后的标准 `TraceSession` JSON |
| `POST` | `/api/sessions/run` | 预生成 `traceId`（即 `runId`）并启动 `codebase` 新会话 |
| `GET` | `/api/sessions/runs/:runId/stream` | SSE 实时订阅运行中的对话增量与三表一致快照 |

## 2. 接口详细定义

### 2.1 `GET /api/health`
**响应 200**：
```json
{
  "ok": true,
  "dbAvailable": true,
  "dbError": null,
  "sampleCount": 2,
  "hasApiKey": true,
  "activeRunId": null
}
```
> 仅返回布尔值 `hasApiKey`，严禁返回 Key 内容或前缀。

### 2.2 `GET /api/tasks`
**响应 200**：`{ "items": [{ "taskId": "understand-login", "displayName": "...", "brief": "..." }] }`

### 2.3 `GET /api/sessions`
- 查询参数：`source`（可选：`all` | `live-db` | `sample`，默认 `all`）
- **响应 200**：`{ "items": TraceSummary[] }`（按 `startedAtMs` 倒序）

### 2.4 `GET /api/sessions/:id`
- 路径参数 `:id` 为带来源前缀的展示 ID（如 `live:<traceId>` 或 `sample:<slug>`，同时向后兼容裸 `<traceId>`）。
- **响应 200**：全链路脱敏后的 `TraceSession`
- **响应 404**：`{ "code": "SESSION_NOT_FOUND", "message": "未找到指定会话" }`

### 2.5 `GET /api/sessions/:id/export`
- **响应 200**：脱敏后的标准 `TraceSession` JSON，附 `Content-Disposition: attachment; filename="trace-<safeId>.json"`。

### 2.6 `POST /api/sessions/run`
**请求体**：
```json
{
  "prompt": "梳理 1_login_demo 的登录链路并输出说明文档",
  "taskId": "understand-login",
  "decider": "mock",
  "autoApprove": true
}
```
**严格校验规则（解决 B01、C03、O02）**：
1. `prompt`：必填，非空字符串，最大 4000 字符；
2. `taskId`：可选；传入时必须在 `tasks.yaml` 白名单内；`decider === 'mock'` 时必填；
3. **单一权威审批规则**：
   - `decider = 'real'`：默认人工审批，**禁止**同时传 `autoApprove: true`（冲突返回 `400 INVALID_APPROVAL_OPTIONS`）；
   - `decider = 'auto'`：表示明确授权自动审批，**禁止**同时传 `autoApprove: false`（冲突返回 `400 INVALID_APPROVAL_OPTIONS`）；
   - `decider = 'mock'`：默认人工审批（`autoApprove: false`），显式传 `autoApprove: true` 时向 CLI 传入 `--auto-approve`。
4. 当 `decider` 为 `real`/`auto` 且后端未检测到 `DEEPSEEK_API_KEY` 时，返回 `400 MISSING_API_KEY`。
5. 首版限制同时最多运行 1 个任务（防并发改写同一样本工作区）；已有运行中任务时返回 `409 RUN_ALREADY_ACTIVE`。

**响应 202**：
```json
{
  "runId": "70373a67-d58f-45ca-9b1b-2fbb8e212104",
  "traceId": "70373a67-d58f-45ca-9b1b-2fbb8e212104",
  "sessionId": "live:70373a67-d58f-45ca-9b1b-2fbb8e212104",
  "status": "running",
  "startedAtMs": 1794148222995
}
```

### 2.7 `GET /api/sessions/runs/:runId/stream`（SSE，解决 C04）
1. **晚订阅与断线重连保护**：
   - 订阅建立时立即推送当前最新状态与完整 `trace_update` 快照；
   - 已结束运行的终态在服务端内存保留 5 分钟，若客户端晚于子进程结束才建立订阅，仍立即下发 `trace_update` + `run_finished` 后关闭。
2. **具名事件**：
   - `event: status` → `{ "runId": "...", "traceId": "...", "status": "running" }`
   - `event: text_delta` → `{ "runId": "...", "delta": "脱敏后的增量文本" }`
   - `event: trace_update` → `{ "runId": "...", "session": TraceSession }`（仅当三表快照指纹变化时推送）
   - `event: run_finished` → `{ "runId": "...", "status": "completed" | "waiting" | "error", "exitCode": 0, "stopCode": "COMPLETED", "session": TraceSession | null, "error": null }`
3. 客户端收到 `run_finished` 后主动调用 `eventSource.close()`，不再触发自动重连。
