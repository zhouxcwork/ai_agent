<template>
  <aside class="sidebar">
    <div class="brand">
      <span class="brand-logo">◈</span>
      <span class="brand-name">Trace Viewer</span>
      <span class="brand-tag">HARNESS</span>
    </div>

    <div class="sidebar-actions">
      <el-tooltip
        :disabled="backendOnline"
        content="后端监控服务未连接（当前为离线示例模式）"
        placement="right"
      >
        <el-button
          class="new-btn"
          :disabled="!backendOnline || isRunning"
          @click="emit('open-new')"
        >
          <el-icon><Plus /></el-icon>
          <span>新会话</span>
        </el-button>
      </el-tooltip>

      <label class="import-btn" title="导入本地 JSON / JSONL 轨迹文件">
        <el-icon><Upload /></el-icon>
        <span>导入 JSON / JSONL</span>
        <input
          type="file"
          accept=".json,.jsonl"
          class="hidden-input"
          @change="handleFileChange"
        />
      </label>
    </div>

    <div class="section-header">
      <span>工作区会话</span>
      <span class="count">{{ sessions.length }}</span>
    </div>

    <div class="session-list">
      <button
        v-for="item in sessions"
        :key="item.id"
        type="button"
        class="session-item"
        :class="{ active: item.id === currentId }"
        @click="emit('select', item.id)"
      >
        <div class="session-title-row">
          <span class="status-dot" :class="`s-${item.status}`" />
          <span class="session-title" :title="item.title">{{ item.title }}</span>
        </div>
        <div class="session-meta">
          <span class="source-pill" :class="`src-${item.source}`">{{ sourceLabel(item.source) }}</span>
          <span>{{ item.turnCount }} 轮 · {{ item.callCount }} 调用</span>
          <span class="meta-dur">{{ formatDurationShort(item.totalDurationMs) }}</span>
        </div>
      </button>

      <div v-if="sessions.length === 0" class="empty-tip">暂无会话记录</div>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { Plus, Upload } from '@element-plus/icons-vue';
import type { SessionSource, TraceSummary } from '@/types/trace';
import { formatDurationShort } from '@/utils/format';

interface Props {
  sessions: TraceSummary[];
  currentId: string | null;
  backendOnline: boolean;
  isRunning: boolean;
}

defineProps<Props>();

const emit = defineEmits<{
  (e: 'select', id: string): void;
  (e: 'open-new'): void;
  (e: 'import-file', payload: { filename: string; text: string }): void;
}>();

function sourceLabel(source: SessionSource): string {
  if (source === 'live-db') return '实时库';
  if (source === 'sample') return '示例';
  return '导入';
}

async function handleFileChange(evt: Event): Promise<void> {
  const input = evt.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const text = await file.text();
  emit('import-file', { filename: file.name, text });
  input.value = '';
}
</script>

<style scoped>
.sidebar {
  width: 256px;
  flex-shrink: 0;
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border-color);
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.brand {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 14px 16px 12px;
}

.brand-logo {
  font-size: 18px;
  color: var(--color-accent);
}

.brand-name {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.2px;
}

.brand-tag {
  font-size: 10px;
  font-weight: 700;
  background: #111827;
  color: #ffffff;
  padding: 2px 5px;
  border-radius: 4px;
}

.sidebar-actions {
  padding: 0 12px 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.new-btn {
  width: 100%;
  justify-content: center;
  border-radius: 8px;
  font-weight: 500;
}

.import-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 12px;
  border: 1px dashed #cbd5e1;
  border-radius: 8px;
  background: #ffffff;
  color: var(--text-secondary);
  font-size: 12px;
  cursor: pointer;
  transition: border-color 0.15s, color 0.15s;
}

.import-btn:hover {
  border-color: var(--color-accent);
  color: var(--color-accent);
}

.hidden-input {
  display: none;
}

.section-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 16px 6px;
  font-size: 12px;
  color: var(--text-secondary);
  font-weight: 500;
}

.count {
  background: #e5e7eb;
  color: #374151;
  border-radius: 999px;
  padding: 0 6px;
  font-size: 11px;
}

.session-list {
  flex: 1;
  overflow-y: auto;
  padding: 4px 8px 16px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.session-item {
  width: 100%;
  text-align: left;
  border: none;
  background: transparent;
  padding: 9px 10px;
  border-radius: 8px;
  cursor: pointer;
  transition: background 0.15s;
}

.session-item:hover {
  background: #eceff4;
}

.session-item.active {
  background: #e2e8f0;
}

.session-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}

.status-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.s-completed {
  background: #10b981;
}
.s-waiting {
  background: #f59e0b;
}
.s-running {
  background: #2563eb;
}
.s-error {
  background: #ef4444;
}

.session-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.session-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11px;
  color: var(--text-secondary);
}

.source-pill {
  padding: 1px 5px;
  border-radius: 4px;
  font-size: 10px;
}

.src-live-db {
  background: #dbeafe;
  color: #1d4ed8;
}
.src-sample {
  background: #ede9fe;
  color: #6d28d9;
}
.src-imported {
  background: #fef3c7;
  color: #b45309;
}

.meta-dur {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}

.empty-tip {
  padding: 24px 12px;
  text-align: center;
  color: var(--text-muted);
}
</style>
