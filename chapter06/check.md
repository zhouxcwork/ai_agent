# 第六章作业验收记录（check.md）

- **验收日期**：2026-12-25
- **运行环境**：macOS（Docker Engine `29.7.2`、Compose V2、本地 `.env` 仅运行时注入，本文已脱敏，不含任何密钥值）

---

## 一、启动与四个容器健康状态

执行 `docker compose up -d --build` 按 `gateway → agent → prometheus → grafana` 顺序启动，四容器全部进入 `healthy`：

```text
NAME                     IMAGE                                 SERVICE      STATUS                    PORTS
chapter06-agent-1        chapter06-agent                       agent        Up 27 seconds (healthy)   127.0.0.1:8080->8080/tcp
chapter06-gateway-1      ghcr.io/berriai/litellm:main-stable   gateway      Up 38 seconds (healthy)   127.0.0.1:4000->4000/tcp
chapter06-grafana-1      grafana/grafana:11.4.0                grafana      Up 16 seconds (healthy)   127.0.0.1:8765->8765/tcp
chapter06-prometheus-1   prom/prometheus:v3.1.0                prometheus   Up 21 seconds (healthy)   127.0.0.1:9090->9090/tcp
```

四个宿主机健康探针均返回 HTTP 200：

| 入口 | 实测响应 |
|---|---|
| `GET http://127.0.0.1:4000/health/liveliness` | `"I'm alive!"` |
| `GET http://127.0.0.1:8080/health` | `{"status":"ok","model":"deepseek-flash","gateway":"http://gateway:4000"}` |
| `GET http://127.0.0.1:9090/-/healthy` | `Prometheus Server is Healthy.` |
| `GET http://127.0.0.1:8765/api/health` | `{"database":"ok","version":"11.4.0","commit":"b58701869e1a11b696010a6f28bd96b68a2cf0d0"}` |

---

## 二、网关直连、指标端点与 Prometheus Targets

1. **网关直连 `POST /v1/chat/completions`**（模型 `deepseek-flash`）：鉴权通过，`finish_reason: "stop"`，返回非空内容：
   > 幂等是指同一个操作无论执行一次还是多次，对系统状态或结果产生的影响都相同。（`prompt_tokens: 36`, `completion_tokens: 75`, `total_tokens: 111`）
2. **网关 `/metrics`**（携带 `Authorization: Bearer $LITELLM_MASTER_KEY`）：返回真实 `litellm_proxy_total_requests_metric_total`（`1.0`）、`litellm_total_tokens_metric_total`（`111.0`）等指标。
3. **Agent `/metrics`**：返回标准 Prometheus 文本格式指标（含进程指标及后续 `agent_runs_total`、`agent_run_duration_ms`）。
4. **Prometheus `GET /api/v1/targets`**（三个任务全部 `UP`）：

| Job | Scrape URL | Health | Last Error |
|---|---|---|---|
| `agent` | `http://agent:8080/metrics` | `up` | `""` |
| `gateway` | `http://gateway:4000/metrics` | `up` | `""` |
| `prometheus` | `http://localhost:9090/metrics` | `up` | `""` |

---

## 三、Agent 端到端链路与指标前后对比

### 1. 发送前基线（等待网关直连样本进入 Prometheus 后记录）

- `sum(litellm_proxy_total_requests_metric_total)` = `1`
- `sum(agent_runs_total)` = `无样本`（尚无 Agent 运行记录）

### 2. 发送一次 Agent 请求

请求：`POST http://127.0.0.1:8080/v1/runs`，载荷 `{"input":"用一句话说明什么是幂等","tenant":"demo"}`

实测响应（HTTP 200）：

```json
{
  "run_id": "run-a7f2957e-e1eb-4c9f-bb87-a4b1c4697ffb",
  "tenant": "demo",
  "status": "completed",
  "output": "幂等是指同一个操作执行一次与执行多次所产生的效果完全相同，重复执行不会带来额外的副作用或结果变化。",
  "duration_ms": 691,
  "created_at": "2026-12-25T10:12:56.221Z"
}
```

`GET /v1/runs/run-a7f2957e-e1eb-4c9f-bb87-a4b1c4697ffb` 同样返回上述终态记录。

### 3. 发送后指标对比（等待 1 个抓取周期后查询 Prometheus）

| PromQL 查询 | 发送前基线 | 发送后数值 | 结论 |
|---|---:|---:|---|
| `sum(litellm_proxy_total_requests_metric_total)` | `1` | `2` | 增长 +1（通过） |
| `sum(agent_runs_total)` | `无样本` | `1` | 出现正值（通过） |
| `sum(litellm_total_tokens_metric_total)` | `111` | `197` | 增长 +86（通过） |

---

## 四、Grafana Provisioning 与看板验收

通过 Grafana API 与浏览器实测核对自动加载结果：
- **数据源**：`uid=prometheus`，名称 `Prometheus`，地址 `http://prometheus:9090`
- **仪表盘**：`uid=pi-agent-overview`，标题 `PI Agent & LiteLLM Gateway Overview`（5 面板：Gateway Total Requests、Gateway Total Tokens、Agent Runs Total、Agent Run Duration Cumulative Avg & P95、Agent In-Flight Runs）
- **5 个面板均正常展示数据**（2026-12-26 `./scripts/verify.sh` 验收完成且等待 20s 抓取落地后当场截图，页面无 `No data`、无 `NaN`，其中前 4 面板为真实非零数据，第 5 面板在空闲态展示 `0`）：
  - `Gateway Total Requests`: `5`
  - `Gateway Total Tokens`: `580`
  - `Agent Runs Total`: `2`（当前 `agent` 实例的同步 + 异步各 1 次）
  - `Agent Run Duration`: 平均 `1180.5 ms`，P95 `1900 ms`
  - `Agent In-Flight Runs`: `0`（空闲态）

![PI Agent & LiteLLM Gateway Overview](docs/grafana-overview.png)

---

## 五、凭据隔离与工程优化检查（脱敏）

| 检查项 | 实测结果 | 结论 |
|---|---|---|
| Agent 运行用户 | `uid=1000(node) gid=1000(node)` | 非 root 运行（通过） |
| Agent 厂商密钥隔离 | `env \| grep -E "^DEEPSEEK_API_KEY="` 无输出 | 仅 `gateway` 持有厂商 Key（通过） |
| Prometheus 网关 Token 权限 | `-rw------- 1 nobody nobody /tmp/gateway_token` | 受限权限且 Prometheus 运行用户可读（通过） |
| 构建上下文与镜像 | `agent/.dockerignore` 排除 `node_modules`/`.env`；多阶段构建镜像 `chapter06-agent` 仅含 `dist/` 与生产依赖 | 通过 |

---

## 六、`docker compose down` 后重建与复验

执行 `docker compose down`（保留数据卷）→ `docker compose up -d --build`（命中构建缓存，0.3s 完成构建）：

1. **四容器健康状态**：`gateway`、`agent`、`prometheus`、`grafana` 均恢复 `healthy`。
2. **Dashboard 自动加载**：`GET /api/search?type=dash-db` 仍返回 `[('pi-agent-overview', 'PI Agent & LiteLLM Gateway Overview')]`。
3. **重复 Agent 请求复验**：
   - 第 1 次重建后请求：`run-b739dc29-8382-47bc-b05f-cce1eb384ac7`（`status=completed`, `1118ms`）
   - 第 2 次重建后请求：`run-fbdf624c-15e4-4a74-b7c3-c98b1cabf51f`（`status=completed`, `626ms`，输出“限流是指系统在单位时间内限制请求的处理数量，以防止流量过大导致系统过载或崩溃。”）
   - Prometheus 指标对比（重建后第 2 次请求前后）：
     - `sum(litellm_proxy_total_requests_metric_total)`：`2` → `3`
     - `sum(agent_runs_total)`：`1` → `2`
     - `sum(litellm_total_tokens_metric_total)`：`224`

---

## 七、Review 修复专项复验（2026-12-26）

针对两轮代码审查指出的问题完成修复后，重新构建 `agent` 镜像并执行专项与同轮端到端复验：

| 复验项 | 测试动作 | 实测结果 |
|---|---|---|
| 非法 `Host` 请求头容错 | Raw Socket 发送 `Host: invalid host:99999` | 返回 `HTTP/1.1 200 OK`，`agent` 容器 PID 保持 `1` 不退出 |
| 非法 URI 编码容错 | Raw Socket 发送 `GET /v1/runs/%E0%A4%A` | 返回 `HTTP/1.1 400 Bad Request`，容器进程正常存活 |
| 重启后历史记录查询 | `GET /v1/runs/run-a7f2957e-e1eb-4c9f-bb87-a4b1c4697ffb`（首轮持久化记录） | 返回 `HTTP 200` 与完整历史 JSON（启动时已从 `runs.jsonl` 恢复） |
| 模型停止原因校验 | 本地模拟网关分别返回 `stop` / `length` / `content_filter`（均含部分文本） | `stop` 返回成功；`length` 与 `content_filter` 均被拒绝并判为 `failed`（`rawStopReason=content_filter` 不再误判成功） |

### 全功能进阶版一键验收记录（`./scripts/verify.sh` & `npm test`，2026-12-26）

1. **离线自动化测试**（`cd agent && npm test`）：`10/10` 通过，覆盖同步/异步 SSE、SSE 竞态收尾、低基数 `tenant` 防护、零值计数器初始化与 `15000ms` 分桶、活跃任务不参与缓存淘汰、真正 LRU 命中刷新与异步流式读盘、异步失败重置 `in_flight`、非法 `Host`/URI 容错、模拟网关 `stop`/`length`/`content_filter` 终态判定、真实子进程 `SIGTERM` 优雅停机单终态落盘、以及 `verify.sh` 遇到 Docker 失败拒绝假通过。
2. **Prometheus 告警规则**：`/api/v1/rules` 实测断言全部 3 条加载：`['AgentHighFailureRate', 'AgentHighLatencyP95', 'TargetDown']`。
3. **同步请求 + 60 秒轮询**：
   - 基线：`gateway_req=3`、`agent_runs=0`、`tokens=244`
   - 响应：`run-2932a416-5ff1-41db-bbd0-47b77b3b4721`（`status=completed`, `683ms`，输出“幂等是指同一个操作执行一次和执行多次所产生的结果（对系统状态的影响）完全相同。”）
   - 第 5 次轮询命中：`gateway_req=3→4`、`agent_runs=0→1`、`tokens=244→336`、`avg_ms=683`、`p95_ms=975`
4. **异步请求（HTTP 202）+ SSE 事件流（`GET /v1/runs/{id}/events`）**：
   - 入队：`run-976a9d9e-b32a-4b2a-a29a-8ffca33d9053`（HTTP `202`）
   - SSE 验证：收到 `event: status`、`event: delta`（模型流式片段）与 `event: done`
   - 终态查询：`status=completed`, `1678ms`；等待 20s 抓取完全落地后，5 面板稳定值为 `gateway_req=5`、`gateway_tokens=580`、`agent_runs=2`、`avg_ms=1180.5`、`p95_ms=1900`、`in_flight=0`，与第四节最新截图完全一致。
5. **安全加固复验**：`agent` 非 root（`uid=1000(node)`）、无 `DEEPSEEK_API_KEY`、`docker inspect ReadonlyRootfs=true` 且只读写入报错 `Read-only file system`、Prometheus `/tmp/gateway_token` 权限 `0600`。
