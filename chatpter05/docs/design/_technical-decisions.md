# 技术决策清单（_technical-decisions.md）

| 编号 | 类别 | 决策项 | 选定方案 | 理由与取舍 |
| :--- | :--- | :--- | :--- | :--- |
| TD-01 | 架构形态 | 单体 vs 微服务 | 轻量单体（`monolith`） | 单机开发与演示工具，避免不必要的基础设施复杂度 |
| TD-02 | 后端框架 | Node.js 原生 HTTP vs Express/FastAPI | Node.js 22 + TypeScript + 原生 `node:http` + `node:sqlite` | 与 `codebase` 和前端统一 TS 技术栈；原生 `node:sqlite` 零 C++ 编译依赖，零额外第三方运行时依赖 |
| TD-03 | 前端框架 | Vue 3 + TS + Vite + Pinia + Element Plus | 严格对齐 `frontend-spec.md` | 满足 `software-delivery-frontend` 规范与质量审查条款 |
| TD-04 | 时间轴渲染 | 自研 SVG/Flex 泳道组件 vs 重量级甘特库 | 自研响应式百分比泳道组件 | 精确复刻参考图三泳道（输入/模型/工具）极简视觉与点击联动，零黑盒样式冲突 |
| TD-05 | 实时推送 | SSE vs WebSocket | SSE（Server-Sent Events） | 监控推送为服务端到前端单向流，协议简单、天然重连、易于代理和单测 |
| TD-06 | 数据采集策略 | 改造复制后的 `chatpter05/codebase` | 复制 `project3/v2` 后仅做最小增量打点 | 不污染用户原始 `ai_agents` 仓库；同时补齐模型正文预览、TTFT 与单步 Token 缺口 |
| TD-07 | 离线可移植性 | 仅连本地 DB vs DB + 静态示例双源 | 后端自动合并 `platform.db` + `sample-traces/`；前端无后端时自动降级加载静态示例 | 本地可真跑监控，评阅老师零配置也能看到完全一致的真实轨迹 |
| TD-08 | 安全与脱敏 | 密钥管理与全链路脱敏 | 密钥仅走环境变量；`TraceSanitizer` 覆盖入库预览、历史详情、SSE 推流与导出全链路，后端仅监听 `127.0.0.1` 并校验 CORS 白名单 | 100% 满足作业五「不得暴露敏感信息」与 NFR-01 |
| TD-09 | 端口与代理 | 本地开发端口 | 后端默认 `3100`；前端 Vite `5173` 并配置 `/api` 代理至 `http://127.0.0.1:3100` | 符合 `frontend-spec.md` P2 规范，避免跨域与硬编码地址 |
