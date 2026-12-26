# 第六章作业｜用 Docker Compose 部署并验收 PI Agent

用一条 `docker compose up -d --build --wait` 命令启动 LiteLLM 模型网关、PI Agent HTTP 服务、Prometheus 与 Grafana 四个容器，完成真实 Agent 请求链路与端到端指标监控验收。

## 一、项目亮点与验收摘要

| 能力 | 实现情况 |
|---|---|
| 容器化部署 | Docker Compose 一键编排 4 服务，基于 `healthcheck` 按序就绪（`gateway → agent → prometheus → grafana`） |
| 模型网关 | LiteLLM 统一接入上游 DeepSeek，厂商密钥 `DEEPSEEK_API_KEY` 仅注入 `gateway` 容器 |
| Agent 执行 | PI SDK `1.5.0`（符合 `PI ≥0.87.x` 基线），支持同步执行、异步 `HTTP 202` 与 SSE（服务端推送事件）流式输出 |
| 可观测性 | Grafana 5 个监控面板自动装配、Prometheus 3 条告警规则、租户白名单低基数治理 |
| 运行可靠性 | 活跃任务与有界 LRU 终态缓存分离、JSONL 跨重启持久化、`AbortController` 优雅停机单终态落盘 |
| 安全加固 | `agent` 多阶段构建、非 root（`uid=1000`）、只读根文件系统、`no-new-privileges`、资源上限与日志轮转 |
| 自动化测试 | 离线单测 + 进程级集成测试 **`10/10` 通过**（零外部依赖） |
| 端到端验收 | 一键验收脚本 `./scripts/verify.sh` 全项通过，详细原始证据见 [check.md](check.md) |

![PI Agent & LiteLLM Gateway Overview](docs/grafana-overview.png)

## 二、快速启动与一键验收

### 1. 配置与启动

```bash
# 1. 基于模板创建本地 .env（已加入 .gitignore，不提交）
cp .env.example .env
# 编辑 .env，填入 DEEPSEEK_API_KEY、LITELLM_MASTER_KEY、GRAFANA_ADMIN_PASSWORD

# 2. 构建并启动四容器，等待全部服务健康
docker compose up -d --build --wait
docker compose ps
```

> 提示：若 BuildKit 直连 Docker Hub 遇到网络超时，可先执行 `docker pull node:22.19-slim`，再运行 `docker compose up -d --build --wait`。

### 2. 一键端到端验收与离线测试

```bash
# 一键端到端验收（需要 Bash、curl、Python 3；会发起真实模型请求）
# 自动检查 4 健康探针、3 Prometheus targets、3 告警规则、同步 60s 指标轮询、异步 202 + SSE 与安全隔离
./scripts/verify.sh

# 离线单元测试与进程级停机回归测试（首次运行需先 npm ci 安装依赖）
cd agent && npm ci && npm test && cd ..
```

<details>
<summary>展开查看手工分步验收命令（对照课程原题四步验收）</summary>

```bash
# 1. 检查四个宿主机健康探针
curl -fsS http://127.0.0.1:4000/health/liveliness
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:9090/-/healthy
curl -fsS http://127.0.0.1:8765/api/health

# 2. 验证网关直连、两个 /metrics 与 Prometheus targets
export LITELLM_MASTER_KEY="替换为你的本地网关密钥"
curl -fsS http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"用一句话说明什么是幂等"}],"max_tokens":512}'

curl -fsSL -H "Authorization: Bearer $LITELLM_MASTER_KEY" http://127.0.0.1:4000/metrics | head -n 20
curl -fsS http://127.0.0.1:8080/metrics | head -n 20
curl -fsS http://127.0.0.1:9090/api/v1/targets

# 3. 轮询等待网关直连样本进入 Prometheus（最多 60 秒）并记录基线
query_prom() {
  curl -fsSG --data-urlencode "query=$1" http://127.0.0.1:9090/api/v1/query \
    | python3 -c 'import json,sys; r=json.load(sys.stdin)["data"]["result"]; print(r[0]["value"][1] if r else "0")'
}
for i in $(seq 1 20); do
  BASE_GW=$(query_prom 'sum(litellm_proxy_total_requests_metric_total)')
  [ "${BASE_GW%.*}" -ge 1 ] && break
  sleep 3
done
BASE_AGENT=$(query_prom 'sum(agent_runs_total)')
echo "baseline: gateway=${BASE_GW}, agent=${BASE_AGENT}"

# 4. 仅向 Agent 发送一次请求，再轮询 60 秒确认两侧计数均超过基线
curl -fsS http://127.0.0.1:8080/v1/runs \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}'

for i in $(seq 1 20); do
  CUR_GW=$(query_prom 'sum(litellm_proxy_total_requests_metric_total)')
  CUR_AGENT=$(query_prom 'sum(agent_runs_total)')
  if [ "${CUR_GW%.*}" -gt "${BASE_GW%.*}" ] && [ "${CUR_AGENT%.*}" -gt "${BASE_AGENT%.*}" ]; then
    echo "verified: gateway=${BASE_GW}->${CUR_GW}, agent=${BASE_AGENT}->${CUR_AGENT}"
    break
  fi
  sleep 3
done
```

</details>

### 3. 停止服务

```bash
# 停止全部容器（保留 agent_data / prometheus_data / grafana_data 数据卷）
docker compose down
```

## 三、架构与调用关系

```mermaid
flowchart TD
    A["PI Agent (agent:8080)"] -->|POST /v1/chat/completions| G["LiteLLM 网关 (gateway:4000)"]
    G -->|转发请求（注入厂商 API Key）| M["上游模型 API (DeepSeek)"]
    P["Prometheus (prometheus:9090)"] -->|GET /metrics| A
    P -->|GET /metrics + Bearer Token| G
    F["Grafana (grafana:8765)"] -->|PromQL 查询| P
```

- 容器间通过 Compose 服务名通信：`http://gateway:4000`、`http://agent:8080`、`http://prometheus:9090`。
- 厂商密钥 `DEEPSEEK_API_KEY` **仅注入 `gateway`**；`agent` 与 `prometheus` 仅使用网关管理密钥 `LITELLM_MASTER_KEY`（四容器无 Postgres 本地作业模式）。

## 四、依赖版本与端口映射

| 服务 | 镜像 / 关键依赖 | 容器端口 | 宿主机默认地址 | 端口环境变量 |
|---|---|---:|---|---|
| `gateway` | `ghcr.io/berriai/litellm:main-stable@sha256:77a58296...`（`litellm 1.115.1`，`callbacks: ["prometheus"]`） | 4000 | `http://127.0.0.1:4000` | `GATEWAY_PORT` |
| `agent` | 自建镜像（`node:22.19-slim` + `@earendil-works/pi-* 1.5.0` + `prom-client 15.1.3`） | 8080 | `http://127.0.0.1:8080` | `AGENT_PORT` |
| `prometheus` | `prom/prometheus:v3.1.0`（数据卷 `prometheus_data`） | 9090 | `http://127.0.0.1:9090` | `PROMETHEUS_PORT` |
| `grafana` | `grafana/grafana:11.4.0`（数据卷 `grafana_data`） | 8765 | `http://127.0.0.1:8765` | `GRAFANA_PORT` |

四个端口均绑定在宿主机 `127.0.0.1`，可在 `.env` 中覆盖（如 `8765` 被占用可改 `GRAFANA_PORT=8766`）。Agent 行为参数支持 `AGENT_MODEL`（默认 `deepseek-flash`）、`AGENT_RUN_TIMEOUT_MS`（默认 `90000`）、`AGENT_MAX_MEMORY_RUNS`（默认 `1000`）、`ALLOWED_METRIC_TENANTS`（默认 `demo,default,staging,prod`）与 `AGENT_SHUTDOWN_GRACE_MS`（默认 `5000`）。

## 五、Agent 执行机制与生命周期

### HTTP 接口（[agent/src/index.ts](agent/src/index.ts)）

| 接口 | 说明 |
|---|---|
| `GET /health` | 返回 `200` 与当前逻辑模型名、网关地址 |
| `POST /v1/runs` | 默认同步执行（返回 `200`/`502`）；传入 `"async": true` 或 `?async=true` 立即返回 `HTTP 202` |
| `GET /v1/runs/{run_id}` | 查询实时活跃状态或历史终态（优先查活跃表与 LRU 缓存，未命中异步流式回查 `runs.jsonl`） |
| `GET /v1/runs/{run_id}/events` | SSE 事件流，实时推送 `status`、`delta`（模型流式增量）与 `done` 终态事件 |
| `GET /metrics` | 暴露 Prometheus 文本格式指标 |

### 运行状态生命周期

```mermaid
stateDiagram-v2
    [*] --> queued: POST /v1/runs (async=true, HTTP 202)
    [*] --> running: POST /v1/runs (同步模式)
    queued --> running: 开始调用模型
    running --> completed: 模型 stop 正常返回
    running --> failed: 模型 length/content_filter 或超时
    running --> failed: SIGTERM 停机宽限期耗尽
    completed --> [*]: 统一终态落盘 + 上报指标 + 发送 done
    failed --> [*]: 统一终态落盘 + 上报指标 + 发送 done
```

- **统一执行与终态入口**：同步与异步、正常完成、异常失败、超时及停机取消共用同一条 `executeAndRecord` 终态路径，确保每个 `run_id` 只落盘一次、只计一次指标。
- **严格停止原因校验**（[agent/src/agent.ts](agent/src/agent.ts)）：校验助手消息 `stopReason`，`length`（截断）与 `content_filter`（内容过滤）即使包含部分文本也一律判为 `failed`，不误计为成功。

## 六、可观测性与告警设计

### 指标与 Grafana 面板映射

| 面板 | 指标名（类型） | PromQL 查询 |
|---|---|---|
| 网关请求总数 | `litellm_proxy_total_requests_metric_total`（Counter） | `sum(litellm_proxy_total_requests_metric_total)` |
| 网关 Token 用量 | `litellm_total_tokens_metric_total`（Counter） | `sum(litellm_total_tokens_metric_total)` |
| Agent 运行次数 | `agent_runs_total`（Counter，标签 `status`, `tenant`） | `sum by (status, tenant) (agent_runs_total)` |
| Agent 运行耗时 | `agent_run_duration_ms`（Histogram，标签 `status`, `tenant`） | 累计均值 `sum(..._sum)/sum(..._count)` 与 `histogram_quantile(0.95, sum by (le) (..._bucket))` |
| Agent 实时并发 | `agent_runs_in_flight`（Gauge） | `sum(agent_runs_in_flight)` |

### 告警策略（[prometheus/alerts.yml](prometheus/alerts.yml)）

| 告警名称 | 触发条件 | 持续时间 | 级别 |
|---|---|---|---|
| `TargetDown` | `up == 0`（抓取目标不可达） | `1m` | `critical` |
| `AgentHighFailureRate` | 10 分钟失败率 `> 5%` 且样本数 `>= 20` | `5m` | `warning` |
| `AgentHighLatencyP95` | 10 分钟 P95 耗时 `> 15000ms` 且样本数 `>= 10` | `5m` | `warning` |

- **租户白名单防高基数**：`ALLOWED_METRIC_TENANTS` 外的任意租户在 Prometheus 标签中统一归并为 `other`，同时在 `runs.jsonl` 保留原始 `tenant` 供排障；启动时为白名单租户和 `other` 预初始化 `0` 值计数，避免首次失败无零值样本导致 `increase()` 漏计。
- **最小样本数与持续时间**：避免冷启动或偶发 1 次抖动触发误报。
- **分桶对齐告警阈值**：`agent_run_duration_ms` 显式包含 `15000ms` 分桶，消除 Prometheus 在 `10s–30s` 宽区间线性插值导致的 P95 误报。

## 七、工程设计与安全加固

| 设计决策 | 设计理由 |
|---|---|
| 活跃任务与终态缓存分离（[store.ts](agent/src/store.ts)） | `queued`/`running` 存于独立活跃表，绝不被历史 LRU 缓存淘汰 |
| 有界 LRU 缓存 + JSONL 异步逐行回查 | 限制常驻内存，支持跨容器重启查询历史运行记录，避免同步全量读盘阻塞事件循环 |
| `AbortController` 优雅停机（默认 5s 宽限期） | 收到 `SIGTERM` 后停收新请求，宽限期到期统一取消并落盘失败，避免同一 `run_id` 出现双终态 |
| 同步请求跳过 SSE 事件通道 | 同步调用方无法在返回前订阅 `/events`，跳过事件缓存与 60s 定时器以节省内存 |
| 容器最小权限与资源治理（[Dockerfile](agent/Dockerfile)、[docker-compose.yml](docker-compose.yml)） | 多阶段构建、`USER node`（`uid=1000`）、`read_only: true` + `tmpfs: [/tmp]`、`no-new-privileges:true`、4 容器统一 `mem_limit` 与 `json-file` 日志轮转（`10m × 3`） |
| 凭据隔离 | `.gitignore` 与 `.dockerignore` 排除 `.env`；Prometheus 启动时以 `umask 077` 生成 `/tmp/gateway_token`（权限 `0600`），宿主机与仓库无明文密钥 |

## 八、设计边界与已知限制

- **单实例定位**：本方案面向本地 Docker Compose 单实例部署与验收，内存态活跃任务与 SSE 通道不跨多副本共享。
- **日志扫描查询**：缓存未命中时通过异步流式扫描 `runs.jsonl` 回查历史记录；若长期运行产生百万级记录，应升级为 SQLite 或外部数据库。
- **非优雅中断**：收到 `SIGTERM`/`SIGINT` 时会在宽限期内优雅落盘；若宿主机断电或进程被 `SIGKILL` 强杀，尚未进入终态的活跃任务无法自动恢复。
