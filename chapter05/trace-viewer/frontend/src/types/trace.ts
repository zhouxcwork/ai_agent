export type TraceLane = 'input' | 'model' | 'tool';
export type TraceActor = 'user' | 'assistant' | 'tool' | 'system';
export type TraceStatus = 'completed' | 'error' | 'waiting' | 'running';
export type SessionSource = 'live-db' | 'sample' | 'imported';
export type FirstOutputKind = 'text' | 'thinking' | 'toolcall';
export type DeciderKind = 'real' | 'auto' | 'mock' | 'unknown';

export interface TraceMetrics {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  costUsd?: number;
  ttftMs?: number;
  generationMs?: number;
  tokensPerSec?: number;
  firstOutputKind?: FirstOutputKind;
  estimated?: boolean;
}

export interface TraceEvent {
  id: string;
  seq: number;
  parentId?: string;
  inferredParent?: boolean;
  requestSeq?: number;
  turnIndex: number;
  stepIndex: number;
  lane: TraceLane;
  actor: TraceActor;
  name: string;
  status: TraceStatus;
  executed?: boolean;
  simulated?: boolean;
  attempts?: number;
  startTimeMs: number;
  endTimeMs: number | null;
  durationMs: number;
  summary: string;
  thinking?: string;
  inputPreview?: string;
  outputPreview?: string;
  errorMessage?: string;
  metrics?: TraceMetrics;
  raw: Record<string, unknown>;
}

export interface ConversationMessage {
  id: string;
  role: 'user' | 'assistant' | 'tool' | 'system';
  turnIndex: number;
  timestampMs: number;
  content: string;
  thinking?: string;
  toolName?: string;
  status?: TraceStatus;
  linkedEventId?: string;
}

export interface TraceSession {
  id: string;
  rawTraceId: string;
  title: string;
  workspace: string;
  taskId?: string | null;
  decider: DeciderKind;
  source: SessionSource;
  status: TraceStatus;
  stopCode?: string;
  startedAtMs: number;
  endedAtMs: number | null;
  snapshotAtMs: number;
  totalDurationMs: number;
  turnCount: number;
  agentTurnCount?: number;
  callCount: number;
  totalTokens?: number;
  relatedApprovalIds?: string[];
  events: TraceEvent[];
  messages: ConversationMessage[];
}

export interface TraceSummary {
  id: string;
  rawTraceId: string;
  title: string;
  workspace: string;
  taskId?: string | null;
  decider: DeciderKind;
  source: SessionSource;
  status: TraceStatus;
  startedAtMs: number;
  endedAtMs: number | null;
  totalDurationMs: number;
  turnCount: number;
  callCount: number;
}

export interface TaskOption {
  taskId: string;
  displayName: string;
  brief: string;
}

export interface HealthState {
  backendOnline: boolean;
  dbAvailable: boolean;
  dbError: string | null;
  sampleCount: number;
  hasApiKey: boolean;
  activeRunId: string | null;
}

export interface RunRequestPayload {
  prompt: string;
  taskId?: string;
  decider: 'mock' | 'real' | 'auto';
  autoApprove?: boolean;
}
