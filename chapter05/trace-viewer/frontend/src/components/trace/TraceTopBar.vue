<template>
  <header class="top-bar">
    <div class="tab-row">
      <div class="tabs">
        <button
          type="button"
          class="tab-btn"
          :class="{ active: activeTab === 'conversation' }"
          @click="emit('change-tab', 'conversation')"
        >
          对话
        </button>
        <button
          type="button"
          class="tab-btn"
          :class="{ active: activeTab === 'trace' }"
          @click="emit('change-tab', 'trace')"
        >
          轨迹
        </button>
      </div>

      <div class="right-ops">
        <StatusBadge v-if="session" :status="session.status" />
        <el-button
          size="small"
          :disabled="!session"
          title="导出脱敏后的标准轨迹 JSON"
          @click="emit('export')"
        >
          <el-icon><Download /></el-icon>
          <span>导出 JSON</span>
        </el-button>
      </div>
    </div>

    <div v-if="activeTab === 'trace' && session" class="toolbar-row">
      <div class="metrics-chips">
        <span class="chip">
          <el-icon><Timer /></el-icon>
          <span>时长 {{ formatDuration(session.totalDurationMs) }}</span>
        </span>
        <span class="chip">
          <el-icon><ChatDotRound /></el-icon>
          <span>轮次 {{ session.turnCount }}</span>
        </span>
        <span class="chip">
          <el-icon><Operation /></el-icon>
          <span>调用 {{ session.callCount }}</span>
        </span>
        <span v-if="session.totalTokens !== undefined" class="chip">
          <span>Token {{ formatTokens(session.totalTokens) }}</span>
        </span>
      </div>

      <div class="filter-controls">
        <button
          v-for="lane in laneButtons"
          :key="lane.key"
          type="button"
          class="lane-toggle"
          :class="[`lane-${lane.key}`, { off: !laneFilters[lane.key] }]"
          @click="emit('toggle-lane', lane.key)"
        >
          <span class="lane-dot" />
          {{ lane.label }}
        </button>

        <el-select
          :model-value="statusFilter"
          size="small"
          class="mini-select"
          aria-label="按状态筛选"
          @update:model-value="(val: TraceStatus | 'all') => emit('update:statusFilter', val)"
        >
          <el-option label="全部状态" value="all" />
          <el-option label="已完成" value="completed" />
          <el-option label="等待审批" value="waiting" />
          <el-option label="异常" value="error" />
          <el-option label="运行中" value="running" />
        </el-select>

        <el-select
          v-if="availableTurns.length > 1"
          :model-value="turnFilter"
          size="small"
          class="mini-select"
          aria-label="按轮次筛选"
          @update:model-value="(val: number | 'all') => emit('update:turnFilter', val)"
        >
          <el-option label="全部轮次" value="all" />
          <el-option
            v-for="turn in availableTurns"
            :key="turn"
            :label="`第 ${turn} 轮`"
            :value="turn"
          />
        </el-select>

        <el-input
          :model-value="searchQuery"
          size="small"
          clearable
          placeholder="搜索工具、内容或报错..."
          class="search-input"
          @update:model-value="(val: string) => emit('update:searchQuery', val)"
        >
          <template #prefix>
            <el-icon><Search /></el-icon>
          </template>
        </el-input>
      </div>
    </div>
  </header>
</template>

<script setup lang="ts">
import { ChatDotRound, Download, Operation, Search, Timer } from '@element-plus/icons-vue';
import StatusBadge from '@/components/common/StatusBadge.vue';
import type { TraceLane, TraceSession, TraceStatus } from '@/types/trace';
import { formatDuration, formatTokens } from '@/utils/format';

interface Props {
  session: TraceSession | null;
  activeTab: 'conversation' | 'trace';
  searchQuery: string;
  laneFilters: Record<TraceLane, boolean>;
  statusFilter: TraceStatus | 'all';
  turnFilter: number | 'all';
  availableTurns: number[];
}

defineProps<Props>();

const emit = defineEmits<{
  (e: 'change-tab', tab: 'conversation' | 'trace'): void;
  (e: 'toggle-lane', lane: TraceLane): void;
  (e: 'update:searchQuery', val: string): void;
  (e: 'update:statusFilter', val: TraceStatus | 'all'): void;
  (e: 'update:turnFilter', val: number | 'all'): void;
  (e: 'export'): void;
}>();

const laneButtons: Array<{ key: TraceLane; label: string }> = [
  { key: 'input', label: '输入' },
  { key: 'model', label: '模型' },
  { key: 'tool', label: '工具' },
];
</script>

<style scoped>
.top-bar {
  border-bottom: 1px solid var(--border-color);
  background: #ffffff;
  flex-shrink: 0;
}

.tab-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 18px;
  height: 44px;
  border-bottom: 1px solid #f1f5f9;
}

.tabs {
  display: flex;
  gap: 20px;
  height: 100%;
}

.tab-btn {
  border: none;
  background: transparent;
  font-size: 14px;
  font-weight: 500;
  color: var(--text-secondary);
  cursor: pointer;
  padding: 0 2px;
  border-bottom: 2px solid transparent;
}

.tab-btn.active {
  color: var(--text-primary);
  border-bottom-color: var(--color-accent);
  font-weight: 600;
}

.right-ops {
  display: flex;
  align-items: center;
  gap: 10px;
}

.toolbar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 8px 18px;
}

.metrics-chips {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 10px;
  background: var(--bg-subtle);
  border-radius: 6px;
  font-size: 12px;
  font-weight: 500;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.filter-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.lane-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border: 1px solid var(--border-color);
  border-radius: 6px;
  background: #ffffff;
  font-size: 12px;
  cursor: pointer;
}

.lane-toggle.off {
  opacity: 0.4;
}

.lane-dot {
  width: 8px;
  height: 8px;
  border-radius: 2px;
}

.lane-input .lane-dot {
  background: var(--lane-input);
}
.lane-model .lane-dot {
  background: var(--lane-model);
}
.lane-tool .lane-dot {
  background: var(--lane-tool);
}

.mini-select {
  width: 102px;
}

.search-input {
  width: 200px;
}
</style>
