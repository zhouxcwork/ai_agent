# 阶段4：设计符合性审查报告（docs/check/04-review.md · 终审修复版）

## 1. 审查结论
- **符合率**：100%（已闭环独立终审报告中的全部 Blocker、Critical、Major 问题）
- **审查范围**：`codebase/` 增量改造、`trace-viewer/backend/`、`trace-viewer/frontend/` 及 `trace-viewer/sample-traces/`。

## 2. 逐项核对清单

| 审查项 | 设计与终审依据 | 实际实现核对 | 结论 |
| :--- | :--- | :--- | :---: |
| 确定性 `traceId` 与 `--` 提示词隔离 | `02`、`04`、B01、R01 | `runner.ts` 预生成 `traceId` 复用为 `runId`，`buildCliArgs` 将 `--` 置于 prompt 之前；`cli.ts` 支持 `--trace-id`、`--auto-approve`、`--event-stream` | ✅ 通过 |
| 模型 TTFT 起点与失败状态判定 | `03`、B02、C03 | `agent-runner.ts` 包装 `streamSimple` 提前打点 `pi.request_start`；判定 `COMPLETED` 前显式检查最后一条模型消息 `stopReason === 'error' | 'aborted'`，并在 `aggregator.ts` 侧双重兜底 | ✅ 通过 |
| 轮次、连续步骤编号与精确父子关联 | `03`、C01、C02、M02、M03 | `aggregator.ts` 排序后按 `turnIndex` 重算连续 `stepIndex`（1..N）；Mock 工具优先按 `mock:<task>:<stepIdx>:<callIdx>` 精确绑定父节点，避免同毫秒错绑 | ✅ 通过 |
| 隔离工作区与原始样本只读保护 | B02、M05 | `codebase/samples/` 已恢复原始缺陷基线（`demo-app` 7 测 4 过 3 败）；`runner.ts` 每次任务自动复制到 `codebase/workspaces/<traceId>/` 并以 `--dir` 隔离运行 | ✅ 通过 |
| 严格审批校验、Origin 白名单与并发锁 | `04`、C04、C05、M04 | `runner.ts` 校验 `autoApprove` 严格为布尔值、前端默认 `false`、`spawn` 异常立即释放锁且子进程仅传最小环境变量；`server.ts` 对非白名单 `Origin` 返回 `403`、非 JSON 返回 `415` | ✅ 通过 |
| 前后端共用脱敏与零泄露流式脱敏 | `02`、C01、C02 | `StreamingSanitizer` 改为边界感知闭合前不提前替换；前端通过 `src/utils/sanitizer.ts` 复用同一脱敏实现，覆盖导入与离线导出全链路 | ✅ 通过 |
| 契约样本与独立单测夹具 | B01、M01、M06 | `01-contract-demo.json` 修正 `callCount: 7`；实测样本按隔离工作区重采样并明确命名为 `02-mock-run-fix-session.json` / `03-mock-run-understand-login.json`；前端单测使用独立 `tests/fixtures/contractSession.ts` | ✅ 通过 |
