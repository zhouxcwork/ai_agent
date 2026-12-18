<template>
  <div class="workbench">
    <SessionSidebar
      :sessions="store.sessions"
      :current-id="store.currentSession?.id ?? null"
      :backend-online="store.health.backendOnline"
      :is-running="store.isRunning"
      @select="store.selectSession"
      @open-new="newDialogOpen = true"
      @import-file="handleImport"
    />

    <main class="main-pane">
      <div v-if="statusNotice" class="notice-bar" :class="`is-${statusNotice.type}`">
        <span>{{ statusNotice.text }}</span>
      </div>

      <TraceTopBar
        :session="store.currentSession"
        :active-tab="store.activeTab"
        :search-query="store.searchQuery"
        :lane-filters="store.laneFilters"
        :status-filter="store.statusFilter"
        :turn-filter="store.turnFilter"
        :available-turns="store.availableTurns"
        @change-tab="store.setTab"
        @toggle-lane="store.toggleLane"
        @update:search-query="(v) => (store.searchQuery = v)"
        @update:status-filter="(v) => (store.statusFilter = v)"
        @update:turn-filter="(v) => (store.turnFilter = v)"
        @export="store.exportCurrentSession"
      />

      <div v-if="store.activeTab === 'trace'" class="trace-body">
        <div class="trace-left">
          <SwimlaneTimeline
            v-if="store.currentSession"
            :events="store.filteredEvents"
            :session-start-ms="store.timelineRange.startMs"
            :total-duration-ms="store.timelineRange.totalDurationMs"
            :selected-event-id="store.selectedEventId"
            :zoom-level="store.zoomLevel"
            @select="store.selectEvent"
            @zoom="store.setZoom"
          />

          <EventStreamList
            v-if="store.currentSession"
            :events="store.filteredEvents"
            :session-start-ms="store.timelineRange.startMs"
            :selected-event-id="store.selectedEventId"
            :search-query="store.searchQuery"
            @select="store.selectEvent"
          />

          <div v-else class="empty-main">请选择左侧会话或导入本地轨迹文件</div>
        </div>

        <DetailInspector
          v-if="store.inspectorOpen && store.selectedEvent"
          :event="store.selectedEvent"
          @close="store.closeInspector"
        />
      </div>

      <ConversationView
        v-else
        :messages="store.currentSession?.messages ?? []"
        :is-running="viewingActiveRun"
        :live-stream-text="viewingActiveRun ? store.liveStreamText : ''"
        @jump-trace="handleJumpTrace"
      />
    </main>

    <NewSessionDialog
      :visible="newDialogOpen"
      :tasks="store.tasks"
      :has-api-key="store.health.hasApiKey"
      @close="newDialogOpen = false"
      @submit="handleStartRun"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import ConversationView from '@/components/trace/ConversationView.vue';
import DetailInspector from '@/components/trace/DetailInspector.vue';
import EventStreamList from '@/components/trace/EventStreamList.vue';
import NewSessionDialog from '@/components/trace/NewSessionDialog.vue';
import SessionSidebar from '@/components/trace/SessionSidebar.vue';
import SwimlaneTimeline from '@/components/trace/SwimlaneTimeline.vue';
import TraceTopBar from '@/components/trace/TraceTopBar.vue';
import { useTraceStore } from '@/stores/traceStore';
import type { RunRequestPayload } from '@/types/trace';

const store = useTraceStore();
const newDialogOpen = ref(false);

// V4 M01：仅当用户当前查看的正是正在运行的会话时，才向对话视图展示实时流式文本
const viewingActiveRun = computed(
  () => store.isRunning && store.currentSession?.id === store.activeRunSessionId,
);

const statusNotice = computed<{ type: 'info' | 'warn' | 'error'; text: string } | null>(() => {
  if (store.errorBanner) return { type: 'error', text: store.errorBanner };
  if (!store.health.backendOnline) {
    return {
      type: 'info',
      text: '当前为离线演示模式（未连接后端服务）：可浏览内置脱敏示例并导入本地 JSON / JSONL 轨迹文件。',
    };
  }
  if (store.health.dbError) {
    return {
      type: 'warn',
      text: `实时账本读取异常（${store.health.dbError}），已保留内置示例与本地导入功能。`,
    };
  }
  return null;
});

function handleImport(payload: { filename: string; text: string }): void {
  try {
    store.importLocalFile(payload.filename, payload.text);
    ElMessage.success(`已导入轨迹：${payload.filename}`);
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '导入失败');
  }
}

async function handleStartRun(payload: RunRequestPayload): Promise<void> {
  try {
    newDialogOpen.value = false;
    await store.startNewRun(payload);
    ElMessage.success('已启动新会话，正在实时追踪轨迹…');
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '启动新会话失败');
  }
}

function handleJumpTrace(eventId: string): void {
  store.setTab('trace');
  store.selectEvent(eventId);
}

onMounted(() => {
  void store.bootstrap();
});

onBeforeUnmount(() => {
  store.closeEventSource();
});
</script>

<style scoped>
.workbench {
  display: flex;
  height: 100vh;
  width: 100vw;
  overflow: hidden;
  background: var(--bg-page);
}

.main-pane {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}

.notice-bar {
  padding: 6px 18px;
  font-size: 12px;
  flex-shrink: 0;
}

.notice-bar.is-info {
  background: #eff6ff;
  color: #1e40af;
  border-bottom: 1px solid #dbeafe;
}

.notice-bar.is-warn {
  background: #fffbeb;
  color: #92400e;
  border-bottom: 1px solid #fde68a;
}

.notice-bar.is-error {
  background: #fef2f2;
  color: #991b1b;
  border-bottom: 1px solid #fecaca;
}

.trace-body {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

.trace-left {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.empty-main {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--text-muted);
}
</style>
