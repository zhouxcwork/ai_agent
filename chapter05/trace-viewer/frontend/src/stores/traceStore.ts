import { defineStore } from 'pinia';
import { loadBundledSampleSessions } from '@/adapters/bundledSamples';
import { parseImportedTraceFile, sessionToSummary } from '@/adapters/importAdapter';
import { traceApi } from '@/api/traceApi';
import { sanitizeValue } from '@/utils/sanitizer';
import type {
  HealthState,
  RunRequestPayload,
  TaskOption,
  TraceEvent,
  TraceLane,
  TraceSession,
  TraceStatus,
  TraceSummary,
} from '@/types/trace';

let activeEventSource: EventSource | null = null;
let selectRequestSeq = 0;

export const useTraceStore = defineStore('trace', {
  state: () => ({
    sessions: [] as TraceSummary[],
    localSessionsMap: {} as Record<string, TraceSession>,
    selectedSessionId: null as string | null,
    activeRunSessionId: null as string | null,
    currentSession: null as TraceSession | null,
    tasks: [] as TaskOption[],
    activeTab: 'trace' as 'conversation' | 'trace',
    selectedEventId: null as string | null,
    inspectorOpen: false,
    searchQuery: '',
    laneFilters: { input: true, model: true, tool: true } as Record<TraceLane, boolean>,
    statusFilter: 'all' as TraceStatus | 'all',
    turnFilter: 'all' as number | 'all',
    zoomLevel: 1,
    isRunning: false,
    liveStreamText: '',
    loading: false,
    errorBanner: null as string | null,
    health: {
      backendOnline: false,
      dbAvailable: false,
      dbError: null,
      sampleCount: 0,
      hasApiKey: false,
      activeRunId: null,
    } as HealthState,
  }),

  getters: {
    availableTurns(state): number[] {
      if (!state.currentSession) return [];
      const set = new Set(state.currentSession.events.map((e) => e.turnIndex));
      return [...set].sort((a, b) => a - b);
    },

    filteredEvents(state): TraceEvent[] {
      if (!state.currentSession) return [];
      const q = state.searchQuery.trim().toLowerCase();
      return state.currentSession.events.filter((event) => {
        if (!state.laneFilters[event.lane]) return false;
        if (state.statusFilter !== 'all' && event.status !== state.statusFilter) return false;
        if (state.turnFilter !== 'all' && event.turnIndex !== state.turnFilter) return false;
        if (!q) return true;
        const haystack = [
          event.name,
          event.summary,
          event.thinking ?? '',
          event.inputPreview ?? '',
          event.outputPreview ?? '',
          event.errorMessage ?? '',
        ]
          .join('\n')
          .toLowerCase();
        return haystack.includes(q);
      });
    },

    selectedEvent(state): TraceEvent | null {
      if (!state.currentSession || !state.selectedEventId) return null;
      return state.currentSession.events.find((e) => e.id === state.selectedEventId) ?? null;
    },

    timelineRange(state): { startMs: number; endMs: number; totalDurationMs: number } {
      const s = state.currentSession;
      if (!s) return { startMs: 0, endMs: 1, totalDurationMs: 1 };
      const endMs = s.endedAtMs ?? s.snapshotAtMs;
      return {
        startMs: s.startedAtMs,
        endMs,
        totalDurationMs: Math.max(s.totalDurationMs, endMs - s.startedAtMs, 1),
      };
    },
  },

  actions: {
    async bootstrap(): Promise<void> {
      this.loading = true;
      this.errorBanner = null;
      // 先毫秒级加载内置脱敏示例，避免离线或后端慢时出现空白列表
      this.loadOfflineFallback();
      try {
        const health = await traceApi.getHealth();
        this.health = health;
        const [sessions, tasks] = await Promise.all([traceApi.getSessions(), traceApi.getTasks()]);
        this.tasks = tasks;
        if (sessions.length > 0) {
          this.sessions = sessions;
          await this.selectSession(sessions[0].id);
        }
      } catch {
        this.health = {
          backendOnline: false,
          dbAvailable: false,
          dbError: null,
          sampleCount: this.sessions.length,
          hasApiKey: false,
          activeRunId: null,
        };
      } finally {
        this.loading = false;
      }
    },

    loadOfflineFallback(): void {
      const bundled = loadBundledSampleSessions();
      const map: Record<string, TraceSession> = {};
      for (const item of bundled) {
        map[item.id] = item;
      }
      this.localSessionsMap = { ...this.localSessionsMap, ...map };
      const summaries = bundled.map(sessionToSummary);
      this.sessions = summaries;
      this.health.sampleCount = bundled.length;
      if (bundled.length > 0 && !this.currentSession) {
        this.applyCurrentSession(bundled[0]);
      }
    },

    async selectSession(id: string): Promise<void> {
      this.errorBanner = null;
      this.selectedSessionId = id;
      const reqSeq = ++selectRequestSeq;
      if (this.localSessionsMap[id]) {
        this.applyCurrentSession(this.localSessionsMap[id]);
        return;
      }
      if (!this.health.backendOnline) return;
      this.loading = true;
      try {
        const detail = await traceApi.getSessionDetail(id);
        // M04：防止慢请求回写覆盖用户后来切换的目标会话
        if (reqSeq !== selectRequestSeq || this.selectedSessionId !== id) return;
        this.applyCurrentSession(detail);
      } catch (err) {
        if (reqSeq !== selectRequestSeq || this.selectedSessionId !== id) return;
        this.errorBanner = err instanceof Error ? err.message : '加载会话详情失败';
      } finally {
        if (reqSeq === selectRequestSeq) {
          this.loading = false;
        }
      }
    },

    applyCurrentSession(session: TraceSession): void {
      this.selectedSessionId = session.id;
      this.currentSession = session;
      this.searchQuery = '';
      this.statusFilter = 'all';
      this.turnFilter = 'all';
      this.laneFilters = { input: true, model: true, tool: true };
      const firstHighlight =
        session.events.find((e) => e.lane === 'model') ?? session.events[0] ?? null;
      this.selectedEventId = firstHighlight?.id ?? null;
      this.inspectorOpen = Boolean(firstHighlight);
    },

    selectEvent(eventId: string): void {
      this.selectedEventId = eventId;
      this.inspectorOpen = true;
    },

    closeInspector(): void {
      this.inspectorOpen = false;
    },

    setTab(tab: 'conversation' | 'trace'): void {
      this.activeTab = tab;
    },

    toggleLane(lane: TraceLane): void {
      this.laneFilters[lane] = !this.laneFilters[lane];
    },

    setZoom(level: number): void {
      this.zoomLevel = Math.min(8, Math.max(1, level));
    },

    importLocalFile(filename: string, text: string): void {
      const parsed = parseImportedTraceFile(filename, text);
      this.localSessionsMap[parsed.id] = parsed;
      const summary = sessionToSummary(parsed);
      const rest = this.sessions.filter((s) => s.id !== parsed.id);
      this.sessions = [summary, ...rest];
      this.applyCurrentSession(parsed);
    },

    buildExportJson(): string | null {
      if (!this.currentSession) return null;
      return JSON.stringify(sanitizeValue(this.currentSession), null, 2);
    },

    exportCurrentSession(): void {
      if (!this.currentSession) return;
      if (this.health.backendOnline && this.currentSession.source !== 'imported') {
        window.open(traceApi.exportSessionUrl(this.currentSession.id), '_blank', 'noopener');
        return;
      }
      const safeJson = this.buildExportJson();
      if (!safeJson) return;
      const blob = new Blob([safeJson], {
        type: 'application/json;charset=utf-8',
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `trace-${this.currentSession.rawTraceId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`;
      a.click();
      URL.revokeObjectURL(url);
    },

    async startNewRun(payload: RunRequestPayload): Promise<void> {
      if (!this.health.backendOnline) {
        throw new Error('后端监控服务未连接，无法发起实时新会话');
      }
      this.closeEventSource();
      this.errorBanner = null;
      this.liveStreamText = '';
      this.isRunning = true;

      let started: Awaited<ReturnType<typeof traceApi.startRun>>;
      try {
        started = await traceApi.startRun(payload);
      } catch (err) {
        this.isRunning = false;
        throw err;
      }
      const runSessionId = `live:${started.traceId}`;
      this.activeRunSessionId = runSessionId;
      this.selectedSessionId = runSessionId;
      const es = new EventSource(traceApi.streamUrl(started.runId));
      activeEventSource = es;

      es.addEventListener('status', (evt) => {
        const data = JSON.parse((evt as MessageEvent<string>).data) as {
          liveStreamText?: string;
        };
        // R03：重连时用服务端权威累计文本覆盖，防止重复或丢失
        if (typeof data.liveStreamText === 'string') {
          this.liveStreamText = data.liveStreamText;
        }
      });

      es.addEventListener('text_delta', (evt) => {
        const data = JSON.parse((evt as MessageEvent<string>).data) as { delta?: string };
        if (data.delta) this.liveStreamText += data.delta;
      });

      es.addEventListener('trace_update', (evt) => {
        const data = JSON.parse((evt as MessageEvent<string>).data) as { session?: TraceSession };
        if (data.session) {
          const summary = sessionToSummary(data.session);
          this.sessions = [summary, ...this.sessions.filter((s) => s.id !== summary.id)];
          // M04：仅当用户当前选中的正是该运行会话时才更新主工作区
          if (this.selectedSessionId === data.session.id || this.selectedSessionId === this.activeRunSessionId) {
            this.currentSession = data.session;
          }
        }
      });

      es.addEventListener('run_finished', (evt) => {
        const data = JSON.parse((evt as MessageEvent<string>).data) as {
          session?: TraceSession | null;
          error?: string | null;
        };
        if (data.session) {
          const summary = sessionToSummary(data.session);
          this.sessions = [summary, ...this.sessions.filter((s) => s.id !== summary.id)];
          if (this.selectedSessionId === data.session.id || this.selectedSessionId === this.activeRunSessionId) {
            this.applyCurrentSession(data.session);
          }
        }
        if (data.error) this.errorBanner = data.error;
        this.activeRunSessionId = null;
        this.isRunning = false;
        this.closeEventSource();
      });

      es.onerror = () => {
        if (!this.isRunning) this.closeEventSource();
      };
    },

    closeEventSource(): void {
      if (activeEventSource) {
        activeEventSource.close();
        activeEventSource = null;
      }
    },
  },
});
