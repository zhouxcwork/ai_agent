# WP-002：后端实时监控与轨迹聚合服务

## 1. 基本信息
- **工作包编号**：WP-002
- **关联需求**：FR-01、FR-05、FR-06、NFR-01、NFR-03
- **负责角色**：后端开发
- **目标目录**：`chatpter05/trace-viewer/backend/`

## 2. 功能范围
构建轻量级 Node.js 22 + TypeScript 监控与轨迹聚合服务（零外部第三方运行时依赖，仅监听 `127.0.0.1`）：
1. **只读短事务三表聚合器（`CodebaseTraceReader`）**：
   - 按 `ORDER BY created_at, rowid` 读取 `trace_events`、`audit_records`、`approvals`，严格执行 `03-data-model-design.md` 中的轮次、TTFT、三表归并、Mock 去重与旧库兼容规则；
   - 会话 ID 统一带来源前缀（`live:` / `sample:`），彻底消除 DB 与示例冲突。
2. **新会话启动与实时监控（`SessionRunner` + SSE）**：
   - `POST /api/sessions/run` 预生成唯一 `traceId`（即 `runId`），校验审批组合与任务白名单，限制首版最多 1 个活跃运行，注入 `--trace-id` 与 `--event-stream` 启动 `codebase`；
   - `GET /api/sessions/runs/:runId/stream`（SSE）建立即推当前快照，每 350ms 轮询三表一致快照并在变化时推送 `trace_update`，保留 5 分钟终态缓存防晚订阅丢失；`run_finished` 支持 `completed | waiting | error`。
3. **全链路脱敏与离线示例合并**：
   - `TraceSanitizer` 统一覆盖历史详情、SSE 推送与 `GET /api/sessions/:id/export` 导出，清洗密钥字段与多平台绝对路径。

## 3. 验收标准
- [ ] `npm run typecheck`、`npm run build`、`npm test` 全绿，行覆盖率 ≥ 80%；
- [ ] 通过 `DES-003` 中与后端相关的全部确定性场景（T01–T09、T12）。
