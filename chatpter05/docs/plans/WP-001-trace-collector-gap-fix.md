# WP-001：Codebase 轨迹采集补齐与自包含配置

## 1. 基本信息
- **工作包编号**：WP-001
- **关联需求**：FR-01、FR-03、FR-04、FR-05、NFR-01
- **负责角色**：后端开发
- **目标目录**：`chatpter05/codebase/`

## 2. 需求背景与痛点
复制自 `project3/v2` 的 `codebase` 需解决 4 个明确缺口（对齐评审 B01、B02、C03、C04、C05）：
1. **自包含路径**：`config/platform.yaml` 与 `config/tasks.yaml` 指向外部 `../../samples` 和外部 RAG，需调整为 `../samples`、`rag.enabled: false`。
2. **外部注入 `traceId` 与结构化输出**：`agent-runner.ts` 原先在内部随机生成 `traceId`，且 CLI 将模型文本与最终 JSON 混写到 `stdout`。需支持 `--trace-id <id>`、`--auto-approve`、`--event-stream`（将 `text_delta` / `run_result` 以带前缀单行 JSON 写至 `stderr`）。
3. **准确 TTFT 计时起点**：Pi 0.87.1 的 `message_start` 晚于上游请求发起。需在 `streamSimple` 外层包装，调用前记录 `pi.request_start`（含递增 `request_seq`）。
4. **模型正文、思考与单步 Token**：需在 `pi.first_token`（首个非空 `text_delta`/`thinking_delta`/`toolcall_delta`）与 `pi.message_end` 写入脱敏后的预览文本、思考过程、`tool_calls` 列表及单步 `usage`。

## 3. 验收标准（按模式拆分，解决 M04）
- [ ] `codebase` 内执行 `npm test` 全部通过；
- [ ] **`mock` 模式验收**：支持 `--trace-id` 与 `--auto-approve`，`platform.db` 完整记录脚本步骤、摘要、工具执行审计、审批与准确时序（不要求模型 Token）；
- [ ] **`real` / `auto` 模式验收**：`platform.db` 完整记录同 `request_seq` 下的 `pi.request_start` → `pi.message_start` → `pi.first_token` → `pi.message_end`（含脱敏正文/思考预览、tool_calls 与单步 usage）；
- [ ] **历史账本兼容**：不改数据库表结构，旧记录仍可读。
