import type { HealthState, RunRequestPayload, TaskOption, TraceSession, TraceSummary } from '@/types/trace';

const API_BASE = import.meta.env.VITE_API_BASE || '/api';

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, init);
  const data = (await res.json()) as T & { message?: string; code?: string };
  if (!res.ok) {
    throw new Error(data.message || `请求失败（HTTP ${res.status}）`);
  }
  return data;
}

export const traceApi = {
  async getHealth(): Promise<HealthState> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetchJson<Omit<HealthState, 'backendOnline'> & { ok: boolean }>('/health', {
        signal: controller.signal,
      });
      return {
        backendOnline: Boolean(res.ok),
        dbAvailable: Boolean(res.dbAvailable),
        dbError: res.dbError ?? null,
        sampleCount: res.sampleCount ?? 0,
        hasApiKey: Boolean(res.hasApiKey),
        activeRunId: res.activeRunId ?? null,
      };
    } finally {
      clearTimeout(timer);
    }
  },

  async getTasks(): Promise<TaskOption[]> {
    const res = await fetchJson<{ items: TaskOption[] }>('/tasks');
    return res.items;
  },

  async getSessions(): Promise<TraceSummary[]> {
    const res = await fetchJson<{ items: TraceSummary[] }>('/sessions');
    return res.items;
  },

  async getSessionDetail(id: string): Promise<TraceSession> {
    return fetchJson<TraceSession>(`/sessions/${encodeURIComponent(id)}`);
  },

  async startRun(payload: RunRequestPayload): Promise<{
    runId: string;
    traceId: string;
    sessionId: string;
    status: string;
    startedAtMs: number;
  }> {
    return fetchJson('/sessions/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },

  exportSessionUrl(id: string): string {
    return `${API_BASE}/sessions/${encodeURIComponent(id)}/export`;
  },

  streamUrl(runId: string): string {
    return `${API_BASE}/sessions/runs/${encodeURIComponent(runId)}/stream`;
  },
};
