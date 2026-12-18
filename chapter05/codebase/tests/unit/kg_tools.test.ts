import { describe, expect, it } from "vitest";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setupEnv, type TestEnv } from "./test-support.js";

const SMOKE_TEST = `import { test } from "node:test";
import assert from "node:assert";
test("smoke", () => assert.equal(1 + 1, 2));
`;

async function call(env: TestEnv, model: string, args: Record<string, unknown>, autoApprove = true) {
  return env.platform.runtime.invoke({
    context: env.contextFor(),
    toolCallId: `t-${Math.random().toString(36).slice(2, 8)}`,
    modelName: model,
    args,
    autoApprove,
  });
}

describe("十件仓库工具", () => {
  it("read_directory / list_files / search_code / read_file：读路径全链路", async () => {
    const env = setupEnv({
      files: {
        "src/app.ts": "export const answer = 42;\nexport const name = 'demo';\n",
        "src/lib/util.ts": "export function helper() { return 1; }\n",
        "README.md": "# demo\n",
      },
    });
    try {
      const dir = await call(env, "repo__read_directory", { path: "src" });
      expect(dir.ok).toBe(true);
      expect(JSON.stringify(dir.content)).toContain("app.ts");

      const list = await call(env, "repo__list_files", { match: ".ts", limit: 10 });
      const payload = list.content as { files: { path: string }[]; truncated: boolean };
      expect(payload.files.map((file) => file.path)).toContain("src/app.ts");
      expect(payload.truncated).toBe(false);

      const search = await call(env, "repo__search_code", { query: "answer", limit: 5 });
      const matches = (search.content as { matches: { path: string; line: number }[] }).matches;
      expect(matches[0]).toMatchObject({ path: "src/app.ts", line: 1 });

      const read = await call(env, "repo__read_file", { path: "src/app.ts", start_line: 2, max_lines: 1 });
      const readPayload = read.content as { content: string; start_line: number; end_line: number; total_lines: number };
      expect(readPayload.start_line).toBe(2);
      expect(readPayload.end_line).toBe(2);
      expect(readPayload.total_lines).toBe(3);
      expect(readPayload.content).toContain("name");
    } finally {
      env.cleanup();
    }
  });

  it("read_file 长输出截断并带全量哈希", async () => {
    const env = setupEnv({
      files: { "big.txt": `${"x".repeat(1500)}\nEND\n` },
    });
    try {
      const result = await call(env, "repo__read_file", { path: "big.txt", max_lines: 100 });
      const payload = result.content as { truncated: boolean; content_sha256: string; content: string };
      expect(payload.truncated).toBe(true);
      expect(payload.content.length).toBeLessThanOrEqual(500); // max_output_chars=500
      expect(payload.content_sha256).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      env.cleanup();
    }
  });

  it("write_file：创建 / 覆盖 / 已存在拒绝", async () => {
    const env = setupEnv({ files: { "artifacts/exists.md": "old" } });
    try {
      const created = await call(env, "repo__write_file", { path: "artifacts/new.md", content: "new" });
      expect((created.content as { result: string }).result).toBe("created");

      const denied = await call(env, "repo__write_file", { path: "artifacts/exists.md", content: "x" });
      expect(denied.ok).toBe(false);
      expect(denied.code).toBe("OVERWRITE_DENIED");

      const overwritten = await call(env, "repo__write_file", {
        path: "artifacts/exists.md",
        content: "updated",
        overwrite: "overwrite",
      });
      expect((overwritten.content as { result: string }).result).toBe("overwritten");
      expect(readFileSync(join(env.workdir, "artifacts/exists.md"), "utf8")).toBe("updated");
    } finally {
      env.cleanup();
    }
  });

  it("apply_patch：锚点唯一替换、不唯一报错、幂等重放", async () => {
    const env = setupEnv({
      files: { "src/policy.ts": "export function f() {\n  return 1;\n}\nexport function g() {\n  return 1;\n}\n" },
    });
    try {
      const ok = await call(env, "repo__apply_patch", {
        path: "src/policy.ts",
        search: "export function f() {\n  return 1;\n}",
        replace: "export function f() {\n  return 2;\n}",
      });
      expect((ok.content as { applied: boolean }).applied).toBe(true);

      // 锚点出现两次 → 明确报错
      const notUnique = await call(env, "repo__apply_patch", {
        path: "src/policy.ts",
        search: "export function",
        replace: "export async function",
      });
      expect(notUnique.ok).toBe(false);
      expect(notUnique.code).toBe("PATCH_ANCHOR_NOT_UNIQUE");

      // 幂等重放：旧锚点已消失、新内容已就位 → already_applied
      const replay = await call(env, "repo__apply_patch", {
        path: "src/policy.ts",
        search: "export function f() {\n  return 1;\n}",
        replace: "export function f() {\n  return 2;\n}",
      });
      expect((replay.content as { already_applied: boolean }).already_applied).toBe(true);
    } finally {
      env.cleanup();
    }
  });

  it("run_test：target 跑 node --test，摘要含 tests/pass", async () => {
    const env = setupEnv({ files: { "tests/smoke.test.mjs": SMOKE_TEST } });
    try {
      const result = await call(env, "repo__run_test", { target: "tests/smoke.test.mjs" });
      const payload = result.content as { exit_code: number; summary: string };
      expect(payload.exit_code).toBe(0);
      expect(payload.summary).toContain("tests 1");
      expect(payload.summary).toContain("pass 1");
    } finally {
      env.cleanup();
    }
  });

  it("run_test（缺省）：任务 test_command 原样执行", async () => {
    const env = setupEnv({
      files: { "tests/smoke.test.mjs": SMOKE_TEST },
      testCommand: "node --test tests/smoke.test.mjs",
    });
    try {
      const result = await call(env, "repo__run_test", {});
      expect((result.content as { exit_code: number }).exit_code).toBe(0);
    } finally {
      env.cleanup();
    }
  });

  it("run_command：argv 直执行回显", async () => {
    const env = setupEnv();
    try {
      const result = await call(env, "repo__run_command", { command: ["echo", "hello-sandbox"] });
      expect((result.content as { stdout: string }).stdout.trim()).toBe("hello-sandbox");
    } finally {
      env.cleanup();
    }
  });

  it("git_status / git_diff：临时仓库的状态分类与差异", async () => {
    const env = setupEnv({
      files: { "src/a.ts": "line1\n", "README.md": "r\n" },
    });
    try {
      execSync("git init -q && git add -A && git -c user.name=t -c user.email=t@t commit -qm base", { cwd: env.workdir });
      writeFileSync(join(env.workdir, "src/a.ts"), "line1\nline2-patched\n", "utf8");
      writeFileSync(join(env.workdir, "src/new.ts"), "new file\n", "utf8");

      const status = await call(env, "repo__git_status", {});
      const statusPayload = status.content as { modified: string[]; untracked: string[] };
      expect(statusPayload.modified).toContain("src/a.ts");
      expect(statusPayload.untracked).toContain("src/new.ts");

      const diff = await call(env, "repo__git_diff", { path: "src/a.ts" });
      const diffPayload = diff.content as { diff: string; files: string[] };
      expect(diffPayload.diff).toContain("line2-patched");
      expect(diffPayload.files).toContain("src/a.ts");
    } finally {
      env.cleanup();
    }
  });
});
