import { createPinia, setActivePinia } from 'pinia';
import { mount } from '@vue/test-utils';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DetailInspector from '@/components/trace/DetailInspector.vue';
import EventStreamList from '@/components/trace/EventStreamList.vue';
import TraceWorkbenchView from '@/views/TraceWorkbenchView.vue';
import { useTraceStore } from '@/stores/traceStore';
import type { TraceEvent } from '@/types/trace';

describe('traceStore & components (T10, T11, O03)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('T10: falls back to bundled sample sessions when backend is offline', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('network down')));
    const store = useTraceStore();
    await store.bootstrap();

    expect(store.health.backendOnline).toBe(false);
    expect(store.sessions.length).toBeGreaterThanOrEqual(1);
    expect(store.currentSession).not.toBeNull();
    expect(store.currentSession?.source).toBe('sample');
    expect(store.currentSession?.rawTraceId).toBe('contract-demo');

    const keyword = store.currentSession!.events[0].name;
    store.searchQuery = keyword;
    expect(store.filteredEvents.length).toBeGreaterThan(0);

    store.searchQuery = '';
    store.toggleLane('tool');
    expect(store.filteredEvents.every((e) => e.lane !== 'tool')).toBe(true);
    vi.unstubAllGlobals();
  });

  it('T11 & O03: renders HTML payloads as plain text and shows end time in DetailInspector', () => {
    const xssEvent: TraceEvent = {
      id: 'xss-1',
      seq: 1,
      requestSeq: 17,
      turnIndex: 1,
      stepIndex: 17,
      lane: 'model',
      actor: 'assistant',
      name: 'deepseek-flash',
      status: 'completed',
      startTimeMs: 1791331520100,
      endTimeMs: 1791331523500,
      durationMs: 3400,
      summary: '<img src=x onerror=alert(1)> safe text',
      thinking: '<script>window.__xss=1</script>',
      metrics: {
        promptTokens: 300,
        completionTokens: 155,
        totalTokens: 455,
        ttftMs: 1520,
        generationMs: 1880,
        tokensPerSec: 82.4,
        firstOutputKind: 'thinking',
      },
      raw: { html: '<img src=x onerror=alert(1)>' },
    };

    const listWrapper = mount(EventStreamList, {
      props: {
        events: [xssEvent],
        sessionStartMs: 1791331520000,
        selectedEventId: 'xss-1',
        searchQuery: 'safe',
      },
      global: { stubs: ['el-icon', 'MagicStick', 'Tools', 'User'] },
    });
    expect(listWrapper.find('img').exists()).toBe(false);
    expect(listWrapper.text()).toContain('<img src=x onerror=alert(1)>');
    expect(listWrapper.find('mark.hl-mark').text()).toBe('safe');

    const inspectorWrapper = mount(DetailInspector, {
      props: { event: xssEvent },
      global: { stubs: ['el-icon', 'Close'] },
    });
    expect(inspectorWrapper.find('script').exists()).toBe(false);
    expect(inspectorWrapper.text()).toContain('请求 #17');
    expect(inspectorWrapper.text()).toContain('开始时间');
    expect(inspectorWrapper.text()).toContain('结束时间');
    expect(inspectorWrapper.text()).toContain('1.52 秒');
    expect(inspectorWrapper.text()).toContain('82.4 tok/s');
  });

  it('M04: ignores stale async selectSession response when user switches to another session', async () => {
    const store = useTraceStore();
    store.health.backendOnline = true;
    const makeSession = (id: string, title: string) => ({
      id,
      rawTraceId: id,
      title,
      workspace: '<workspace>/demo',
      decider: 'mock' as const,
      source: 'live-db' as const,
      status: 'completed' as const,
      startedAtMs: 1000,
      endedAtMs: 2000,
      snapshotAtMs: 2000,
      totalDurationMs: 1000,
      turnCount: 1,
      callCount: 0,
      events: [],
      messages: [],
    });

    let resolveA!: (value: Response) => void;
    let resolveB!: (value: Response) => void;
    const fetchMock = vi.fn((url: string) => {
      if (url.includes('session-a')) {
        return new Promise<Response>((r) => {
          resolveA = r;
        });
      }
      return new Promise<Response>((r) => {
        resolveB = r;
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const pA = store.selectSession('live:session-a');
    const pB = store.selectSession('live:session-b');

    // B 先返回，A 后返回，主视图必须停留在 B
    resolveB(new Response(JSON.stringify(makeSession('live:session-b', '会话 B')), { status: 200 }));
    await pB;
    expect(store.currentSession?.id).toBe('live:session-b');

    resolveA(new Response(JSON.stringify(makeSession('live:session-a', '会话 A')), { status: 200 }));
    await pA;
    expect(store.currentSession?.id).toBe('live:session-b');
    expect(store.selectedSessionId).toBe('live:session-b');
    vi.unstubAllGlobals();
  });

  it('T36: does not show active run liveStreamText when viewing a different history session', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    const store = useTraceStore();
    const makeSession = (id: string, title: string) => ({
      id,
      rawTraceId: id,
      title,
      workspace: '<workspace>/demo',
      decider: 'mock' as const,
      source: 'sample' as const,
      status: 'completed' as const,
      startedAtMs: 1000,
      endedAtMs: 2000,
      snapshotAtMs: 2000,
      totalDurationMs: 1000,
      turnCount: 1,
      callCount: 0,
      events: [],
      messages: [],
    });

    store.isRunning = true;
    store.activeRunSessionId = 'live:run-a';
    store.liveStreamText = 'LIVE_A_ONLY';
    store.activeTab = 'conversation';
    store.currentSession = makeSession('sample:history-1', '历史会话');

    const wrapper = mount(TraceWorkbenchView, {
      global: {
        stubs: {
          SessionSidebar: true,
          TraceTopBar: true,
          SwimlaneTimeline: true,
          EventStreamList: true,
          DetailInspector: true,
          NewSessionDialog: true,
        },
      },
    });
    expect(wrapper.text()).not.toContain('LIVE_A_ONLY');
    expect(wrapper.text()).not.toContain('实时流式输出中');

    // 切回正在运行的会话 A，应正常显示实时流式输出
    store.currentSession = makeSession('live:run-a', '运行会话 A');
    await wrapper.vm.$nextTick();
    expect(wrapper.text()).toContain('LIVE_A_ONLY');
    vi.unstubAllGlobals();
  });
});
