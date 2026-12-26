#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

if [ ! -f .env ]; then
  echo "ERROR: .env not found. Copy .env.example to .env and fill in keys first." >&2
  exit 1
fi

GATEWAY_PORT=$(grep -E '^GATEWAY_PORT=' .env | cut -d= -f2- | tail -n 1 | tr -d '\r' || true); GATEWAY_PORT=${GATEWAY_PORT:-4000}
AGENT_PORT=$(grep -E '^AGENT_PORT=' .env | cut -d= -f2- | tail -n 1 | tr -d '\r' || true); AGENT_PORT=${AGENT_PORT:-8080}
PROMETHEUS_PORT=$(grep -E '^PROMETHEUS_PORT=' .env | cut -d= -f2- | tail -n 1 | tr -d '\r' || true); PROMETHEUS_PORT=${PROMETHEUS_PORT:-9090}
GRAFANA_PORT=$(grep -E '^GRAFANA_PORT=' .env | cut -d= -f2- | tail -n 1 | tr -d '\r' || true); GRAFANA_PORT=${GRAFANA_PORT:-8765}

fail() {
  echo "ERROR: $*" >&2
  exit 1
}

query_prom() {
  local raw
  raw=$(curl -fsSG --connect-timeout 5 --max-time 15 --data-urlencode "query=$1" "http://127.0.0.1:${PROMETHEUS_PORT}/api/v1/query")
  printf '%s' "${raw}" | python3 -c 'import json,sys; r=json.load(sys.stdin)["data"]["result"]; print(r[0]["value"][1] if r else "无样本")'
}

to_int() {
  if [ "$1" = "无样本" ] || [ -z "$1" ]; then
    echo "0"
  else
    echo "${1%.*}"
  fi
}

echo "=== 1. Health endpoints ==="
curl -fsS --connect-timeout 5 --max-time 15 "http://127.0.0.1:${GATEWAY_PORT}/health/liveliness" >/dev/null || fail "gateway health check failed"
echo "  gateway: OK"
curl -fsS --connect-timeout 5 --max-time 15 "http://127.0.0.1:${AGENT_PORT}/health" >/dev/null || fail "agent health check failed"
echo "  agent: OK"
curl -fsS --connect-timeout 5 --max-time 15 "http://127.0.0.1:${PROMETHEUS_PORT}/-/healthy" >/dev/null || fail "prometheus health check failed"
echo "  prometheus: OK"
GRAFANA_HEALTH=$(curl -fsS --connect-timeout 5 --max-time 15 "http://127.0.0.1:${GRAFANA_PORT}/api/health") || fail "grafana health check failed"
printf '%s' "${GRAFANA_HEALTH}" | python3 -c 'import json,sys; assert json.load(sys.stdin).get("database") == "ok"' \
  || fail "grafana database is not ok"
echo "  grafana: OK"

echo "=== 2. Prometheus targets & alert rules ==="
TARGETS_JSON=$(curl -fsS --connect-timeout 5 --max-time 15 "http://127.0.0.1:${PROMETHEUS_PORT}/api/v1/targets") || fail "failed to query prometheus targets"
printf '%s' "${TARGETS_JSON}" | python3 -c '
import json, sys
targets = json.load(sys.stdin)["data"]["activeTargets"]
expected = {"gateway", "agent", "prometheus"}
actual = {t["labels"]["job"] for t in targets}
assert expected <= actual, f"missing targets: {sorted(expected - actual)}"
for t in targets:
    job = t["labels"]["job"]
    health = t["health"]
    print(f"  target {job}: {health}")
    if job in expected:
        assert health == "up", f"target {job} is {health}"
'

RULES_JSON=$(curl -fsS --connect-timeout 5 --max-time 15 "http://127.0.0.1:${PROMETHEUS_PORT}/api/v1/rules") || fail "failed to query prometheus rules"
printf '%s' "${RULES_JSON}" | python3 -c '
import json, sys
groups = json.load(sys.stdin)["data"]["groups"]
names = {r["name"] for g in groups for r in g["rules"]}
expected = {"TargetDown", "AgentHighFailureRate", "AgentHighLatencyP95"}
print("  loaded alert rules:", sorted(names))
missing = expected - names
assert not missing, f"missing expected alert rules: {sorted(missing)}"
'

echo "=== 3. Sync run + 60s Prometheus polling ==="
BASE_GW=$(query_prom 'sum(litellm_proxy_total_requests_metric_total)')
BASE_AG=$(query_prom 'sum(agent_runs_total)')
BASE_TOK=$(query_prom 'sum(litellm_total_tokens_metric_total)')
echo "  baseline: gateway_req=${BASE_GW}, agent_runs=${BASE_AG}, tokens=${BASE_TOK}"

SYNC_RESP=$(curl -fsS --connect-timeout 5 --max-time 95 "http://127.0.0.1:${AGENT_PORT}/v1/runs" \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是幂等","tenant":"demo"}')
echo "  sync response: ${SYNC_RESP}"
printf '%s' "${SYNC_RESP}" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["status"]=="completed" and d["output"].strip()' \
  || fail "sync run did not return completed non-empty output"

VERIFIED=0
POLL_COUNT=0
DEADLINE=$(( $(date +%s) + 60 ))
BASE_GW_INT=$(to_int "${BASE_GW}")
BASE_AG_INT=$(to_int "${BASE_AG}")
while [ "$(date +%s)" -lt "${DEADLINE}" ]; do
  POLL_COUNT=$((POLL_COUNT + 1))
  CUR_GW=$(query_prom 'sum(litellm_proxy_total_requests_metric_total)')
  CUR_AG=$(query_prom 'sum(agent_runs_total)')
  if [ "$(to_int "${CUR_GW}")" -gt "${BASE_GW_INT}" ] && [ "$(to_int "${CUR_AG}")" -gt "${BASE_AG_INT}" ]; then
    CUR_TOK=$(query_prom 'sum(litellm_total_tokens_metric_total)')
    CUR_AVG=$(query_prom 'sum(agent_run_duration_ms_sum) / sum(agent_run_duration_ms_count)')
    CUR_P95=$(query_prom 'histogram_quantile(0.95, sum by (le) (agent_run_duration_ms_bucket))')
    echo "  poll #${POLL_COUNT} verified: gateway_req=${BASE_GW}->${CUR_GW}, agent_runs=${BASE_AG}->${CUR_AG}, tokens=${BASE_TOK}->${CUR_TOK}, avg_ms=${CUR_AVG}, p95_ms=${CUR_P95}"
    VERIFIED=1
    break
  fi
  sleep 3
done
[ "${VERIFIED}" -eq 1 ] || fail "Prometheus counters did not increase within 60s"

echo "=== 4. Async run (HTTP 202) + SSE /events ==="
ASYNC_RESP=$(curl -fsS --connect-timeout 5 --max-time 15 -w "\n%{http_code}" "http://127.0.0.1:${AGENT_PORT}/v1/runs" \
  -H 'Content-Type: application/json' \
  -d '{"input":"用一句话说明什么是熔断器","tenant":"demo","async":true}')
HTTP_CODE=$(printf '%s\n' "${ASYNC_RESP}" | tail -n 1)
ASYNC_BODY=$(printf '%s\n' "${ASYNC_RESP}" | sed '$d')
[ "${HTTP_CODE}" = "202" ] || fail "expected HTTP 202, got ${HTTP_CODE}"
ASYNC_ID=$(printf '%s' "${ASYNC_BODY}" | python3 -c 'import json,sys; print(json.load(sys.stdin)["run_id"])')
echo "  async queued: ${ASYNC_ID} (HTTP 202)"

SSE_OUT=$(curl -fsS --connect-timeout 5 -N --max-time 60 "http://127.0.0.1:${AGENT_PORT}/v1/runs/${ASYNC_ID}/events")
printf '%s\n' "${SSE_OUT}" | grep -q '^event: status' || fail "SSE missing status event"
printf '%s\n' "${SSE_OUT}" | grep -q '^event: delta' || fail "SSE missing delta event"
printf '%s\n' "${SSE_OUT}" | grep -q '^event: done' || fail "SSE missing done event"
echo "  SSE stream verified: status + delta + done events received"

FINAL_ASYNC=$(curl -fsS --connect-timeout 5 --max-time 15 "http://127.0.0.1:${AGENT_PORT}/v1/runs/${ASYNC_ID}")
echo "  async terminal: ${FINAL_ASYNC}"
printf '%s' "${FINAL_ASYNC}" | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["status"]=="completed" and d["output"].strip()' \
  || fail "async run did not reach completed with non-empty output"

echo "=== 5. Security & isolation checks ==="
AGENT_ID_OUT=$(docker compose exec -T agent id) || fail "failed to inspect agent user"
printf '%s\n' "${AGENT_ID_OUT}" | grep -q 'uid=1000(node)' || fail "agent is not running as uid=1000(node): ${AGENT_ID_OUT}"
echo "  agent non-root: OK"

AGENT_ENV_OUT=$(docker compose exec -T agent env) || fail "failed to inspect agent environment"
if printf '%s\n' "${AGENT_ENV_OUT}" | grep -qE '^DEEPSEEK_API_KEY='; then
  fail "DEEPSEEK_API_KEY leaked into agent container!"
fi
echo "  agent DEEPSEEK_API_KEY isolated: OK"

AGENT_CID=$(docker compose ps -q agent) || fail "failed to resolve agent container ID"
[ -n "${AGENT_CID}" ] || fail "agent container ID is empty"
READONLY_FLAG=$(docker inspect --format '{{.HostConfig.ReadonlyRootfs}}' "${AGENT_CID}") || fail "failed to inspect agent ReadonlyRootfs"
[ "${READONLY_FLAG}" = "true" ] || fail "agent ReadonlyRootfs is '${READONLY_FLAG}', expected 'true'"
WRITE_PROBE_ERR=$(docker compose exec -T agent sh -c 'touch /app/readonly-probe' 2>&1 >/dev/null || true)
printf '%s\n' "${WRITE_PROBE_ERR}" | grep -qi 'read-only file system' || fail "unexpected write probe output: ${WRITE_PROBE_ERR}"
echo "  agent read-only rootfs: OK"

TOKEN_LS_OUT=$(docker compose exec -T prometheus ls -la /tmp/gateway_token) || fail "failed to inspect prometheus gateway_token"
printf '%s\n' "${TOKEN_LS_OUT}" | grep -q '^-rw-------' || fail "prometheus token permissions not 0600: ${TOKEN_LS_OUT}"
echo "  prometheus token 0600: OK"

echo "ALL CHECKS PASSED"
