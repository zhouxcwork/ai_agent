# project3 / v2：Codebase Agent

以 [chapter02/05 agent-tool-runtime-pi-v2](../../../chapter02/05/agent-tool-runtime-pi-v2/)（阶段二工具运行时）为底座，把第三章的 Loop、Planning、Checkpoint、Sandbox、Harness 与 LangGraph 审批组合成一台 Codebase Agent：**十件仓库工具在沙箱边界内执行，参数先过契约校验，敏感操作过人审批，上下文受预算约束**，代码理解与测试修复两类任务离线开箱可跑。

## 第三章能力落点

| 能力 | 落点 |
|---|---|
| Loop | `pi/agent-runner.ts`（pi 0.87.1 `runAgentLoop`，三处适配沿用基础工程）+ `loop-guard.ts` 六维预算（轮数/调用数/重复熔断/Token/Cost/时限），统一收进 `runtime.ts` 管线 |
| Planning | `tasks.ts` 任务知识（tasks.yaml 每类任务一个条目）+ `config/scripts/*.yaml` 离线决策脚本（可逐字重跑）+ `deliverable.ts` 完成契约 |
| Checkpoint | `store.ts` 三表账本可重放 + mock 断点续跑（按确定性 tool_call_id 跳过已执行步骤）+ HITL `SqliteSaver` 工单状态 |
| Sandbox | `sandbox.ts`：路径与拒绝名单（有序 glob + `!` 豁免）、argv 直执行（无 shell）、超时两段击杀、secret 环境变量隔离 |
| Harness | `platform.ts` 装配 + `runtime.ts` 执行管线 + `context-budget.ts` 上下文工程（旧轮压一行摘要、审计全量哈希） |
| LangGraph 审批 | `hitl/graph.py`（谁能批、能否自批）+ `hitl/service.py`（FastAPI）+ `hitl/client.ts` |

## 架构

```text
                       cli.ts (command line entry)
     tools / contract / tasks / agent / approvals / audit / trace
          |                                  |
          v                                  v
   tasks.ts (task interpreter)        hitl/client.ts (approval client)
   tasks.yaml -> TaskConfig           ticket / poll decision
          |                                  |            http
          | workspace/budget/deny/approval   |-------------------------> hitl/service.py (FastAPI)
          v                                  |                             hitl/graph.py
   platform.ts (assembly)                  <'                             LangGraph approval graph
   config / sandbox / store / registry /                                   (interrupt/resume,
   policy / runtime                                                         who can approve,
          |                                                                 self-approval rule)
          v
   runtime.ts pipeline: contract -> policy -> budget -> approval -> execute
     |- contract.ts   (typebox + supplementary rules)
     |- policy.ts     (RBAC + agent allowlist + task gate)
     |- loop-guard.ts (six-dimension budget)
     |- approval dual track: disabled stops at AWAITING_APPROVAL
                             http polls ticket then auto-executes
          |                                  |
          v                                  v
   tools/ (ten repo tools)            store.ts (three tables)
     read x4 / write x2 /               audit_records
     execute x2 / git x2                trace_events
     all behind sandbox.ts              approvals
```

```mermaid
flowchart TD
    A[cli.ts 命令行] --> B[tasks.ts 任务解释器]
    A --> C[hitl/client.ts 审批客户端]
    C --> D[hitl/service.py + graph.py<br/>LangGraph 审批图]
    B --> E[platform.ts 装配<br/>config/sandbox/store/registry/policy/runtime]
    E --> F[runtime.ts 管线<br/>校验→权限→预算→审批→执行]
    F --> G[tools/ 十件仓库工具<br/>read·write·execute·git]
    G --> H[sandbox.ts 工作区边界]
    F --> I[(store.ts 三表账本<br/>audit/trace/approvals)]
```

## 快速开始

```bash
npm install          # 官方源慢时：npm install --registry=https://registry.npmmirror.com
npm test             # 十份 kg_*.test.ts 单测
```

### 任务一（代码理解）：离线闭环

```bash
# 1) mock 决策器逐字重放脚本，停在写文件审批（AWAITING_APPROVAL）
node --import tsx src/cli.ts agent --task understand-login --decider mock --roles engineer

# 2) 批准并执行（digest 校验 + 单次消费）
node --import tsx src/cli.ts approvals decide <approval-id> --decision approve --actor zxc
node --import tsx src/cli.ts approvals execute <approval-id>     # → samples/1_login_demo/artifacts/login-flow.md

# 3) 重跑同一命令：已执行步骤自动跳过，交付物核对通过 → COMPLETED
node --import tsx src/cli.ts agent --task understand-login --decider mock --roles engineer
```

### 任务二（测试修复）：门口拦截 → 补丁 → 复跑 → 受控新增测试 → 变更说明

```bash
node --import tsx src/cli.ts agent --task fix-session --decider mock --roles engineer
# 第一步 run_test 即被审批门口拦下（execute 风险，gate=auto）；全程共 6 次审批：
# ① run_test（批准后基线 7 测 4 过 3 败）→ ② 读已有测试与实现、打补丁 apply_patch →
# ③ 复跑 run_test（7/7 全绿）→ ④ 受控新增回归测试 tests/generated/（allow_write_extra 例外，
#    已有测试一行不改）→ ⑤ 终跑 run_test（8/8）→ git_status/git_diff（读，自动）→
# ⑥ 写变更说明 artifacts/fix-notes.md → COMPLETED（tests_pass 核对）
# 每次被拦：approvals decide <id> --decision approve --actor zxc && approvals execute <id>，
# 然后重跑上一条 agent 命令（已执行步骤自动跳过）
```

### 评估入口：cli eval（两类任务汇总报告）

```bash
node --import tsx src/cli.ts eval                       # 人工模式（默认）：跑到待审批即停，不自动批准
node --import tsx src/cli.ts eval --approver auto       # 测试审批器：by:auto 预授权全速跑完（全量落账）
node --import tsx src/cli.ts eval --tasks fix-session   # 只跑指定任务
```

- 每个任务使用**独立工作副本与独立账本**（`artifacts/eval-runs/<时间戳>/<task>/`），互不污染、可复核续跑
- 报告字段：任务名 / Run ID / 决策来源 / 状态与停止原因 / 验收结论 / 工具调用与审批次数（auto/总）/ 耗时与 Token / 产物与差异引用 / 未覆盖项
- 待审批任务记为 `pending_approval`，**不计为完成**；自动生成报告不等于自动批准
- 输出 JSON（`eval-runs/<ts>/eval_report.json`）与 Markdown（`artifacts/eval_report.md`）两份
- 前提：样本处于初始状态（副本从样本现场复制；demo-app 可 `git checkout -- src && git clean -fdq tests/generated artifacts` 还原）

### http 模式（LangGraph 审批服务）

```bash
# 终端 1（v2 目录）：起审批服务（依赖根 uv 环境：fastapi/uvicorn/langgraph）
npm run hitl:serve                # = uv run uvicorn hitl.service:app --app-dir . --port 8790

# 终端 2：http 模式跑 agent（建工单后轮询等待，批准即自动执行并继续）
HITL_MODE=http node --import tsx src/cli.ts agent --task understand-login \
  --script config/scripts/http-demo.yaml --decider mock --roles engineer

# 终端 3：审批（图内校验谁能批/能否自批；无效决定不消耗工单）
HITL_MODE=http node --import tsx src/cli.ts approvals tickets
HITL_MODE=http node --import tsx src/cli.ts approvals decide <ticket-id> --decision approve --actor zxc --ticket
```

## CLI 参数说明

入口：`node --import tsx src/cli.ts <子命令>`（在 v2 目录执行）。

全局选项：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `--config <path>` | `config/platform.yaml` | 平台配置路径（相对 v2 目录）；也可用环境变量 `PLATFORM_CONFIG` |

### 子命令

| 子命令 | 位置参数 | 选项 | 说明 |
|---|---|---|---|
| `tools` | — | `--roles`（默认 engineer） | 列出策略可见的十件工具（内部名/模型名/risk/审批） |
| `contract` | — | — | 渲染十件工具的参数契约表 |
| `tasks` | — | `--match <text>` | 列出任务条目；给文本则试配 |
| `agent` | `[prompt]` | 见下 | 跑一次 Codebase Agent |
| `approvals list` | — | `--status` | 本地账本审批记录 |
| `approvals tickets` | — | — | LangGraph 审批服务的工单（http 模式） |
| `approvals decide <id>` | approval id | `--decision`（approve/reject，必填）、`--actor`（必填，须在任务 approvers 名单）、`--remark`、`--ticket`（把 id 当工单 id 经审批图决断） | 决定一条审批 |
| `approvals execute <id>` | approval id | — | 执行已批准的调用（digest 校验 + CAS 单次消费） |
| `eval` | — | `--approver`（manual/auto，默认 manual）、`--tasks`（逗号分隔 ID，默认全部）、`--out <dir>` | 两类任务评估：独立副本/独立账本，输出 JSON+MD 报告 |
| `audit` | — | `--trace-id` | 审计账本（谁调了什么、结果与耗时） |
| `trace <traceId>` | trace id | — | 一次运行的事件时间线 |

`agent` 选项：

| 选项 | 默认值 | 说明 |
|---|---|---|
| `--task <id\|关键词>` | — | 任务 ID（understand-login / fix-session）或用于 match 的文本 |
| `--no-route` | 关（走任务路由） | 不挂任务直接跑：prompt 纯作问题、无任务语境与交付物契约（工作区用沙箱默认根），适合 RAG 问答 |
| `--dir <workspace>` | 任务自带 workspace | 覆盖任务工作区（须与 --task 同用） |
| `--script <path>` | 任务自带 script | 离线决策脚本（decider=mock 用） |
| `--decider <kind>` | mock | `real`=真模型+按 hitl 配置人审；`auto`=真模型+by:auto 自批；`mock`=脚本逐字重放（不调模型） |
| `--roles` | engineer | 逗号分隔角色（engineer 全档 / viewer 只读） |
| `--user` / `--tenant` | trainer-1 / tenant_lab | 业务身份 |

### 环境变量

| 变量 | 用途 |
|---|---|
| `DEEPSEEK_API_KEY` | decider=real/auto 时的模型 Key。**TS CLI 不自动读 `.env`**（那是 Python 侧 load_dotenv 的约定），跑真模型前先 `set -a; source <项目根>/.env; set +a`（缺 Key 时模型调用会静默返回空响应、run 以 0 token 结束） |
| `HITL_MODE` | 覆盖 `platform.yaml` 的 `hitl.mode`（disabled/http） |
| `HITL_API_KEY` | 审批服务 Bearer 鉴权（服务端设置后客户端须携带；未设置则本地放行） |
| `PLATFORM_CONFIG` | 覆盖 `--config` 默认路径 |

## 十件工具契约

内部名 `repo.*` → 模型名 `repo__*`（`name-mapping.ts`）。参数全部 typebox 定义，执行前统一过 `contract.ts`（typebox + 补充规则）。risk 三档：**read 自动执行；write / execute 按任务策略进审批**（`approval.gate`：auto=全过审 / none=免审 / 工具名单）。`node --import tsx src/cli.ts contract` 可渲染完整契约表。

| 工具 | risk | 输入要点 | 输出包含 |
|---|---|---|---|
| repo.list_files | read | 相对目录、匹配条件（子串）、数量上限 | 文件路径列表、是否截断 |
| repo.search_code | read | 搜索内容、范围、结果上限 | 命中文件、行号、片段、是否截断 |
| repo.read_file | read | 文件路径、可选起始行与行数 | 内容、实际行号范围、是否截断、全量 sha256 |
| repo.read_directory | read | 目录路径 | 直接子项及类型 |
| repo.write_file | write | 路径、内容、覆盖规则（error/overwrite） | 写入路径、创建或覆盖结果 |
| repo.apply_patch | write | 目标文件、search/replace 锚点补丁 | 应用结果、变更摘要；锚点问题有明确报错（幂等重放标记 already_applied） |
| repo.run_test | execute | 可选测试目标（node --test 文件）；缺省=任务 test_command | 退出码、tests/pass/fail 摘要、failures 列表、输出日志（保头保尾截断 + 全量 sha256）、是否超时 |
| repo.run_command | execute | argv 数组（无 shell）、相对 cwd、超时 | 退出码、stdout/stderr（截断标记）、是否超时 |
| repo.git_diff | read | 可选路径范围 | 实际差异、涉及文件、未跟踪、是否截断、全量 sha256 |
| repo.git_status | read | 可选路径范围 | 已修改 / 已暂存 / 未跟踪分类 |

## 沙箱边界（sandbox.ts）

- 路径必须落在任务 workspace 内：`../` 上跳、绝对路径、symlink 逃逸一律 `SANDBOX_PATH_DENIED`
- 拒绝名单：`sandbox.deny_read/deny_write` + 任务 `deny_write_extra`，有序 glob（`**` 跨目录、`*` 单段），`!` 前缀豁免优先（任务一 `["**","!artifacts/**"]` 表达"只写一份文档"；任务二 `tests/**` 拒写=不改样本已有测试）
- 受控写入例外：任务 `allow_write_extra`（默认空，行为不变）——命中拒绝名单但在此名单内的路径放行（任务二 `["tests/generated/**"]` 允许在受控位置新增测试，已有测试仍拒写；例外不能越过工作区边界）
- 命令：argv 直执行不进 shell；cwd 钉在 workspace；超时 SIGTERM → kill_grace → SIGKILL；stdout/stderr 各自限流（保留头部 + 截断标记）
- 环境隔离：`secret_env_pattern` 命中的变量（API Key 等）不透传子进程

## 本地账本（data/platform.db，首次运行自动创建）

- `audit_records`：谁调了什么、结果与耗时（输出脱敏；入库按 `audit_max_lines/chars` 截断，超限时存 `{data, truncated, full_sha256, full_chars}`——全量哈希永远可核对）
- `trace_events`：每轮上下文渲染（context.rendered）、脚本步骤、审批/恢复事件、`run.finished` 终态（停止原因 / 待批审批 / 交付物核对 / 预算）等
- `approvals`：待批与已批的写操作。状态机 `pending → approved/rejected → executing → consumed/failed`，另有 `superseded`（同调用旧单作废）；建单时记录修改前状态（`pre_state_json`：目标文件 sha256 或最终命令）

## 审批双轨（已确认口径）

- **decider = 决策来源 + 审批组合**：`real`=真模型+人审；`auto`=真模型+by:auto 自批（仍全量落账）；`mock`=scripts/*.yaml 逐字重放（不调模型）
- **disabled（默认）**：Loop 停在 `AWAITING_APPROVAL` → `approvals decide` + `approvals execute` → 重跑 agent 断点续跑
- **http**：runtime 建工单后轮询等待（`wait_timeout_ms`），批准即自动执行并继续 Loop；拒绝/超时/服务不可达 → `APPROVAL_REJECTED` / `APPROVAL_WAIT_TIMEOUT` / `HITL_UNAVAILABLE`（审批留 pending 可重试）
- 审批图规则（谁能批、能否自批）：approver 必须在名单内；发起人自批须 `allow_self_approve`；无效决定不消耗工单（重新 interrupt 等待）
- 恢复纪律（课件 8.2 案例三/四）：
  - 审批期间目标文件被改 → 执行前核对 `pre_state_json`，不一致 `APPROVAL_FILE_CHANGED`，旧授权失效
  - 同一调用重复提交 → 复用已有 open 单不重复建单；消费成功后其余 open 单 `superseded`
  - executing 残留（崩溃）→ 现场核对：已生效补记 `RECOVERED_ALREADY_APPLIED` 继续；未生效旧单作废重新审批；无法判断（如 run_test）→ `RUN_RESULT_UNKNOWN` 停止留人工

## 边界与已知限制

详见 [docs/acceptance.md](docs/acceptance.md)（8.1 逐项验收表 + 8.2 失败案例复盘）。要点：

- `--decider real/auto` 全链路已用 pi-ai faux 离线验证，**未接真实模型**跑两类任务（"测试失败后依据真实日志调整行动"因此为待验证）
- 请求前未估算精确 Token（字符上限近似）；压缩后仍超预算由累计 Token 预算兜底停止；完整日志未存 `output_ref` 产物（全量哈希已入审计）
- 测试生成能力为**受控口径**：仅允许在 `tests/generated/` 新增（allow_write_extra），已有测试拒写；新用例对缺陷的暴露力在真实模型场景才能证明
- `cli eval` 已就绪（独立副本/账本 + 双输出报告）；稳定性结论需固定任务集多次运行积累
- 单次成功是样本证据

## 踩坑记录

### 照搬老师参考实现的命令 → TOOL_NOT_FOUND

**现象**：按老师文档（`week04/4-6/project4`）的命令跑 `invoke memory_remember '{...}'`，返回 `{"ok":false, "code":"TOOL_NOT_FOUND", "content":"没有注册该工具"}`。

**原因**：两套命名体系撞车。本仓库沿用 chapter02/05 的双命名——内部名点分、模型名双下划线（`name-mapping.ts` 做 `.`→`__` 映射）；老师 project4 参考实现把全部工具平铺成单下划线名，内部名＝模型名。单下划线 `memory_remember` 与本仓库的两个注册名都对不上：

| 写法 | 本仓库 | 老师 project4 |
|---|---|---|
| 内部名（CLI / 契约 / 审计用） | `memory.remember` | `memory_remember` |
| 模型名（LLM function calling 用） | `memory__remember` | `memory_remember`（与内部名同名） |
| allowlist | `memory.*` 前缀通配 | 逐个枚举工具名 |

**正确写法**：`memory.remember`（点）或 `memory__remember`（双下划线），`memory.recall` / `memory__recall` 同理。连带差异：老师命令里 `approvals decide <id> --roles maintainer` 的 `--roles` 本仓库 CLI 没有（仅 `--decision/--actor/--remark/--ticket`），照搬会报 unknown option。

**教训**：照搬外部参考实现的命令前，先 `node --import tsx src/cli.ts tools` 对一遍本仓库实际注册的工具名与参数。两套命名技术上都成立（OpenAI 兼容的工具名不允许点号，平铺名天然合法、省一层映射；点分名换来命名空间与 policy 前缀通配）——已决策保持本仓库的点分体系，后续新工具（如 RAG 检索）同样用 `rag.query` 风格。

## 测试

`npm test` → `tests/unit/` 十二份，每件能力一份：契约（kg_contract）/ 运行时（kg_runtime）/ 沙箱（kg_sandbox）/ 工具（kg_tools）/ 任务（kg_tasks）/ 审批（kg_approval，http 用 fetch stub）/ 上下文（kg_context_budget）/ 决策器（kg_decider，含 faux 模型链路）/ 护栏（kg_loop_guard）/ 提示词（kg_prompts）/ 失败案例（kg_failure_cases，对应课件 8.2 四案例）/ 评估入口（kg_eval）。

## 依赖与环境

- Node >= 22.19；TypeScript 经 tsx 直跑（`node --import tsx src/cli.ts`）
- 运行时依赖：`@earendil-works/pi-agent-core` / `pi-ai` / `pi-coding-agent`（0.87.1）、commander、typebox、yaml；开发依赖：tsx、typescript、vitest
- Python 侧（hitl/）见 `hitl/requirements.txt`，使用仓库根 uv 环境
- 样本：`../samples/1_login_demo`（只读+只写一份文档）、`../samples/2_bug_fix/demo-app`（只改 src；已建 git 基线，修复前 7 测 3 败）

## 明确不做

- 不做跨任务批量评估入口（cli eval 留给后续）
- 不接 MCP：十件工具走 pi 的 registerTool 扩展点
- 不修改样本已有测试来让它变绿：`tests/**` 由沙箱拒绝写入
- 不引入向量召回与长期记忆：短期记忆就是受预算约束的对话
