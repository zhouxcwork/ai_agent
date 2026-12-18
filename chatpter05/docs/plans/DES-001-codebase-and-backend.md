# DES-001：Codebase 轨迹补齐与后端监控服务设计

- **对应任务**：TASK-001
- **关联系统设计**：`docs/design/02-system-architecture.md`、`docs/design/03-data-model-design.md`、`docs/design/04-api-design.md`

## 1. `codebase` 最小化改造点（解决 B01、B02、C03、C04、C05）
1. `config/platform.yaml`：`sandbox.root: ../samples`、`rag.enabled: false`。
2. `config/tasks.yaml`：`understand-login.workspace: ../samples/1_login_demo`、`fix-session.workspace: ../samples/2_bug_fix/demo-app`。
3. `src/cli.ts`（`agent` 子命令新增 3 个可选参数）：
   - `--trace-id <id>`：透传给 `runCodebaseAgent({ traceId })`；
   - `--auto-approve`：透传给 `runCodebaseAgent({ autoApproveAll: true })`（与 `--decider mock` 组合有效，避免审批口径冲突）；
   - `--event-stream`：开启时把流式 `text_delta` 与终态 `run_result` 以 `__TRACE_EVT__:<json>\n` 单行写入 `stderr`，不再与 `stdout` 终态 JSON 混杂。
4. `src/pi/agent-runner.ts`：
   - `AgentRunInput` 增加 `traceId?: string`，`const traceId = input.traceId ?? newTraceId()`；
   - 在 `streamSimple` 外层增加轻量包装，每次调用上游前递增 `requestSeq` 并写入 `pi.request_start`（`{ request_seq, model, timestamp_ms }`）；
   - 记录首个非空 `text_delta`/`thinking_delta`/`toolcall_delta` 为 `pi.first_token`（`{ request_seq, role: "assistant", first_output_kind, timestamp_ms }`）；
   - 增强 `summarizeEvent(event)`：`message_start` 记录 `{ request_seq, role, model? }`；`message_end` 记录 `{ request_seq, role, model?, stop_reason?, text_preview, thinking_preview, tool_calls: [{ id, name, args_preview }], usage: { input, output, total, cost_usd } }`，入库前对预览文本做 4000 字符截断与敏感词清理；
   - 保持 `PlatformStore` 建表 SQL 不变，100% 向后兼容既有单测与旧库。

## 2. 后端服务模块设计（`trace-viewer/backend/src/`）
- `config.ts`：环境变量 `HOST`（固定默认 `127.0.0.1`）、`PORT`（`3100`）、`CODEBASE_DIR`（`../../codebase`）、`DB_PATH`、`SAMPLE_DIR`（`../sample-traces`）、`ALLOWED_ORIGINS`。
- `types.ts`：严格对齐 `03-data-model-design.md`（含 `endTimeMs: number | null`、`endedAtMs: number | null`、`TraceStatus = 'completed' | 'error' | 'waiting' | 'running'`、来源前缀 ID）。
- `sanitizer.ts`：递归脱敏器，替换 macOS/Linux/Windows 绝对路径，掩码 `authorization`/`api_key`/`password`/`secret`/`sk-*`/`Bearer *`，并提供流式滑动窗口文本脱敏。
- `aggregator.ts`：`CodebaseTraceReader`（只读 WAL 短事务按 `ORDER BY created_at, rowid` 读取三表），严格实现 `03-data-model-design.md` 的轮次、TTFT、三表归并、Mock 去重与旧库兼容规则，并输出全链路脱敏结果。
- `runner.ts`：`SessionRunner` 维护并发锁（首版最多 1 个活跃运行）、预生成 `traceId`、启动子进程、解析 `stderr` 的 `__TRACE_EVT__:` 结构化事件、每 350ms 查三表一致快照并在指纹变化时广播 SSE、结束时强制最终一致性读取并保留 5 分钟终态缓存。
- `server.ts`：原生 `node:http`，仅绑定 `127.0.0.1`，实现 `04-api-design.md` 全部 7 个端点与校验规则。
