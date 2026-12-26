import test from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import socket from "node:net";
import { createAppServer } from "../dist/index.js";
import { createAgentMetrics, parseAllowedTenants } from "../dist/metrics.js";
import { RunStore } from "../dist/store.js";
import { createGatewayModelRuntime, runPiAgent } from "../dist/agent.js";

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), "ch06-agent-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => rmSync(dir, { recursive: true, force: true }));
}

async function startServer(server) {
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test("sync run, metrics, low-cardinality tenant guard, and bounded store recovery", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "runs.jsonl");
    const store = new RunStore(logPath, 2);
    const allowedTenants = parseAllowedTenants("demo,default");
    const metrics = createAgentMetrics(false, allowedTenants);
    const server = createAppServer({
      modelId: "deepseek-flash",
      gatewayBaseUrl: "http://gateway:4000",
      store,
      metrics,
      allowedTenants,
      executeRun: async (input) => ({ output: `echo:${input}` }),
    });
    const srv = await startServer(server);
    try {
      const r1 = await fetch(`${srv.baseUrl}/v1/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "q1", tenant: "demo" }),
      });
      assert.equal(r1.status, 200);
      const b1 = await r1.json();
      assert.equal(b1.status, "completed");
      assert.equal(b1.output, "echo:q1");

      // Arbitrary tenant should collapse to "other" in metrics while preserved in run record
      const r2 = await fetch(`${srv.baseUrl}/v1/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "q2", tenant: "random-unregistered-tenant" }),
      });
      assert.equal(r2.status, 200);
      const b2 = await r2.json();
      assert.equal(b2.tenant, "random-unregistered-tenant");

      // Trigger eviction from bounded memory cache (maxMemoryRuns=2)
      const r3 = await fetch(`${srv.baseUrl}/v1/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "q3", tenant: "default" }),
      });
      assert.equal(r3.status, 200);
      assert.equal(store.memorySize, 2);

      // Oldest record evicted from memory must still be retrievable via disk fallback
      const oldGet = await fetch(`${srv.baseUrl}/v1/runs/${b1.run_id}`);
      assert.equal(oldGet.status, 200);
      const oldBody = await oldGet.json();
      assert.equal(oldBody.run_id, b1.run_id);

      const metricsResp = await fetch(`${srv.baseUrl}/metrics`);
      const metricsText = await metricsResp.text();
      assert.match(metricsText, /agent_runs_total\{status="completed",tenant="demo"\} 1/);
      assert.match(metricsText, /agent_runs_total\{status="failed",tenant="demo"\} 0/);
      assert.match(metricsText, /agent_runs_total\{status="completed",tenant="other"\} 1/);
      assert.doesNotMatch(metricsText, /random-unregistered-tenant/);
      assert.match(metricsText, /agent_runs_in_flight 0/);
      assert.match(metricsText, /le="15000"/);
    } finally {
      await srv.close();
    }

    // Simulate process restart with fresh RunStore using async init()
    const restored = new RunStore(logPath, 2);
    await restored.init();
    assert.equal(restored.memorySize, 2);
  });
});

test("async run returns 202 and streams status, delta, and done over SSE", async () => {
  await withTempDir(async (dir) => {
    const store = new RunStore(join(dir, "runs.jsonl"), 100);
    const metrics = createAgentMetrics(false);
    const server = createAppServer({
      modelId: "deepseek-flash",
      gatewayBaseUrl: "http://gateway:4000",
      store,
      metrics,
      allowedTenants: parseAllowedTenants("demo"),
      executeRun: async (_input, options) => {
        await new Promise((r) => setTimeout(r, 30));
        options?.onDelta?.("你");
        await new Promise((r) => setTimeout(r, 20));
        options?.onDelta?.("好");
        return { output: "你好" };
      },
    });
    const srv = await startServer(server);
    try {
      const resp = await fetch(`${srv.baseUrl}/v1/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "greet", tenant: "demo", async: true }),
      });
      assert.equal(resp.status, 202);
      const queued = await resp.json();
      assert.equal(queued.status, "queued");

      const sseResp = await fetch(`${srv.baseUrl}/v1/runs/${queued.run_id}/events`);
      assert.equal(sseResp.status, 200);
      assert.match(sseResp.headers.get("content-type") ?? "", /text\/event-stream/);
      const sseText = await sseResp.text();
      assert.match(sseText, /event: status/);
      assert.match(sseText, /event: delta[\s\S]*"delta":"你"/);
      assert.match(sseText, /event: delta[\s\S]*"delta":"好"/);
      assert.match(sseText, /event: done[\s\S]*"status":"completed"/);

      const finalResp = await fetch(`${srv.baseUrl}/v1/runs/${queued.run_id}`);
      const finalBody = await finalResp.json();
      assert.equal(finalBody.status, "completed");
      assert.equal(finalBody.output, "你好");
    } finally {
      await srv.close();
    }
  });
});

test("malformed Host header and invalid URI encoding do not crash server", async () => {
  await withTempDir(async (dir) => {
    const store = new RunStore(join(dir, "runs.jsonl"), 10);
    const metrics = createAgentMetrics(false);
    const server = createAppServer({
      modelId: "deepseek-flash",
      gatewayBaseUrl: "http://gateway:4000",
      store,
      metrics,
      allowedTenants: parseAllowedTenants("demo"),
      executeRun: async () => ({ output: "ok" }),
    });
    const srv = await startServer(server);
    try {
      const sendRaw = (raw) =>
        new Promise((resolve, reject) => {
          const client = socket.createConnection({ host: "127.0.0.1", port: srv.port }, () => {
            client.write(raw);
          });
          let data = "";
          client.on("data", (c) => (data += c.toString("utf-8")));
          client.on("end", () => resolve(data.split("\r\n")[0]));
          client.on("error", reject);
        });

      const badHost = await sendRaw("GET /health HTTP/1.1\r\nHost: invalid host:99999\r\nConnection: close\r\n\r\n");
      assert.match(badHost, /HTTP\/1\.1 200/);

      const badUri = await sendRaw("GET /v1/runs/%E0%A4%A HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      assert.match(badUri, /HTTP\/1\.1 400/);
    } finally {
      await srv.close();
    }
  });
});

test("runPiAgent enforces stopReason on mock gateway (stop passes, length/content_filter fail)", async () => {
  await withTempDir(async (dir) => {
    let finishReason = "stop";
    const mockGateway = createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "deepseek-flash",
          choices: [{ index: 0, delta: { role: "assistant", content: "部分回答" }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-mock",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "deepseek-flash",
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    const gw = await startServer(mockGateway);
    try {
      const cfg = {
        gatewayBaseUrl: gw.baseUrl,
        gatewayApiKey: "test-key",
        modelId: "deepseek-flash",
        agentDir: join(dir, "pi"),
        workDir: join(dir, "work"),
        timeoutMs: 10000,
      };
      const rt = await createGatewayModelRuntime(cfg);

      finishReason = "stop";
      const deltas = [];
      const ok = await runPiAgent("hi", cfg, rt, { onDelta: (d) => deltas.push(d) });
      assert.equal(ok.output, "部分回答");
      assert.deepEqual(deltas, ["部分回答"]);

      finishReason = "length";
      await assert.rejects(() => runPiAgent("hi", cfg, rt), /stopReason=length/);

      finishReason = "content_filter";
      await assert.rejects(() => runPiAgent("hi", cfg, rt), /content_filter/);
    } finally {
      await gw.close();
    }
  });
});

test("in-flight async run is never evicted from store when terminal cache overflows", async () => {
  await withTempDir(async (dir) => {
    const store = new RunStore(join(dir, "runs.jsonl"), 1);
    const allowedTenants = parseAllowedTenants("demo");
    const metrics = createAgentMetrics(false, allowedTenants);

    let releaseSlowRun;
    const slowGate = new Promise((resolve) => {
      releaseSlowRun = resolve;
    });

    const server = createAppServer({
      modelId: "deepseek-flash",
      gatewayBaseUrl: "http://gateway:4000",
      store,
      metrics,
      allowedTenants,
      executeRun: async (input, options) => {
        if (input === "slow") {
          options?.onDelta?.("working...");
          await slowGate;
          return { output: "slow-done" };
        }
        return { output: `fast:${input}` };
      },
    });
    const srv = await startServer(server);
    try {
      // 1. Submit slow async run A
      const respA = await fetch(`${srv.baseUrl}/v1/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "slow", tenant: "demo", async: true }),
      });
      assert.equal(respA.status, 202);
      const runA = await respA.json();

      // 2. Complete two sync runs B & C to overflow terminalCache (maxMemoryRuns=1)
      for (const name of ["B", "C"]) {
        const r = await fetch(`${srv.baseUrl}/v1/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ input: name, tenant: "demo" }),
        });
        assert.equal(r.status, 200);
      }
      assert.equal(store.memorySize, 1);

      // 3. In-flight run A must still return 200 on GET and live-stream SSE before release
      const getA = await fetch(`${srv.baseUrl}/v1/runs/${runA.run_id}`);
      assert.equal(getA.status, 200);

      const sseResp = await fetch(`${srv.baseUrl}/v1/runs/${runA.run_id}/events`);
      assert.equal(sseResp.status, 200);
      const reader = sseResp.body.getReader();
      const decoder = new TextDecoder();
      let sseBuffer = "";
      while (!sseBuffer.includes("working...")) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
      }
      assert.match(sseBuffer, /event: delta[\s\S]*"delta":"working\.\.\."/);

      // Release slow run only after live SSE subscription has received in-flight delta
      releaseSlowRun();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
      }
      assert.match(sseBuffer, /event: done[\s\S]*"output":"slow-done"/);
    } finally {
      await srv.close();
    }
  });
});

test("async run failure emits failed terminal event and resets in-flight gauge to 0", async () => {
  await withTempDir(async (dir) => {
    const store = new RunStore(join(dir, "runs.jsonl"), 10);
    const allowedTenants = parseAllowedTenants("demo");
    const metrics = createAgentMetrics(false, allowedTenants);
    const server = createAppServer({
      modelId: "deepseek-flash",
      gatewayBaseUrl: "http://gateway:4000",
      store,
      metrics,
      allowedTenants,
      executeRun: async () => {
        await new Promise((r) => setTimeout(r, 20));
        throw new Error("simulated upstream failure");
      },
    });
    const srv = await startServer(server);
    try {
      const resp = await fetch(`${srv.baseUrl}/v1/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "boom", tenant: "demo", async: true }),
      });
      assert.equal(resp.status, 202);
      const queued = await resp.json();

      const sse = await fetch(`${srv.baseUrl}/v1/runs/${queued.run_id}/events`);
      assert.equal(sse.status, 200);
      const text = await sse.text();
      assert.match(text, /event: done[\s\S]*"status":"failed"/);

      const metricsText = await (await fetch(`${srv.baseUrl}/metrics`)).text();
      assert.match(metricsText, /agent_runs_total\{status="failed",tenant="demo"\} 1/);
      assert.match(metricsText, /agent_runs_in_flight 0/);
    } finally {
      await srv.close();
    }
  });
});

test("RunStore evicts least-recently-used terminal record after cache hit refresh", async () => {
  await withTempDir(async (dir) => {
    const store = new RunStore(join(dir, "runs.jsonl"), 2);
    const mk = (id) => ({
      run_id: id,
      tenant: "demo",
      status: "completed",
      output: id,
      duration_ms: 1,
      created_at: new Date().toISOString(),
    });
    store.persistTerminal(mk("run-A"));
    store.persistTerminal(mk("run-B"));
    // Access run-A to make it most recently used
    assert.equal((await store.get("run-A"))?.run_id, "run-A");
    // Inserting run-C should evict run-B, keeping run-A and run-C in memory
    store.persistTerminal(mk("run-C"));
    assert.equal(store.hasInTerminalCache("run-A"), true);
    assert.equal(store.hasInTerminalCache("run-B"), false);
    assert.equal(store.hasInTerminalCache("run-C"), true);
    // Evicted run-B is still retrievable from disk asynchronously
    assert.equal((await store.get("run-B"))?.run_id, "run-B");
  });
});

test("verify.sh ignores stale samples, enforces the deadline and fails on Docker errors", async () => {
  await withTempDir(async (dir) => {
    let syncPosted = false;
    let targetPolls = 0;
    let gatewayPolls = 0;
    let expireAfterGateway = false;
    let lateQueries = 0;
    const clock = join(dir, "clock");
    writeFileSync(clock, "100");
    const mockHttp = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/health/liveliness") {
        res.writeHead(200).end('"I\'m alive!"');
        return;
      }
      if (url.pathname === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok" }));
        return;
      }
      if (url.pathname === "/-/healthy") {
        res.writeHead(200).end("Prometheus Server is Healthy.");
        return;
      }
      if (url.pathname === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ database: "ok" }));
        return;
      }
      if (url.pathname === "/api/v1/targets") {
        targetPolls += 1;
        // Poll 1: gateway missing + agent unknown (must not raise KeyError); Poll 2: all up
        const activeTargets =
          targetPolls === 1
            ? [
                { labels: { job: "agent" }, health: "unknown" },
                { labels: { job: "prometheus" }, health: "up" },
              ]
            : [
                { labels: { job: "gateway" }, health: "up" },
                { labels: { job: "agent" }, health: "up" },
                { labels: { job: "prometheus" }, health: "up" },
              ];
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ data: { activeTargets } }),
        );
        return;
      }
      if (url.pathname === "/api/v1/rules") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            data: {
              groups: [
                {
                  rules: [
                    { name: "TargetDown" },
                    { name: "AgentHighFailureRate" },
                    { name: "AgentHighLatencyP95" },
                  ],
                },
              ],
            },
          }),
        );
        return;
      }
      if (url.pathname === "/api/v1/query") {
        if (readFileSync(clock, "utf-8") === "161") lateQueries += 1;
        const q = url.searchParams.get("query") ?? "";
        let val = "100";
        if (q.includes("litellm_proxy_total_requests")) {
          // The old value 3 remains visible for the first poll after POST.
          const fresh = syncPosted && ++gatewayPolls >= 2;
          const filtersStale = q.includes("timestamp(litellm_proxy_total_requests") &&
            q.includes(">= scalar(max(process_start_time_seconds");
          val = fresh ? "1" : filtersStale ? null : "3";
          if (syncPosted && expireAfterGateway) writeFileSync(clock, "161");
        } else if (q.includes("agent_runs_total")) {
          val = syncPosted ? "1" : null;
        }
        const result = val === null ? [] : [{ value: [1700000000, val] }];
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: { result } }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/v1/runs") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
        if (body.async) {
          res.writeHead(202, { "Content-Type": "application/json" }).end(
            JSON.stringify({ run_id: "run-async-mock", status: "queued" }),
          );
          return;
        }
        syncPosted = true;
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ run_id: "run-sync-mock", status: "completed", output: "ok" }),
        );
        return;
      }
      if (url.pathname === "/v1/runs/run-async-mock/events") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          'event: status\ndata: {"status":"running"}\n\nevent: delta\ndata: {"delta":"hi"}\n\nevent: done\ndata: {"status":"completed"}\n\n',
        );
        return;
      }
      if (url.pathname === "/v1/runs/run-async-mock") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({ run_id: "run-async-mock", status: "completed", output: "hi" }),
        );
        return;
      }
      res.writeHead(404).end("not found");
    });

    const srv = await startServer(mockHttp);
    try {
      const fakeRoot = join(dir, "project");
      const fakeScripts = join(fakeRoot, "scripts");
      const fakeBin = join(dir, "bin");
      mkdirSync(fakeScripts, { recursive: true });
      mkdirSync(fakeBin, { recursive: true });

      const srcScript = resolve(import.meta.dirname, "../../scripts/verify.sh");
      const dstScript = join(fakeScripts, "verify.sh");
      copyFileSync(srcScript, dstScript);
      chmodSync(dstScript, 0o755);

      writeFileSync(
        join(fakeRoot, ".env"),
        `GATEWAY_PORT=${srv.port}\nAGENT_PORT=${srv.port}\nPROMETHEUS_PORT=${srv.port}\nGRAFANA_PORT=${srv.port}\n`,
        "utf-8",
      );

      const dockerMarker = join(dir, "docker-invoked.log");
      const fakeDocker = join(fakeBin, "docker");
      writeFileSync(fakeDocker, `#!/bin/sh\necho "$@" >> "${dockerMarker}"\nexit 125\n`, "utf-8");
      chmodSync(fakeDocker, 0o755);

      writeFileSync(join(fakeBin, "date"), `#!/bin/sh\ncat "${clock}"\n`, { mode: 0o755 });
      writeFileSync(join(fakeBin, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const verify = () => new Promise((resolveDone) => {
        execFile(
          "bash",
          [dstScript],
          {
            env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}` },
            encoding: "utf-8",
            timeout: 15000,
          },
          (err, stdout, stderr) => {
            resolveDone({
              exitCode: err ? (typeof err.code === "number" ? err.code : 1) : 0,
              combined: `${stdout ?? ""}${stderr ?? ""}`,
            });
          },
        );
      });

      const { exitCode, combined } = await verify();
      assert.notEqual(exitCode, 0);
      assert.ok(targetPolls >= 2, "expected verify.sh to poll targets until all become up");
      assert.doesNotMatch(combined, /KeyError/);
      assert.match(combined, /poll #2 verified/);
      assert.match(combined, /gateway_req=无样本->1/);
      assert.doesNotMatch(combined, /ALL CHECKS PASSED/);
      assert.match(combined, /=== 5\. Security & isolation checks ===/);
      assert.match(combined, /ERROR: failed to inspect agent user/);
      assert.equal(existsSync(dockerMarker), true);
      assert.match(readFileSync(dockerMarker, "utf-8"), /compose exec -T agent id/);

      // The gateway query consumes the remaining time. Do not accept a late result.
      syncPosted = false;
      expireAfterGateway = true;
      const expired = await verify();
      assert.notEqual(expired.exitCode, 0);
      assert.equal(lateQueries, 0, "no new queries after the deadline");
      assert.match(expired.combined, /within 60s/);
      assert.doesNotMatch(expired.combined, /poll #.*verified|=== 4\./);
    } finally {
      await srv.close();
    }
  });
});

test("SSE closes immediately even when run finishes during store.get microtask", async () => {
  await withTempDir(async (dir) => {
    const store = new RunStore(join(dir, "runs.jsonl"), 10);
    const allowedTenants = parseAllowedTenants("demo");
    const metrics = createAgentMetrics(false, allowedTenants);
    let releaseRun;
    const runGate = new Promise((resolve) => {
      releaseRun = resolve;
    });

    const server = createAppServer({
      modelId: "deepseek-flash",
      gatewayBaseUrl: "http://gateway:4000",
      store,
      metrics,
      allowedTenants,
      executeRun: async () => {
        await runGate;
        return { output: "fast-finish" };
      },
    });
    const srv = await startServer(server);
    try {
      const resp = await fetch(`${srv.baseUrl}/v1/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "race", tenant: "demo", async: true }),
      });
      assert.equal(resp.status, 202);
      const queued = await resp.json();

      // Wrap store.get so the run finishes while store.get is awaiting, returning a stale "running" snapshot
      const origGet = store.get.bind(store);
      store.get = async (runId) => {
        const staleSnapshot = await origGet(runId);
        releaseRun();
        await new Promise((r) => setTimeout(r, 20));
        return staleSnapshot;
      };

      const sse = await fetch(`${srv.baseUrl}/v1/runs/${queued.run_id}/events`, {
        signal: AbortSignal.timeout(2000),
      });
      assert.equal(sse.status, 200);
      const text = await sse.text();
      assert.match(text, /event: done[\s\S]*"output":"fast-finish"/);
    } finally {
      await srv.close();
    }
  });
});

test("RunStore rejects non-positive/NaN bounds and SIGTERM persists single failed terminal record", async () => {
  await withTempDir(async (dir) => {
    const logPath = join(dir, "runs.jsonl");
    assert.throws(() => new RunStore(logPath, Number.NaN), /positive integer/);
    assert.throws(() => new RunStore(logPath, 0), /positive integer/);

    // 1. Mock gateway that holds the response open until explicitly released
    let gatewayHitResolve;
    const gatewayHit = new Promise((resolve) => {
      gatewayHitResolve = resolve;
    });
    let releaseGateway;
    const gatewayGate = new Promise((resolve) => {
      releaseGateway = resolve;
    });

    const mockGateway = createServer(async (_req, res) => {
      gatewayHitResolve();
      await gatewayGate;
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-late",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "deepseek-flash",
          choices: [{ index: 0, delta: { role: "assistant", content: "迟到的回答" }, finish_reason: null }],
        })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-late",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "deepseek-flash",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    const gw = await startServer(mockGateway);

    // Pick a free ephemeral port for the child agent process
    const freePort = await new Promise((resolvePort, rejectPort) => {
      const probe = socket.createServer();
      probe.listen(0, "127.0.0.1", () => {
        const { port } = probe.address();
        probe.close(() => resolvePort(port));
      });
      probe.on("error", rejectPort);
    });

    const dataDir = join(dir, "agent-data");
    const entryPath = resolve(import.meta.dirname, "../dist/index.js");
    const child = spawn(process.execPath, [entryPath], {
      env: {
        ...process.env,
        HOST: "127.0.0.1",
        PORT: String(freePort),
        GATEWAY_BASE_URL: gw.baseUrl,
        GATEWAY_API_KEY: "test-key",
        AGENT_DATA_DIR: dataDir,
        AGENT_RUN_TIMEOUT_MS: "15000",
        AGENT_SHUTDOWN_GRACE_MS: "300",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      // Wait for child /health to become ready
      const readyDeadline = Date.now() + 5000;
      while (Date.now() < readyDeadline) {
        try {
          const r = await fetch(`http://127.0.0.1:${freePort}/health`);
          if (r.ok) break;
        } catch {
          // retry
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      // 2. Start a sync run that will block on mock gateway
      const runPromise = fetch(`http://127.0.0.1:${freePort}/v1/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ input: "slow shutdown test", tenant: "demo" }),
      });

      await gatewayHit;

      // 3. Send SIGTERM while request is in-flight
      const exitPromise = new Promise((resolveExit) => {
        child.once("exit", (code, signal) => resolveExit({ code, signal }));
      });
      child.kill("SIGTERM");

      // Release gateway only after grace period has elapsed
      setTimeout(() => releaseGateway(), 500);

      const exitResult = await Promise.race([
        exitPromise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("agent child did not exit in time")), 4000)),
      ]);
      assert.equal(exitResult.code, 0);

      // Sync HTTP client should receive 502 failed (never 200 completed)
      const resp = await runPromise;
      assert.equal(resp.status, 502);
      const body = await resp.json();
      assert.equal(body.status, "failed");

      // 4. Verify runs.jsonl contains exactly ONE terminal record for this run_id
      const lines = readFileSync(join(dataDir, "runs.jsonl"), "utf-8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l));
      const matched = lines.filter((r) => r.run_id === body.run_id);
      assert.equal(matched.length, 1);
      assert.equal(matched[0].status, "failed");
      assert.ok(matched[0].duration_ms > 0);
      assert.match(matched[0].error ?? "", /shutting down/);
    } finally {
      releaseGateway();
      if (child.exitCode === null) child.kill("SIGKILL");
      await gw.close();
    }
  });
});
