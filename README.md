# 极客时间 AI Agent 训练营 · 课后作业仓库

收录训练营各次课程的实战作业。各作业提供源码、运行说明和验收方式，按各自目录安装依赖。

## 作业索引

| # | 作业 | 课程单元 | 状态 | 入口 |
|---|---|---|---|---|
| 1 | **Mini LLM Gateway**：OpenAI 协议兼容的 LLM 网关——同一 DeepSeek 供应商经 Anthropic Messages / OpenAI Responses 双协议接入（适配器模式），档位路由、SSE 流式、结构化输出、Prompt 版本管理、Token/延迟可观测、指数退避与按模型限流 | week01 | ✅ | [`mini_llm_gateway/`](mini_llm_gateway/README.md) |
| 2 | **工具治理框架 · 转账工具**：在课程治理框架上新增 transfer 工具，跑通参数校验 → 业务预检 → 权限判断 → 人工审批 → 超时处理 → 结果脱敏 → 审计追踪全链路；附幂等去重、并发一致性、租户隔离、错误码语义等加固 | week02 | ✅ | [`governance/`](governance/README.md) |
| 3 | **Guarded Harness**：基于 smolagents 1.26.0（不改核心源码）为 ToolCallingAgent 外挂可恢复护栏——门禁（参数/重复）、沙箱（路径逃逸/命令白名单/进程组）、审批挂起与工程侧代执行、检查点跨进程恢复、审计链、程序侧完成验收；真模型跑通测试修复与代码理解两类任务 | week03 | ✅ | [`guarded_harness/`](guarded_harness/README.md) |
| 4 | **项目长期记忆与混合检索**：pi 跨会话读写项目记忆，基于 LlamaIndex 比较向量、BM25 关键词与 RRF 混合检索，并验证更新语料后的引用 | 第四章 | ✅ | [作业四总览](chapter04/README.md) |
| 5 | **Agent 对话轨迹图可视化系统**：遵循 `software-delivery` 流程构建的三泳道轨迹可视化工作台（Node.js 22 零第三方依赖聚合后端 + Vue 3 前端 + Codebase Agent 采集增强），支持总时长/轮次/调用明细/TTFT/吞吐量/父子关系、离线免密钥演示与同库隔离实时监控 | 第五章 | ✅ | [`chatpter05/`](chatpter05/README.md) |

作业要求原文档（课程下发，存于 [`assignments/`](assignments/)）：[作业一](<assignments/AI Agent 全栈工程师训练营-作业一.md>) · [作业二](<assignments/AI Agent 全栈工程师训练营-作业二.md>) · [作业三](<assignments/AI Agent 全栈工程师训练营-作业三.md>) · [作业四](<assignments/AI Agent 全栈工程师训练营-作业四.md>) · [作业五](<assignments/AI Agent 全栈工程师训练营-作业五/AI Agent 全栈工程师训练营-作业五.md>)

作业一的一键验收（需先启动网关）：

```bash
cd mini_llm_gateway
uv run --extra dev pytest                # 单测 + 集成测试（123 项）
uv run python scripts/verify_gateway.py  # 交付验收：19 项功能点
```

作业二的一键验收：

```bash
cd governance
python -m pip install -r requirements.txt   # pydantic + pytest
python -m pytest tests/ -v                  # 官方验收 5 项 + 加固 7 项（共 12 项）
python tool_governance_demo.py              # 离线演示：审批 CONFIRM、账号脱敏、审计日志
```

作业三的一键验收：

```bash
cd guarded_harness
uv sync --locked --extra dev     # smolagents==1.26.0（固定版本，未改核心源码）
uv run python -m pytest -q       # 作业测试集：六个测试文件 105 项（上游 smolagents 自带测试不计入）
```

真模型运行（审批/恢复跨进程操作）与运行记录见 [`guarded_harness/records/`](guarded_harness/records/)。

作业四的离线测试、真实模型复跑入口和两题证据见 [作业四总览](chapter04/README.md)。

作业五的快速验收（免密钥离线演示，Node.js `>= 22.19.0`）：

```bash
cd chatpter05
npm --prefix trace-viewer/frontend ci
npm --prefix trace-viewer/frontend run build
npm --prefix trace-viewer/frontend run preview   # 打开 http://127.0.0.1:4173/
```

全量自动化测试（21 文件 / 136 项）与完整模式运行说明见 [`chatpter05/README.md`](chatpter05/README.md)。

## 仓库约定

- **作业独立自包含**：各项目目录自带所需依赖配置、README 和验收入口
- [`CONTEXT.md`](CONTEXT.md)：领域术语表（档位、路由目标、协议适配器等概念的权威定义），随作业演进持续沉淀
- [`docs/adr/`](docs/adr/)：架构决策记录（15 篇：SQLite 选型、模板版本不可变、双协议适配、退避语义、错误分段等）
- [`AGENTS.md`](AGENTS.md)：面向 AI 协作的仓库说明（目录、命令、约定）
