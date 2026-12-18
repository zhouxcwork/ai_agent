<template>
  <aside v-if="event" class="inspector" aria-label="调用详情面板">
    <div class="inspector-head">
      <div class="head-title">
        <span class="role-badge" :class="`role-${event.lane}`">{{ roleLabel }}</span>
        <span class="step-label">
          第 {{ event.turnIndex }} 轮 · {{ event.stepIndex > 0 ? `第 ${event.stepIndex} 步` : '输入' }}
        </span>
      </div>
      <button type="button" class="close-btn" aria-label="关闭详情面板" @click="emit('close')">
        <el-icon><Close /></el-icon>
      </button>
    </div>

    <div class="inspector-tabs">
      <button
        v-for="tab in tabs"
        :key="tab.key"
        type="button"
        class="itab-btn"
        :class="{ active: activeTab === tab.key }"
        @click="activeTab = tab.key"
      >
        {{ tab.label }}
      </button>
    </div>

    <div class="inspector-body">
      <template v-if="activeTab === 'overview'">
        <div class="kv-grid">
          <span class="kv-k">来源</span>
          <span class="kv-v">{{ sourceText }}</span>

          <span class="kv-k">名称</span>
          <span class="kv-v">{{ event.name }}</span>

          <span class="kv-k">状态</span>
          <span class="kv-v"><StatusBadge :status="event.status" /></span>

          <template v-if="event.parentId">
            <span class="kv-k">父调用</span>
            <span class="kv-v mono">
              {{ event.parentId }}
              <span v-if="event.inferredParent" class="muted">（推断）</span>
            </span>
          </template>

          <template v-if="event.attempts !== undefined">
            <span class="kv-k">执行尝试</span>
            <span class="kv-v">{{ event.attempts }} 次</span>
          </template>

          <span class="kv-k">Token</span>
          <span class="kv-v">
            {{ formatTokens(event.metrics?.totalTokens) }}
            <span v-if="tokenBreakdown" class="muted">（{{ tokenBreakdown }}）</span>
          </span>
        </div>

        <div v-if="event.errorMessage" class="error-box">
          <div class="box-label">错误信息</div>
          <pre class="code-block error-text">{{ event.errorMessage }}</pre>
        </div>

        <div class="section-block">
          <div class="section-title">预览</div>
          <details v-if="event.thinking" open class="thinking-box">
            <summary>思考过程</summary>
            <div class="thinking-content">{{ event.thinking }}</div>
          </details>
          <div class="preview-summary">{{ event.summary }}</div>
          <div v-if="event.inputPreview" class="sub-preview">
            <div class="sub-label">输入 / 参数</div>
            <pre class="code-block">{{ event.inputPreview }}</pre>
          </div>
          <div v-if="event.outputPreview" class="sub-preview">
            <div class="sub-label">输出 / 返回</div>
            <pre class="code-block">{{ event.outputPreview }}</pre>
          </div>
        </div>

        <TimingPanel :event="event" />
      </template>

      <template v-else-if="activeTab === 'preview'">
        <div v-if="event.thinking" class="sub-preview">
          <div class="sub-label">思考过程</div>
          <pre class="code-block">{{ event.thinking }}</pre>
        </div>
        <div v-if="event.inputPreview" class="sub-preview">
          <div class="sub-label">输入内容</div>
          <pre class="code-block">{{ event.inputPreview }}</pre>
        </div>
        <div v-if="event.outputPreview" class="sub-preview">
          <div class="sub-label">输出内容</div>
          <pre class="code-block">{{ event.outputPreview }}</pre>
        </div>
        <div v-if="!event.thinking && !event.inputPreview && !event.outputPreview" class="muted">
          该事件无额外预览正文
        </div>
      </template>

      <template v-else>
        <pre class="code-block raw-json">{{ formattedRaw }}</pre>
      </template>
    </div>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Close } from '@element-plus/icons-vue';
import StatusBadge from '@/components/common/StatusBadge.vue';
import TimingPanel from '@/components/trace/TimingPanel.vue';
import type { TraceEvent } from '@/types/trace';
import { formatTokens } from '@/utils/format';

interface Props {
  event: TraceEvent | null;
}

const props = defineProps<Props>();

const emit = defineEmits<{
  (e: 'close'): void;
}>();

const activeTab = ref<'overview' | 'preview' | 'raw'>('overview');

const tabs: Array<{ key: 'overview' | 'preview' | 'raw'; label: string }> = [
  { key: 'overview', label: '概述' },
  { key: 'preview', label: '预览' },
  { key: 'raw', label: '原始内容' },
];

watch(
  () => props.event?.id,
  () => {
    activeTab.value = 'overview';
  },
);

const roleLabel = computed(() => {
  if (!props.event) return '';
  if (props.event.lane === 'model') return '助手';
  if (props.event.lane === 'tool') return '工具';
  return props.event.actor === 'user' ? '用户' : '系统';
});

const sourceText = computed(() => {
  if (!props.event) return '—';
  if (props.event.requestSeq) return `请求 #${props.event.requestSeq}`;
  return props.event.id;
});

const tokenBreakdown = computed(() => {
  const m = props.event?.metrics;
  if (m?.promptTokens === undefined && m?.completionTokens === undefined) return '';
  return `输入 ${m?.promptTokens ?? '—'} / 输出 ${m?.completionTokens ?? '—'}`;
});

const formattedRaw = computed(() => JSON.stringify(props.event?.raw ?? {}, null, 2));
</script>

<style scoped>
.inspector {
  width: 392px;
  flex-shrink: 0;
  border-left: 1px solid var(--border-color);
  background: #ffffff;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.inspector-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid #f1f5f9;
}

.head-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.role-badge {
  font-size: 12px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: 6px;
}

.role-model {
  background: #f5f3ff;
  color: #6d28d9;
}
.role-tool {
  background: #fffbeb;
  color: #b45309;
}
.role-input {
  background: #ecfdf5;
  color: #047857;
}

.step-label {
  font-size: 13px;
  color: var(--text-secondary);
}

.close-btn {
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--text-secondary);
  padding: 4px;
  border-radius: 4px;
}

.close-btn:hover {
  background: var(--bg-subtle);
}

.inspector-tabs {
  display: flex;
  gap: 16px;
  padding: 0 16px;
  border-bottom: 1px solid var(--border-color);
}

.itab-btn {
  border: none;
  background: transparent;
  padding: 9px 2px;
  font-size: 13px;
  color: var(--text-secondary);
  cursor: pointer;
  border-bottom: 2px solid transparent;
}

.itab-btn.active {
  color: var(--color-accent);
  border-bottom-color: var(--color-accent);
  font-weight: 600;
}

.inspector-body {
  flex: 1;
  overflow-y: auto;
  padding: 14px 16px 24px;
  display: flex;
  flex-direction: column;
  gap: 16px;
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

.thinking-box {
  background: #f9fafb;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  padding: 8px 10px;
  font-size: 12px;
}

.thinking-box summary {
  cursor: pointer;
  color: var(--text-secondary);
  font-weight: 500;
}

.thinking-content {
  margin-top: 6px;
  white-space: pre-wrap;
  color: #4b5563;
  line-height: 1.5;
}

.preview-summary {
  font-size: 13px;
  line-height: 1.5;
  color: var(--text-primary);
}

.sub-preview {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.sub-label,
.box-label {
  font-size: 11px;
  color: var(--text-secondary);
  font-weight: 500;
}

.code-block {
  margin: 0;
  padding: 8px 10px;
  background: #f8fafc;
  border: 1px solid #e5e7eb;
  border-radius: 6px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 220px;
  overflow-y: auto;
}

.raw-json {
  max-height: none;
}

.error-box {
  background: #fef2f2;
  border: 1px solid #fecaca;
  border-radius: 6px;
  padding: 8px 10px;
}

.error-text {
  background: transparent;
  border: none;
  color: #b91c1c;
  padding: 4px 0 0;
}
</style>
