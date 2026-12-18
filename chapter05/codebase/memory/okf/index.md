---
okf_version: "0.2"
---

# 概念索引

## concepts

* [1_login_demo 令牌无有效期（会话永久有效）](/concepts/login-demo-token-lifetime.md) - 1_login_demo 仓库的 demo-token 不含 exp/expiresAt，无 TTL 与过期校验，会话永久有效；与 2_bug_fix/demo-app 的 session-expiry-policy 不是同一仓库
* [登录调用链](/concepts/login-flow.md) - 从路由到内存假库的登录主链
* [登录调用链](/concepts/login-flow-v2.md) - 从路由到假数据库的登录主链
* [登录会话有效期与过期判断](/concepts/session-expiry-policy.md) - 会话 expiresAt 硬编码为 2099-01-01（等于永不过期），过期判断按「日」做字符串比较，登录响应不回传 expiresAt
