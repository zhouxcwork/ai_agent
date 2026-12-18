# 03. 数据模型与聚合映射设计（03-data-model-design.md）

> 修订版（已解决评审 B01、B02、C01、C02、C04、C05、M01、M03、M04、M05、O03）。

## 1. 上游源数据表（`codebase/data/platform.db`）
本系统不新建数据库，以只读 WAL 模式短事务读取 `codebase` 既有的 3 张 SQLite 表（所有查询按 `ORDER BY created_at, rowid` 保证同毫秒稳定顺序）：

| 表名 | 关键字段 | 轨迹聚合用途 |
| :--- | :--- | :--- |
| `trace_events` | `rowid`, `id`, `trace_id`, `span_id`, `parent_span_id`, `event_type`, `payload_json`, `created_at` | 会话起止（`run.started`/`run.finished`）、模型请求打点（`pi.request_start`/`pi.message_start`/`pi.first_token`/`pi.message_end`）、工具起止（`pi.tool_execution_start/end`）、脚本步（`script.step`/`script.decision_text`）、审批事件 |
| `audit_records` | `rowid`, `id`, `trace_id`, `task_id`, `tool_call_id`, `tool_name`, `event_type`, `status`, `code`, `input_json`, `output_json`, `latency_ms`, `created_at` | 区分策略决策（`policy_decision`：`confirm`/`deny`）与实际执行（`tool_execution`：`success`/`error`），提供入参/出参、执行耗时与错误码 |
| `approvals` | `rowid`, `id`, `trace_id`, `tool_call_id`, `tool_name`, `status`, `decided_by`, `created_at`, `decided_at`, `consumed_at` | 还原人工/自动审批状态、审批人及审批等待耗时 |

## 2. 统一领域模型（DTO 契约）

```ts
export type TraceLane = 'input' | 'model' | 'tool'
export type TraceActor = 'user' | 'assistant' | 'tool' | 'system'
export type TraceStatus = 'completed' | 'error' | 'waiting' | 'running'
export type SessionSource = 'live-db' | 'sample' | 'imported'
export type FirstOutputKind = 'text' | 'thinking' | 'toolcall'

export interface TraceMetrics {
  promptTokens?: number      // 映射自 codebase usage.input
  completionTokens?: number  // 映射自 codebase usage.output
  totalTokens?: number       // 映射自 codebase usage.total
  costUsd?: number           // 映射自 codebase usage.cost_usd
  ttftMs?: number            // 首 Token 延迟 = firstTokenMs - requestStartMs
  generationMs?: number      // 生成耗时 = endMs - firstTokenMs
  tokensPerSec?: number      // 吞吐量 = completionTokens * 1000 / generationMs
  firstOutputKind?: FirstOutputKind // 首次有效输出类型
  estimated?: boolean        // 是否为兼容旧库/脚本的估算耗时
}

export interface TraceEvent {
  id: string                 // 事件唯一标识
  seq: number                // 会话内稳定序号（基于 created_at + rowid）
  parentId?: string          // 父调用 ID（优先匹配 message_end.tool_calls[].id）
  inferredParent?: boolean   // 若通过同轮最近模型步降级推断，标记为 true
  requestSeq?: number        // 会话内模型请求的全局序号（仅模型步，从 1 开始）
  turnIndex: number          // 外部用户输入轮次（从 1 开始）
  stepIndex: number          // 当前轮次内模型/工具调用顺序编号（从 1 开始，输入节点为 0）
  lane: TraceLane            // 泳道：input | model | tool
  actor: TraceActor          // 角色：user | assistant | tool | system
  name: string               // 模型名 / 工具名 / 系统事件名
  status: TraceStatus        // completed | error | waiting | running
  simulated?: boolean        // mock 离线脚本生成的模拟决策节点标记
  attempts?: number          // 工具重试执行次数（如有）
  startTimeMs: number        // 开始时间戳（Unix ms）
  endTimeMs: number | null   // 结束时间戳（运行中为 null）
  durationMs: number         // 持续时长（ms，>= 0；运行中为 snapshotAtMs - startTimeMs）
  summary: string            // 单行摘要（工具型为 `args → result`，仅工具调用为 `（仅工具调用）`）
  thinking?: string          // 模型思考过程（已脱敏，可选）
  inputPreview?: string      // 入参 / 提示词预览（已脱敏）
  outputPreview?: string     // 输出 / 工具返回预览（已脱敏）
  errorMessage?: string      // 错误码与错误信息（已脱敏）
  metrics?: TraceMetrics     // 计时与 Token 指标
  raw: Record<string, unknown> // 经 TraceSanitizer 脱敏后的安全原始载荷
}

export interface ConversationMessage {
  id: string
  role: 'user' | 'assistant' | 'tool' | 'system'
  turnIndex: number
  timestampMs: number
  content: string
  thinking?: string
  toolName?: string
  status?: TraceStatus
  linkedEventId?: string     // 点击可跳转至轨迹图对应节点
}

export interface TraceSession {
  id: string                 // 带来源前缀的展示唯一 ID：`live:<traceId>` / `sample:<slug>` / `import:<uuid>`
  rawTraceId: string         // 原始 trace_id
  title: string              // 会话标题（取自 prompt 前 40 字符或任务名）
  workspace: string          // 脱敏后的工作区标识（如 `<workspace>/1_login_demo`）
  taskId?: string | null     // 任务 ID（understand-login / fix-session / null）
  decider: 'real' | 'auto' | 'mock' | 'unknown'
  source: SessionSource      // live-db | sample | imported
  status: TraceStatus        // 会话终态：running | completed | waiting | error
  stopCode?: string          // COMPLETED / AWAITING_APPROVAL / DELIVERABLE_INCOMPLETE / ERROR 等
  startedAtMs: number
  endedAtMs: number | null   // 运行中为 null
  snapshotAtMs: number       // 生成本快照的时间戳
  totalDurationMs: number    // 严格为实际经过时间：max(0, (endedAtMs ?? snapshotAtMs) - startedAtMs)
  turnCount: number          // 外部用户输入轮次数（>= 1）
  agentTurnCount?: number    // 可选：Pi 内部模型循环轮数
  callCount: number          // 调用总次数 = 模型调用数 + 实际工具调用数（不含纯审批等待节点）
  totalTokens?: number       // 总 Token 消耗（仅真实有值时提供，不伪造 0）
  relatedApprovalIds?: string[] // 关联审批 ID（用于标注跨运行审批上下文）
  events: TraceEvent[]       // 严格按 (startTimeMs, seq) 升序排列
  messages: ConversationMessage[] // 供“对话”页签还原展示
}

export interface TraceSummary {
  id: string
  rawTraceId: string
  title: string
  workspace: string
  taskId?: string | null
  decider: TraceSession['decider']
  source: SessionSource
  status: TraceStatus
  startedAtMs: number
  endedAtMs: number | null
  totalDurationMs: number
  turnCount: number
  callCount: number
}
```

## 3. 统一业务口径与三表归并规则

### 3.1 轮次与编号规则（解决 C01）
| 字段 | 唯一定义 |
| :--- | :--- |
| `turnIndex` | 外部用户输入轮次，从 `1` 开始；仅外部用户新消息递增。`run.followup_injected` 标为 `actor='system'` 且**不递增** `turnIndex`；`script.step` **不递增** `turnIndex`。 |
| `stepIndex` | 当前 `turnIndex` 内的模型步与工具步顺序编号，从 `1` 开始（输入/审批节点记 `0`）。 |
| `requestSeq` | 当前会话内模型请求的全局顺序号（从 `1` 开始），用于 `pi.request_start` / `pi.message_start` / `pi.first_token` / `pi.message_end` 精确绑定。 |
| `turnCount` | 实际外部用户输入轮次数（单次 CLI 运行通常为 `1`）。 |
| `callCount` | `events` 中 `lane === 'model'` 与实际执行的 `lane === 'tool'` 节点总数（不含独立的审批等待节点）。 |

### 3.2 模型请求计时与 TTFT 规则（解决 B02）
- `pi.request_start` 在 `agent-runner.ts` 调用 `streamSimple` **之前**打点，记录真实请求发起时刻 `requestStartMs` 与 `requestSeq`。
- `pi.first_token` 仅在收到首个**非空** `text_delta`、`thinking_delta` 或 `toolcall_delta` 时触发一次，记录 `firstTokenMs` 与 `firstOutputKind`；**不使用**任意 `message_update` 作为首 Token。
- 计算公式：
  - `durationMs = Math.max(0, endMs - requestStartMs)`
  - `ttftMs = firstTokenMs != null ? Math.max(0, firstTokenMs - requestStartMs) : undefined`
  - `generationMs = firstTokenMs != null ? Math.max(0, endMs - firstTokenMs) : undefined`
  - `tokensPerSec = generationMs != null && generationMs > 0 && completionTokens != null ? Number(((completionTokens * 1000) / generationMs).toFixed(1)) : undefined`
- 无有效输出或旧库缺失字段时，对应指标保持 `undefined`（前端显示 `—`）。

### 3.3 工具与审批三表归并规则（解决 C02、M04）
关联键统一为 `(trace_id, tool_call_id)`：
1. **存在 `pi.tool_execution_start/end`**：以起止事件时间戳计算 `startTimeMs`/`endTimeMs`/`durationMs`，合并 `audit_records(event_type='tool_execution')` 的入参、出参、状态与错误码。
2. **仅有 `audit_records(event_type='tool_execution')`（如 `mock` 模式）**：以 `endTimeMs = created_at`，`startTimeMs = endTimeMs - latency_ms`，`durationMs = latency_ms`，并标注 `metrics.estimated = true`。
3. **审批等待（`audit_records.event_type='policy_decision' && status='confirm'` 或 `tool.approval_requested`）**：生成独立审批节点（`lane='input'`, `actor='system'`, `status='waiting'`），不计入 `callCount`，且**绝不**将审批等待时长混入工具执行耗时。
4. **策略拒绝（`policy_decision` + `status='deny'`）**：生成工具被拒节点（`lane='tool'`, `status='error'`, `durationMs=0`），展示拒绝原因，不虚构执行耗时。
5. **自动审批后执行**：审批动作记为独立审批节点，实际执行合并为 1 次工具调用，不重复计数。
6. **重试执行**：同 `(trace_id, tool_call_id)` 多次尝试聚合为 1 个工具调用并记录 `attempts`，保留最终状态与错误上下文。
7. **父子关联**：优先按 `message_end.tool_calls[].id === tool_call_id` 精确绑定 `parentId`；缺失时降级绑定同轮最近模型步并设置 `inferredParent = true`。
8. **Mock 脚本去重**：同一步的 `script.step` 与 `script.decision_text` 合并为 **1 个**模型决策节点（`lane='model'`, `simulated=true`），不重复计数。

### 3.4 会话终态与总时长规则（解决 C04、M01、M05）
- 状态映射：`run.finished.stop_code === 'COMPLETED'` → `completed`；`AWAITING_APPROVAL` → `waiting`；`DELIVERABLE_INCOMPLETE` / 预算终止 / 异常退出且无 `run.finished` → `error`；仅活跃子进程运行中才允许 `running`。
- 总运行时长：`totalDurationMs = Math.max(0, (endedAtMs ?? snapshotAtMs) - startedAtMs)`（严格使用实际经过时间，并行工具不累加放大）。缺失会话边界时以最早事件 `startTimeMs` 与最晚事件 `endTimeMs` 估算。
- 审批续跑产生的新 `trace_id` 首版作为独立运行记录展示，并在 `relatedApprovalIds` 标注关联审批。

### 3.5 旧版历史账本兼容规则（解决 M03）
读取改造前的历史 `platform.db` 时：
- 当 `pi.request_start` 缺失且 `pi.message_start` 无 `role` 字段时，按顺序将 `message_start` 与 `message_end` 配对，由 `message_end.payload.role === 'assistant'` 识别模型步，`metrics.estimated = true`；
- 缺失正文时 `summary` 显示 `（历史记录未采集正文）`，缺失 TTFT/Token/吞吐量时保留 `undefined`（前端显示 `—`）。
