# 数据库预期表现表

> **规范依据**：[预期表现表规范](README.md)。只描述对外可观测行为，后续测试标题引用 `[DB-NNN]`。

- **模块 / 子系统**：`db`
- **仓库位置**：`packages/db`
- **ID 前缀**：`DB`
- **最近核对**：`2026-12-05`（HEAD: `e6e56709` + 当前工作树）

初版通过静态核对关联了既有自动化用例（`StaticRef`），是否已挂接 `[DB-NNN]` 标签可通过 `bun run check:specs --filter DB` 查看。`implemented` 表示找到实现而无对应的完整测试证据；`planned` 只用于有明确目标且当前源码仍有缺口的行为（跳过或 TODO 用例不计作测试覆盖）。无 `verified` 条目。

---

## 1. 职责范围与非目标

- **职责范围**：SQLite 连接、迁移、事务、运行锁及完整备份恢复。
- **明确非目标（Out of Scope）**：应用业务 schema 和数据策略由应用维护；真实数据迁移与恢复需要具体授权。

- **入口依据**：[连接](../../packages/db/src/db.ts)、[事务](../../packages/db/src/transaction-context.ts)、[迁移](../../packages/db/src/sqlite-migrations.ts)、[锁](../../packages/db/src/sqlite-runtime-lock.ts)、[备份恢复](../../packages/db/src/sqlite-backup.ts)。

---

## 2. 核心功能预期表现表

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `DB-001` | 空 SQLite 数据库 | 执行迁移 | 建立当前模型及外键删除语义 | 新库使用完整基线 | `Integration` ([`packages/db/src/sqlite-migrations.bun.test.ts`](../../packages/db/src/sqlite-migrations.bun.test.ts)，`fresh database contains exactly current models and their actual foreign-key deletion rules`) | `tested` |
| `DB-002` | 已应用迁移 | 再次启动 | 迁移无操作 | 保留历史和用户数据 | `Integration` ([`packages/db/src/sqlite-migrations.bun.test.ts`](../../packages/db/src/sqlite-migrations.bun.test.ts)，`second start is a no-op, preserving history and user records`) | `tested` |
| `DB-003` | 已应用初始迁移 | 应用后续迁移 | 更新 schema | 保留已有 context | `Integration` ([`packages/db/src/sqlite-migrations.bun.test.ts`](../../packages/db/src/sqlite-migrations.bun.test.ts)，`upgrades an applied initial baseline and preserves existing contexts`) | `tested` |
| `DB-004` | 多个待迁移目录 | 执行迁移 | 按顺序执行 | 失败时回滚 DDL 和迁移历史 | `Integration` ([`packages/db/src/sqlite-migrations.bun.test.ts`](../../packages/db/src/sqlite-migrations.bun.test.ts)，`pending folders run in order and a failure rolls back DDL and history`) | `tested` |
| `DB-005` | 待迁移数据存在外键失败 | 提交迁移 | 完成合法迁移才记录成功 | 外键失败回滚数据、DDL、历史及成功日志，允许修复后重试 | `Integration` ([`packages/db/src/sqlite-migrations.bun.test.ts`](../../packages/db/src/sqlite-migrations.bun.test.ts)，`a deferred foreign-key failure rolls back data, DDL, history, and success logs before retry`) | `tested` |
| `DB-006` | 已应用迁移校验不符 | 启动迁移 | 明确拒绝 | 不运行任何后续 SQL | `Integration` ([`packages/db/src/sqlite-migrations.bun.test.ts`](../../packages/db/src/sqlite-migrations.bun.test.ts)，`tampered applied checksum fails closed before any pending SQL`) | `tested` |
| `DB-007` | 已应用目录缺失或乱序 | 执行迁移 | 拒绝不一致历史 | 后续迁移不执行 | `Integration` ([`packages/db/src/sqlite-migrations.bun.test.ts`](../../packages/db/src/sqlite-migrations.bun.test.ts)，`rejects missing or reordered applied migrations without running pending SQL`) | `tested` |
| `DB-008` | 未跟踪旧数据库 | 执行迁移 | 拒绝旧库 | 原文件保持不变 | `Integration` ([`packages/db/src/sqlite-migrations.bun.test.ts`](../../packages/db/src/sqlite-migrations.bun.test.ts)，`old untracked databases are refused without modification`) | `tested` |
| `DB-009` | 两进程同时请求迁移 | 启动迁移 | 串行化并发布一次迁移效果 | 不重复提交 | `Integration` ([`packages/db/src/sqlite-migrations.bun.test.ts`](../../packages/db/src/sqlite-migrations.bun.test.ts)，`two processes serialize migration and publish a single committed effect`) | `tested` |
| `DB-010` | 已有运行锁所有者 | 请求运行锁 | 所有者释放后允许取得 | 活跃锁拒绝第二所有者 | `Integration` ([`packages/db/src/sqlite-runtime-lock.bun.test.ts`](../../packages/db/src/sqlite-runtime-lock.bun.test.ts)，`rejects a second live owner and releases ownership`) | `tested` |
| `DB-011` | 尚无运行锁 | 多进程竞争 | 仅一个取得锁 | 不出现双重运行所有者 | `Integration` ([`packages/db/src/sqlite-runtime-lock.bun.test.ts`](../../packages/db/src/sqlite-runtime-lock.bun.test.ts)，`allows exactly one contender to publish an initially absent lock`) | `tested` |
| `DB-012` | 锁已陈旧 | 普通申请 | 拒绝自动接管 | 需要明确修复 | `Integration` ([`packages/db/src/sqlite-runtime-lock.bun.test.ts`](../../packages/db/src/sqlite-runtime-lock.bun.test.ts)，`does not steal a stale lock automatically`) | `tested` |
| `DB-013` | 锁确认陈旧且格式合法 | 修复锁 | 隔离该锁 | 仅处置确认陈旧的锁 | `Integration` ([`packages/db/src/sqlite-runtime-lock.bun.test.ts`](../../packages/db/src/sqlite-runtime-lock.bun.test.ts)，`quarantines only a confirmed stale well-formed lock`) | `tested` |
| `DB-014` | 修复期间锁所有权变化 | 修复锁 | 拒绝处置 | 保留新的锁所有权 | `Integration` ([`packages/db/src/sqlite-runtime-lock.bun.test.ts`](../../packages/db/src/sqlite-runtime-lock.bun.test.ts)，`fails closed when lock ownership changes during repair`) | `tested` |
| `DB-015` | SQLite runtime 写入已提交回执 | abrupt exit 后重新打开和备份 | WAL/FULL 配置保留已提交回执 | 异常退出后仍可备份 | `Integration` ([`packages/db/src/sqlite-runtime-wal.bun.test.ts`](../../packages/db/src/sqlite-runtime-wal.bun.test.ts)，`runtime adapter uses WAL/FULL and retains committed receipts through abrupt exit and backup`) | `tested` |
| `DB-016` | 需要备份 SQLite | 备份 | 创建检查过的私有快照 | 包含已提交 WAL 页面 | `Integration` ([`packages/db/src/sqlite-backup.bun.test.ts`](../../packages/db/src/sqlite-backup.bun.test.ts)，`archives a checked private SQLite snapshot including committed WAL pages`) | `tested` |
| `DB-017` | 有内容、应用数据、会话与凭据 | 完整备份并恢复 | 恢复对应各根目录 | 替换目标过期文件 | `Integration` ([`packages/db/src/sqlite-backup.bun.test.ts`](../../packages/db/src/sqlite-backup.bun.test.ts)，`round trips app content, module store/data, sessions and private connector secrets, replacing stale files`) | `tested` |
| `DB-018` | 会话目录有依赖和 Chrome profile | 备份 | 保留工作文件 | 排除这些可重建目录 | `Integration` ([`packages/db/src/sqlite-backup.bun.test.ts`](../../packages/db/src/sqlite-backup.bun.test.ts)，`omits session dependencies and Chrome profiles at any depth, preserving working files`) | `tested` |
| `DB-019` | platform 或 sessions 含链接 | 备份 | 排除并报告链接 | 不将链接归档 | `Integration` ([`packages/db/src/sqlite-backup.bun.test.ts`](../../packages/db/src/sqlite-backup.bun.test.ts)，`leaves out and reports links in platform and sessions`) | `tested` |
| `DB-020` | 已存在目标数据 | 备份或恢复 | 默认拒绝覆盖，恢复要求 force | 不擅自替换已有数据 | `Integration` ([`packages/db/src/sqlite-backup.bun.test.ts`](../../packages/db/src/sqlite-backup.bun.test.ts)，`refuses overwrite by default and restores only with force`) | `tested` |
| `DB-021` | 执行恢复 | 替换当前数据库 | 保留经检查的恢复前副本 | 副本可供故障恢复 | `Integration` ([`packages/db/src/sqlite-backup.bun.test.ts`](../../packages/db/src/sqlite-backup.bun.test.ts)，`retains a verified pre-restore recovery copy`) | `tested` |
| `DB-022` | 完整恢复未提交 | 请求备份 | 拒绝归档 | 不产生混合代际备份 | `Integration` ([`packages/db/src/sqlite-backup-recovery.bun.test.ts`](../../packages/db/src/sqlite-backup-recovery.bun.test.ts)，`backup refuses an uncommitted restore instead of archiving a mixed state`) | `tested` |
| `DB-023` | 完整恢复已提交但回复丢失 | 重开并恢复 | 保留已恢复代际 | 重复恢复收敛到同一结果 | `Integration` ([`packages/db/src/sqlite-backup-recovery.bun.test.ts`](../../packages/db/src/sqlite-backup-recovery.bun.test.ts)，`a committed whole restore with no reply keeps the restored generation on repeated recovery`) | `tested` |
| `DB-024` | 恢复所需副本缺失 | 请求故障回滚 | 明确拒绝 | 副本恢复后允许重试 | `Integration` ([`packages/db/src/sqlite-backup-recovery.bun.test.ts`](../../packages/db/src/sqlite-backup-recovery.bun.test.ts)，`a missing verified snapshot blocks rollback and permits retry when the snapshot returns`) | `tested` |
| `DB-025` | 完整恢复替换过程失败 | 恢复原数据库和数据 | WAL-aware 数据库及原根目录一同恢复 | 不保留半套替换结果 | `Integration` ([`packages/db/src/sqlite-backup-recovery.bun.test.ts`](../../packages/db/src/sqlite-backup-recovery.bun.test.ts)，`whole restore failure after WAL retirement recovers the WAL-aware DB and original roots`) | `tested` |
| `DB-026` | 完整备份含旧应用代际标记 | 完整恢复 | 所有应用目录共用本次新代际标记 | 替换旧归档标记 | `Integration` ([`packages/db/src/sqlite-backup-restore-generation.bun.test.ts`](../../packages/db/src/sqlite-backup-restore-generation.bun.test.ts)，`stamps every app directory with one fresh generation per restore, replacing archived markers`) | `tested` |
| `DB-027` | 只恢复数据库 | 执行恢复 | 应用标记和私有文件保持原样 | 即使伴随 tar 存在也不替换 | `Integration` ([`packages/db/src/sqlite-backup-restore-generation.bun.test.ts`](../../packages/db/src/sqlite-backup-restore-generation.bun.test.ts)，`leaves app markers and private files untouched for database-only restore even with a companion archive`) | `tested` |
| `DB-028` | 完整恢复持锁 | 并发备份或恢复 | 拒绝竞争操作 | 避免同时改写数据代际 | `Integration` ([`packages/db/src/sqlite-backup-recovery.bun.test.ts`](../../packages/db/src/sqlite-backup-recovery.bun.test.ts)，`a competing process cannot back up or restore while a whole restore holds the lock`) | `tested` |
| `DB-029` | 备份损坏 | 恢复 | 拒绝并报告 | 用户数据不被替换 | `Integration` ([`packages/db/src/sqlite-backup.bun.test.ts`](../../packages/db/src/sqlite-backup.bun.test.ts)，`rejects a corrupt backup before replacing user data`) | `tested` |
| `DB-030` | 二进制、可执行文件、空目录 | 归档并解包 | 文件字节、模式及空目录保留 | 跨归档块和缓冲区边界也保留 | `Integration` ([`packages/db/src/sqlite-backup-files.bun.test.ts`](../../packages/db/src/sqlite-backup-files.bun.test.ts)，`round trips binary data across block and copy-buffer boundaries, executable files and empty directories`) | `tested` |
| `DB-031` | 归档已存在 | 写归档 | 失败 | 旧归档保持原样 | `Integration` ([`packages/db/src/sqlite-backup-files.bun.test.ts`](../../packages/db/src/sqlite-backup-files.bun.test.ts)，`never overwrites an existing archive`) | `tested` |
| `DB-032` | 指定数据库 URL | 解析 runtime URL | 显式 URL 优先 | 不覆盖显式地址 | `Unit` ([`packages/db/src/sqlite-url.bun.test.ts`](../../packages/db/src/sqlite-url.bun.test.ts)，`uses explicit DATABASE_URL first`) | `tested` |
| `DB-033` | 测试环境 | 解析 runtime URL | 默认隔离的本地测试库 | 不默认共享生产库 | `Unit` ([`packages/db/src/sqlite-url.bun.test.ts`](../../packages/db/src/sqlite-url.bun.test.ts)，`defaults tests to an isolated local database`) | `tested` |
| `DB-034` | 不符合测试隔离规则的 URL | 解析测试库 URL | 拒绝 | 不连接不安全测试库 | `Unit` ([`packages/db/src/sqlite-url.bun.test.ts`](../../packages/db/src/sqlite-url.bun.test.ts)，`rejects unsafe test database urls`) | `tested` |
| `DB-035` | Windows 盘符、空格与 Unicode | 规范化文件 URL | 保留路径并移除查询参数 | 路径字符不丢失 | `Unit` ([`packages/db/src/sqlite-url.bun.test.ts`](../../packages/db/src/sqlite-url.bun.test.ts)，`preserves Windows drive paths, spaces, and Unicode while stripping the query`) | `tested` |
| `DB-036` | Windows 私有存储 | 构建并检查 ACL | 提供与语言无关的 owner-only 权限定义 | 本条仅覆盖命令及记录验证，无真实 Windows 验收 | `Unit` ([`packages/db/src/sqlite-url.bun.test.ts`](../../packages/db/src/sqlite-url.bun.test.ts)，`builds and validates locale-independent Windows owner-only ACL commands`) | `tested` |
| `DB-037` | 嵌套交互与批量事务 | 提交 | 只提交一次，提交后执行回执 | 未提交不执行回执 | `Integration` ([`packages/db/src/transaction-context.bun.test.ts`](../../packages/db/src/transaction-context.bun.test.ts)，`nested interactive and batch work commits once before receipts run`) | `tested` |
| `DB-038` | 外层事务失败 | 回滚 | 嵌套写入也回滚 | 丢弃本次回执，允许重试 | `Integration` ([`packages/db/src/transaction-context.bun.test.ts`](../../packages/db/src/transaction-context.bun.test.ts)，`an outer fault rolls back completed nested work and discards its receipts before retry`) | `tested` |
| `DB-039` | 事务与独立写操作交错 | 回滚其中一个事务 | 其他事务与根写入保留 | 回滚影响限于自身事务 | `Integration` ([`packages/db/src/transaction-context.bun.test.ts`](../../packages/db/src/transaction-context.bun.test.ts)，`an overlapping transaction and root write survive rollback independently`) | `tested` |
| `DB-040` | 数据库已提交 | 提交后回执失败 | 报告提交已完成及回执失败 | 已持久提交不撤回 | `Integration` ([`packages/db/src/transaction-context.bun.test.ts`](../../packages/db/src/transaction-context.bun.test.ts)，`a receipt failure is reported after the database commit has become durable`) | `tested` |
| `DB-041` | 事务已结束 | 使用先前获得的数据库访问接口提交迟到写入 | 拒绝已关闭事务作用域的写入 | 提交和回滚后都拒绝迟到写入 | `Integration` ([`packages/db/src/transaction-context.bun.test.ts`](../../packages/db/src/transaction-context.bun.test.ts)，`[DB-041]`) | `tested` |
| `DB-042` | 事务已结束 | 直接进入事务入口提交迟到工作 | 拒绝已关闭事务作用域 | 直接入口不得重新打开已关闭的作用域 | `Integration` ([`packages/db/src/transaction-context.bun.test.ts`](../../packages/db/src/transaction-context.bun.test.ts)，`[DB-042]`) | `tested` |
| `DB-043` | 事务已提交且有多个独立提交后回执 | 其中一个回执抛错 | 报告该失败并仍执行其余独立回执各一次 | 事务已持久提交，回执失败仍向调用方报告 | `Integration` ([`packages/db/src/transaction-context.bun.test.ts`](../../packages/db/src/transaction-context.bun.test.ts)，`[DB-043]`) | `tested` |
| `DB-045` | SQLite WAL 写事务仍未提交 | 发起独立读取 | 在写事务结束前返回已提交数据，提交后可读到新数据 | 事务内部仍可读取自身未提交写入 | `Integration` ([`packages/db/src/transaction-context.bun.test.ts`](../../packages/db/src/transaction-context.bun.test.ts)，`[DB-045]`) | `tested` |

### 整机备份、迁移与代际恢复

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `DB-044` | 运行服务或私有应用进程仍占用数据 | 请求完整备份 | 拒绝备份 | 条件用例依赖 Linux 进程检查 | `Integration` ([`packages/db/src/sqlite-backup.bun.test.ts`](../../packages/db/src/sqlite-backup.bun.test.ts)，`refuses a still-running orphan app after the service lock was released`) | `tested` |
| `DB-047` | CLI 将备份导入目标机 | 在私有副本清除会话授权并冻结历史活动 | 保留原始备份与历史决定，暂停原活动应用，定时器待重新登记，队列和审批不得自动执行 | 未完成迁移需先在来源环境恢复，普通内核试启动回退不使用迁移导入流程 | `Integration` [`[DB-047]`](../../apps/cli/src/backup.bun.test.ts) | `implemented` |
| `DB-051` | 整机迁移包含保留代际 | 备份、还原或中断修复 | 核对配置快照、Git 提交、应用材料及 `kernels` 中锁定的内核，配置与数据一同恢复或回退 | 缺失或损坏的必需材料阻止完整迁移，不覆盖目标 `.env` 和登录凭据 | `Integration` [`[DB-051]`](../../apps/cli/src/backup.bun.test.ts) | `implemented` |
| `DB-050` | 代际发布 | 事务提交 | 同一内容在不同工作区共享代际 ID，本地实例和发布按工作区隔离；不可变清单与激活记录分离，历史激活复用清单，备份从清单读取 | 故障、移除排空与导入冻结独立保存在运行记录，审计不参与解析或恢复 | `Integration` [`[DB-050]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `DB-049` | 迁移来源曾签发候选准入、回调或等待交互 | 导入预览和恢复副本 | 列出失效数量，终止旧交互，撤掉已挂载回调和未使用准入；保留已用回执及原始备份 | 未结算控制命令仅提示待核对，不伪造成功 | `Integration` [`[DB-049]`](../../apps/cli/src/backup.bun.test.ts) | `implemented` |
| `DB-048` | Web 的登录状态和首次设置保存在模块数据内 | 普通归档、验证后导入或内核回退 | 不携带来源端登录状态、宿主配置或设置链接，只保留目标端同工作区同应用身份的当前配置 | 空白主机重新设置，不跟随目标链接，不影响普通业务文件 | `Integration` [`[DB-048]`](../../apps/cli/src/backup.bun.test.ts) | `implemented` |
| `DB-046` | 普通迁移备份与内核更新回退 | 选择保留宿主凭据根 | 归档跳过受保护目录，恢复和中断修复保持目标当前凭据 | 旧完整归档也不能替换该根；底层显式完整快照仍遵循 DB-017 | `Integration` [`[DB-046]`](../../apps/cli/src/backup.bun.test.ts) | `implemented` |

---

## 3. 模块级不变量与状态转换

- 迁移失败不提交部分 DDL 或历史，见 `DB-004`、`DB-005`。
- `DB-010` 至 `DB-014` 约束运行锁；`DB-021` 至 `DB-027` 约束恢复后代际一致性。
- **主要待补证据**：关闭事务作用域的入口和独立提交后回执语义已补测（`DB-041` 至 `DB-043`）；Windows ACL 和恢复中进程检查依赖实际平台验证。
- **关联全局不变量**：[系统不变量](invariants.md)。

---

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | `DB-001` 至 `DB-044` | 初版建立，静态核对当前工作树。 |
