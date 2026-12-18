---
type: "Code Concept"
title: "登录会话有效期与过期判断"
description: "会话 expiresAt 硬编码为 2099-01-01（等于永不过期），过期判断按「日」做字符串比较，登录响应不回传 expiresAt"
tags: ["auth", "session", "expiry"]
resource: "2_bug_fix/demo-app/src/auth/session.ts"
status: "stable"
generated:
  by: "codebase-agent-v2/1.0.0"
  at: "2026-11-17T14:05:37.992Z"
---
# 结论

代码里**没有可配置的会话有效期/TTL**，会话是「永不过期」的：

1. `2_bug_fix/demo-app/src/auth/session.ts:5` — `createSession(userId)` 返回的 `expiresAt` 是硬编码常量 `"2099-01-01T00:00:00.000Z"`，与用户、签发时间、配置都无关；token 也固定为 `session-${userId}`（第 3 行），无签名/随机量。
2. `2_bug_fix/demo-app/src/auth/session-policy.ts:6-8` — `isSessionExpired` 只比较日期部分：`session.expiresAt.slice(0,10) < now.toISOString().slice(0,10)`。因此过期粒度为「天」，同一天内（按秒级时刻）已过期的会话不会被判为过期。
3. `2_bug_fix/demo-app/src/routes/login.ts:12-18` — 登录响应只回传 `sessionToken`、`userId`，**不回传 `expiresAt`**，客户端无法从响应得知有效期。

# 依据与备注

- 全仓库搜索 `maxAge` / `ttl` / `expiresIn` 均 0 命中，确认没有其他 TTL 配置源。
- 按上述实现，2099-01-01 当天仍判为未过期，从 2099-01-02 起才算过期；对当前时间而言实际等效于永久有效。
- README（`2_bug_fix/demo-app/README.md:5-7`）已把「按日比较」登记为已知缺陷，`tests/session-boundary.test.ts` 的秒级边界用例因此失败。
