<template>
  <span class="status-badge" :class="`is-${status}`">
    <span class="dot" />
    <span>{{ labelText }}</span>
  </span>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import type { TraceStatus } from '@/types/trace';

interface Props {
  status: TraceStatus;
}

const props = defineProps<Props>();

const labelText = computed(() => {
  switch (props.status) {
    case 'completed':
      return '已完成';
    case 'waiting':
      return '等待审批';
    case 'running':
      return '运行中';
    case 'error':
      return '异常';
    default:
      return props.status;
  }
});
</script>

<style scoped>
.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  line-height: 1.4;
  font-weight: 500;
}

.dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}

.is-completed {
  background: #ecfdf5;
  color: #047857;
}
.is-completed .dot {
  background: #10b981;
}

.is-waiting {
  background: #fffbeb;
  color: #b45309;
}
.is-waiting .dot {
  background: #f59e0b;
}

.is-running {
  background: #eff6ff;
  color: #1d4ed8;
}
.is-running .dot {
  background: #2563eb;
}

.is-error {
  background: #fef2f2;
  color: #b91c1c;
}
.is-error .dot {
  background: #ef4444;
}
</style>
