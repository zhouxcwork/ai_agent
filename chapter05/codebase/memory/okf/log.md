# 记忆更新日志

## 2026-11-17

* **Create**: concepts/session-expiry-policy —— 登录会话有效期与过期判断：会话 expiresAt 硬编码为 2099-01-01（等于永不过期），过期判断按「日」做字符串比较，登录响应不回传 expiresAt（by codebase-agent-v2/1.0.0）
* **Create**: concepts/login-demo-token-lifetime —— 1_login_demo 令牌无有效期（会话永久有效）：1_login_demo 仓库的 demo-token 不含 exp/expiresAt，无 TTL 与过期校验，会话永久有效；与 2_bug_fix/demo-app 的 session-expiry-policy 不是同一仓库（by codebase-agent-v2/1.0.0）

## 2026-11-15

* **Create**: concepts/login-flow —— 登录调用链：从路由到内存假库的登录主链（by codebase-agent-v2/1.0.0）
* **Create**: concepts/login-flow-v2 —— 登录调用链：从路由到假数据库的登录主链（by codebase-agent-v2/1.0.0）
