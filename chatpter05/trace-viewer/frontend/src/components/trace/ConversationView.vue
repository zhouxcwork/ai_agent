<template>
  <section class="conv-container" aria-label="对话还原视图">
    <div v-if="messages.length === 0 && !liveStreamText" class="conv-empty">
      当前会话暂无可展示的对话消息
    </div>

    <div v-else class="conv-list">
      <div
        v-for="msg in messages"
        :key="msg.id"
        class="msg-card"
        :class="`role-${msg.role}`"
      >
        <div class="msg-head">
          <span class="msg-role">{{ roleText(msg.role, msg.toolName) }}</span>
          <span class="msg-time">{{ formatTimestampMs(msg.timestampMs) }}</span>
          <button
            v-if="msg.linkedEventId"
            type="button"
            class="jump-btn"
            @click="emit('jump-trace', msg.linkedEventId)"
          >
            查看轨迹节点 →
          </button>
        </div>

        <details v-if="msg.thinking" class="msg-thinking">
          <summary>思考过程</summary>
          <div class="thinking-body">{{ msg.thinking }}</div>
        </details>

        <div class="msg-content">{{ msg.content }}</div>
      </div>

      <div v-if="isRunning && liveStreamText" class="msg-card role-assistant is-streaming">
        <div class="msg-head">
          <span class="msg-role">助手（实时流式输出中…）</span>
        </div>
        <div class="msg-content">{{ liveStreamText }}</div>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import type { ConversationMessage } from '@/types/trace';
import { formatTimestampMs } from '@/utils/format';

interface Props {
  messages: ConversationMessage[];
  isRunning: boolean;
  liveStreamText: string;
}

defineProps<Props>();

const emit = defineEmits<{
  (e: 'jump-trace', eventId: string): void;
}>();

function roleText(role: ConversationMessage['role'], toolName?: string): string {
  if (role === 'user') return '用户';
  if (role === 'assistant') return '助手';
  if (role === 'tool') return `工具 · ${toolName ?? ''}`;
  return '系统';
}
</script>

<style scoped>
.conv-container {
  flex: 1;
  overflow-y: auto;
  padding: 18px 24px 32px;
  background: #fafafa;
}

.conv-empty {
  padding: 48px;
  text-align: center;
  color: var(--text-muted);
}

.conv-list {
  max-width: 860px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.msg-card {
  background: #ffffff;
  border: 1px solid var(--border-color);
  border-radius: 10px;
  padding: 12px 14px;
}

.msg-card.role-user {
  border-left: 3px solid var(--lane-input);
}

.msg-card.role-assistant {
  border-left: 3px solid var(--lane-model);
}

.msg-card.role-tool {
  border-left: 3px solid var(--lane-tool);
  background: #fffdf7;
}

.msg-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 6px;
  font-size: 12px;
}

.msg-role {
  font-weight: 600;
  color: var(--text-primary);
}

.msg-time {
  color: var(--text-muted);
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
}

.jump-btn {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--color-accent);
  font-size: 12px;
  cursor: pointer;
}

.jump-btn:hover {
  text-decoration: underline;
}

.msg-thinking {
  margin-bottom: 8px;
  font-size: 12px;
  background: #f9fafb;
  border-radius: 6px;
  padding: 6px 10px;
}

.thinking-body {
  margin-top: 4px;
  white-space: pre-wrap;
  color: #4b5563;
}

.msg-content {
  white-space: pre-wrap;
  line-height: 1.6;
  word-break: break-word;
}
</style>
