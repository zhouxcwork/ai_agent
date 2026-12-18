# TASK-003：本地实测采样、全量审查与交付汇总

- **任务编号**：TASK-003
- **包含工作包**：WP-004
- **执行顺序**：第 3 批（依赖 TASK-001、TASK-002）
- **负责角色**：架构师（阶段 4/5）+ 测试（阶段 6）+ 运维/汇总（阶段 7）

## 交付清单
1. 使用干净账本本地实测运行最新对话（必含 `mock` 完整链路；本地有 `DEEPSEEK_API_KEY` 时同步采样 `real`/`auto` 真模型链路），脱敏导出至 `trace-viewer/sample-traces/`；
2. 固化并通过 `DES-003` 中的 **T01–T12 确定性验收测试**；
3. 审查与测试报告：`docs/check/04-review.md`、`docs/check/05-quality.md`、`docs/check/06-test.md`、`docs/check/07-delivery-summary.md`；
4. 浏览器实测运行截图（`docs/screenshots/`）与最终版 `README.md` / 设计说明文档。

## 完成标准
- T01–T12 全部通过，行覆盖率 ≥ 80%，所有硬门禁 100% 通过；
- 自动化扫描 + 人工核验截图确认零敏感信息与本机真实路径泄露；
- 脱敏示例在无后端/无 DB/无 Key 环境下可独立完整演示。
