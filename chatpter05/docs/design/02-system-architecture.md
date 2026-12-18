# 02. 系统架构设计（02-system-architecture.md）

> 修订版（已解决评审 B01、C04、C05、O02）。

## 1. 总体架构图

```mermaid
flowchart LR
    subgraph Browser["前端工作台（Vue 3 + Pinia + Element Plus · 127.0.0.1:5173）"]
        UI_SB[SessionSidebar<br/>会话列表 / 新会话 / 导入]
        UI_TL[SwimlaneTimeline<br/>输入·模型·工具三泳道]
        UI_EV[EventStreamList<br/>调用流时间线]
        UI_IN[DetailInspector<br/>概述·预览·原始内容·计时]
        UI_CV[ConversationView<br/>对话还原视图]
        Store[(Pinia traceStore)]
        Adapter[前端本地导入适配器<br/>Schema校验 + JSON/JSONL]
    end

    subgraph Backend["监控与聚合后端（Node.js 22 + TS · 127.0.0.1:3100）"]
        API[HTTP / SSE Server<br/>CORS白名单 + 并发锁]
        Runner[SessionRunner<br/>预生成traceId + 结构化事件流]
        Agg[CodebaseTraceReader<br/>只读短事务三表一致聚合]
        San[TraceSanitizer<br/>全链路路径与密钥脱敏]
    end

    subgraph Agent["被监控 Agent（chatpter05/codebase）"]
        CLI[src/cli.ts agent<br/>--trace-id / --event-stream / --auto-approve]
        DB[(data/platform.db<br/>trace_events / audit_records / approvals)]
    end

    Samples[(trace-viewer/sample-traces/*.json<br/>脱敏示例快照)]

    UI_SB & UI_TL & UI_EV & UI_IN & UI_CV <--> Store
    Store <-->|REST + SSE /api| API
    Store <--> Adapter
    API --> Runner & Agg
    Runner & Agg --> San
    Runner -->|spawn + 注入traceId| CLI
    CLI -->|结构化事件 stderr| Runner
    CLI -->|WAL 写入| DB
    Agg -->|WAL 只读短事务| DB
    Agg -->|合并/离线兜底| Samples
```

## 2. 核心运行链路

### 2.1 确定性 `traceId` 与实时监控链路（解决 B01、C04、O02）
1. 用户在前端提交 `POST /api/sessions/run`，后端校验参数与并发锁（首版最多 1 个活跃运行），**提前生成唯一 `traceId`** 并复用为 `runId`。
2. `SessionRunner` 启动子进程：
   `node --import tsx src/cli.ts agent "<prompt>" --trace-id <traceId> --decider <mode> --event-stream [--task <taskId> | --no-route] [--auto-approve]`
3. **双源结构化采集**：
   - 子进程在 `--event-stream` 下将模型文本增量与终态结构化事件以单行 JSON（带固定前缀 `__TRACE_EVT__:`）写入 `stderr`，避免与 `stdout` 的最终 JSON 报告混杂；
   - `SessionRunner` 每 350ms 通过 `CodebaseTraceReader` 在只读短事务中按确定的 `traceId` 读取 `trace_events` + `audit_records` + `approvals` 三表一致快照，经 `TraceSanitizer` 脱敏后比对快照哈希，仅在变化时广播 `trace_update`；
   - 子进程退出后强制执行一次最终三表一致性读取，依据 `run.finished.stop_code`（结合退出码）确定最终 `status`（`completed` / `waiting` / `error`），推送 `run_finished` 并在内存中保留终态缓存 5 分钟供晚订阅读取。

### 2.2 全链路脱敏与本地安全边界（解决 C05）
- **监听隔离**：后端仅绑定 `127.0.0.1:3100`，严格限制 CORS Origin 仅允许本机 Vite 端口，校验 `taskId` 白名单。
- **全链路脱敏**：`TraceSanitizer` 不仅用于导出，还统一拦截入库预览、历史详情接口、SSE 推送与导出；递归清洗 `authorization`/`api_key`/`password`/`secret`/`token` 等字段及 macOS/Linux/Windows 绝对路径；流式 `text_delta` 经短滑动窗口缓冲过滤跨 chunk 密钥片段。
- **离线可交付**：前端在构建期静态打包 `trace-viewer/sample-traces/*.json`，支持 5 种环境状态平滑降级（详见 `05-frontend-design.md`）。
