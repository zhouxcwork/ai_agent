# DES-002：前端 Agent 对话轨迹图可视化设计

- **对应任务**：TASK-002
- **关联系统设计**：`docs/design/03-data-model-design.md`、`docs/design/04-api-design.md`、`docs/design/05-frontend-design.md`

## 1. 目录与分层边界
- **框架层**：`src/api/`、`src/stores/`、`src/types/`、`src/utils/`、`src/adapters/`
- **业务视图层**：`src/views/TraceWorkbenchView.vue`、`src/components/trace/*.vue`、`src/components/common/*.vue`

## 2. 核心交互与安全实现要点（解决 M02、M06、M07、M08、O03）
1. **三泳道精确时间轴（`SwimlaneTimeline.vue` + `src/utils/timeline.ts`）**：
   - 按真实比例计算 `leftPct`、`widthPct`，不强行拉伸短事件至 `0.6%` 扭曲真实耗时；极短事件以 2px 视觉标线 + 8px 独立透明点击热区渲染；同泳道重叠事件自动分配子行（`subRow`），同毫秒按 `seq` 稳定排序。
2. **调用流时间线与多维过滤（`EventStreamList.vue` + `TraceTopBar.vue`）**：
   - 状态字段与 `05-frontend-design.md` 100% 对齐：`searchQuery`、`laneFilters`、`statusFilter`、`turnFilter`；
   - 搜索高亮通过纯函数 `splitHighlightSegments()` 分段渲染 `<mark>`，禁止拼接 HTML。
3. **详情抽屉（`DetailInspector.vue`）**：
   - 严禁 `v-html`，全部使用 Vue 文本插值与 `<pre><code>`；
   - 请求计时完整展示：**开始时间、结束时间（运行中为“进行中”）、总时长、首 Token 延迟（注明首次输出类型）、生成耗时、吞吐量（基于输出 Token）**，缺失项统一展示 `—`；Token 明确区分输入 / 输出 / 总计。
4. **本地导入、五态降级与静态打包**：
   - `src/adapters/importAdapter.ts` 限制单文件 ≤ 5MB、事件数 ≤ 5000、嵌套深度 ≤ 20 并做严格运行时 Schema 校验；
   - 阶段 3D 开发前在 `trace-viewer/sample-traces/` 置入固定契约测试样本并通过 Vite 静态打包；按 `05-frontend-design.md` 第 5 节的 5 态降级矩阵处理离线/无DB/无Key/DB异常状态；SSE 收到 `run_finished` 后主动关闭 `EventSource`。
