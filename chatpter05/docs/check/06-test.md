# 阶段6：测试执行、覆盖率与 T01–T37 验收报告（docs/check/06-test.md · 终审 V4 最终版）

> 本报告严格区分验证层级（单元测试 / 集成测试 / 隔离 E2E / 浏览器人工验收），不以单一工具函数测试替代整条业务链路验收。

## 1. 自动化测试与覆盖率汇总

| 模块 | 测试文件数 | 通过用例数 | 行覆盖率 | 分支覆盖率 | 结果 |
| :--- | :---: | :---: | :---: | :---: | :---: |
| `codebase` | 14 | 98 / 98 | — | — | ✅ 通过 |
| `trace-viewer/backend` | 3 | 22 / 22 | **86.33%** | **75.45%** | ✅ 通过 |
| `trace-viewer/frontend` | 4 | 17 / 17 | **82.17%** | **66.31%** | ✅ 通过 |
| **合计** | **21** | **137 / 137** | **≥ 80%** | **达标** | ✅ **100% 全绿** |

## 2. T01–T37 验收矩阵与验证层级

| 编号 | 验收场景 | 验证层级 | 验证位置 | 结果 |
| :--- | :--- | :--- | :--- | :---: |
| T01–T04 | 1 轮 8 调用、并行不放大总时长、TTFT 起点与生成耗时、仅工具调用 | 单元测试 | `backend/tests/aggregator.test.ts` | ✅ |
| T05–T08 | Mock 去重、审批与执行分离、`waiting` 终态、旧库兼容 `—` | 单元测试 | `backend/tests/aggregator.test.ts` | ✅ |
| T09, T14 | 晚订阅终态快照与重连 `liveStreamText` 恢复 | 集成测试 | `backend/tests/runner_and_server.test.ts` | ✅ |
| T10 | 无后端/无 DB/无 Key 自动降级静态示例 | 单元测试 + 浏览器验收 | `frontend/tests/store_and_components.spec.ts` | ✅ |
| T11 | HTML 标签按纯文本渲染防 XSS | 单元测试 + 浏览器验收 | `frontend/tests/importAdapter.spec.ts` & `store_and_components.spec.ts` | ✅ |
| T12, T16, T21 | 嵌套密钥、多平台路径及已覆盖模式的全切分位置 / 逐字符流式脱敏零泄露 | 单元测试 | `backend/tests/sanitizer.test.ts` | ✅ |
| T13 | `--` 开头提示词经选项终止符隔离 | 单元测试 + 隔离 E2E | `backend/tests/runner_and_server.test.ts` | ✅ |
| T15 | 自动审批与跨运行复用审批状态与计数 | 单元测试 | `backend/tests/aggregator.test.ts` | ✅ |
| T17 | 全部内置静态示例 `callCount === model + tool` 数量 | 单元测试 | `frontend/tests/components_extra.spec.ts` | ✅ |
| T18, T19 | 排序后 `stepIndex` 按时间连续递增、同毫秒 Mock 精确绑定父节点 | 单元测试 | `backend/tests/aggregator.test.ts` | ✅ |
| T20 | 离线导入含敏感字段与本机路径 JSON 后展示与重新导出均完成脱敏 | 单元测试 | `frontend/tests/importAdapter.spec.ts` | ✅ |
| T22 | 上游模型返回 `stop_reason='error'` 时模型步与会话均为 `error` | 单元测试 + 代码修复 | `codebase/src/pi/agent-runner.ts` & `backend/tests/aggregator.test.ts` | ✅ |
| T23 | 非布尔类型 `autoApprove` 返回 400；非白名单 Origin 返回 403；非 JSON 返回 415 | 集成测试 | `backend/tests/runner_and_server.test.ts` | ✅ |
| T24, T31 | 真实模拟 `spawn()` 同步启动异常抛出 `SPAWN_FAILED`、释放并发锁 `activeRunId`，且后续正常任务可立即启动并完成 | 集成测试 + E2E | `backend/src/runner.ts` & `runner_and_server.test.ts` | ✅ |
| T25, T26, T27, T28 | **同一后端服务 + 同一 `platform.db`** 连续运行 2 次 `fix-session`（均 21 调用 `COMPLETED`）与 2 次 `understand-login`（均 18 调用 `COMPLETED`），通过 `--fresh-run` 与隔离工作区彻底消除跨运行干扰，原始 `codebase/samples/` 零修改 | 隔离 E2E 测试 | `backend/tests/runner_and_server.test.ts` | ✅ |
| T29, T30 | 带空格环境变量赋值（`DEEPSEEK_API_KEY = FAKE_VALUE` / 引号值）及含空格 JSON 密码（`{"password":"FAKE VALUE"}`）逐字符与全切分点流式脱敏，输出严格等于 `sanitizeString(full)` 且任意分片零泄露 | 单元测试 | `backend/tests/sanitizer.test.ts` | ✅ |
| T32 | 自由问答模式（`--no-route`）强制以只读角色 `--roles viewer` 运行，禁止修改原始 `samples/` | 单元测试 + 代码约束 | `backend/src/runner.ts` & `runner_and_server.test.ts` | ✅ |
| T33 | 策略拒绝（`policy_decision/deny`）的工具标记 `executed: false` 且不计入实际调用次数 `callCount` | 单元测试 | `backend/src/aggregator.ts` & `aggregator.test.ts` | ✅ |
| M04 | 前端快速切换会话时丢弃过期异步响应，实时 SSE 更新仅刷新当前选中的运行会话 | 单元测试 | `frontend/tests/store_and_components.spec.ts` | ✅ |
| T34 | **同一服务 + 同一 `platform.db`** 连续发起人工审批会话 A/B 与自动审批会话 C：三者审批单 ID 互不相同，A/B 原审批单保持 `pending`，C 仅消费自身审批单并完成 21 次调用 | 隔离 E2E 测试 | `backend/tests/runner_and_server.test.ts` | ✅ |
| T35 | 含转义引号/反斜杠的敏感 JSON（`{"password":"FAKE\" TAIL"}`）、引号环境变量与中文路径在普通脱敏与逐字符流式脱敏下均完整清理 | 单元测试 | `backend/tests/sanitizer.test.ts` | ✅ |
| T36 | 运行会话 A 推流期间切换到历史会话的「对话」页，不展示会话 A 的实时流式文本与状态；切回会话 A 后正常展示 | 组件单元测试 | `frontend/tests/store_and_components.spec.ts` | ✅ |
| T37 | 普通无空格中文文本逐字符输入时在 `flush()` 之前即持续产生安全增量，且最终输出与原文一致 | 单元测试 | `backend/tests/sanitizer.test.ts` | ✅ |
| P1/P2 优化 | 作业三 JSONL 沙箱/策略拒绝归类为 `tool/error/executed=false` 且不计入 `callCount`，缺失耗时展示为「未知」；脱敏器 >20 层深层嵌套截断为 `[truncated: max depth exceeded]`；时间轴动态刻度与列表防重叠经 1440×900 浏览器复验 | 单元测试 + 浏览器验收 | `importAdapter.spec.ts` / `sanitizer.test.ts` / `docs/screenshots/` | ✅ |
