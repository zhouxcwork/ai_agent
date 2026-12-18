# 验收与工程复盘（对应课件 3.7 第 8 节）

状态标记：**通过 / 失败 / 待验证 / 未覆盖**；每项附证据位置。
证据约定：`tests/unit/kg_*.test.ts` 为自动化证据（`npm test` 全绿）；`trace` 列为端到端重跑的运行记录（`node --import tsx src/cli.ts trace <id>`），验收后回填。

## 8.1 按项目目标逐项验收

### 课件 1.4 交付范围八项目标

| # | 目标 | 状态 | 证据位置 |
|---|---|---|---|
| 1 | 十件仓库工具全部可用 | 通过 | `kg_tools.test.ts`（十件逐一）；CLI `tools`/`contract` |
| 2 | 两类任务完成端到端验收 | 通过（mock 离线）/ 待验证（真实模型） | AC-2/AC-3 重跑记录（trace 见下）；`--decider real` 未接真模型验收（见 8.3） |
| 3 | 参数经过校验，操作受执行边界约束 | 通过 | `kg_runtime.test.ts`（参数错不进 handler / 越界经入口被拒）；`kg_sandbox.test.ts`（逃逸/名单/symlink）；`kg_contract.test.ts` |
| 4 | 测试失败后依据真实日志调整行动 | 待验证 | mock 为预写脚本，非"读日志后决策"；失败日志保留证据已具备（`kg_failure_cases.test.ts` 案例二：failures 列表 + 尾部汇总 + 全量哈希）；真实模型链路由 faux 离线验证（`kg_decider.test.ts`），接真模型后复验 |
| 5 | 审批前暂停，批准后执行对应操作 | 通过 | AC-2/AC-3 重跑（run_test 首步即拦）；`kg_approval.test.ts`（disabled 闭环 + http 轮询）；`kg_failure_cases.test.ts` 案例三 |
| 6 | 恢复时核对现场，避免盲目重放写操作 | 通过 | `kg_failure_cases.test.ts` 案例四（已生效补记 / 未生效作废重审 / 不可判断人工）；案例三（APPROVAL_FILE_CHANGED / 复用不重复建单 / superseded） |
| 7 | Trace、状态与 Git 差异支持复核 | 通过 | `trace`（run.started/step/approval/recovered/run.finished 全事件）；`audit`；AC-3 重跑的 `git_diff` 输出 |
| 8 | 失败原因清楚、可定位、可恢复 | 通过 | 结构化 INVALID_ARGUMENT（started:false + 字段明细）；RUN_RESULT_UNKNOWN / APPROVAL_FILE_CHANGED / HITL_UNAVAILABLE 等明确停止码；`run.finished` 入账 |

### 任务一能力子项（课件开场清单）

| 能力 | 状态 | 证据 |
|---|---|---|
| 搜索认证相关代码 | 通过 | `understand-login.yaml` 步骤 1 `repo.search_code`；AC-2 重跑 trace |
| 阅读路由、中间件、Service、数据库 | 通过 | 脚本读 9 文件（app/login/profile/auth-service/user-repository/password/token/auth-middleware/database） |
| 梳理调用链 | 通过 | `artifacts/login-flow.md` 主链路五步 + 会话校验旁路 |
| 输出模块说明 | 通过 | 同上文档 |
| 给出相关文件路径 | 通过 | 文档"相关文件"清单节 |
| 样本不存在的模块不补写不编造 | 通过 | 文档内容与源码逐一核对（auth-middleware/profile/database 均实读） |

### 任务二能力子项

| 能力 | 状态 | 证据 |
|---|---|---|
| 定位函数 | 通过 | `search_code isSessionExpired` + `read_file session-policy.ts` |
| 分析已有测试 | 通过 | 脚本读 `tests/session-policy.test.ts`、`tests/session-boundary.test.ts` |
| 编写测试 | 通过（受控口径） | 8.5 优化项 1 落地：`allow_write_extra: ["tests/generated/**"]`——已有测试仍拒写，仅在受控位置新增 `tests/generated/session-regression.test.ts`（回归守护）；eval 副本实测 8/8 全绿。新用例对缺陷的暴露力在真实模型场景证明 |
| 执行测试、读取失败日志 | 通过 | run_test 两次（4/3 → 7/7）；failures 提取 + 尾部保留 + 全量哈希 |
| 修正代码 | 通过 | 仅改 `src/auth/session-policy.ts`（git diff 核对） |
| 输出变更说明 | 通过 | `artifacts/fix-notes.md`（缺陷/影响/修改/验证） |

## 8.2 失败案例复盘（现象 → 执行事实 → 处理规则 → 修复证据）

### 案例一：参数错误，工具有没有提前执行？

- 现象：`write_file` 缺 `content`。
- 执行事实：typebox 契约在进入 handler 前拒绝；审计只有 `policy_decision/INVALID_ARGUMENT`，无 `tool_execution` 记录，文件未创建。
- 处理规则：错误结构化回写 `{error:{code,message,details:{field}}, execution:{started:false}, tool_call_id}`——调用编号进下一轮可关联；修正后提交**新调用**重新过完整检查；重复错误受 LoopGuard 重复熔断约束。
- 修复证据：`kg_failure_cases.test.ts`（started:false + field:content + 文件不变 + 修正后恰好执行一次）。

### 案例二：测试失败，系统有没有把执行结束当成任务完成？

- 现象：测试进程正常结束但退出码 1。
- 执行事实：`run_test` 工具执行成功（结果入库、failures 提取），与任务完成**分别判定**；`tests_pass` 型交付物由程序重跑 `test_command` 按退出码核对。
- 处理规则：测试进程结束 ≠ 修复完成；提示词承诺不替代完成条件；真实模型路径另有缺项受控继续（getFollowUpMessages，上限 2 次，预算兜底）。
- 修复证据：`kg_failure_cases.test.ts`（steps success 但 stop=DELIVERABLE_INCOMPLETE；failures 含用例名；长输出截断后尾部 ✖/fail 仍在）。

### 案例三：审批中断，恢复后会不会错用旧授权？

- 现象：审批 pending 期间目标文件被外部修改；同一调用被重复提交。
- 执行事实：审批建单时记录修改前状态（`pre_state_json`：目标文件 sha256 / 最终命令）；执行前重算比对；同调用已有 open 单时复用、不重复建单。
- 处理规则：文件变化 → `APPROVAL_FILE_CHANGED`，旧授权失效需重新审批；重复批准/重复执行被 CAS（executing 单次消费）与 superseded（同调用其余 open 单作废）双重拦截；有效期（TTL）保留。
- 修复证据：`kg_failure_cases.test.ts` 案例三三用例。

### 案例四：文件已经修改，执行结果没有保存

- 现象：审批 claim 后（executing）进程崩溃——文件可能已写，但无 success 审计。
- 执行事实：重跑同调用时发现 executing 残留单，按现场核对三分支处理。
- 处理规则：**已应用**（write_file 内容一致 / apply_patch 替换结果就位）→ 补记 `RECOVERED_ALREADY_APPLIED` 并消费审批，不重复写入；**未应用** → 旧单 superseded 作废，重新走审批；**无法判断**（run_test 等无现场状态工具）→ `RUN_RESULT_UNKNOWN` 停止、审批保留 executing、人工接管。核心：状态与执行事实一致，不盲目重放。
- 修复证据：`kg_failure_cases.test.ts` 案例四三用例。

## 8.3 本次实现的边界与已知限制

- **待接入：严格真实模型模式**。`--decider real/auto` 全链路已由 pi-ai faux 离线验证（`kg_decider.test.ts`，零网络），但未接 DeepSeek 真实跑两类任务；"测试失败后依据真实日志调整行动"因此整体为待验证。
- **待接入：部分上下文规则**。请求前未估算 Token（字符上限 ≠ 精确 Token 数）；压缩后仍超预算时未实现"停止请求并记录原因"（由累计 Token 预算兜底）；摘要未特化保留"未解决失败"清单；完整日志未存 `output_ref` 可回读产物（全量哈希已入审计）。
- **测试生成为受控口径**（8.5 优化项 1 已落地）：仅 `tests/generated/**` 可写（`allow_write_extra`），已有测试拒写；新用例对缺陷的暴露力需真实模型场景证明。
- **`cli eval` 已就绪**（8.5 优化项 2）：独立工作副本与独立账本、双输出报告、待审批不计完成；稳定性结论需固定任务集多次运行积累。
- **单次成功是样本证据**：AC-2/AC-3 各一次干净状态重跑 + eval 两模式各一次；多次记录待积累。
- 已完成能力均有代码与验收记录支持：单测 77 用例（`npm test` 全绿）+ 本文档证据位置 + 端到端 trace。

## 端到端验收记录（干净状态重跑，2026-11-09）

重置动作：`rm -f data/platform.db`、清 `samples/1_login_demo/artifacts/*`、`git -C ../samples/2_bug_fix/demo-app checkout -- src`、删 `artifacts/fix-notes.md`。

| 项 | 结果 | trace_id / 证据 |
|---|---|---|
| AC-1 | 通过 | `npm test`：11 文件 71 用例全绿；`npx tsc --noEmit` 无错 |
| AC-2 | 通过 | `3cd0f464`（search_code + 读目录/列文件 + 读 9 文件 → 写文档停审批 `49ad2141`）→ 批准执行（login-flow.md 2337 字节）→ `52be71c9` 断点续跑 COMPLETED |
| AC-3 | 通过 | `d41b41ed` run_test 首步即拦（`06c4658b`，批后 7/4/3）→ `6cc4b17d` 读测试+定位+补丁拦（`616f9000`）→ `847a7384` 复跑拦（`3adf8ff8`，7/7）→ `4876ca40` git_status/diff 自动 + 变更说明拦（`a7d8110d`）→ `d6db546d` COMPLETED（tests_pass）；`git status` 仅 `M src/auth/session-policy.ts` + 新增 `artifacts/fix-notes.md` |
| AC-4 | 通过 | write_file 缺 content → `{error:{code:INVALID_ARGUMENT, details:{field:"content"}}, execution:{started:false}, tool_call_id}`；`../../../etc/passwd` → SANDBOX_PATH_DENIED |
| AC-5 | 通过 | `a79b21fc`：`cat package-lock.json` 工具层 8000/16987 字符截断 + `stdout_sha256`；审计入库 4000/9129 截断 + `full_sha256` |
| http 模式 | 通过 | 不启服务先跑 → HITL_UNAVAILABLE（审批 `cb3608d8` 留 pending）；启服务重跑 → 复用同一单建工单 `T-98cc377b`（未新建）→ zxc 批准 → `e081f000` 自动执行 COMPLETED |
| 任务路由 | 通过 | `--task 不存在的任务` → 报错并列出可选任务（exit 2） |

## 8.5 优化项验收（2026-11-10，P7 补齐限制）

| 优化项 | 结果 | 证据 |
|---|---|---|
| 1 受控新增测试（allow_write_extra） | 通过 | `kg_sandbox.test.ts`（例外放行/名单外仍拒/默认空不变/不越边界/工具层路径感知）；`kg_tasks.test.ts`（字段解析）；eval auto 真实跑：副本写入 `tests/generated/session-regression.test.ts`、已有测试未被改（git diff 仅 `src/auth/session-policy.ts`）、`npm test` 8/8（run_test 跑到新增测试）；样本 test 脚本 `tests/**/*.test.ts` 天然匹配子目录（实测 8/8），无需样本侧改动 |
| 2 评估入口 cli eval | 通过 | `kg_eval.test.ts`（auto 完整跑+报告字段+独立副本账本；manual 待审批不计完成+无写副作用；未知任务报错）；真实跑：auto 两任务 COMPLETED/pass（13/12 次调用、1/6 次审批、fix-session diff 仅 src+受控新增），manual 两任务 AWAITING_APPROVAL/pending_approval；报告 `artifacts/eval_report.md` + `eval-runs/<ts>/eval_report.json` |
| 3 提示词变量清单 | 天然满足 | prompts.yaml 自首版即声明全部六变量，缺变量报错（`kg_prompts.test.ts`） |
| 4 清理 gateway.yaml | 不适用 | v2 从未创建该文件 |
| 5 任务一样本口径 | 已做 | 2026-11-09 F10 补读 auth-middleware 等（见 8.1 任务一表） |
