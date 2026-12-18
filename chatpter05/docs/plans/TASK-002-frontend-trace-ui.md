# TASK-002：前端 Agent 对话轨迹图可视化应用

- **任务编号**：TASK-002
- **包含工作包**：WP-003
- **执行顺序**：第 2 批（依赖 TASK-001 API 契约）
- **负责角色**：前端开发

## 交付清单
1. `chatpter05/trace-viewer/frontend/` 工程脚手架（Vue 3 + TypeScript + Vite + Pinia + Element Plus + Vitest + ESLint）；
2. 核心模块与组件：
   - 统一类型定义 `src/types/trace.ts` 与多格式导入适配器 `src/adapters/`；
   - API 与 SSE 客户端 `src/api/traceApi.ts`；
   - 状态管理 `src/stores/traceStore.ts`；
   - 视图与组件：`TraceWorkbenchView.vue`、`SessionSidebar.vue`、`TraceTopBar.vue`、`SwimlaneTimeline.vue`、`EventStreamList.vue`、`DetailInspector.vue`、`ConversationView.vue`、`NewSessionDialog.vue`；
3. 前端单元测试（Vitest + Vue Test Utils）。

## 完成标准
- `vue-tsc --noEmit`、`npm run lint`、`npm run build`、`npm run test:coverage` 全部通过；
- 对齐参考图视觉层级与交互联动（泳道 ↔ 列表 ↔ 详情抽屉）。
