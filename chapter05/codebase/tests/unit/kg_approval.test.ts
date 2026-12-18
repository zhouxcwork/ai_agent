import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setupEnv } from "./test-support.js";

describe("审批（disabled 离线闭环）", () => {
  it("停在 AWAITING_APPROVAL：approvals 表 pending、审计 confirm、trace 留审批事件、无副作用", async () => {
    const env = setupEnv();
    try {
      const context = env.contextFor();
      const confirm = await env.platform.runtime.invoke({
        context,
        toolCallId: "ap-stop-1",
        modelName: "repo__write_file",
        args: { path: "artifacts/appr.md", content: "approved-content" },
      });
      expect(confirm.action).toBe("confirm");
      expect(existsSync(join(env.workdir, "artifacts/appr.md"))).toBe(false);
      const [approval] = env.platform.store.listApprovals("pending");
      expect(approval).toBeDefined();
      expect(approval.tool_name).toBe("repo__write_file");
      const events = env.platform.store.getTrace(context.traceId);
      expect(events.some((row) => row.event_type === "tool.approval_requested")).toBe(true);
      const audits = env.platform.store.listAudit(context.traceId);
      expect(audits.some((row) => row.status === "confirm" && row.code === "APPROVAL_REQUIRED")).toBe(true);
    } finally {
      env.cleanup();
    }
  });
});

describe("审批（http 模式：LangGraph 工单 + 轮询等待）", () => {
  const fetchMock = vi.fn();
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
  });
  afterAll(() => {
    globalThis.fetch = originalFetch;
  });

  function ticket(status: string, decidedBy?: string) {
    return {
      ticket_id: "T-abc12345",
      status,
      tool_name: "repo.write_file",
      summary: "…",
      requested_by: "tester",
      approvers: ["zxc"],
      decided_by: decidedBy ?? null,
    };
  }

  it("批准：建工单 → 轮询到 approved → 自动执行并消费审批", async () => {
    const env = setupEnv({ hitlMode: "http" });
    try {
      process.env.HITL_API_KEY = "test-key";
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ ticket_id: "T-abc12345", status: "pending" }))
        .mockResolvedValueOnce(jsonResponse(ticket("pending")))
        .mockResolvedValueOnce(jsonResponse(ticket("approved", "zxc")));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const result = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "ap-http-ok",
        modelName: "repo__write_file",
        args: { path: "artifacts/appr.md", content: "approved-content" },
      });
      expect(result.ok).toBe(true);
      expect(readFileSync(join(env.workdir, "artifacts/appr.md"), "utf8")).toBe("approved-content");

      const createCall = fetchMock.mock.calls[0];
      expect(String(createCall[0])).toContain("/tickets");
      const [approval] = env.platform.store.listApprovals();
      expect(approval.status).toBe("consumed");
      expect(approval.ticket_id).toBe("T-abc12345");
      expect(approval.decided_by).toBe("zxc");
    } finally {
      delete process.env.HITL_API_KEY;
      env.cleanup();
    }
  });

  it("拒绝：轮询到 rejected → 不执行、Loop 记录 APPROVAL_REJECTED 强制停止", async () => {
    const env = setupEnv({ hitlMode: "http" });
    try {
      process.env.HITL_API_KEY = "test-key";
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ ticket_id: "T-abc12345", status: "pending" }))
        .mockResolvedValueOnce(jsonResponse(ticket("rejected", "zxc")));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const context = env.contextFor();
      const result = await env.platform.runtime.invoke({
        context,
        toolCallId: "ap-rej",
        modelName: "repo__write_file",
        args: { path: "artifacts/appr.md", content: "x" },
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("APPROVAL_REJECTED");
      expect(existsSync(join(env.workdir, "artifacts/appr.md"))).toBe(false);
      expect(env.platform.runtime.forcedStop(context.traceId)?.code).toBe("APPROVAL_REJECTED");
    } finally {
      delete process.env.HITL_API_KEY;
      env.cleanup();
    }
  });

  it("等待超时：wait_timeout_ms 内无决定 → APPROVAL_WAIT_TIMEOUT", async () => {
    const env = setupEnv({ hitlMode: "http" });
    try {
      process.env.HITL_API_KEY = "test-key";
      fetchMock
        .mockResolvedValueOnce(jsonResponse({ ticket_id: "T-abc12345", status: "pending" }))
        .mockImplementation(async () => jsonResponse(ticket("pending")));
      globalThis.fetch = fetchMock as unknown as typeof fetch;

      const context = env.contextFor();
      const result = await env.platform.runtime.invoke({
        context,
        toolCallId: "ap-timeout",
        modelName: "repo__write_file",
        args: { path: "artifacts/appr.md", content: "x" },
      });
      expect(result.ok).toBe(false);
      expect(result.code).toBe("APPROVAL_WAIT_TIMEOUT");
    } finally {
      delete process.env.HITL_API_KEY;
      env.cleanup();
    }
  });
});

function jsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}
