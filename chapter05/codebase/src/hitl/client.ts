import type { HitlConfig } from "../config.js";

export interface TicketPayload {
  approval_id: string;
  tool_name: string;
  summary: string;
  requested_by: string;
  approvers: string[];
}

export interface TicketView {
  ticket_id: string;
  status: "pending" | "approved" | "rejected" | "invalid_approver" | "self_approval_denied";
  tool_name: string;
  summary: string;
  requested_by: string;
  approvers: string[];
  decided_by?: string;
  reason?: string;
  created_at?: string;
}

export interface WaitResult {
  decided: boolean;
  approved?: boolean;
  actor?: string;
  reason?: string;
  timedOut?: boolean;
}

/** 审批 HTTP 客户端：与 hitl/service.py（FastAPI + LangGraph 审批图）对话。 */
export class HitlClient {
  constructor(
    private readonly baseUrl: string,
    private readonly apiKeyEnv: string,
    private readonly timeoutMs: number,
  ) {}

  private async request(path: string, init: RequestInit = {}): Promise<any> {
    const apiKey = process.env[this.apiKeyEnv] ?? "";
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
          ...(init.headers ?? {}),
        },
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`HITL ${path} → ${response.status}: ${text.slice(0, 200)}`);
      return text ? JSON.parse(text) : {};
    } finally {
      clearTimeout(timer);
    }
  }

  async health(): Promise<boolean> {
    try {
      await this.request("/health");
      return true;
    } catch {
      return false;
    }
  }

  async createTicket(payload: TicketPayload): Promise<{ ticket_id: string; status: string }> {
    return this.request("/tickets", { method: "POST", body: JSON.stringify(payload) });
  }

  async listTickets(): Promise<TicketView[]> {
    const result = await this.request("/tickets");
    return (result.tickets ?? []) as TicketView[];
  }

  async getTicket(id: string): Promise<TicketView> {
    return this.request(`/tickets/${encodeURIComponent(id)}`);
  }

  async decide(id: string, input: { decision: "approve" | "reject"; approver: string; remark?: string }): Promise<TicketView> {
    return this.request(`/tickets/${encodeURIComponent(id)}/decide`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  /** 轮询等待工单决定（hitl.wait_timeout_ms）。 */
  async waitForDecision(id: string, waitTimeoutMs: number): Promise<WaitResult> {
    const deadline = Date.now() + waitTimeoutMs;
    while (Date.now() < deadline) {
      const ticket = await this.getTicket(id);
      if (ticket.status === "approved") {
        return { decided: true, approved: true, actor: ticket.decided_by };
      }
      if (ticket.status === "rejected") {
        return { decided: true, approved: false, actor: ticket.decided_by, reason: ticket.reason ?? "审批被拒绝" };
      }
      if (ticket.status === "invalid_approver" || ticket.status === "self_approval_denied") {
        return { decided: true, approved: false, actor: ticket.decided_by, reason: `审批图判定：${ticket.status}` };
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return { decided: false, timedOut: true, reason: `等待审批超时（${waitTimeoutMs}ms）` };
  }
}

export function createHitlClient(config: HitlConfig): HitlClient | undefined {
  if (config.mode !== "http") return undefined;
  return new HitlClient(config.baseUrl, config.apiKeyEnv, config.timeoutMs);
}
