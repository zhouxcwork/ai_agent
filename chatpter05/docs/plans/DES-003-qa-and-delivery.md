# DES-003：实测采样、质量审查与确定性验收设计

- **对应任务**：TASK-003
- **关联系统设计**：`docs/design/02-system-architecture.md`、`docs/design/03-data-model-design.md`、`docs/check/01-requirements.md`

## 1. 采样与脱敏流程（解决 M04、M07）
1. **独立干净账本采样**：使用临时干净 DB 路径（或清空运行库后）在 `chatpter05/codebase` 跑通完整无跳步轨迹：
   - 必选：离线 `mock` 完整测试修复与审批流链路（`fix-session` + `--auto-approve`、`understand-login`）；
   - 推荐（本地配置 `DEEPSEEK_API_KEY` 时）：真实模型多步探索任务（`real` / `auto`），采集真实 TTFT、生成耗时与单步 Token；
2. 通过后端 `GET /api/sessions/:id/export` 导出脱敏后的标准 JSON 覆盖更新 `trace-viewer/sample-traces/`；
3. 执行正则安全扫描（检查绝对路径、API Key、Bearer Token）+ 人工核验截图，确认零敏感信息泄露。

## 2. 确定性验收场景表（T01–T12，解决 O05）
所有 12 项核心断言必须以自动化测试固化并通过：

| 编号 | 测试场景 | 核心断言 |
| :--- | :--- | :--- |
| T01 | 1 个用户输入、3 次模型调用、5 次工具调用 | `turnCount === 1`、`callCount === 8` |
| T02 | 2 个工具并行执行 | `totalDurationMs === endedAtMs - startedAtMs`（不累加放大） |
| T03 | 模型 `request_start` 到 `message_end` 3400ms、`first_token` 1520ms | `durationMs === 3400`、`ttftMs === 1520`、`generationMs === 1880` |
| T04 | 模型仅返回工具调用、无正文 | `summary === '（仅工具调用）'` |
| T05 | Mock 同一步同时含 `script.step` 与 `script.decision_text` | 合并为 1 个 `simulated: true` 模型节点，不重复计数 |
| T06 | 同一工具先 `policy_decision/confirm` 审批后 `tool_execution/success` | 审批独立展示，实际工具调用仅计 1 次，审批耗时不混入执行耗时 |
| T07 | 人工审批导致 CLI 停止（`stop_code = AWAITING_APPROVAL`） | 会话状态与 SSE `run_finished.status` 均为 `waiting` |
| T08 | 旧版历史库缺少 `request_start`、正文与 Token | 正常渲染不崩溃，缺正文提示历史未采集，缺指标展示 `—` |
| T09 | 子进程先于浏览器 SSE 订阅结束 | 建立 SSE 后仍立即收到最终 `trace_update` 与 `run_finished` |
| T10 | 无后端、无数据库、无 API Key | 前端自动展示内置脱敏示例，禁用新会话并可正常导入/查看 |
| T11 | 导入含 `<img src=x onerror=alert(1)>` 的内容 | 全程按纯文本渲染，DOM 中无注入元素 |
| T12 | 会话含嵌套 `api_key`、Bearer Token 与本机绝对路径 | 历史详情、SSE、导出三处均完成脱敏 |

## 3. 阶段 4–7 审查与交付
- **阶段 4（`docs/check/04-review.md`）**：逐项核对 `docs/design/03`、`04`、`05` 与实际代码的一致性。
- **阶段 5（`docs/check/05-quality.md`）**：按 `frontend-spec.md`（P1–EL2）与后端安全/类型规约审查，确保 0 Blocker / 0 Critical。
- **阶段 6（`docs/check/06-test.md`）**：汇总 codebase、backend、frontend 全量测试、T01–T12 验收结果与行覆盖率（≥ 80%）。
- **阶段 7（`docs/check/07-delivery-summary.md`）**：附 `docs/screenshots/` 浏览器实测截图与作业五 5 项交付物核对表。
