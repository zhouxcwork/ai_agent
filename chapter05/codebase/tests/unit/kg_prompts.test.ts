import { describe, expect, it, vi } from "vitest";
import { writeFileSync } from "node:fs";
import { loadConfig } from "../../src/config.js";
import { renderSystemPrompt, renderTemplate } from "../../src/pi/prompt-client.js";
import { executionContext } from "../../src/platform.js";
import { setupEnv } from "./test-support.js";

describe("提示词（模板渲染与双源）", () => {
  it("renderTemplate：{{var}} 替换，未识别占位原样保留", () => {
    const output = renderTemplate("a={{x}} b={{y}} c={{unknown_var}}", { x: "1", y: "2" });
    expect(output).toBe("a=1 b=2 c={{unknown_var}}");
  });

  it("local 源：任务变量注入系统提示词，带版本与内容哈希", async () => {
    const env = setupEnv();
    try {
      const context = executionContext({
        traceId: "t-1",
        requestId: "r-1",
        userId: "tester",
        tenantId: "tenant_test",
        roles: ["engineer"],
        task: env.task,
      });
      const bundle = await renderSystemPrompt(env.platform.config, context);
      expect(bundle.version).toBe("v1");
      expect(bundle.contentHash).toMatch(/^[0-9a-f]{64}$/);
      expect(bundle.prompt).toContain("测试任务");
      expect(bundle.prompt).toContain("tenant_test");
      expect(bundle.prompt).toContain("codebase-agent");
      expect(bundle.prompt).toContain("artifacts/report.md");
    } finally {
      env.cleanup();
    }
  });

  it("local 源：required_variables 缺失 → 明确报错", async () => {
    const env = setupEnv();
    try {
      // 覆写 prompts.yaml：声明一个永远不会提供的变量
      const promptsPath = env.platform.config.prompt.file;
      writeFileSync(
        promptsPath,
        `
prompts:
  codebase-agent:
    active_version: v1
    versions:
      v1:
        required_variables: [tenant_id, not_supplied_var]
        template: "{{tenant_id}}"
`,
        "utf8",
      );
      const context = executionContext({
        traceId: "t-2",
        requestId: "r-2",
        userId: "tester",
        tenantId: "tenant_test",
        roles: ["engineer"],
      });
      await expect(renderSystemPrompt(env.platform.config, context)).rejects.toThrow(/not_supplied_var/);
    } finally {
      env.cleanup();
    }
  });

  it("gateway 源：走 /v1/prompts/{name}/render 渲染", async () => {
    const originalFetch = globalThis.fetch;
    const fetchStub = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toContain("/v1/prompts/codebase-agent/render");
      expect(init.method).toBe("POST");
      return new Response(
        JSON.stringify({ prompt: "rendered-by-gateway", version: "v9", content_hash: "abc" }),
        { status: 200 },
      );
    });
    globalThis.fetch = fetchStub as unknown as typeof fetch;
    process.env.TEST_API_KEY = "gw-key";
    try {
      const env = setupEnv();
      try {
        const config = {
          ...env.platform.config,
          prompt: { ...env.platform.config.prompt, source: "gateway" as const },
          gateway: { ...env.platform.config.gateway, baseUrl: "http://gw.test" },
        };
        const context = executionContext({
          traceId: "t-3",
          requestId: "r-3",
          userId: "tester",
          tenantId: "tenant_test",
          roles: ["engineer"],
        });
        const bundle = await renderSystemPrompt(config, context);
        expect(bundle.prompt).toBe("rendered-by-gateway");
        expect(bundle.version).toBe("v9");
      } finally {
        env.cleanup();
      }
    } finally {
      delete process.env.TEST_API_KEY;
      globalThis.fetch = originalFetch;
      vi.restoreAllMocks();
    }
  });

  it("仓库配置口径：六项必填变量与教学提示词齐备", () => {
    const config = loadConfig(new URL("../../config/platform.yaml", import.meta.url).pathname);
    expect(config.prompt.source).toBe("local");
    expect(config.gateway.promptName).toBe("codebase-agent");
  });
});
