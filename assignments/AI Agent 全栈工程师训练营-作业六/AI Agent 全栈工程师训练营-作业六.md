# AI Agent 全栈工程师训练营\-作业六

用 Docker Compose 部署并验收 PI Agent

[第六章实战作业\.md](图片和附件/第六章实战作业.md)

## 一、作业目标

用 `docker compose up -d --build` 启动四个容器。四个服务都要能从宿主机通过 HTTP 访问。然后向 Agent 提交一次真实请求，确认它通过 LiteLLM 调用上游模型，并验证 Prometheus 和 Grafana 能看到本轮运行的数据。

|Compose 服务名|职责|容器内端口|宿主机默认地址|端口配置|
|---|---|---|---|---|
|`gateway`|LiteLLM 模型网关|4000|`http://127.0.0.1:4000`|`GATEWAY_PORT`|
|`agent`|PI Agent HTTP 服务|8080|`http://127.0.0.1:8080`|`AGENT_PORT`|
|`prometheus`|抓取和查询指标|9090|`http://127.0.0.1:9090`|`PROMETHEUS_PORT`|
|`grafana`|展示监控面板|8765|`http://127.0.0.1:8765`|`GRAFANA_PORT`|

容器内端口固定，宿主机端口可以通过 `.env` 修改。如果课程的 Eval 后端占用了 8765，可以把 `GRAFANA_PORT` 改成 8766，并在验收时使用新端口。

```mermaid
flowchart TD
    A["PI Agent"] -->|调用模型| G["LiteLLM 网关"]
    G -->|转发请求| M["上游模型 API"]
    P["Prometheus"] -->|抓取指标| A
    P -->|抓取指标| G
    F["Grafana"] -->|查询指标| P
```

容器之间通过 Compose 服务名访问。Agent 的网关地址是 `http://gateway:4000`。Prometheus 抓取 `gateway:4000/metrics` 和 `agent:8080/metrics`。Grafana 的数据源地址是 `http://prometheus:9090`。容器里的 `localhost` 指向当前容器，适合用在本容器的健康检查和 Prometheus 自采集。



## 二、实现要求与评分

### A\. LiteLLM 网关（20 分）

1. 使用官方镜像或自建镜像，提交 LiteLLM 配置文件并以只读方式挂载。至少配置一个逻辑模型名，例如 `deepseek-flash`，指向一个 OpenAI 兼容的上游模型。

2. 从环境变量注入厂商 API Key。厂商 API Key 只注入 `gateway` 容器。

3. 提供下面三个端点，并开启 Prometheus 指标导出。

|接口|通过条件|
|---|---|
|`GET /health/liveliness`|返回 HTTP 200|
|`POST /v1/chat/completions`|网关鉴权通过，`choices[0].message.content` 非空|
|`GET /metrics`|携带网关凭据后可读取真实的 `litellm_*` 指标|

本作业采用四容器、无 Postgres 的课程配置。将 `LITELLM_MASTER_KEY` 映射为 Agent 的 `GATEWAY_API_KEY`，并用同一网关凭据供 Prometheus 抓取网关指标。沿用课堂配置里的 `LITELLM_VIRTUAL_KEY` 时，该变量应与 master key 取同一个值。这里使用的是网关管理密钥，限本地作业使用。

### B\. PI Agent（25 分）

1. 以课程使用的 PI ≥0\.87\.x 和 Node ≥22\.19 为基线，锁定依赖版本并提交 `package-lock.json`。Dockerfile 先复制依赖清单并执行 `npm ci`，再复制源码，方便复用构建缓存。依赖在镜像构建时安装，宿主机的 `node_modules` 排除在构建上下文之外。

2. 给 PI 加一层 HTTP 服务，监听 `0.0.0.0:8080`。通过 `GATEWAY_BASE_URL=http://gateway:4000` 和 `GATEWAY_API_KEY` 调用网关。需要保留运行数据时，通过卷挂载工作目录或数据目录。

3. 实现以下接口。已有课堂实现可以沿用原路径，并在 README 中写清对应关系和可执行的验收命令。

|接口|通过条件|
|---|---|
|`GET /health`|返回 HTTP 200，JSON 至少包含 `{"status":"ok"}`|
|`POST /v1/runs`|接收 `input` 和 `tenant`，响应包含 `run_id`、`status`、`output`|
|`GET /v1/runs/{run_id}`|异步实现必做，用来查询终态和结果|
|`GET /v1/runs/{run_id}/events`|可选，提供 SSE 事件流|
|`GET /metrics`|返回 Prometheus 文本格式的真实运行指标|

同步执行时，配置请求超时，成功响应返回 `completed` 和最终回答。异步执行时，可以先返回 HTTP 202 和 `run_id`，再用查询接口跟踪 `queued`、`running`、`completed` 或 `failed`。未完成时 `output` 可以为空，验收以终态为准。

至少提供两类指标。采用其他名称时，在 README 里列出映射和实际查询。

|指标参考|类型|含义|
|---|---|---|
|`agent_runs_total`|Counter|运行次数，按 `status` 和 `tenant` 区分|
|`agent_run_duration_ms`|Histogram 或 Summary|单次运行耗时，单位为毫秒|

### C\. Prometheus 和 Grafana（25 分）

**Prometheus（12 分）**

- 编写三个抓取任务。`gateway` 抓取 `gateway:4000/metrics`，`agent` 抓取 `agent:8080/metrics`，`prometheus` 抓取 `localhost:9090`。抓取间隔建议 15 秒。

- 网关抓取使用 Bearer token。配置从文件读取凭据，例如用 `bearer_token_file`，通过只读挂载提供文件，或在启动时写入容器内受限权限的文件。确保 Prometheus 运行用户可读。

- 持久化 `/prometheus` 数据目录，使用 `/-/healthy` 做健康检查，日志输出到 stdout/stderr。验收时三个抓取任务都应为 `UP`。

**Grafana（13 分）**

- 通过 `GF_SERVER_HTTP_ADDR` 和 `GF_SERVER_HTTP_PORT` 设置监听地址 `0.0.0.0:8765`。将 `GRAFANA_ADMIN_PASSWORD` 映射到容器内的 `GF_SECURITY_ADMIN_PASSWORD`。

- 用 provisioning 加载 Prometheus 数据源和至少一份 Dashboard JSON。数据源地址使用 `http://prometheus:9090`。持久化 `/var/lib/grafana`，使用 `/api/health` 做健康检查。

- Dashboard 至少包含四个面板，分别展示网关请求数、网关 Token 用量或成本、Agent 运行数、Agent 耗时或错误。发出测试请求后，至少两个面板应有真实的非零数据。

### D\. Compose 编排（20 分）

1. 在 `docker-compose.yml` 中定义四个服务，使用 Compose 项目网络。四个服务都要发布宿主机端口，建议绑定在宿主机的 `127.0.0.1` 上，例如 `127.0.0.1:${GATEWAY_PORT:-4000}:4000`。

2. 为四个服务配置 `healthcheck`，用 `depends_on` 和 `condition: service_healthy` 实现课程要求的启动顺序 `gateway → agent → prometheus → grafana`。给 Grafana 留出初始化时间。这条顺序用于本地作业，生产监控通常要能独立于被监控服务启动。

3. 提供 `.env.example`、`.gitignore` 和与构建上下文对应的 `.dockerignore`。真实密钥只在运行时注入，`.env` 和本地凭据文件同时排除在版本管理和镜像构建上下文之外。

4. 验收时用一条命令启动全部服务，用 `docker compose down` 停止全部服务。

### E\. 可复现与交付（10 分）

- 在 README 写清调用关系、依赖版本、配置步骤、端口、验收命令和实际结果。

- 检查 Dockerfile、构建上下文、自建镜像及 Agent 容器的凭据配置。提交脱敏后的检查结论，避免把插值后的 Compose 配置或环境变量原样贴进材料。

- 至少完成一项工程优化，并写清改动位置。可以选非 root 用户运行、多阶段构建或镜像瘦身。

- 执行 `docker compose down` 后重新构建启动，复验四个服务的健康状态、Agent 请求链路和监控看板。

## 三、按顺序验收

### 1\. 启动并检查四个入口

在 Compose 文件所在目录执行。首次启动时，从 `.env.example` 创建 `.env`，填入上游模型密钥、网关密钥和 Grafana 管理员密码。以下命令使用默认端口，改过端口时同步替换。

```Bash
docker compose up -d --build
docker compose ps

curl -fsS http://127.0.0.1:4000/health/liveliness
curl -fsS http://127.0.0.1:8080/health
curl -fsS http://127.0.0.1:9090/-/healthy
curl -fsS http://127.0.0.1:8765/api/health
```

四个服务都应达到 `healthy`，四个探针都应返回 HTTP 200。Grafana 的健康响应中 `database` 应为 `ok`，浏览器访问首页应能打开页面或跳转到登录页。

### 2\. 分别验证网关和指标抓取

先在当前 shell 中设置 `LITELLM_MASTER_KEY`，与本地配置保持一致。下面用 `deepseek-flash` 演示，按实际配置替换模型名。

```Bash
curl -fsS http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"deepseek-flash","messages":[{"role":"user","content":"用一句话说明什么是幂等"}],"max_tokens":512}'

curl -fsSL -H "Authorization: Bearer $LITELLM_MASTER_KEY" \
  http://127.0.0.1:4000/metrics
curl -fsS http://127.0.0.1:8080/metrics
curl -fsS http://127.0.0.1:9090/api/v1/targets
```

网关应返回非空回答。两个 `/metrics` 端点应返回真实指标，Prometheus 的 targets 列表应显示三个任务为 `UP`。网关直连测试结束后，等这次请求进入 Prometheus，再记录下一步的基线。

### 3\. 用一次 Agent 请求验收完整链路

先在 Prometheus 记录网关请求总数和 Agent 运行总数。常用查询如下，指标名以实际输出为准。首个样本尚未出现时，记录为“无样本”。

```Plaintext
sum(litellm_proxy_total_requests_metric_total)
sum(agent_runs_total)
```

然后只向 Agent 发请求，观察这一次运行是否带来两侧的计数变化。

```Bash
curl -fsS http://127.0.0.1:8080/v1/runs \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}'
```

1. 保存 `run_id`。异步实现继续查询该运行，直到返回终态。验收要求是 `completed` 且 `output` 非空。

2. 在没有其他测试流量的情况下，轮询两条 Prometheus 查询，最多等待 60 秒。两个计数都应超过各自的基线。基线无样本时，应在本轮请求后查到正值。

3. 打开 Grafana，确认数据源可查询，且选定的时间范围覆盖本轮请求。截图应显示至少两个面板有真实的非零数据。

`UP` 说明 Prometheus 能抓取端点。Agent 成功返回、网关和 Agent 两侧计数随本轮请求增长、Grafana 显示对应数据，合起来才算完成端到端验收。

### 4\. 重建并复验

执行 `docker compose down`，再用同一条启动命令重建。保留数据卷，确认四个服务恢复健康、Dashboard 自动加载，并重复一次 Agent 请求验收。

## 四、提交清单

|提交项|最低要求|
|---|---|
|项目代码与配置|Compose 文件、Agent 源码和 Dockerfile、依赖锁文件、LiteLLM 和 Prometheus 配置、Grafana provisioning 与 Dashboard JSON|
|环境模板|`.env.example`、`.gitignore` 和相关构建上下文的 `.dockerignore`|
|`README.md`|依赖版本、配置与启动步骤、调用关系、端口表、接口和指标映射、验收方法、所做的工程优化|
|`check.md`|四个容器的健康状态、四个宿主机端点的响应、三个 targets 的状态、Agent 的运行终态、两条指标的前后值、Grafana 截图和重建后的复验结果|

验收证据使用本次运行的真实输出，并在提交前脱敏。四容器部署、厂商密钥隔离、两个业务服务的真实指标、服务名抓取和真实 Dashboard 都是必验项。

## 五、卡住时从哪里查

|现象|先做什么|
|---|---|
|宿主机访问失败|用 `docker compose ps` 检查健康状态，用 `docker compose port` 核对映射，再看服务是否在容器内监听 `0.0.0.0`|
|Agent 调网关返回 401|核对 `GATEWAY_API_KEY` 的映射和网关的实际鉴权配置，检查时只记录变量名和结论|
|Prometheus 的网关 target 为 `DOWN`|先看 targets 的错误。401 查 token 文件路径和权限，404 查指标导出配置，307 查指标路径和客户端是否跟随重定向|
|Grafana 面板无数据|先去 Prometheus 查 `up` 和业务指标，再检查数据源、PromQL 和时间范围|
|PI 编译或构建失败|核对 Node、PI 锁定版本和类型声明，检查 lock 文件是否进入构建上下文|
|模型回答为空|查看 `finish_reason`。如果为 `length`，检查输出预算是否在推理阶段已经耗尽|



