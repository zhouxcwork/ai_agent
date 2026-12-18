import { describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createFauxCore,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { loadScript, runMockScript, scriptToolCallId } from "../../src/pi/decider.js";
import { runCodebaseAgent } from "../../src/pi/agent-runner.js";
import { setupEnv } from "./test-support.js";

describe("决策器（mock：离线脚本逐字重放）", () => {
  it("loadScript 解析步骤与调用；tool_call_id 确定性", () => {
    const dir = makeScriptDir();
    try {
      const script = loadScript(join(dir, "s.yaml"));
      expect(script.name).toBe("s");
      expect(script.steps[0].tool_calls[0].name).toBe("repo.read_directory");
      expect(scriptToolCallId("s", 0, 0)).toBe("mock:s:0:0");
      expect(scriptToolCallId("s", 2, 1)).toBe("mock:s:2:1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("遇写操作停在 AWAITING_APPROVAL；批+执行后重跑断点续跑至 COMPLETED", async () => {
    const env = setupEnv();
    const scriptPath = join(env.configDir, "scripts", "flow.yaml");
    mkdirSync(join(env.configDir, "scripts"), { recursive: true });
    writeFileSync(
      scriptPath,
      `
name: flow
steps:
  - text: 看目录
    tool_calls:
      - name: repo.read_directory
        args: { path: . }
  - text: 写交付物（会被审批拦下）
    tool_calls:
      - name: repo.write_file
        args:
          path: artifacts/report.md
          content: "# 报告"
`,
      "utf8",
    );
    try {
      // 第一次：读目录成功，写文件停在审批
      const first = await runMockScript(env.platform, env.contextFor(), scriptPath);
      expect(first.stop.code).toBe("AWAITING_APPROVAL");
      expect(first.pending_approval_id).toBeDefined();
      expect(first.steps?.[0].status).toBe("success");

      // 人工批准并执行
      env.platform.store.decideApproval(first.pending_approval_id!, "approve", "zxc");
      const executed = await env.platform.runtime.executeApproval(first.pending_approval_id!);
      expect(executed.ok).toBe(true);
      expect(readFileSync(join(env.workdir, "artifacts/report.md"), "utf8")).toContain("报告");

      // 第二次重跑：两步都已成功 → 全部 skipped → 交付物核对通过 COMPLETED
      const second = await runMockScript(env.platform, env.contextFor(), scriptPath);
      expect(second.stop.code).toBe("COMPLETED");
      expect(second.steps?.every((step) => step.status === "skipped")).toBe(true);
      expect(second.deliverable.ok).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it("脚本引用未注册工具 → 运行以 TOOL_NOT_FOUND 停止", async () => {
    const env = setupEnv();
    const scriptPath = join(env.configDir, "ghost.yaml");
    writeFileSync(
      scriptPath,
      `
name: ghost
steps:
  - tool_calls:
      - name: repo.not_a_tool
        args: {}
`,
      "utf8",
    );
    try {
      const result = await runMockScript(env.platform, env.contextFor(), scriptPath);
      expect(result.stop.code).toBe("TOOL_NOT_FOUND");
    } finally {
      env.cleanup();
    }
  });
});

function makeScriptDir(): string {
  const dir = join(process.env.TMPDIR ?? "/tmp", `decider-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "s.yaml"),
    `
name: s
steps:
  - text: hi
    tool_calls:
      - name: repo.read_directory
        args: { path: . }
`,
    "utf8",
  );
  return dir;
}

describe("决策器（real/auto：faux 模型离线驱动全链路，零网络请求）", () => {
  it("real：模型调用 write → 停在 AWAITING_APPROVAL（审批链路在模型路径生效）", async () => {
    const env = setupEnv();
    try {
      const faux = createFauxCore({ models: [{ id: "faux-1" }] });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("repo__write_file", { path: "artifacts/report.md", content: "from faux" }),
        ]),
        fauxAssistantMessage("done"),
      ]);
      const result = await runCodebaseAgent(env.platform, {
        prompt: "写交付物",
        decider: "real",
        roles: ["engineer"],
        task: env.task,
        modelOverride: { model: faux.getModel(), streamSimple: faux.streamSimple },
      });
      expect(result.stop.code).toBe("AWAITING_APPROVAL");
      expect(result.pending_approval_id).toBeDefined();
      // run.finished 已入账
      const events = env.platform.store.getTrace(result.trace_id);
      expect(events.some((row) => row.event_type === "run.finished")).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it("auto：by:auto 预授权直过 + 交付物核对 → COMPLETED", async () => {
    const env = setupEnv();
    try {
      const faux = createFauxCore({ models: [{ id: "faux-1" }] });
      faux.setResponses([
        fauxAssistantMessage([
          fauxToolCall("repo__write_file", { path: "artifacts/report.md", content: "auto run" }),
        ]),
        fauxAssistantMessage("done"),
      ]);
      const result = await runCodebaseAgent(env.platform, {
        prompt: "写交付物",
        decider: "auto",
        roles: ["engineer"],
        task: env.task,
        modelOverride: { model: faux.getModel(), streamSimple: faux.streamSimple },
      });
      expect(result.stop.code).toBe("COMPLETED");
      expect(readFileSync(join(env.workdir, "artifacts/report.md"), "utf8")).toBe("auto run");
      const approval = env.platform.store.listApprovals().find((row) => row.decided_by === "auto");
      expect(approval?.status).toBe("consumed");
    } finally {
      env.cleanup();
    }
  });

  it("real + 缺项受控继续：模型先停 → 注入缺项提示 → 补齐后 COMPLETED（followup 上限内）", async () => {
    // gate=none：本用例聚焦"缺项继续"机制，写操作免审（审批路径已由前两用例覆盖）。
    const env = setupEnv({ gate: "none" });
    try {
      const faux = createFauxCore({ models: [{ id: "faux-1" }] });
      // 第一轮只说话不写文件（自然停止）→ followup 注入 → 第二轮补写交付物 → 第三轮收尾
      faux.setResponses([
        fauxAssistantMessage("我先看看情况，稍后写文档。"),
        fauxAssistantMessage([
          fauxToolCall("repo__write_file", { path: "artifacts/report.md", content: "after followup" }),
        ]),
        fauxAssistantMessage("done"),
      ]);
      const result = await runCodebaseAgent(env.platform, {
        prompt: "写交付物",
        decider: "real",
        roles: ["engineer"],
        task: env.task,
        modelOverride: { model: faux.getModel(), streamSimple: faux.streamSimple },
      });
      expect(readFileSync(join(env.workdir, "artifacts/report.md"), "utf8")).toBe("after followup");
      expect(result.stop.code).toBe("COMPLETED");
      const events = env.platform.store.getTrace(result.trace_id);
      expect(events.some((row) => row.event_type === "run.followup_injected")).toBe(true);
    } finally {
      env.cleanup();
    }
  });
});
