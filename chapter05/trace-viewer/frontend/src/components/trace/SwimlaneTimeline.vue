<template>
  <section class="timeline-card" aria-label="三泳道时间轴总览">
    <div class="timeline-header">
      <div ref="ticksTrackRef" class="ticks-track">
        <span
          v-for="tick in ticks"
          :key="tick.pct"
          class="tick-label"
          :style="{ left: `${tick.pct}%` }"
        >
          {{ tick.label }}
        </span>
      </div>
      <div class="zoom-bar">
        <button type="button" class="zoom-btn" title="缩小时间轴" @click="emit('zoom', zoomLevel - 1)">-</button>
        <span class="zoom-val">{{ zoomLevel }}x</span>
        <button type="button" class="zoom-btn" title="放大时间轴" @click="emit('zoom', zoomLevel + 1)">+</button>
      </div>
    </div>

    <div class="lanes-scroll">
      <div class="lanes-inner" :style="{ width: `${zoomLevel * 100}%` }">
        <div
          v-for="lane in lanes"
          :key="lane.lane"
          class="lane-row"
          :style="{ height: `${Math.max(1, lane.rowCount) * 18 + 6}px` }"
        >
          <div class="lane-name">{{ lane.label }}</div>
          <div class="lane-track">
            <button
              v-for="block in lane.blocks"
              :key="block.event.id"
              type="button"
              class="block-hit"
              :class="{
                selected: block.event.id === selectedEventId,
                'is-pin': block.isPin,
              }"
              :style="{
                left: `${block.leftPct}%`,
                width: block.isPin ? '8px' : `${block.widthPct}%`,
                top: `${block.subRow * 18 + 3}px`,
              }"
              :title="blockTooltip(block.event)"
              @click="emit('select', block.event.id)"
            >
              <span
                class="block-bar"
                :class="[`bar-${block.event.lane}`, `st-${block.event.status}`, { 'pin-bar': block.isPin }]"
              />
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type { TraceEvent } from '@/types/trace';
import { formatDurationShort, formatOffset } from '@/utils/format';
import { buildSwimlaneLayouts, buildTimeTicks } from '@/utils/timeline';

interface Props {
  events: TraceEvent[];
  sessionStartMs: number;
  totalDurationMs: number;
  selectedEventId: string | null;
  zoomLevel: number;
}

const props = defineProps<Props>();

const emit = defineEmits<{
  (e: 'select', eventId: string): void;
  (e: 'zoom', level: number): void;
}>();

const ticksTrackRef = ref<HTMLElement | null>(null);
const trackWidthPx = ref(480);
let resizeObserver: ResizeObserver | null = null;

onMounted(() => {
  const el = ticksTrackRef.value;
  if (!el) return;
  if (el.clientWidth > 0) trackWidthPx.value = el.clientWidth;
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (w && w > 0) trackWidthPx.value = w;
    });
    resizeObserver.observe(el);
  }
});

onBeforeUnmount(() => {
  resizeObserver?.disconnect();
  resizeObserver = null;
});

const lanes = computed(() =>
  buildSwimlaneLayouts(props.events, props.sessionStartMs, props.totalDurationMs),
);

// 根据实际可用宽度动态计算刻度数量（每个刻度至少预留 95px），防止窄屏下刻度互相重叠
const dynamicTickCount = computed(() => {
  const maxByWidth = Math.floor(trackWidthPx.value / 95);
  return Math.max(2, Math.min(5, maxByWidth));
});

const ticks = computed(() => buildTimeTicks(props.totalDurationMs, dynamicTickCount.value));

function blockTooltip(evt: TraceEvent): string {
  const offset = formatOffset(evt.startTimeMs, props.sessionStartMs);
  const dur = formatDurationShort(evt.durationMs);
  return `[${evt.name}] ${offset} · ${dur}\n${evt.summary}`;
}
</script>

<style scoped>
.timeline-card {
  border-bottom: 1px solid var(--border-color);
  background: #fcfcfd;
  padding: 6px 18px 8px;
  flex-shrink: 0;
}

.timeline-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 4px;
  gap: 12px;
}

.ticks-track {
  position: relative;
  height: 16px;
  margin-left: 44px;
  flex: 1;
  min-width: 0;
  overflow: hidden;
}

.tick-label {
  position: absolute;
  transform: translateX(-50%);
  font-size: 10px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.tick-label:first-child {
  transform: none;
}

.tick-label:last-child {
  transform: translateX(-100%);
}

.zoom-bar {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.zoom-btn {
  width: 20px;
  height: 20px;
  border: 1px solid var(--border-color);
  border-radius: 4px;
  background: #ffffff;
  cursor: pointer;
  line-height: 1;
}

.zoom-val {
  font-size: 11px;
  color: var(--text-secondary);
  min-width: 22px;
  text-align: center;
}

.lanes-scroll {
  overflow-x: auto;
}

.lanes-inner {
  min-width: 100%;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.lane-row {
  display: flex;
  align-items: stretch;
  position: relative;
}

.lane-name {
  width: 44px;
  flex-shrink: 0;
  font-size: 11px;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
}

.lane-track {
  flex: 1;
  position: relative;
  background: #f3f4f6;
  border-radius: 4px;
}

.block-hit {
  position: absolute;
  height: 14px;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  display: flex;
  align-items: center;
}

.block-hit.is-pin {
  transform: translateX(-3px);
  justify-content: center;
}

.block-bar {
  display: block;
  width: 100%;
  height: 12px;
  border-radius: 2px;
  transition: opacity 0.15s;
}

.block-bar.pin-bar {
  width: 2px;
}

.bar-input {
  background: var(--lane-input);
}
.bar-model {
  background: var(--lane-model);
}
.bar-tool {
  background: var(--lane-tool);
}
.st-error {
  background: var(--color-error);
}
.st-waiting {
  background: var(--color-waiting);
}

.block-hit.selected .block-bar {
  outline: 2px solid #1d4ed8;
  outline-offset: 1px;
  z-index: 2;
}
</style>
