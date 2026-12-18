# WP-004：真实采样脱敏示例、审查与交付文档

## 1. 基本信息
- **工作包编号**：WP-004
- **关联需求**：FR-06、NFR-01、NFR-04
- **负责角色**：测试 + 运维/汇总
- **目标目录**：`chatpter05/trace-viewer/`、`chatpter05/docs/check/`、`chatpter05/docs/screenshots/`

## 2. 功能范围
1. **分阶段样本管理（解决 M07）**：
   - 阶段 3D 开发前先置入固定契约测试样本供前端研发与单测；
   - 阶段 7 在干净独立账本中本地实测运行最新对话（必含 `mock` 完整测试修复审批链路；配置 `DEEPSEEK_API_KEY` 时同步采集至少 1 条 `real`/`auto` 真模型多步轨迹），通过后端脱敏导出器写入 `trace-viewer/sample-traces/`。
2. 执行全量自动化测试（codebase + backend + frontend）与 T01–T12 确定性场景验证，输出 `docs/check/04-review.md`、`docs/check/05-quality.md`、`docs/check/06-test.md`。
3. 浏览器实测截取主轨迹页、详情抽屉、对话页与新会话运行态截图存入 `docs/screenshots/`，完成 `docs/check/07-delivery-summary.md` 与最终版 `chatpter05/README.md`。

## 3. 验收标准
- [ ] 作业五 5 项交付物（源码、README、脱敏示例、运行截图、说明文档）全部齐备；
- [ ] 自动化敏感词扫描 + 人工截图复核确认零 API Key / Token / 本机真实路径泄露；
- [ ] 离线无后端、无数据库、无 Key 状态下前端可完整演示。
