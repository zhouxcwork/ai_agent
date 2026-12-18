import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface BackendConfig {
  host: string;
  port: number;
  codebaseDir: string;
  dbPath: string;
  sampleDir: string;
  allowedOrigins: string[];
  pollIntervalMs: number;
  finishedRunCacheTtlMs: number;
}

const currentDir = dirname(fileURLToPath(import.meta.url));
const defaultBackendRoot = resolve(currentDir, '..');
const defaultChapterRoot = resolve(defaultBackendRoot, '../..');

/**
 * 自动加载 chatpter05/.env（与 codebase/src/cli.ts 约定一致）：
 * 仅填充当前进程尚未设置的变量，不覆盖显式传入的环境变量。
 */
export function loadProjectEnv(env: NodeJS.ProcessEnv = process.env, envPath = resolve(defaultChapterRoot, '.env')): void {
  if (!existsSync(envPath)) return;
  const content = readFileSync(envPath, 'utf8');
  for (const line of content.split('\n')) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (!match) continue;
    const [, key, raw] = match;
    const val = raw.trim().replace(/^["']|["']$/g, '');
    if (env[key] === undefined && val.length > 0) {
      env[key] = val;
    }
  }
}

export function loadBackendConfig(env: NodeJS.ProcessEnv = process.env): BackendConfig {
  if (env === process.env) {
    loadProjectEnv(env);
  }
  const codebaseDir = resolve(env.CODEBASE_DIR ?? resolve(defaultChapterRoot, 'codebase'));
  const dbPath = resolve(env.DB_PATH ?? resolve(codebaseDir, 'data/platform.db'));
  const sampleDir = resolve(env.SAMPLE_DIR ?? resolve(defaultBackendRoot, '../sample-traces'));
  const allowedOrigins = (env.ALLOWED_ORIGINS ?? 'http://127.0.0.1:5173,http://localhost:5173')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

  return {
    host: env.HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 3100),
    codebaseDir,
    dbPath,
    sampleDir,
    allowedOrigins,
    pollIntervalMs: Number(env.POLL_INTERVAL_MS ?? 350),
    finishedRunCacheTtlMs: Number(env.FINISHED_RUN_CACHE_TTL_MS ?? 5 * 60 * 1000),
  };
}
