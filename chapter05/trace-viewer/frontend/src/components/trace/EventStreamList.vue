<template>
  <section class="stream-container" aria-label="调用流时间线">
    <div v-if="events.length === 0" class="stream-empty">
      当前筛选条件下无匹配调用事件
    </div>

    <div v-else class="stream-list">
      <button
        v-for="evt in events"
        :key="evt.id"
        :ref="(el) => setRowRef(evt.id, el as HTMLElement | null)"
        type="button"
        class="stream-row"
        :class="{
          selected: evt.id === selectedEventId,
          'is-child': Boolean(evt.parentId),
          'is-error': evt.status === 'error',
        }"
        @click="emit('select', evt.id)"
      >
        <span class="axis-col">
          <span class="axis-line" />
          <span class="axis-dot" :class="`dot-${evt.lane}`" />
        </span>

        <span class="icon-col" :class="`icon-${evt.lane}`">
          <el-icon v-if="evt.lane === 'model'"><MagicStick /></el-icon>
          <el-icon v-else-if="evt.lane === 'tool'"><Tools /></el-icon>
          <el-icon v-else><User /></el-icon>
        </span>

        <span class="content-col">
          <span class="name-tag" :class="`tag-${evt.lane}`">
            {{ evt.lane === 'model' ? (evt.simulated ? '模拟决策' : evt.name) : evt.name }}
          </span>
          <span class="summary-text">
            <template v-for="(seg, idx) in splitHighlightSegments(evt.summary, searchQuery)" :key="idx">
              <mark v-if="seg.matched" class="hl-mark">{{ seg.text }}</mark>
              <span v-else>{{ seg.text }}</span>
            </template>
          </span>
        </span>

        <span class="meta-col">
          <span v-if="evt.status === 'error'" class="err-pill">失败</span>
          <span v-else-if="evt.status === 'waiting'" class="wait-pill">待批</span>
          <span v-else-if="evt.status === 'running'" class="run-pill">运行中</span>
          <span class="offset-text">{{ formatOffset(evt.startTimeMs, sessionStartMs) }}</span>
          <span class="dur-pill">{{ formatEventDuration(evt) }}</span>
        </span>
      </button>
    </div>
  </section>
</template>

<script setup lang="ts">
import { watch } from 'vue';
import { MagicStick, Tools, User } from '@element-plus/icons-vue';
import type { TraceEvent } from '@/types/trace';
import { formatDurationShort, formatOffset, splitHighlightSegments } from '@/utils/format';

interface Props {
  events: TraceEvent[];
  sessionStartMs: number;
  selectedEventId: string | null;
  searchQuery: string;
}

const props = defineProps<Props>();

const emit = defineEmits<{
  (e: 'select', eventId: string): void;
}>();

const rowRefs = new Map<string, HTMLElement>();

function setRowRef(id: string, el: HTMLElement | null): void {
  if (el) rowRefs.set(id, el);
  else rowRefs.delete(id);
}

function formatEventDuration(evt: TraceEvent): string {
  if (evt.endTimeMs === null && evt.status !== 'running') return '未知';
  return formatDurationShort(evt.durationMs);
}

watch(
  () => props.selectedEventId,
  (id) => {
    if (!id) return;
    const el = rowRefs.get(id);
    el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  },
);
</script>

<style scoped>
.stream-container {
  flex: 1;
  overflow-y: auto;
  background: #ffffff;
}

.stream-empty {
  padding: 48px 16px;
  text-align: center;
  color: var(--text-muted);
}

.stream-list {
  display: flex;
  flex-direction: column;
  padding: 6px 0 24px;
}

.stream-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  box-sizing: border-box;
  overflow: hidden;
  border: none;
  border-left: 3px solid transparent;
  background: transparent;
  padding: 7px 16px 7px 14px;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s;
}

.stream-row:hover {
  background: #f8fafc;
}

.stream-row.selected {
  background: var(--bg-selected);
  border-left-color: var(--color-accent);
}

.stream-row.is-child {
  padding-left: 26px;
}

.stream-row.is-error .summary-text {
  color: #b91c1c;
}

.axis-col {
  position: relative;
  width: 12px;
  align-self: stretch;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.axis-line {
  position: absolute;
  top: -7px;
  bottom: -7px;
  width: 1px;
  background: #e5e7eb;
}

.axis-dot {
  position: relative;
  z-index: 1;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #9ca3af;
}

.dot-input {
  background: var(--lane-input);
}
.dot-model {
  background: var(--lane-model);
}
.dot-tool {
  background: var(--lane-tool);
}

.icon-col {
  width: 22px;
  height: 22px;
  border-radius: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  font-size: 13px;
}

.icon-input {
  background: #ecfdf5;
  color: #059669;
}
.icon-model {
  background: #f5f3ff;
  color: #7c3aed;
}
.icon-tool {
  background: #fffbeb;
  color: #d97706;
}

.content-col {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  display: flex;
  align-items: center;
  gap: 8px;
}

.name-tag {
  font-size: 12px;
  font-weight: 600;
  flex-shrink: 0;
  max-width: 148px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: var(--text-primary);
}

.tag-model {
  color: #6d28d9;
}
.tag-tool {
  color: #b45309;
}
.tag-input {
  color: #047857;
}

.summary-text {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  color: #374151;
}

.meta-col {
  display: inline-flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-width: 112px;
  flex-shrink: 0;
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}

.offset-text {
  font-size: 11px;
  color: var(--text-muted);
}

.dur-pill {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  background: var(--bg-subtle);
  color: var(--text-secondary);
}

.err-pill,
.wait-pill,
.run-pill {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  font-weight: 500;
}

.err-pill {
  background: #fef2f2;
  color: #b91c1c;
}
.wait-pill {
  background: #fffbeb;
  color: #b45309;
}
.run-pill {
  background: #eff6ff;
  color: #1d4ed8;
}
</style>
