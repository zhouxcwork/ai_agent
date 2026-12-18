---
type: "Code Concept"
title: "1_login_demo 令牌无有效期（会话永久有效）"
description: "1_login_demo 仓库的 demo-token 不含 exp/expiresAt，无 TTL 与过期校验，会话永久有效；与 2_bug_fix/demo-app 的 session-expiry-policy 不是同一仓库"
tags: ["auth", "token", "session", "expiry"]
resource: "src/utils/token.ts"
status: "stable"
generated:
  by: "codebase-agent-v2/1.0.0"
  at: "2026-11-17T14:28:31.749Z"
---
# 结论：本仓库登录会话没有有效期，令牌永久有效

依据（均为实际阅读的源码，2026-11 复核通过）：

1. 载荷只有 `userId` 与 `role`，无 `exp` / `iat` / `expiresAt`：`src/types/user.ts:14-17`。
2. 签发只做 `JSON.stringify` → base64url → 前缀 `demo-token.`，不注入时间戳/TTL：`src/utils/token.ts:3-6`。
3. 校验只判断前缀 + 能否 decode/parse JSON，无任何时间比较：`src/utils/token.ts:8-21`。
4. 中间件只做「有无 Bearer + 能否解析」，无过期分支：`src/middleware/auth-middleware.ts`。
5. 登录响应只有 `accessToken` 与 `user`，不回传 `expiresIn`/`expiresAt`：`src/services/auth-service.ts:24-34`、`src/types/user.ts:9-12`。
6. 全仓检索 `expiresAt`/`ttl` 在当前 src/ 下 0 命中（仅命中 artifacts 文档与 "express" 无关词）；`Date.now` 0 命中，仓库内无 session 模块。

推论：令牌签发后长期有效，`GET /api/profile` 持续通过认证；「会话 N 分钟过期」属于缺失功能，需在 `issueAccessToken` 写 `exp` 并在 `parseAccessToken`/中间件比对时间。

# 与既有记忆的区分

`concepts/session-expiry-policy` 描述的是 `2_bug_fix/demo-app/src/auth/session.ts`（expiresAt 硬编码 2099-01-01、按日字符串比较）——该路径在当前 1_login_demo 工作区不存在，不适用于本仓库问题；回答本仓库「会话有效期」时以本条为准。
