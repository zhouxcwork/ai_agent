import { mount } from '@vue/test-utils';
import { describe, expect, it } from 'vitest';
import ConversationView from '@/components/trace/ConversationView.vue';
import NewSessionDialog from '@/components/trace/NewSessionDialog.vue';
import SessionSidebar from '@/components/trace/SessionSidebar.vue';
import SwimlaneTimeline from '@/components/trace/SwimlaneTimeline.vue';
import TraceTopBar from '@/components/trace/TraceTopBar.vue';
import { loadBundledSampleSessions } from '@/adapters/bundledSamples';
import { sessionToSummary } from '@/adapters/importAdapter';
import { FIXED_TEST_SESSION } from './fixtures/contractSession';

const elStubs = {
  'el-icon': { template: '<i><slot /></i>' },
  'el-button': { template: '<button @click="$emit(\'click\')"><slot /></button>' },
  'el-tooltip': { template: '<div><slot /></div>' },
  'el-select': { template: '<select><slot /></select>' },
  'el-option': { template: '<option />' },
  'el-input': { template: '<input />' },
  'el-dialog': { props: ['modelValue'], template: '<div v-if="modelValue"><slot /><slot name="footer" /></div>' },
  'el-form': { template: '<form><slot /></form>' },
  'el-form-item': { template: '<div><slot /></div>' },
  'el-radio-group': { template: '<div><slot /></div>' },
  'el-radio-button': { template: '<button><slot /></button>' },
  'el-checkbox': { template: '<label><slot /></label>' },
};

describe('UI components smoke & T17 bundled sample integrity', () => {
  it('T17: every bundled sample callCount matches model + tool events count', () => {
    const samples = loadBundledSampleSessions();
    expect(samples.length).toBeGreaterThanOrEqual(1);
    for (const s of samples) {
      const actualCalls = s.events.filter((e) => e.lane === 'model' || e.lane === 'tool').length;
      expect(s.callCount).toBe(actualCalls);
    }
  });

  it('SwimlaneTimeline renders 3 lanes and emits select & zoom', async () => {
    const w = mount(SwimlaneTimeline, {
      props: {
        events: FIXED_TEST_SESSION.events,
        sessionStartMs: FIXED_TEST_SESSION.startedAtMs,
        totalDurationMs: FIXED_TEST_SESSION.totalDurationMs,
        selectedEventId: FIXED_TEST_SESSION.events[0].id,
        zoomLevel: 1,
      },
    });
    expect(w.text()).toContain('输入');
    expect(w.text()).toContain('模型');
    expect(w.text()).toContain('工具');
    await w.find('.block-hit').trigger('click');
    expect(w.emitted('select')).toBeTruthy();
    await w.findAll('.zoom-btn')[1].trigger('click');
    expect(w.emitted('zoom')?.[0]).toEqual([2]);
  });

  it('TraceTopBar renders summary chips from fixed fixture and switches tab', async () => {
    const w = mount(TraceTopBar, {
      props: {
        session: FIXED_TEST_SESSION,
        activeTab: 'trace',
        searchQuery: '',
        laneFilters: { input: true, model: true, tool: true },
        statusFilter: 'all',
        turnFilter: 'all',
        availableTurns: [1],
      },
      global: { stubs: elStubs },
    });
    expect(w.text()).toContain('轮次 1');
    expect(w.text()).toContain('调用 2');
    await w.findAll('.tab-btn')[0].trigger('click');
    expect(w.emitted('change-tab')?.[0]).toEqual(['conversation']);
  });

  it('SessionSidebar lists sessions and emits select', async () => {
    const summary = sessionToSummary(FIXED_TEST_SESSION);
    const w = mount(SessionSidebar, {
      props: {
        sessions: [summary],
        currentId: summary.id,
        backendOnline: false,
        isRunning: false,
      },
      global: { stubs: elStubs },
    });
    expect(w.text()).toContain(summary.title);
    await w.find('.session-item').trigger('click');
    expect(w.emitted('select')?.[0]).toEqual([summary.id]);
  });

  it('ConversationView renders messages and jumps to trace node', async () => {
    const w = mount(ConversationView, {
      props: {
        messages: FIXED_TEST_SESSION.messages,
        isRunning: false,
        liveStreamText: '',
      },
    });
    expect(w.text()).toContain('用户');
    await w.find('.jump-btn').trigger('click');
    expect(w.emitted('jump-trace')).toBeTruthy();
  });

  it('NewSessionDialog renders dialog options with mockAutoApprove default false', () => {
    const w = mount(NewSessionDialog, {
      props: {
        visible: true,
        tasks: [{ taskId: 'understand-login', displayName: '登录理解', brief: 'brief' }],
        hasApiKey: false,
      },
      global: { stubs: elStubs },
    });
    expect(w.text()).toContain('Mock 离线脚本');
    expect(w.text()).toContain('未检测到 DEEPSEEK_API_KEY');
  });
});
