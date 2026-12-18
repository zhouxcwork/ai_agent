# 功能模块拆分清单（_module-split.md）

遵循“按业务域聚合”原则，将系统划分为 4 个清晰模块：

| 模块标识 | 模块名称 | 覆盖需求 | 物理路径 | 核心职责 |
| :--- | :--- | :--- | :--- | :--- |
| `mod-collector` | 轨迹采集增强模块 | FR-01, FR-03, FR-04 | `chatpter05/codebase/` | 补齐 `pi-agent-core` 首 Token 时间戳、模型正文/思考预览、单步 Token 落库；自包含配置 |
| `mod-monitor` | 监控与账本聚合模块 | FR-01, FR-05, FR-06, NFR-01 | `chatpter05/trace-viewer/backend/` | 只读聚合 `platform.db` 三表、子进程启动 codebase、SSE 实时推流、脱敏导出与静态示例兜底 |
| `mod-visualizer` | 轨迹可视化工作台模块 | FR-01~FR-07, NFR-02 | `chatpter05/trace-viewer/frontend/` | 三泳道时间轴、调用流列表、详情抽屉、对话还原视图、新会话弹窗、本地 JSON/JSONL 导入 |
| `mod-samples` | 脱敏示例与交付模块 | FR-06, NFR-01, NFR-04 | `chatpter05/trace-viewer/sample-traces/` | 存放最新本地实测并脱敏的标准轨迹 JSON 示例，支撑无 Key/无后端开箱演示 |
