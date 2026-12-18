import { describe, expect, it } from "vitest";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { matchGlob, Sandbox } from "../../src/sandbox.js";
import type { SandboxConfig } from "../../src/config.js";
import { setupEnv } from "./test-support.js";

const config: SandboxConfig = {
  root: "/tmp/unused",
  denyRead: [".env*", "**/.env*", ".git/**"],
  denyWrite: [".env*", "**/.env*", ".git/**", "node_modules/**"],
  maxReadChars: 100,
  maxOutputChars: 50,
  maxCaptureBytes: 100,
  commandTimeoutMs: 800,
  killGraceMs: 200,
  secretEnvPattern: "^(DEEPSEEK|GATEWAY|HITL)_.+|.+_API_KEY$",
};

describe("沙箱边界：路径与拒绝名单", () => {
  it("../ 上跳与绝对路径被拒（SANDBOX_PATH_DENIED）", () => {
    const sandbox = new Sandbox(config);
    const root = mkdtempSync(join(tmpdir(), "sbx-"));
    expect(() => sandbox.resolveWithin(root, "../escape.txt", "read")).toThrow(/路径越出工作区/);
    expect(() => sandbox.resolveWithin(root, "/etc/passwd", "read")).toThrow(/相对路径/);
    expect(() => sandbox.resolveWithin(root, "a/../../escape.txt", "read")).toThrow();
  });

  it("symlink 逃逸：链接指向工作区外 → 拒绝", () => {
    const sandbox = new Sandbox(config);
    const outside = mkdtempSync(join(tmpdir(), "sbx-out-"));
    const root = mkdtempSync(join(tmpdir(), "sbx-"));
    writeFileSync(join(outside, "secret.txt"), "top secret");
    symlinkSync(join(outside, "secret.txt"), join(root, "leak.txt"));
    expect(() => sandbox.resolveWithin(root, "leak.txt", "read")).toThrow(/符号链接/);
  });

  it("拒绝名单：deny_read 拦 .env；`!` 豁免优先于拒绝", () => {
    const sandbox = new Sandbox(config);
    const root = mkdtempSync(join(tmpdir(), "sbx-"));
    expect(() => sandbox.resolveWithin(root, ".env", "read")).toThrow(/读取拒绝名单/);
    expect(() => sandbox.resolveWithin(root, "src/.env.local", "read")).toThrow(/读取拒绝名单/);
    expect(() => sandbox.resolveWithin(root, "src/app.ts", "write")).not.toThrow();
    // 有序名单：["**", "!artifacts/**"] → 只放行 artifacts/
    expect(sandbox.isDenied("artifacts/report.md", ["**", "!artifacts/**"])).toBe(false);
    expect(sandbox.isDenied("src/app.ts", ["**", "!artifacts/**"])).toBe(true);
    expect(sandbox.isDenied("tests/x.test.ts", ["tests/**"])).toBe(true);
  });

  it("matchGlob：** 跨目录、* 单段、? 单字符", () => {
    expect(matchGlob("**", "a/b/c.ts")).toBe(true);
    expect(matchGlob("tests/**", "tests/a/b.test.ts")).toBe(true);
    expect(matchGlob("tests/*", "tests/a.test.ts")).toBe(true);
    expect(matchGlob("tests/*", "tests/a/b.test.ts")).toBe(false);
    expect(matchGlob(".env*", ".env")).toBe(true);
    expect(matchGlob(".env*", ".env.local")).toBe(true);
    expect(matchGlob("a?c.ts", "abc.ts")).toBe(true);
    expect(matchGlob("a?c.ts", "a/c.ts")).toBe(false);
  });

  it("任务 deny_write_extra：tests/** 拒写、src 放行", () => {
    const env = setupEnv({
      files: { "src/app.ts": "x", "tests/keep.test.ts": "y" },
      denyWriteExtra: ["tests/**"],
    });
    try {
      const sandbox = env.platform.sandbox;
      const root = env.workdir;
      expect(() => sandbox.resolveWithin(root, "src/app.ts", "write", ["tests/**"])).not.toThrow();
      expect(() => sandbox.resolveWithin(root, "tests/keep.test.ts", "write", ["tests/**"])).toThrow(/写入拒绝名单/);
    } finally {
      env.cleanup();
    }
  });

  it("受控写入例外 allow_write_extra：命中 deny 但在 allow 名单内放行；名单外仍拒", () => {
    const sandbox = new Sandbox(config);
    const root = mkdtempSync(join(tmpdir(), "sbx-"));
    // tests/** 拒写，但 tests/generated/** 是受控例外
    expect(() =>
      sandbox.resolveWithin(root, "tests/generated/new.test.ts", "write", ["tests/**"], ["tests/generated/**"]),
    ).not.toThrow();
    expect(() => sandbox.resolveWithin(root, "tests/keep.test.ts", "write", ["tests/**"], ["tests/generated/**"])).toThrow(
      /写入拒绝名单/,
    );
    // 默认空名单 = 既有行为完全不变
    expect(() => sandbox.resolveWithin(root, "tests/generated/new.test.ts", "write", ["tests/**"])).toThrow(
      /写入拒绝名单/,
    );
    // 例外不能越过工作区边界（../ 仍拒）
    expect(() =>
      sandbox.resolveWithin(root, "../tests/generated/x.ts", "write", ["tests/**"], ["**"]),
    ).toThrow();
    // 例外只作用于写模式：读名单不受 allow_write_extra 影响
    expect(() => sandbox.resolveWithin(root, ".env", "read", [], ["**"])).toThrow();
  });

  it("工具路径感知任务例外：write_file 可写 tests/generated/，apply_patch 改已有测试仍拒", async () => {
    const env = setupEnv({
      files: { "tests/keep.test.ts": "import test from 'node:test';\n" },
      denyWriteExtra: ["tests/**"],
      allowWriteExtra: ["tests/generated/**"],
    });
    try {
      const created = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "allow-extra-1",
        modelName: "repo__write_file",
        args: { path: "tests/generated/new.test.ts", content: "import test from 'node:test';\n" },
        autoApprove: true,
      });
      expect(created.ok).toBe(true);

      const denied = await env.platform.runtime.invoke({
        context: env.contextFor(),
        toolCallId: "allow-extra-2",
        modelName: "repo__apply_patch",
        args: { path: "tests/keep.test.ts", search: "node:test", replace: "x" },
        autoApprove: true,
      });
      expect(denied.ok).toBe(false);
      expect(denied.code).toBe("SANDBOX_PATH_DENIED");
    } finally {
      env.cleanup();
    }
  });
});

describe("沙箱命令执行：超时、限流与环境隔离", () => {
  it("超时：SIGTERM→kill_grace→SIGKILL，结果标记 timed_out", async () => {
    const sandbox = new Sandbox({ ...config, commandTimeoutMs: 300, killGraceMs: 150 });
    const result = await sandbox.runCommand(["sleep", "5"], { cwd: tmpdir() });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });

  it("输出限流：超出 max_capture_bytes 标记截断，但退出码与头部保留", async () => {
    const sandbox = new Sandbox(config);
    const result = await sandbox.runCommand(["echo", "a".repeat(300)], { cwd: tmpdir() });
    expect(result.exitCode).toBe(0);
    expect(result.stdoutTruncated).toBe(true);
    expect(result.stdout.startsWith("aaa")).toBe(true);
  });

  it("环境隔离：secret_env_pattern 命中的变量不透传子进程", async () => {
    process.env.DEEPSEEK_API_KEY = "sk-test-secret";
    process.env.HITL_API_KEY = "hitl-secret";
    try {
      const sandbox = new Sandbox(config);
      const pathResult = await sandbox.runCommand(["printenv", "PATH"], { cwd: tmpdir() });
      expect(pathResult.exitCode).toBe(0);
      expect(pathResult.stdout).toContain("/");

      const leaked = await sandbox.runCommand(["printenv", "DEEPSEEK_API_KEY"], { cwd: tmpdir() });
      expect(leaked.exitCode).not.toBe(0);
      expect(leaked.stdout).not.toContain("sk-test-secret");

      const hitl = await sandbox.runCommand(["printenv", "HITL_API_KEY"], { cwd: tmpdir() });
      expect(hitl.exitCode).not.toBe(0);
    } finally {
      delete process.env.DEEPSEEK_API_KEY;
      delete process.env.HITL_API_KEY;
    }
  });

  it("不进 shell：argv 直执行，命令不存在时报 spawnFailed 而非挂起", async () => {
    const sandbox = new Sandbox(config);
    const result = await sandbox.runCommand(["definitely-not-a-command-xyz"], { cwd: tmpdir() });
    expect(result.spawnFailed).toBe(true);
  });
});
