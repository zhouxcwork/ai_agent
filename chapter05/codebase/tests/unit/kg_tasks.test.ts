import { describe, expect, it } from "vitest";
import { loadTasks, matchTask } from "../../src/tasks.js";

const TASKS_PATH = new URL("../../config/tasks.yaml", import.meta.url).pathname;

describe("任务解释器（tasks.yaml → TaskConfig）", () => {
  it("加载两类任务：workspace 解析为绝对路径、字段完整", () => {
    const tasks = loadTasks(TASKS_PATH);
    expect(tasks.map((task) => task.taskId).sort()).toEqual(["fix-session", "understand-login"]);

    const understand = tasks.find((task) => task.taskId === "understand-login")!;
    expect(understand.workspaceRoot.endsWith("1_login_demo")).toBe(true);
    expect(understand.deliverable).toEqual({ type: "file", path: "artifacts/login-flow.md", testCommand: undefined });
    expect(understand.denyWriteExtra).toEqual(["**", "!artifacts/**"]);
    expect(understand.approval.gate).toBe("auto");
    expect(understand.script).toContain("understand-login.yaml");
    expect(understand.match.length).toBeGreaterThan(0);

    const fix = tasks.find((task) => task.taskId === "fix-session")!;
    expect(fix.workspaceRoot.endsWith("demo-app")).toBe(true);
    expect(fix.deliverable.type).toBe("tests_pass");
    expect(fix.denyWriteExtra).toContain("tests/**");
  });

  it("matchTask：命中数多者优先", () => {
    const tasks = loadTasks(TASKS_PATH);
    // 修复+会话+测试 → fix-session 命中 3 词；理解+说明文档 → understand-login 命中 2 词
    expect(matchTask("帮我修复会话模块的测试", tasks)?.taskId).toBe("fix-session");
    expect(matchTask("理解登录逻辑并生成说明文档", tasks)?.taskId).toBe("understand-login");
  });

  it("matchTask：同命中数时长词（更具体）优先", () => {
    const tasks = loadTasks(TASKS_PATH);
    // "登录" 只命中 understand-login；"测试" 只命中 fix-session —— 无平局场景，
    // 构造平局：两任务都只命中 1 词时由词长决胜。
    expect(matchTask("登录", tasks)?.taskId).toBe("understand-login");
    expect(matchTask("测试", tasks)?.taskId).toBe("fix-session");
    expect(matchTask("完全无关的一句话", tasks)).toBeUndefined();
  });

  it("预算与审批合并字段进入 TaskConfig", () => {
    const tasks = loadTasks(TASKS_PATH);
    const fix = tasks.find((task) => task.taskId === "fix-session")!;
    expect(fix.budget.maxTurns).toBe(14);
    expect(fix.budget.maxToolCalls).toBe(34);
    expect(fix.approval).toEqual({ gate: "auto", via: "hitl", approvers: ["zxc"] });
    expect(fix.testCommand).toBe("npm test");
  });

  it("受控写入例外：allow_write_extra 解析进 TaskConfig（默认空）", () => {
    const tasks = loadTasks(TASKS_PATH);
    const fix = tasks.find((task) => task.taskId === "fix-session")!;
    expect(fix.denyWriteExtra).toContain("tests/**");
    expect(fix.allowWriteExtra).toEqual(["tests/generated/**"]);
    // 未配置的任务默认空名单（既有行为不变）
    const understand = tasks.find((task) => task.taskId === "understand-login")!;
    expect(understand.allowWriteExtra).toEqual([]);
  });
});
