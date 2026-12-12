# 存储：一种参考实现

> 本库只要求一个 `TicketStore` 接口；下文的表结构和语句是**示例**，换成任何存储都可以。
> `actor`、`target`、`metadata`、`requirement_meta` 对库都是不透明值——用你系统里已有的类型即可（本节以 16 字节二进制、短字符串与 JSON 为例）。

## 契约

```ts
interface TicketStore {
  insert(ticket: Ticket): Promise<void>;
  get(id: string): Promise<Ticket | null>;
  /** 单条条件写：只有 active、未过期、且属于该 actor 才算成功。 */
  consume(id: string, actorId: string, now: number): Promise<boolean>;
  revoke(id: string, now: number): Promise<void>;
  /** 只有 active 且未过期才记录；重复记录视为成功（幂等）；reuse 可升级为 satisfy。 */
  satisfy(id: string, kind: string, now: number, source: 'reuse' | 'satisfy'): Promise<boolean>;
  deleteExpired(now: number): Promise<number>;
}
```

除 `consume` 外，其余方法只需保证读写一致；`consume` 的原子性不能用"先读再写"近似。

## 官方 SQL 适配器（计划中）：接 executor，不接连接池

> 当前发布只带内存适配器与契约测试。下面定下 SQL 适配器的形态，实现待补——先定契约，避免每个使用者各写一套 SQL。

```ts
import { createSqlStore, ACTION_TICKET_DDL } from 'action-ticket/sql';

const store = createSqlStore({
  dialect: 'postgres',                     // 'postgres' | 'mysql' | 'sqlite'，必须显式给
  execute: (sql, params) => pool.query(sql, params)
    .then(([rows]) => ({ rows, rowCount: rows.affectedRows })),
  tables: { tickets: 'action_tickets', verifications: 'action_ticket_verifications',
            escalations: 'action_ticket_escalations' },
  schema: 'auth',                          // 可选
});
```

为什么是 `execute` 而不是连接池或 ORM：

| 传连接池 | 后果 |
| --- | --- |
| 依赖面 | 要么打包 mysql2/pg/sqlite 之一，要么做方言嗅探（脆） |
| 方言差异 | upsert、二进制列、时间类型三者写法都不同；嗅探出错是运行期才发现 |
| 迁移归属 | 一旦库知道表结构，就要回答"谁建表、谁升级"，而多数团队已有迁移体系 |
| 原子性 | SQL 若由调用方拼，`consume` 就可能被写成"先查再改" |

接 executor 后，上面三条都不成立：**SQL 是我们的，驱动是你的**，一行胶水即可对上 mysql2 / pg / better-sqlite3。

`dialect` 必须显式声明，因为生成的 SQL 不同：

| 表达式 | MySQL | Postgres |
| --- | --- | --- |
| upsert | `ON DUPLICATE KEY UPDATE` | `ON CONFLICT (…) DO UPDATE` |
| 二进制 | `BINARY(16)` | `bytea` |
| 时间 | `DATETIME(3)` | `timestamptz` |

**建表不由库执行**：`ACTION_TICKET_DDL` 按方言导出为字符串，交给调用方的迁移系统。库在启动时不做任何 DDL。

## 契约测试：让别人写的适配器也能自证

```ts
import { assertStoreContract } from 'action-ticket/conformance';

await assertStoreContract(() => store);        // 失败即抛，带具体不变量名
```

覆盖的不变量：

| 不变量 | 检查方式 |
| --- | --- |
| `consume` 原子 | 并发两次 consume，恰好一次为 `true` |
| `consume` 绑定 actor | 用另一个 actor 调用，返回 `false` |
| 过期即失效 | 推进时钟后 consume / satisfy 均失败 |
| 票据不存在 | `get` 返回 `null`，consume 返回 `false` |
| `satisfy` 幂等 | 同一 kind 重复记录返回 `true`，行数不增 |
| `satisfy` 拒绝死票 | 已消耗/已过期的票据不写入 |
| 来源升级 | `reuse` 行被 `satisfy` 覆盖为 `'satisfy'`，`done_at` 不变 |
| 清理计数 | `deleteExpired` 返回实际删除行数 |

没有这套测试，"接口注入"就只是把责任推给了使用者。

## 表结构

把"已完成的验证"放独立表，不要塞进 JSON 数组：

- 两个并发的 `satisfy` 会互相覆盖（读-改-写丢更新）；
- 独立表 + 主键天然幂等，重复提交不产生第二条；
- 查"某一项何时完成"不需要解析 JSON。

```sql
CREATE TABLE action_tickets (
  id                BINARY(16)   NOT NULL,          -- 随机标识
  actor_id          BINARY(16)   NOT NULL,          -- 调用方的标识，按需换类型
  action            VARCHAR(96)  NOT NULL,
  target_id         BINARY(16)   NULL,
  required          JSON         NOT NULL,          -- 签发时解析出的需求快照
  requirement_meta  VARCHAR(200) NULL,              -- 策略附带的不透明说明（风险等级/策略版本）
  metadata          JSON         NULL,              -- 调用方绑定的业务上下文，签发后只读
  status            ENUM('active','consumed','revoked') NOT NULL DEFAULT 'active',
  created_at        DATETIME(3)  NOT NULL,
  expires_at        DATETIME(3)  NOT NULL,
  consumed_at       DATETIME(3)  NULL,
  PRIMARY KEY (id),
  KEY by_actor (actor_id, status),
  KEY by_expiry (expires_at)
);

CREATE TABLE action_ticket_verifications (
  ticket_id  BINARY(16)  NOT NULL,
  kind       VARCHAR(32) NOT NULL,
  done_at    DATETIME(3) NOT NULL,
  source     ENUM('satisfy','reuse') NOT NULL DEFAULT 'satisfy',
  PRIMARY KEY (ticket_id, kind),
  CONSTRAINT fk_ticket FOREIGN KEY (ticket_id) REFERENCES action_tickets(id) ON DELETE CASCADE
);

-- 追加行为的审计。故意不加外键：票据清理后这里要留着。
CREATE TABLE action_ticket_escalations (
  id            BIGINT AUTO_INCREMENT PRIMARY KEY,
  ticket_id     BINARY(16)  NOT NULL,
  action        VARCHAR(96) NOT NULL,
  actor_id      BINARY(16)  NOT NULL,
  hook          VARCHAR(64) NOT NULL,
  at            DATETIME(3) NOT NULL,
  outcome       ENUM('applied','skipped','error') NOT NULL,
  added         JSON        NOT NULL,              -- 组（含名字），与 required 同形
  ttl_before    INT         NOT NULL,
  ttl_after     INT         NOT NULL,
  reuse_denied  BOOLEAN     NOT NULL DEFAULT FALSE,-- 该钩子是否否决了窗口复用
  note          VARCHAR(200) NULL,
  error         VARCHAR(300) NULL,
  KEY by_ticket (ticket_id),
  KEY by_actor (actor_id, at),
  KEY by_time (at)
);
```

`source` 是复用窗口的产物：签发时把窗口内已完成的种类写成 `source='reuse'` 的行；用户在票内真正完成某项时把该行升级为 `'satisfy'`。`fresh` 组只认 `'satisfy'`。

`required` 存的是**拍平后的组**（不是动作定义里的下限），保留组名与 `fresh`：

```json
[{ "anyOf": ["captcha"], "name": "confirm" },
 { "anyOf": ["email", "totp"], "name": "strongConfirm", "fresh": true }]
```

前缀在这一步已被解析：动作里写 `@strongConfirm`，落库的是 `name: "strongConfirm"` 的展开结果。计算只依赖快照，不回头查注册表。

事后修改动作定义或策略函数不会移动已发票据的判据；`requirement_meta` 让复盘能回答"当时按什么策略要求了这些"（人读摘要；**过程证据在 `action_ticket_escalations` 里**）。

`metadata` 是调用方随票据绑定的业务上下文（资源版本、理由、租户）。它有上限：序列化后 ≤ 2 KiB、≤ 32 键、每个值 ≤ 512 字符，因此用 JSON 列即可，不需要 TEXT。写入只在 `insert` 发生时，之后任何操作都不更新它——它属于证据，不是可编辑状态。

票据清理时元数据随之消失（同表同行）。这正是把它绑在票上而不是另建一张表的原因：不需要处理孤儿行，也不需要对齐两边的过期策略。

## 三条关键语句

**消耗（唯一的原子要求）**

```sql
UPDATE action_tickets
   SET status = 'consumed', consumed_at = :now
 WHERE id = :id
   AND actor_id = :actor
   AND status = 'active'
   AND expires_at > :now;
-- affectedRows === 1 才继续执行业务
```

把 `actor_id` 放进 `WHERE` 而不是"先查再比"：少一次往返，也少一个竞态窗口。
`target` 的比对留在应用层完成（它来自动作定义，不是票据的授予条件），但必须在消耗**之前**。

**记录完成（带存活条件，并且会升级来源）**

```sql
-- 签发时预填窗口内已完成的项；fresh 组不从窗口吸收，因此不在这一批里
INSERT IGNORE INTO action_ticket_verifications (ticket_id, kind, done_at, source)
VALUES (:id, :kind, :reuseDoneAt, 'reuse');

-- 票内真正完成：只有存活票据才写得进去，且把 reuse 升级为 satisfy
INSERT INTO action_ticket_verifications (ticket_id, kind, done_at, source)
SELECT :id, :kind, :now, 'satisfy'
  FROM action_tickets
 WHERE id = :id AND status = 'active' AND expires_at > :now
ON DUPLICATE KEY UPDATE
  source  = IF(source = 'reuse', 'satisfy', source),
  done_at = done_at;                       -- 保留首次完成时间
```

`done_at = done_at` 是有意的：重复提交不改变"第一次完成"的时刻，只是把较弱来源（`reuse`）升级为较强来源（`satisfy`）。

Postgres 的等价写法是 `ON CONFLICT (ticket_id, kind) DO UPDATE … RETURNING ticket_id`：有返回行表示写入或升级，无返回行表示条件不成立或已是最强来源。

两种写法都要处理**返回值歧义**：`affectedRows = 0` 有三种可能——票据已死、这项已以 `satisfy` 记录过、或已是最强来源。

- 期望语义：已记录过 = 成功（幂等）；票据已死 = 失败；
- 做法：`affectedRows = 0` 时补一次 `SELECT 1 FROM action_ticket_verifications WHERE ticket_id=? AND kind=?`。存在即返回 `true`，否则 `false`。这次查询只出现在罕见路径上。

写之前仍要在应用层确认 `kind` 在 `required` 快照里——它在 JSON 里，不值得下推到 SQL。

**清理**

```sql
DELETE FROM action_tickets WHERE expires_at <= :now LIMIT 500;
```

两种触发方式任选：

- **惰性**：`issue` 时顺手做一次，不需要后台任务；
- **定时**：每几分钟跑一次并带 `LIMIT` 分批，避免长事务。

已消耗或已吊销的票据不要立即删除——它们是复盘与取证的对象。可先保留一段时间再清理，或改为软删字段。

**审计的保留**

`action_ticket_escalations` 故意没有外键，因此不随票据删除，需要独立的保留策略：

```sql
DELETE FROM action_ticket_escalations WHERE at <= :now - INTERVAL 90 DAY LIMIT 1000;
```

保留期是合规决定，不该由库给默认值；`by_actor` 索引支持"这个人最近被要求过哪些验证"这类追问。

## 时钟

所有时间来自注入的 `now()`。两种取法各有取舍：

| 取法 | 优点 | 代价 |
| --- | --- | --- |
| 应用进程时间 | 测试可精确控制，不需要 sleep | 多实例之间可能有时钟偏差 |
| 数据库时间（如 `UTC_TIMESTAMP(3)`） | 判定统一，不受实例时钟影响 | 测试需要能控制或伪造数据库时间 |

不要混用：同一处比较的两边必须来自同一个时钟源。

## 多实例

| 项 | 单进程 | 多实例 |
| --- | --- | --- |
| 票据本体 | 内存即可 | 同一张表 |
| `consume` 原子性 | 同步读写 | 单条条件写天然原子 |
| 复用窗口 | 进程内 Map | **必须共享**，否则同一主体在不同实例上表现不一 |
| 清理 | 惰性 | 单实例跑定时，或加锁 |

窗口共享的两种做法：

1. **复用票据表**：查"该主体该种类最近一次的完成时间"，超出窗口即视为无效。不需要新表，多一次查询。
2. **单独一张表**：`actor_verifications(actor_id, kind, valid_until)`，写入即 upsert。适合高频场景。

## 迁移与兼容

票据是短命对象，数据量随时间线性增长，但只有最近十分钟的处于活跃状态。若需要换存储：

- 活跃票据可以在切换窗口内双写；
- 未使用的票据允许直接作废（用户重新签发即可），不需要复杂迁移。

这条特性值得在设计时保留：**票据可以是"可丢弃"的**，只要重新签发足够便宜。
