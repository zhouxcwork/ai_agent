<template>
  <div class="section-block">
    <div class="section-title">请求计时</div>
    <div class="kv-grid">
      <span class="kv-k">开始时间</span>
      <span class="kv-v mono">{{ formatTimestampMs(event.startTimeMs) }}</span>

      <span class="kv-k">结束时间</span>
      <span class="kv-v mono">
        {{ event.endTimeMs === null && event.status !== 'running' ? '未知' : formatTimestampMs(event.endTimeMs) }}
      </span>

      <span class="kv-k">总时长</span>
      <span class="kv-v mono">
        <template v-if="event.endTimeMs === null && event.status !== 'running'">未知</template>
        <template v-else>
          {{ formatDuration(event.durationMs) }}
          <span v-if="event.metrics?.estimated" class="muted">（估算）</span>
        </template>
      </span>

      <span class="kv-k">首 Token 延迟</span>
      <span class="kv-v mono">
        {{ formatDuration(event.metrics?.ttftMs) }}
        <span v-if="event.metrics?.firstOutputKind" class="muted">
          ({{ event.metrics.firstOutputKind }})
        </span>
      </span>

      <span class="kv-k">生成耗时</span>
      <span class="kv-v mono">{{ formatDuration(event.metrics?.generationMs) }}</span>

      <span class="kv-k">吞吐量</span>
      <span class="kv-v mono">{{ formatThroughput(event.metrics?.tokensPerSec) }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import type { TraceEvent } from '@/types/trace';
import { formatDuration, formatThroughput, formatTimestampMs } from '@/utils/format';

interface Props {
  event: TraceEvent;
}

defineProps<Props>();
</script>

<style scoped>
.section-block {
  border-top: 1px solid #f1f5f9;
  padding-top: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.section-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-secondary);
}

.kv-grid {
  display: grid;
  grid-template-columns: 92px 1fr;
  row-gap: 8px;
  column-gap: 10px;
  align-items: center;
}

.kv-k {
  color: var(--text-secondary);
  font-size: 12px;
}

.kv-v {
  color: var(--text-primary);
  font-size: 12px;
  word-break: break-all;
}

.mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-variant-numeric: tabular-nums;
}

.muted {
  color: var(--text-muted);
}
</style>
