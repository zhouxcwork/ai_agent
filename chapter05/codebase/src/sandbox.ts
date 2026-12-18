import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { ToolRuntimeError } from "./domain.js";
import type { SandboxConfig } from "./config.js";
import { clipText } from "./tools/clip.js";

/**
 * 工作区边界：
 * - 路径必须在 workspace 内（拒绝 ../、绝对路径、symlink 逃逸）；
 * - deny_read / deny_write（含任务 deny_write_extra）有序 glob 名单，`!` 前缀豁免优先于拒绝；
 * - 命令执行：不进 shell、cwd 钉在 workspace、超时 SIGTERM→kill_grace→SIGKILL、
 *   secret_env_pattern 命中的环境变量不透传子进程。
 */
export class Sandbox {
  constructor(private readonly config: SandboxConfig) {}

  /** 在 root 内解析相对路径并做边界与名单校验；越界或命中拒绝名单抛 SANDBOX_PATH_DENIED。
   * extraAllowWrite：受控写入例外——命中拒绝名单但在此名单内的路径放行。 */
  resolveWithin(
    root: string,
    rawPath: string,
    mode: "read" | "write",
    extraDenyWrite: string[] = [],
    extraAllowWrite: string[] = [],
  ): { absolutePath: string; relativePath: string } {
    if (typeof rawPath !== "string" || rawPath.length === 0) {
      throw new ToolRuntimeError("SANDBOX_PATH_DENIED", "路径不能为空");
    }
    if (isAbsolute(rawPath) || rawPath.includes("\0")) {
      throw new ToolRuntimeError("SANDBOX_PATH_DENIED", `只接受工作区内的相对路径：${rawPath}`);
    }
    const rootReal = realPathOrSelf(root);
    const absolutePath = resolve(rootReal, rawPath);
    if (absolutePath !== rootReal && !absolutePath.startsWith(rootReal + sep)) {
      throw new ToolRuntimeError("SANDBOX_PATH_DENIED", `路径越出工作区：${rawPath}`);
    }
    // symlink 逃逸：取最近存在祖先的 realpath 再比对一次。
    const anchor = nearestExistingAncestor(absolutePath);
    const anchorReal = realpathSync(anchor);
    if (anchorReal !== rootReal && !anchorReal.startsWith(rootReal + sep)) {
      throw new ToolRuntimeError("SANDBOX_PATH_DENIED", `路径经符号链接越出工作区：${rawPath}`);
    }
    const relativePath = relative(rootReal, absolutePath).split(sep).join("/");
    if (mode === "write" && extraAllowWrite.some((pattern) => matchGlob(pattern, relativePath))) {
      // 受控写入例外：allow 命中优先于一切拒绝（工作区边界检查已在上方完成）。
      return { absolutePath, relativePath };
    }
    const denied =
      mode === "read"
        ? this.isDenied(relativePath, this.config.denyRead)
        : this.isDenied(relativePath, [...this.config.denyWrite, ...extraDenyWrite]);
    if (denied) {
      throw new ToolRuntimeError(
        "SANDBOX_PATH_DENIED",
        `路径命中${mode === "read" ? "读取" : "写入"}拒绝名单：${relativePath}`,
      );
    }
    return { absolutePath, relativePath };
  }

  /** 有序 glob 名单：`!` 豁免优先；任一拒绝模式命中即拒绝；都不命中默认放行。 */
  isDenied(relativePath: string, patterns: string[]): boolean {
    const denies: string[] = [];
    for (const entry of patterns) {
      const pattern = entry.trim();
      if (!pattern) continue;
      if (pattern.startsWith("!")) {
        if (matchGlob(pattern.slice(1), relativePath)) return false;
      } else {
        denies.push(pattern);
      }
    }
    return denies.some((pattern) => matchGlob(pattern, relativePath));
  }

  clip(text: string): { content: string; truncated: boolean; sha256: string; fullLength: number } {
    return clipText(text, this.config.maxOutputChars);
  }

  /** 注入模型/审计的单段文本字符上限（工具输出展示用）。 */
  outputLimitChars(): number {
    return this.config.maxOutputChars;
  }

  /** 搜索/列表阶段单文件字节预算（超出直接跳过，不注入上下文）。 */
  readBudgetBytes(): number {
    return this.config.maxReadChars * 2;
  }

  /** 构造子进程环境：受控监控模式采用最小白名单，普通模式剔除 secret_env_pattern 命中的变量。 */
  buildChildEnv(): Record<string, string> {
    if (process.env.TRACE_VIEWER_MANAGED === "1") {
      const allowKeys = [
        "PATH",
        "HOME",
        "TMPDIR",
        "TMP",
        "TEMP",
        "LANG",
        "LC_ALL",
        "NODE_ENV",
        "CI",
        "NO_COLOR",
        "FORCE_COLOR",
      ];
      const env: Record<string, string> = {};
      for (const key of allowKeys) {
        const value = process.env[key];
        if (value !== undefined) env[key] = value;
      }
      return env;
    }
    const secret = new RegExp(this.config.secretEnvPattern, "i");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue;
      if (secret.test(key)) continue;
      env[key] = value;
    }
    return env;
  }

  /** argv 直执行（无 shell）。stdout/stderr 各自限流 maxCaptureBytes；超时两段击杀。 */
  runCommand(
    argv: string[],
    options: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CommandResult> {
    const timeoutMs = options.timeoutMs ?? this.config.commandTimeoutMs;
    return new Promise((resolvePromise) => {
      const child = spawn(argv[0], argv.slice(1), {
        cwd: options.cwd,
        env: this.buildChildEnv(),
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const maxBytes = this.config.maxCaptureBytes;
      let stdout = "";
      let stderr = "";
      let stdoutTruncated = false;
      let stderrTruncated = false;
      let timedOut = false;
      let settled = false;

      const killTimer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), this.config.killGraceMs).unref();
      }, timeoutMs);
      const onAbort = () => {
        child.kill("SIGKILL");
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk: Buffer) => {
        const captured = appendWithinBudget(stdout, chunk, maxBytes);
        stdout = captured.text;
        stdoutTruncated = stdoutTruncated || captured.truncated;
      });
      child.stderr.on("data", (chunk: Buffer) => {
        const captured = appendWithinBudget(stderr, chunk, maxBytes);
        stderr = captured.text;
        stderrTruncated = stderrTruncated || captured.truncated;
      });
      child.on("error", (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolvePromise({
          exitCode: null,
          stdout,
          stderr: `${stderr}${stderr ? "\n" : ""}${error.message}`,
          stdoutTruncated,
          stderrTruncated,
          timedOut: false,
          spawnFailed: true,
        });
      });
      child.on("close", (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        options.signal?.removeEventListener("abort", onAbort);
        resolvePromise({
          exitCode: exitCode ?? (timedOut ? null : -1),
          stdout,
          stderr,
          stdoutTruncated,
          stderrTruncated,
          timedOut,
          spawnFailed: false,
        });
      });
    });
  }
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  timedOut: boolean;
  spawnFailed?: boolean;
}

/** 极简 glob：`**` 跨目录、`*`/`?` 单段内匹配；模式不含 `/` 时按整段相对路径匹配。 */
export function matchGlob(pattern: string, path: string): boolean {
  const regexSource = pattern
    .split("**")
    .map((segment) =>
      segment
        .split("*")
        .map((piece) =>
          piece
            .split("?")
            .map(escapeRegex)
            .join("[^/]"),
        )
        .join("[^/]*"),
    )
    .join(".*");
  // `/**/` 在 glob 里也匹配零层目录（a/**/b ≈ a/b 与 a/x/b）；简化为允许零段。
  const normalized = regexSource.replace(/\.\*\/(?=\[\^\/\]\*|\.\*)/g, "(?:.*/)?");
  return new RegExp(`^${normalized}$`).test(path);
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 截断但保留头部：预算内全收，超预算只追加能放下的前缀并标记截断。 */
function appendWithinBudget(current: string, chunk: Buffer, maxBytes: number): { text: string; truncated: boolean } {
  const used = Buffer.byteLength(current, "utf8");
  const room = maxBytes - used;
  if (room <= 0) return { text: current, truncated: chunk.length > 0 };
  if (chunk.length <= room) return { text: current + chunk.toString("utf8"), truncated: false };
  return { text: current + chunk.subarray(0, room).toString("utf8"), truncated: true };
}

function realPathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function nearestExistingAncestor(path: string): string {
  let current = path;
  for (;;) {
    try {
      realpathSync(current);
      return current;
    } catch {
      const parent = resolve(current, "..");
      if (parent === current) return current;
      current = parent;
    }
  }
}
