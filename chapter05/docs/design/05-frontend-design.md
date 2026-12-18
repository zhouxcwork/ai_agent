# 05. 前端架构与交互设计（05-frontend-design.md）

> 修订版（已解决评审 M02、M05、M06、M07、M08、O03）。严格遵循 `frontend-spec.md`：Vue 3 `<script setup lang="ts">` + TypeScript `strict: true` + Pinia + Element Plus + Vitest + ESLint；组件单文件 ≤ 300 行。

## 1. 页面布局与视觉规范（对齐参考图）
- **整体风格**：浅色专业开发工具风格（白底 `#FFFFFF`、侧栏浅灰 `#F7F8FA`、边框 `#E5E7EB`），泳道主题色：
  - 输入泳道：`#10B981`（用户输入绿）/ `#3B82F6`（审批/系统蓝）
  - 模型泳道：`#8B5CF6`（模型紫）
  - 工具泳道：`#D97706`（工具橙）
  - 错误高亮：`#EF4444`（错误红）；等待审批：`#F59E0B`（琥珀黄）
  - 当前选中：`#EFF6FF` 浅蓝底 + 左侧 `3px solid #2563EB` 竖条
- **三栏骨架**：
  1. **左侧导航栏（250px，可折叠）**：品牌标识、`+ 新会话` 按钮（离线模式置灰并提示原因）、`导入轨迹` 按钮、会话列表（按来源分标 `实时` / `示例` / `导入`，展示标题、轮次、总耗时与状态点）。
  2. **主工作区（自适应）**：
     - **顶部标签栏**：`对话` | `轨迹`（默认）+ 右侧导出脱敏 JSON 按钮；
     - **轨迹工具栏**：汇总芯片（`时长`、`轮次`、`调用`、`Token`）、泳道过滤开关（输入/模型/工具）、状态筛选下拉、轮次筛选下拉、关键词搜索框；
     - **三泳道时间轴总览（固定高度 ~108px）**：输入/模型/工具三条泳道 + 时间刻度尺 + 缩放控制（`1x`–`8x`）；
     - **中部调用流时间线（可滚动）**：每行展示左侧时间轴节点圆点、类型图标、内容/工具摘要（搜索词使用安全文本分段 `<mark>` 高亮）、相对开始时间与持续时长徽标；点击任一行联动高亮泳道色块并打开右侧抽屉。
  3. **右侧详情抽屉（390px，可关闭）**：
     - 标题栏：角色徽标 + `第 N 轮 · 第 M 步`（输入节点显示 `第 N 轮 · 输入`）+ 关闭按钮；
     - 3 个 Tab：`概述` | `预览` | `原始内容`；
     - 概述页分 3 块：
       1. 基础元信息：来源（`请求 #N` 或工具调用 ID）、状态、模型/工具名、父调用（若是推断关联则标注`（推断）`）、Token 明细（输入 / 输出 / 总计）；
       2. 预览区：可折叠「思考」+ 正文/工具入参与返回预览 + 错误信息块（如有）；
       3. **请求计时（解决 O03）**：开始时间（`YYYY-MM-DD HH:mm:ss.SSS`）、**结束时间**（运行中显示 `进行中`）、总时长、首 Token 延迟（TTFT，注明首次输出类型）、生成时长、吞吐量（明确基于输出 Token 计算）；缺失字段统一显示 `—`。

## 2. 组件拆分清单（单组件 ≤ 300 行）
| 文件路径 | 职责 |
| :--- | :--- |
| `src/views/TraceWorkbenchView.vue` | 三栏主工作台容器、离线/异常横幅与布局协调 |
| `src/components/trace/SessionSidebar.vue` | 左侧会话列表、来源分组、触发新会话与本地导入 |
| `src/components/trace/TraceTopBar.vue` | 对话/轨迹页签、汇总芯片、搜索与泳道/状态/轮次过滤 |
| `src/components/trace/SwimlaneTimeline.vue` | 三泳道精确时间轴、短事件标线、扩展热区、分层重叠与缩放 |
| `src/components/trace/EventStreamList.vue` | 垂直时间线调用流、父子缩进、选中态同步与滚动定位 |
| `src/components/trace/DetailInspector.vue` | 右侧详情抽屉（概述/预览/原始内容、思考折叠、含结束时间的请求计时） |
| `src/components/trace/ConversationView.vue` | 「对话」页签：还原用户/助手/工具/系统气泡，点击工具卡片跳至轨迹节点 |
| `src/components/trace/NewSessionDialog.vue` | 「+ 新会话」弹窗：任务、模式（mock/real/auto）、提示词与自动审批风险提示 |
| `src/components/common/StatusBadge.vue` | 通用状态、来源与角色徽标组件 |

## 3. Pinia 状态设计（`src/stores/traceStore.ts`，解决 M02）
- **State**：
  - `sessions: TraceSummary[]`、`currentSession: TraceSession | null`
  - `activeTab: 'conversation' | 'trace'`
  - `selectedEventId: string | null`、`inspectorOpen: boolean`
  - `searchQuery: string`
  - `laneFilters: Record<TraceLane, boolean>`
  - `statusFilter: TraceStatus | 'all'`
  - `turnFilter: number | 'all'`
  - `zoomLevel: number`（`1`–`8`）
  - `isRunning: boolean`、`liveStreamText: string`
  - `health: { backendOnline: boolean; dbAvailable: boolean; hasApiKey: boolean; dbError: string | null }`
- **Getters**：`filteredEvents`、`selectedEvent`、`availableTurns`、`timelineRange`
- **Actions**：`bootstrap()`、`selectSession(id)`、`selectEvent(id)`、`startNewRun(payload)`、`importLocalFile(filename, text)`、`exportCurrentSession()`

## 4. 三泳道精确时间轴算法（`src/utils/timeline.ts`，解决 M06）
放弃强行将短事件拉伸为 `0.6%` 宽度（会扭曲真实耗时并在尾部挤压），改为**真实比例绘制 + 视觉最小标线 + 独立点击热区**：
```ts
export interface BlockLayout {
  leftPct: number       // 严格按真实开始时间定位：[0, 100]
  widthPct: number      // 严格按真实持续时长比例：[0, 100 - leftPct]
  isPin: boolean        // widthPct 折算像素 < 2px 时标记为短事件标线（渲染 2px 视觉竖条 + 8px 透明点击热区）
  subRow: number        // 同泳道重叠事件自动分配子行（0, 1, ...），避免互相遮挡
}
```
同时间戳事件按 `event.seq`（源自数据库 `rowid`）稳定排序。

## 5. 五态降级矩阵与静态示例打包（解决 M07）
前端通过 Vite `import.meta.glob` / 静态导入内置 `trace-viewer/sample-traces/*.json`（阶段 3D 先放固定契约测试样本，阶段 7 替换为本地实测最新脱敏样本）：

| 后端 | 数据库 | API Key | 前端行为 |
| :--- | :--- | :--- | :--- |
| 无 | 无 | 无 | 展示离线提示条；加载内置示例、完整轨迹分析、本地 JSON/JSONL 导入与脱敏导出；禁用「+ 新会话」 |
| 有 | 无 | 无 | 加载示例；允许启动 `mock` 新会话（自动建库） |
| 有 | 有 | 无 | 加载历史账本 + 示例；允许启动 `mock`，选择 `real/auto` 时提示需配置 `DEEPSEEK_API_KEY` |
| 有 | 有 | 有 | 全功能可用 |
| 有 | 异常 | 任意 | 顶部展示账本异常警告，保留内置示例与导入功能不崩溃 |

## 6. 前端安全与 XSS 防护细则（解决 M08）
1. 全面禁止 `v-html` 与 `innerHTML`，全部内容（含错误消息、工具输出、导入内容、原始 JSON）仅使用 Vue 文本插值（`{{ }}`）渲染，HTML 标签按纯文本展示。
2. 搜索关键词高亮采用纯函数 `splitHighlightSegments(text, query)` 拆分为 `{ text, matched }[]` 数组渲染 `<mark>`，绝不拼接 HTML 字符串。
3. 本地导入（`importAdapter.ts`）执行运行时结构校验，强制限制：单文件 ≤ 5MB、单会话事件数 ≤ 5000、JSON 嵌套深度 ≤ 20，超限或结构非法直接给出明确中文错误提示。
4. 禁止将工具输出或入参中的字符串直接渲染为可执行 `href="javascript:..."` 链接。
