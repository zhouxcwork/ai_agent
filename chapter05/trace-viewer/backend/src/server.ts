import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { CodebaseTraceReader, toTraceSummary } from './aggregator.js';
import type { BackendConfig } from './config.js';
import { SessionRunner, ValidationError } from './runner.js';
import { sanitizeValue } from './sanitizer.js';
import type { RunRequestInput } from './types.js';

function applyCors(req: IncomingMessage, res: ServerResponse, allowedOrigins: string[]): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (allowedOrigins.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    return true;
  }
  return false;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(payload);
}

async function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new ValidationError(413, 'PAYLOAD_TOO_LARGE', '请求体超过 64KB 上限');
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not object');
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new ValidationError(400, 'INVALID_JSON', '请求体必须是合法 JSON 对象');
  }
}

export function createTraceServer(
  config: BackendConfig,
  env: NodeJS.ProcessEnv = process.env,
): { server: Server; reader: CodebaseTraceReader; runner: SessionRunner } {
  const reader = new CodebaseTraceReader(config.dbPath, config.sampleDir, config.codebaseDir);
  const runner = new SessionRunner(config, reader);

  const server = createServer(async (req, res) => {
    const originAllowed = applyCors(req, res, config.allowedOrigins);
    if (!originAllowed) {
      sendJson(res, 403, { code: 'FORBIDDEN_ORIGIN', message: '不允许的请求来源（Origin 不在白名单内）' });
      return;
    }
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? '/', `http://${config.host}:${config.port}`);
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        const dbHealth = reader.checkDbHealth();
        const sampleCount = reader.loadSampleSessions().length;
        const hasApiKey = Boolean(env.DEEPSEEK_API_KEY && env.DEEPSEEK_API_KEY.trim().length > 0);
        sendJson(res, 200, {
          ok: true,
          dbAvailable: dbHealth.dbAvailable,
          dbError: dbHealth.dbError,
          sampleCount,
          hasApiKey,
          activeRunId: runner.getActiveRunId(),
        });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/tasks') {
        sendJson(res, 200, { items: reader.loadTasks() });
        return;
      }

      if (req.method === 'GET' && pathname === '/api/sessions') {
        const source = url.searchParams.get('source') ?? 'all';
        const activeId = runner.getActiveRunId();
        const live = source === 'sample' ? [] : reader.listLiveSessions(activeId);
        const samples = source === 'live-db' ? [] : reader.loadSampleSessions();
        const combined = [...live, ...samples]
          .map(toTraceSummary)
          .sort((a, b) => b.startedAtMs - a.startedAtMs);
        sendJson(res, 200, { items: combined });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/sessions/run') {
        const contentType = req.headers['content-type'] ?? '';
        if (!contentType.toLowerCase().includes('application/json')) {
          sendJson(res, 415, {
            code: 'UNSUPPORTED_MEDIA_TYPE',
            message: 'Content-Type 必须为 application/json',
          });
          return;
        }
        const body = await readJsonBody(req);
        const run = runner.startRun(body as unknown as RunRequestInput, env);
        sendJson(res, 202, {
          runId: run.runId,
          traceId: run.traceId,
          sessionId: `live:${run.traceId}`,
          status: run.status,
          startedAtMs: run.startedAtMs,
        });
        return;
      }

      const streamMatch = pathname.match(/^\/api\/sessions\/runs\/([^/]+)\/stream$/);
      if (req.method === 'GET' && streamMatch) {
        const runId = decodeURIComponent(streamMatch[1]);
        const subscribed = runner.subscribe(runId, res);
        if (!subscribed) {
          sendJson(res, 404, { code: 'RUN_NOT_FOUND', message: '未找到指定运行流（可能已过期）' });
        }
        return;
      }

      const exportMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/export$/);
      if (req.method === 'GET' && exportMatch) {
        const id = decodeURIComponent(exportMatch[1]);
        const session = reader.getSessionById(id, runner.getActiveRunId());
        if (!session) {
          sendJson(res, 404, { code: 'SESSION_NOT_FOUND', message: '未找到指定会话' });
          return;
        }
        const safeName = session.rawTraceId.replace(/[^A-Za-z0-9_-]/g, '_');
        sendJson(res, 200, sanitizeValue(session), {
          'Content-Disposition': `attachment; filename="trace-${safeName}.json"`,
        });
        return;
      }

      const detailMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
      if (req.method === 'GET' && detailMatch) {
        const id = decodeURIComponent(detailMatch[1]);
        const session = reader.getSessionById(id, runner.getActiveRunId());
        if (!session) {
          sendJson(res, 404, { code: 'SESSION_NOT_FOUND', message: '未找到指定会话' });
          return;
        }
        sendJson(res, 200, sanitizeValue(session));
        return;
      }

      sendJson(res, 404, { code: 'NOT_FOUND', message: `未找到路由：${req.method} ${pathname}` });
    } catch (error) {
      if (error instanceof ValidationError) {
        sendJson(res, error.statusCode, { code: error.code, message: error.message });
        return;
      }
      sendJson(res, 500, {
        code: 'INTERNAL_ERROR',
        message: error instanceof Error ? error.message : '服务内部错误',
      });
    }
  });

  return { server, reader, runner };
}
