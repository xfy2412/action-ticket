# 时序与状态

> 这份文档是**实现与接入的共同参照**：谁在什么时候调什么、失败落在哪里。
> 所有时序都以一条前提为基础：**客户端不可信**。凡是由客户端"声明"的东西，都不构成证明。

## 参与者与信任边界

| 参与者 | 在哪 | 可信 | 职责 |
| --- | --- | --- | --- |
| Client | 浏览器 / App / 小程序 | **不可信** | 发起操作、展示待办、触发验证、轮询进度 |
| Your app | 服务端 | 可信 | 认定 actor、调用 gate、把结果映射成自己的响应 |
| Verification provider | 人机验证 / 邮件 / 另一台设备 | 可信 | 产生证明，并在通过后调用 `satisfy` |
| Gate | 服务端（本库） | 可信 | 解析需求、校验绑定、原子消耗、调用业务实现 |
| Store | 数据库 / 缓存 | 可信 | 持有票据、完成项、审计 |

边界只有一条：**Client ┄┄┤ 服务端**。左边的一切都可以被伪造，右边的都不能。

## 主流程

```mermaid
sequenceDiagram
    autonumber
    participant C as Client
    participant A as Your app (server)
    participant G as Gate
    participant P as Verification provider
    participant S as Store

    Note over C,A: Everything the client sends is input, never proof.

    C->>A: request an action (action, targetId, context)
    A->>A: establish actorId from its own identity
    A->>G: issue(action, actorId, targetId, context, metadata)
    G->>G: resolve requirements (floor + hooks, add only, shorten only)
    G->>S: append one escalation entry per hook
    G->>S: prefill completions absorbed from the reuse window
    G->>S: insert ticket (requirement snapshot, metadata)
    G-->>A: ticketId, required, pending, expiresAt
    A-->>C: ticketId, pending groups

    alt no group is pending
        Note over C: nothing to verify, go straight to redeem
    else some group is pending
        C->>A: trigger one verification kind
        A->>P: run the provider flow (captcha, email, approver)
        P-->>A: proof, verified server side
        A->>G: satisfy(ticketId, kind)
        G->>S: record completion (only while active and unexpired)
        G-->>A: ok, or code with a message
        A-->>C: remaining groups
    end

    C->>A: poll progress
    A->>G: progress(ticketId, actorId)
    G-->>A: groups with satisfiedBy, pending
    A-->>C: pending groups

    C->>A: redeem(payload)
    A->>G: redeem(ticketId, actorId, targetId, payload)
    G->>G: re-check status, expiry, pending groups, target binding
    G->>S: consume(ticketId, actorId, now) — one conditional write
    alt consume returns false
        G-->>A: TicketError ticket_consumed / ticket_expired
        A-->>C: mapped response, client re-issues
    else consume returns true
        G->>G: run action.redeem(payload, ticket)
        G-->>A: business result
        A-->>C: result
    end
```

## 失败落在哪

| 阶段 | 现象 | 码 | 客户端该做什么 |
| --- | --- | --- | --- |
| `issue` | 动作未注册或定义不合法 | `unknown_action` | 不该发生；暴露给开发期 |
| `satisfy` | 票据已被兑现 | `ticket_consumed` | 提示操作已处理，刷新列表 |
| `satisfy` | 票据过期 | `ticket_expired` | 重新发起操作（重新 `issue`） |
| `satisfy` | 提供方报告了未声明的项 | `verification_not_required` | 实现错误；不要重试 |
| `progress` / `redeem` | 票据不属于当前 actor | `ticket_actor_mismatch` | 401/403，重新登录 |
| `redeem` | 票据是为别的对象签发 | `ticket_target_mismatch` | 重新发起操作 |
| `redeem` | 还有组未满足 | `verification_pending` | **继续验证**；`pending` 里有缺的组 |
| `redeem` | 已兑现 | `ticket_consumed` | 视为成功或刷新 |
| `redeem` | 已过期 | `ticket_expired` | 重新发起操作 |

`satisfy` 的失败用返回值表达（常规流程）；`redeem` 的失败抛 `TicketError`（承载用户意图，需要映射）。

## 票据状态

```mermaid
stateDiagram-v2
    [*] --> active: issue
    active --> consumed: redeem wins the compare-and-set
    active --> revoked: explicit revoke or business failure
    active --> expired: expiresAt passes
    consumed --> [*]
    revoked --> [*]
    expired --> [*]
```

| 转移 | 触发 | 是否可逆 |
| --- | --- | --- |
| `active → consumed` | `redeem` 的条件写成功 | 否 |
| `active → revoked` | 集成方显式撤销；或业务执行抛错且策略为 `revoke` | 否 |
| `active → expired` | 时间到达，读取时判定 | 否 |

**票据在业务代码运行之前失效**——中途崩溃不能用同一张票重试。

## 验证组的状态

| 状态 | 含义 |
| --- | --- |
| pending | 组里没有任何 kind 满足 |
| satisfied | 组里至少一个 kind 完成；记为 `satisfiedBy` |

- 完成项有两种来源：`reuse`（签发时从窗口吸收）与 `satisfy`（票内真正完成）；
- 同一项先后出现两种来源时**升级**为 `satisfy`；
- 标了 `fresh` 的组只认 `satisfy`。

## 六条写法约定（最容易写错的）

1. **客户端永远不直接调用 gate。** 它只调用你的端点；gate 只在服务端。
2. **`satisfy` 只能是服务端调用。** 客户端可以"触发"，不能"声明完成"。
3. **先消耗、再执行。** 顺序反了就会重复执行副作用。
4. **窗口吸收发生在 `issue`。** 不要挪到 `satisfy` 里做——那会让用户白做一次验证。
5. **`redeem` 返回业务结果，不返回票据。** 票据在那一刻已经死了。
6. **`metadata` 是服务端字段。** 要下发给客户端，自己投影白名单。
