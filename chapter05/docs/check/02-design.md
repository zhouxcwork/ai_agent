# 阶段3A：架构设计复审与校验交付单（docs/check/02-design.md · v2）

> 本次校验已基于首轮第三方架构评审报告，完成 **2 项 Blocker、5 项 Critical、8 项 Major 及 5 项优化建议** 的全量修订与跨文档二次核对。

## 1. 评审问题闭环清单

| 类别 | 编号与要点 | 修订落点 | 状态 |
| :--- | :--- | :--- | :--- |
| 🔴 Blocker | B01：预生成 `traceId` 复用为 `runId` 并通过 `--trace-id` 注入子进程 | `02`、`04`、`DES-001`、`WP-001` | ✅ 已解决 |
| 🔴 Blocker | B02：`streamSimple` 外层记录 `pi.request_start`（同 `request_seq`），修正 TTFT 与总耗时起点 | `03`、`DES-001`、`WP-001` | ✅ 已解决 |
| 🟠 Critical | C01：明确 `turnIndex`/`stepIndex`/`requestSeq`/`turnCount`/`callCount` 唯一口径 | `03` | ✅ 已解决 |
| 🟠 Critical | C02：明确三表归并规则、`(trace_id, tool_call_id)` 关联、审批/拒绝独立处理与精确父子匹配 | `03` | ✅ 已解决 |
| 🟠 Critical | C03：单一权威审批语义 + CLI `--auto-approve` + 拒绝冲突组合 | `04`、`DES-001` | ✅ 已解决 |
| 🟠 Critical | C04：结构化 `stderr` 事件流、5 分钟终态缓存、首帧快照、`run_finished` 补 `waiting` | `02`、`04`、`DES-001` | ✅ 已解决 |
| 🟠 Critical | C05：全链路脱敏（入库/历史/SSE/导出）、监听 `127.0.0.1` + CORS 白名单、清理 `scope-definition.md` 本机路径 | `02`、`04`、`DES-001`、`scope-definition.md` | ✅ 已解决 |
| 🟡 Major | M01–M08：修正 `totalDurationMs`、拉齐 9 处跨文档契约、补旧库兼容/Mock去重、`endTimeMs: null`、真实比例泳道+标线热区、5 态降级矩阵与来源前缀 ID、前端导入校验与分段 `<mark>` 防 XSS | `01`、`03`、`04`、`05`、`WP/TASK/DES` | ✅ 已解决 |
| 🔵 优化 | O01–O05：明确 P0/P1/P2、短读事务单并发锁、详情页补结束时间与分项 Token、说明通用模板、固化 T01–T12 验收场景 | `README`、`02`、`05`、`DES-003`、`TASK-003` | ✅ 已解决 |

## 2. 跨文档一致性复核
- 文件完整性：✅ `_design-context`、`_module-split`、`_technical-decisions`、`01`~`05` 及 `WP-001~004`、`TASK-001~003`、`DES-001~003` 全部齐备。
- 契约一致性：✅ SSE 路径统一 `/api/sessions/runs/:runId/stream`；过滤状态统一 `laneFilters`/`statusFilter`/`turnFilter`；终态统一 `completed | waiting | error`；依赖包名修正为 `typebox`。
- 待确认清零：✅ 无遗留阻塞项，已具备进入阶段 3B 编码的条件。
