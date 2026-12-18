# 阶段0：范围定义（Scope Definition）

- **工程根目录**：`<project-root>/chatpter05`（已脱敏，不含本机绝对路径）
- **交付模式**：`--type=feature`、`--arch=monolith`
- **自定义目录参数（收敛至 `docs/`，保持 `trace-viewer/`）**：
  - `--requirements-dir`: `docs/requirements/`（1 份核心需求文档，7 项 FR + 4 项 NFR）
  - `--plans-dir`: `docs/plans/`（WP 工作包 + TASK 开发任务 + DES 任务设计）
  - `--design-dir`: `docs/design/`（系统级设计文档 01~05）
  - `--check-dir`: `docs/check/`（流水线状态看板与审查报告）
  - `--config-dir`: `docs/config/`（中间件配置模板）
  - `--deliver-dir`: `trace-viewer/`（`trace-viewer/backend/`、`trace-viewer/frontend/`、`trace-viewer/sample-traces/`）
- **被监控 Agent 目录**：`codebase/`（轻改造补齐模型正文与单步 Token 采集）
- **截图目录**：`docs/screenshots/`
- **不提交目录**：`skills/`（老师提供的技能包，已写入 `.gitignore`）
