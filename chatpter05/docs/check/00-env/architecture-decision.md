# 架构类型决策记录

- **决策日期**：2026-12-18
- **决策角色**：架构师（经用户确认）
- **架构类型**：`monolith`（单体应用架构：前后端同仓轻量单体）
- **技术栈确定**：
  - 被监控 Agent：`chatpter05/codebase`（Node.js 22 + TypeScript + `pi-agent-core` + `node:sqlite`）
  - 监控与轨迹聚合后端：`trace-viewer/backend`（Node.js 22 + TypeScript + 原生 `http`/`node:sqlite` + SSE）
  - 可视化前端：`trace-viewer/frontend`（Vue 3 + TypeScript + Vite + Pinia + Element Plus + Vitest）
- **决策依据**：项目聚焦单机本地 Agent 轨迹监控与可视化，无需微服务与外部数据库；全栈统一 TypeScript，原生 `node:sqlite` 零编译依赖直连 `platform.db`（WAL 只读模式），且前端可无缝降级读取静态脱敏快照，满足开箱即用与实时监控双场景。
