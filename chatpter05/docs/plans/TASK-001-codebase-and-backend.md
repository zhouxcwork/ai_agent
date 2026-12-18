# TASK-001：Codebase 轨迹补齐与后端监控服务

- **任务编号**：TASK-001
- **包含工作包**：WP-001、WP-002
- **执行顺序**：第 1 批（前置依赖：阶段 3A 系统设计完成）
- **负责角色**：后端开发

## 交付清单
1. `chatpter05/codebase/config/platform.yaml` 与 `tasks.yaml` 自包含路径调整；
2. `chatpter05/codebase/src/pi/agent-runner.ts` 轨迹事件补齐（`pi.first_token`、`pi.message_end` 内容预览与单步 token）；
3. `chatpter05/trace-viewer/backend/`：Node.js + TypeScript 监控与轨迹聚合后端（SQLite 三表聚合、子进程启动 + SSE 实时推送、脱敏导出、静态样本兜底）；
4. 后端单元测试（Vitest）。

## 完成标准
- `codebase` 既有测试全绿；
- 后端 `npm test`、`npm run typecheck`、`npm run build` 全绿，覆盖率 ≥ 80%。
