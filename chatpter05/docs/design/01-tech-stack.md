# 01. 技术栈规范（01-tech-stack.md）

> 遵循 `frontend-spec.md` P1 要求：所有 `package.json` 必须锁定精确依赖版本，禁止使用 `*` 或 `latest`。

## 1. 运行环境要求
- **Node.js**：`>= 22.19.0`（提供稳定版内置 `node:sqlite` 与原生 `fetch`）
- **包管理器**：`npm`（配套 `package-lock.json`）

## 2. 被监控 Agent（`chatpter05/codebase`）
- 沿用 `project3/v2` 锁定依赖：
  - `@earendil-works/pi-agent-core` / `@earendil-works/pi-ai` / `@earendil-works/pi-coding-agent`：`0.87.1`
  - `commander`、`typebox`、`yaml`、`tsx`、`typescript`、`vitest`

## 3. 后端监控服务（`trace-viewer/backend`）
- **运行时依赖**：零外部第三方依赖（全部使用 Node.js 22 内置 `node:http`、`node:sqlite`、`node:child_process`、`node:fs`、`node:path`、`node:crypto`）
- **开发与测试依赖（精确锁定）**：
  - `typescript`: `5.8.3`
  - `tsx`: `4.19.3`
  - `@types/node`: `22.15.3`
  - `vitest`: `3.1.2`
  - `@vitest/coverage-v8`: `3.1.2`

## 4. 前端可视化应用（`trace-viewer/frontend`）
- **核心依赖（精确锁定）**：
  - `vue`: `3.5.13`
  - `pinia`: `3.0.2`
  - `element-plus`: `2.9.9`
  - `@element-plus/icons-vue`: `2.3.1`
- **构建与质检依赖（精确锁定）**：
  - `vite`: `6.3.2`
  - `@vitejs/plugin-vue`: `5.2.3`
  - `typescript`: `5.8.3`
  - `vue-tsc`: `2.2.8`
  - `vitest`: `3.1.2`
  - `@vitest/coverage-v8`: `3.1.2`
  - `@vue/test-utils`: `2.4.6`
  - `happy-dom`: `17.4.4`
  - `eslint`: `9.25.1`
  - `eslint-plugin-vue`: `10.0.0`
  - `typescript-eslint`: `8.31.0`
  - `@eslint/js`: `9.25.1`
  - `globals`: `16.0.0`
