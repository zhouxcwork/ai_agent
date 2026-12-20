# 作业五：Agent 对话轨迹图可视化系统（`chapter05`）

基于 `software-delivery` 规范构建的 **Agent 对话轨迹图可视化工作台**：支持三泳道时间轴（输入 / 模型 / 工具）、毫秒级请求计时（开始/结束时间、总时长、首 Token 延迟 TTFT、生成耗时、吞吐量）、调用流与父子关系追踪、对话还原、离线演示及本地实测监控。

![轨迹主视图与模型请求详情](docs/screenshots/01-trace-model-inspector.png)

---

## 一、老师快速验收（推荐，免密钥）

本项目内置 4 份脱敏示例轨迹，**无需配置模型 API Key、无需启动后端服务、无需准备数据库**，即可直接体验全部核心可视化功能。

- **环境要求**：Node.js `>= 22.19.0`（首次执行 `npm ci` 安装前端依赖需要联网）。
- **工作目录约定**：本文所有命令均在 **当前 `README.md` 所在目录（`chapter05/`）** 下执行。

```bash
npm --prefix trace-viewer/frontend ci
npm --prefix trace-viewer/frontend run build
npm --prefix trace-viewer/frontend run preview
```

浏览器打开 **http://127.0.0.1:4173/**，建议依次点击左侧 4 份示例会话体验：
1. **登录会话过期修复与边界校验（契约样本）**：查看三泳道时间轴、模型请求计时（TTFT / 生成耗时 / 吞吐量）、思考过程折叠与父子调用关系。
2. **多轮对话：定位会话边界缺陷并追加回归测试（契约样本）**：查看 **2 轮用户输入**（`轮次 2` / `调用 8`）与按轮次筛选效果，直观对比用户轮次、模型请求次数与工具调用次数。
3. **修复 demo-app 会话过期边界缺陷并验证测试全绿**：查看 Codebase Agent 实际执行的工具调用、审批节点、补丁修复与回归测试过程。
4. **阅读 1_login_demo 仓库，梳理登录链路并输出说明文档**：查看代码检索、文件阅读与「对话」页签还原效果。

> 也可点击左侧「导入 JSON / JSONL」按钮，选择本地标准轨迹 JSON 或作业三 JSONL 文件进行浏览器本地解析展示。

---

## 二、作业要求与验收对照表

| 作业验收项 | 操作方式 | 预期结果 |
| :--- | :--- | :--- |
| 对话总运行时长 | 选择「契约样本」查看顶部汇总芯片 | 显示 `9.20 秒`（严格按实际经过时间计算，并行工具不累加） |
| 对话轮次 | 查看顶部汇总芯片 | 显示 `1 轮`（外部用户输入轮次） |
| 调用总次数 | 查看顶部汇总芯片 | 显示 `7 次调用`（3 次模型 + 4 次实际工具执行，策略拒绝不计入） |
| 调用开始与结束时间 | 点击第 1 个模型节点查看右侧「请求计时」 | 显示精确到毫秒的开始时间与结束时间 |
| 调用持续时长 | 查看右侧「请求计时」 | 总时长 `3.40 秒` |
| 首 Token 延迟（TTFT） | 查看右侧「请求计时」 | `1.52 秒`（从真正发起模型请求 `pi.request_start` 起算） |
| 生成耗时与吞吐量 | 查看右侧「请求计时」 | 生成耗时 `1.88 秒`，吞吐量 `77.1 tok/s`（按输出 Token 计算） |
| 调用内容与摘要 | 点击任意模型/工具节点切换「概述 / 预览 / 原始内容」 | 展示正文、思考过程（可折叠）、工具参数/返回摘要及脱敏原始载荷 |
| 时间先后与父子关系 | 查看顶部「输入 / 模型 / 工具」三泳道及列表 | 按时间真实比例分布、极短事件以 2px 标线 + 热区展示、标注来源请求/父节点 |
| 工具审批与执行分离 | 切换至 `fix-session` Mock 实测样本 | 21 次调用，步骤 `1..21` 连续递增，审批节点与工具执行独立呈现 |
| 对话还原 | 点击顶部「对话」页签 | 还原完整问答与工具摘要，支持一键跳转回对应轨迹节点 |
| 搜索与多维筛选 | 在工具栏输入关键词、切换泳道或状态筛选 | 调用列表与泳道实时联动高亮过滤 |

---

## 三、运行效果截图（1440×900）

### 1. 轨迹主视图与模型请求详情（三泳道 + 调用流 + 思考过程 + 完整请求计时）
![轨迹主视图与模型请求详情](docs/screenshots/01-trace-model-inspector.png)

### 2. `fix-session` 工具调用与参数 / 返回详情
![工具调用详情](docs/screenshots/02-trace-live-tool-detail.png)

### 3. 「对话」还原视图（支持一键跳转对应轨迹节点）
![对话还原视图](docs/screenshots/03-conversation-view.png)

### 4. 多轮连续对话轨迹（`轮次 2` · `调用 8` · 自适应时间轴刻度）
![多轮对话轨迹](docs/screenshots/04-multi-turn-trace.png)

### 5. 与课程参考图视觉对齐说明

对照课程作业五参考图（DeepSeek Harness 轨迹视图，`assignments/AI Agent 全栈工程师训练营-作业五/图片和附件/image.png`）：

| 参考图视觉元素 | 本项目实现位置 | 对齐情况 |
| :--- | :--- | :---: |
| 左侧工作区与历史会话导航 | `SessionSidebar.vue`（含离线示例、实时账本、导入与新会话入口） | ✅ 一致 |
| 顶部「对话 / 轨迹」双页签 | `TraceTopBar.vue`（支持一键切换与对话节点跳转回轨迹） | ✅ 一致 |
| 汇总芯片（时长、轮次、调用统计） | `TraceTopBar.vue`（精确到毫秒总时长、用户轮次、有效调用数、总 Token） | ✅ 一致 |
| 输入 / 模型 / 工具三泳道时间轴 | `SwimlaneTimeline.vue`（真实比例、2px 极短事件标线、重叠分层、自适应刻度与缩放） | ✅ 一致 |
| 调用流列表（工具参数 → 返回摘要、「仅工具调用」） | `EventStreamList.vue`（按时间排序、状态徽章、关键词安全高亮、防文字重叠） | ✅ 一致 |
| 右侧调用详情抽屉（概述 / 预览 / 原始内容 + 思考过程折叠） | `DetailInspector.vue`（标注第 N 轮 · 第 M 步、来源请求 #N、父节点关系） | ✅ 一致 |
| 请求计时面板（开始/结束时间、总时长、TTFT、生成耗时、吞吐量） | `TimingPanel.vue`（额外补齐结束时间与首 Token 输出类型标注） | ✅ 一致 |

---

## 四、示例数据与来源说明（`trace-viewer/sample-traces/`）

所有示例文件均经过前后端共用脱敏器 `TraceSanitizer` 清理，不含真实 API Key 或本机绝对路径：

| 示例文件 | 来源说明 | 调用数 | 用途与指标说明 |
| :--- | :--- | :---: | :--- |
| `01-contract-demo.json` | 人工构造的标准契约演示样本 | 7 | 展示完整模型计时指标（TTFT `1.52 秒`、生成耗时 `1.88 秒`、吞吐量 `77.1 tok/s`、思考过程与分项 Token）；其模型计时与 Token 为预设演示值，用于验证展示口径 |
| `02-mock-run-fix-session.json` | Codebase Agent 离线脚本实测导出 | 21 | 在隔离工作区真实执行测试、读代码、打补丁与回归验证，终态 `completed`，步骤 `1..21` 严格按时间顺序递增 |
| `03-mock-run-understand-login.json` | Codebase Agent 离线脚本实测导出 | 18 | 在隔离工作区真实执行代码检索、目录读取与文档生成，终态 `completed`，父子关联精确 |
| `04-multi-turn-demo.json` | 人工构造的多轮连续对话契约样本 | 8（2 轮） | 展示第 1 轮排查根因 + 第 2 轮修复回归的两轮对话结构（4 模型 + 4 工具），验证用户轮次、模型请求与工具调用的区分及按轮次筛选 |

> **指标缺失说明**：Mock 离线脚本模式不请求在线大模型，因此模型节点不伪造 Token 与 TTFT，对应字段在界面中统一展示为 `—`（符合数据真实性原则）。

---

## 五、完整模式运行指南（含实时发起新会话）

以下命令均在 **`chapter05/` 目录** 下执行。

### 1. 安装依赖（首次运行）

```bash
npm --prefix codebase ci
npm --prefix trace-viewer/backend ci
npm --prefix trace-viewer/frontend ci
```

### 2. 启动监控后端与前端工作台

终端一（启动监控后端，默认监听 `http://127.0.0.1:3100`）：

```bash
npm --prefix trace-viewer/backend start
```

终端二（启动前端开发服务，默认监听 `http://127.0.0.1:5173`）：

```bash
npm --prefix trace-viewer/frontend run dev
```

浏览器打开 **http://127.0.0.1:5173/**。

### 3. 体验一次完整 Agent 执行（免 API Key）

1. 点击左侧「+ 新会话」。
2. 决策器选择 `Mock 离线脚本`，任务选择 `fix-session`。
3. 勾选「预授权自动审批」（允许在隔离副本工作区执行测试与文件修改；若不勾选自动审批，将在首次需要审批的操作（例如执行测试或写入文件）处暂停，显示「等待审批」，属预期行为）。
4. 点击「启动并监控」，观察「对话」页与「轨迹」页实时更新。
5. 运行完成后可点击右上角「导出 JSON」下载经脱敏处理的轨迹文件。

**预期结果**：终态为 `已完成`（`COMPLETED`），对话轮次 `1`，合计 `21` 次调用；同一服务同一数据库下连续多次运行均在独立工作区 `codebase/workspaces/<traceId>/` 中执行，且不修改 `codebase/samples/` 原始样本。

### 4. 可选：配置真模型（DeepSeek）

```bash
cp .env.example .env
# 编辑 .env 填入 DEEPSEEK_API_KEY（.env 已 gitignore，请勿提交）
```

重启监控后端后，可在「+ 新会话」中选择 `Real`（真模型 + 人工审批）或 `Auto`（真模型 + 自动审批）；清空任务下拉框即可进入自由问答模式（后端强制以只读角色 `--roles viewer` 运行，保护本地样本不被意外修改）。

---

## 六、设计思路与实现方式

1. **三层解耦架构**：
   - **采集侧（`codebase/`）**：基于 `pi-agent-core` + SQLite 三表账本（`trace_events`、`audit_records`、`approvals`），最小化补齐 `--trace-id`、`--auto-approve`、`--event-stream`、`--fresh-run`、`pi.request_start`、`pi.first_token` 与 `pi.message_end` 脱敏预览/用量落库。
   - **监控与聚合侧（`trace-viewer/backend/`）**：零第三方运行时依赖的 Node.js 22 + TypeScript 服务（原生 `node:http` + `node:sqlite`），以只读 WAL 短事务聚合三表，预生成确定性 `traceId` 启动子进程并通过 SSE 实时推流（含 5 分钟终态缓存与重连文本恢复）。
   - **可视化侧（`trace-viewer/frontend/`）**：Vue 3 + TypeScript（`strict: true`）+ Vite + Pinia + Element Plus，自研真实比例三泳道时间轴、调用流列表、详情抽屉与对话还原视图；全程零 `v-html`，防 XSS。
2. **核心计时与统计口径**：
   - `totalDurationMs = Math.max(0, endedAtMs - startedAtMs)`；
   - `ttftMs = firstTokenMs - requestStartMs`（在调用 `streamSimple` 之前打点 `pi.request_start`，首个非空 `text/thinking/toolcall_delta` 触发 `pi.first_token`）；
   - `generationMs = endMs - firstTokenMs`，`tokensPerSec = completionTokens * 1000 / generationMs`；
   - `callCount` 仅统计模型调用与实际执行的工具调用（`executed !== false`），策略拒绝与审批等待不重复计数。
3. **安全与运行隔离**：
   - 后端仅监听 `127.0.0.1:3100`，拒绝非白名单 `Origin`（`403`）与非 JSON 请求体（`415`）；
   - 监控模式下子进程使用最小环境变量白名单并禁止向上加载 `.env`，提示词经 `--` 选项终止符隔离；
   - 前后端共用 `sanitizer.ts`，覆盖实时流式输出（支持 API Key、Bearer、带空格环境变量、含转义引号 JSON 密码与多平台绝对路径，且普通中文无空格实时输出）、历史查询、本地导入与离线导出。

---

## 七、自动化测试与验收结果

在 `chapter05/` 目录下可执行全量测试（详见 [docs/check/06-test.md](docs/check/06-test.md)）：

```bash
npm --prefix codebase test
npm --prefix trace-viewer/backend run test:coverage
npm --prefix trace-viewer/frontend run lint && npm --prefix trace-viewer/frontend run test:coverage
```

| 模块 | 测试文件 | 通过用例 | 行覆盖率 | 分支覆盖率 |
| :--- | :---: | :---: | :---: | :---: |
| `codebase` | 14 | 98 / 98 | — | — |
| `trace-viewer/backend` | 3 | 23 / 23 | **86.35%** | **75.47%** |
| `trace-viewer/frontend` | 4 | 17 / 17 | **82.17%** | **66.31%** |
| **合计（含 T01–T37）** | **21** | **138 / 138** | **≥ 80%** | **通过** |

---

## 八、工程结构与交付文档索引

```text
chapter05/
├── README.md                     # 本文件：老师快速验收、操作指南、截图与设计说明
├── .env.example                  # 可选真模型环境变量模板（不含真实密钥）
├── .gitignore                    # 已忽略 skills/、.env、node_modules/、本地 DB、workspaces/ 与根调试导出
├── codebase/                     # 最小化改造后的 Codebase Agent（含只读干净样本 samples/）
├── trace-viewer/                 # 轨迹图可视化应用与脱敏示例
│   ├── backend/                  # 监控与三表聚合后端（Node.js 22 + TS + SSE + SQLite）
│   ├── frontend/                 # 轨迹图可视化前端（Vue 3 + TS + Vite + Pinia + Element Plus）
│   └── sample-traces/            # 4 份脱敏示例轨迹 JSON（含单轮/多轮契约样本与 2 份 Mock 实测）
└── docs/                         # software-delivery 流水线文档与运行截图
    ├── requirements/             # 需求规格说明
    ├── plans/                    # WP-001~004 / TASK-001~003 / DES-001~003
    ├── design/                   # 系统级设计文档 01~05
    ├── check/                    # 阶段验收报告（00-env ~ 07-delivery-summary）
    ├── config/                   # 技能通用配置模板（本项目采用 Node.js + SQLite，零外部中间件）
    └── screenshots/              # 浏览器实测运行截图
```

- **正式交付与验收报告**：[07-delivery-summary.md](docs/check/07-delivery-summary.md) · [06-test.md](docs/check/06-test.md) · [04-review.md](docs/check/04-review.md) · [05-quality.md](docs/check/05-quality.md) · [pipeline-status.md](docs/check/00-env/pipeline-status.md)
- **系统级设计文档**：[01-tech-stack.md](docs/design/01-tech-stack.md) · [02-system-architecture.md](docs/design/02-system-architecture.md) · [03-data-model-design.md](docs/design/03-data-model-design.md) · [04-api-design.md](docs/design/04-api-design.md) · [05-frontend-design.md](docs/design/05-frontend-design.md)

---

## 九、运行限制与常见问题

- **安全边界**：本工具面向**本机可信开发环境**运行，请勿直接暴露至公网。
- **端口冲突（`EADDRINUSE 127.0.0.1:3100`）**：若已有后端进程占用 `3100` 端口，可用 `PORT=3101 npm --prefix trace-viewer/backend start` 更换端口，或先终止旧进程再启动。
- **打包提交提示**：如以压缩包形式交付，请仅包含 Git 跟踪范围内的文件，切勿打包本地 `.env`、`node_modules/`、`codebase/data/*.db*`、`codebase/workspaces/` 或 `skills/`。
