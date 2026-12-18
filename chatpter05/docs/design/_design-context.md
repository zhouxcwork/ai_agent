# 系统设计协调上下文（_design-context.md）

## 1. 需求事实表（唯一事实来源）

### 1.1 业务功能清单
| 功能编号 | 功能名称 | 概述 | 类型 |
| :--- | :--- | :--- | :--- |
| FR-01 | 会话总览指标 | 展示总运行时长、轮次、调用总次数、Token 汇总 | 新增 |
| FR-02 | 三泳道时间轴总览 | 输入/模型/工具三泳道等比渲染、高亮联动与缩放 | 新增 |
| FR-03 | 调用流时间线列表 | 按时间顺序展示所有调用、开始时间、耗时、摘要、父子层级 | 新增 |
| FR-04 | 右侧详情抽屉 | 概述/预览/原始内容、思考折叠、入参出参、毫秒级请求计时 | 新增 |
| FR-05 | 对话视图与实时新会话 | 对话/轨迹双页签；发起 codebase 新会话并 SSE 实时监控 | 新增 |
| FR-06 | 多源数据接入与离线示例 | 直连 `platform.db`、导入 JSON/JSONL、脱敏示例兜底 | 新增 |
| FR-07 | 搜索与多维筛选 | 按关键词、泳道类型、状态过滤轨迹节点 | 新增 |

### 1.2 核心领域实体
- `TraceSession`：一次完整对话轨迹（含总时长、轮次、调用数、来源、状态、事件列表）
- `TraceEvent`：单次调用或节点（输入 / 模型 / 工具 / 审批，含精确起止时间、持续时长、父子 ID、内容预览、计时指标、原始载荷）
- `ActiveRun`：正在执行中的 codebase 子进程会话状态（`runId`、`traceId`、SSE 事件流）

## 2. 技术决策摘要
- 架构形态：单体轻架构（`monolith`），前后端分离进程但同仓交付，无外部数据库依赖。
- 后端运行时：Node.js 22 + TypeScript + 原生 `node:http` + 原生 `node:sqlite`（WAL 只读直连 `codebase/data/platform.db`）。
- 前端技术栈：Vue 3 + TypeScript（`strict: true`）+ Vite + Pinia + Element Plus + Vitest + ESLint。
- 实时追踪协议：SSE（Server-Sent Events），端口默认后端 `3100`、前端 Vite `5173`（`/api` 代理转发至 `3100`）。

## 3. 跨文档引用索引
- **源数据库表**（`03-data-model-design.md`）：`trace_events`、`audit_records`、`approvals`（位于 `codebase/data/platform.db`）
- **统一 DTO 模型**（`03-data-model-design.md`）：`TraceSession`、`TraceSummary`、`TraceEvent`、`TraceMetrics`、`ConversationMessage`
- **REST & SSE 端点**（`04-api-design.md`）：
  - `GET /api/health`
  - `GET /api/sessions`
  - `GET /api/sessions/:id`
  - `GET /api/sessions/:id/export`
  - `POST /api/sessions/run`
  - `GET /api/sessions/runs/:runId/stream`
  - `GET /api/tasks`
- **前端路由与主视图**（`05-frontend-design.md`）：`/` → `TraceWorkbenchView.vue`

## 4. 文档生成进度看板
| 文档 | 状态 | 说明 |
| :--- | :--- | :--- |
| `_module-split.md` | ✅ 已完成 | 4 大功能模块边界 |
| `_technical-decisions.md` | ✅ 已完成 | 选型、命名、安全与部署决策 |
| `01-tech-stack.md` | ✅ 已完成 | 版本锁定清单 |
| `02-system-architecture.md` | ✅ 已完成 | 架构图与实时监控数据流 |
| `03-data-model-design.md` | ✅ 已完成 | SQLite 源表映射与领域 DTO |
| `04-api-design.md` | ✅ 已完成 | 完整 REST + SSE 契约 |
| `05-frontend-design.md` | ✅ 已完成 | 页面布局、泳道算法与组件契约 |
