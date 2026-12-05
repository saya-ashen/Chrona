# CLI预期表现表

> **规范依据**：[预期表现表规范](README.md)。只描述对外可观测行为，后续测试标题引用 `[CLI-NNN]`。

- **模块 / 子系统**：`cli`
- **仓库位置**：`apps/cli`
- **ID 前缀**：`CLI`
- **最近核对**：2026-12-05（HEAD: `0b56dc87c1b4ee07ce57643d1d502934f3665fb4` + 当时未提交工作树，包括新增和修改的测试）

本次仅静态核对，未运行所列测试。`tested` 表示存在明确对应的自动化用例，尚待运行确认通过；`implemented` 表示本次核对找到实现而无对应的明确测试证据。现有用例名称尚未补行为 ID。`planned` 只用于有明确目标且当前源码仍有缺口的行为，跳过或 TODO 用例不计作测试覆盖。无 `verified` 条目。

---

## 1. 职责范围与非目标

- **职责范围**：本地启动、Setup 协调、备份恢复、诊断及停服管理命令。
- **明确非目标（Out of Scope）**：应用业务、应用安装策略和应用页面由独立应用承担。

- **入口依据**：[命令注册](../../apps/cli/src/program.ts)、[启动](../../apps/cli/src/start-server.ts)、[Setup](../../apps/cli/src/setup.ts)、[管理](../../apps/cli/src/admin.ts)、[诊断](../../apps/cli/src/doctor.ts)。

---

## 2. 核心功能预期表现表

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `CLI-001` | CLI 可执行 | 解析命令 | 注册 start、setup、backup、restore、doctor、admin；start 接收 host、port、no-open | 显式选项保留传入值 | `Unit` ([`apps/cli/src/program.bun.test.ts`](../../apps/cli/src/program.bun.test.ts)，`Chrona retains its local commands and explicit start options`) | `tested` |
| `CLI-002` | 未提供 no-open | 解析 start | 默认 open 为 true | 显式关闭见上一条 | `Unit` ([`apps/cli/src/program.bun.test.ts`](../../apps/cli/src/program.bun.test.ts)，`start parser enables browser opening by default`) | `tested` |
| `CLI-003` | 普通 CLI 未提供打包启动入口 | 请求 start 或 setup | 返回仅发行二进制支持该命令的明确错误 | 启动入口缺失时不继续运行 | `Integration` ([`apps/cli/src/program.bun.test.ts`](../../apps/cli/src/program.bun.test.ts)，`[CLI-003]`) | `tested` |
| `CLI-004` | 有发行资源及显式绑定参数 | start | 先初始化私有配置、数据和迁移路径，再启动服务 | 显式 host/port 和 no-open 得以保留 | `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`initializes packaged runtime paths before booting with explicit bind options`) | `tested` |
| `CLI-005` | 有多个资源目录候选 | 解析资源目录 | 根据当前 cwd、argv0、可执行文件和 package 优先级找到资源 | 相对路径按观察到的 cwd 解析 | `Unit` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`uses the observed cwd and preserves environment, argv0, executable and package priority`) | `tested` |
| `CLI-006` | 新数据库 | 启动运行时 | 创建默认工作区 | 再次启动保留用户编辑 | `Integration` ([`apps/cli/src/runtime.bun.test.ts`](../../apps/cli/src/runtime.bun.test.ts)，`fresh database gets default workspace without seed; repeated startup preserves user edits`) | `tested` |
| `CLI-007` | 迁移无法初始化存储 | 启动运行时 | 报告启动失败 | 释放运行锁 | `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`releases the runtime lock when configured migrations cannot initialize storage`) | `tested` |
| `CLI-008` | 目标端口已占用 | 启动服务 | 报告端口占用 | 已迁移数据库的运行锁释放 | `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`reports an occupied configured port and releases ownership of the migrated database`) | `tested` |
| `CLI-009` | 发行包带 Setup 且 Bun 可用 | setup / --retry / --login-link | 委托内附 Setup；按待处理回执继续，明确 retry 后才为失败安装发起新尝试，激活前取得用户确认 | 缺资源报错；缺 Bun 显示安装指引并设非零退出码；审批变化要求重新核对 | `Integration` [program.bun.test.ts](../../apps/cli/src/program.bun.test.ts)、[admin.bun.test.ts](../../apps/cli/src/admin.bun.test.ts)（`[CLI-009]`，资源与 Bun、回执与重试、确认时审批变化） | `tested` |
| `CLI-010` | 单独指定数据目录和数据库 URL | backup 或 restore | 以独立的数据目录处理配套归档 | 数据目录不随数据库 URL 隐式改变 | `Integration` ([`apps/cli/src/backup.bun.test.ts`](../../apps/cli/src/backup.bun.test.ts)，`CLI backup/restore selects CHRONA_DATA_DIR independently of DATABASE_URL`) | `tested` |
| `CLI-011` | 运行服务持锁 | admin 只读查询或写入 | 查询可用，停服管理写入被拒绝 | 审批审计来源为 cli | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin reads while runtime locked but refuses writes; approval audit source is cli`) | `tested` |
| `CLI-012` | 有已批准版本 | admin rollback、disable | 选中指定版本并支持暂停应用 | 非批准版本的拒绝见 CLI-014 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin rollback accepts an approved material hash and disable pauses the application`) | `tested` |
| `CLI-013` | 应用暂停 | admin enable | 恢复应用并生成新激活身份 | 运行锁存在时拒绝 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin enable respects the runtime lock and resumes with a new activation`) | `tested` |
| `CLI-014` | 未获批准或不存在的版本 | admin rollback | 拒绝变更 | 保留原状态 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin rollback still rejects unapproved or absent material hashes`) | `tested` |
| `CLI-015` | 显式官方离线材料 | admin install | 提交固定安装并返回回执 | 重复请求 key 去重，管理操作保留锁约束 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin install queues trusted official code offline, preserves the lock and deduplicates request keys`) | `tested` |
| `CLI-016` | 已安装应用与新选定材料 | admin install --update | 只排入选定材料 | 执行时取得运行锁 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin update takes the runtime lock and queues only the selected material`) | `tested` |
| `CLI-017` | 有待处理候选 | admin install | 恢复原候选 | 发行文件不再存在时仍可继续原回执 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`automatic install resumes the pending candidate without release files`) | `tested` |
| `CLI-018` | 默认工作区存在目标 | admin remove | 请求删除审批 | 不存在目标拒绝，保留运行锁约束 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin remove requires a target in the default workspace and retains the runtime lock`) | `tested` |
| `CLI-019` | 提供合法凭据 JSON | admin secret-set | 从 stdin 保存私有凭据文件 | 输出不包含凭据值 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`secret-set saves a module credential from stdin as a private file and never prints it`) | `tested` |
| `CLI-020` | 已保存凭据 | admin secret-remove | 删除指定名称并输出确认 | 非法名称拒绝 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`[CLI-020]`) | `tested` |
| `CLI-021` | 默认工作区有待审批项 | admin approvals / approve / reject | 列待审批；停服后可批准或拒绝，审计来源 cli | 服务持运行锁时拒绝写操作 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin reads while runtime locked but refuses writes; approval audit source is cli`) | `tested` |
| `CLI-022` | 本地健康数据库 | doctor | 返回健康检查结果 | 本条覆盖健康场景 | `Integration` ([`apps/cli/src/doctor.bun.test.ts`](../../apps/cli/src/doctor.bun.test.ts)，`reports a healthy localhost database`) | `tested` |
| `CLI-023` | 私有路径权限不符合要求且存在陈旧锁 | doctor / --repair-stale-lock | 报告不安全权限并仅隔离确认陈旧锁 | 不修复其他权限 | `Integration` ([`apps/cli/src/doctor.bun.test.ts`](../../apps/cli/src/doctor.bun.test.ts)，`reports unsafe POSIX modes and repairs only a stale lock`) | `tested` |
| `CLI-024` | 锁文件格式无效 | doctor --repair-stale-lock | 报告错误并拒绝修复 | 锁和数据库字节保持不变 | `Integration` ([`apps/cli/src/doctor.bun.test.ts`](../../apps/cli/src/doctor.bun.test.ts)，`reports a malformed runtime lock and refuses repair without changing lock or database bytes`) | `tested` |
| `CLI-025` | 公开监听缺保护 | doctor | 标记错误 | 不把公开监听报告为安全 | `Integration` ([`apps/cli/src/doctor.bun.test.ts`](../../apps/cli/src/doctor.bun.test.ts)，`flags an unprotected public bind`) | `tested` |
| `CLI-026` | 应用更新已拒绝或出现后续候选 | doctor | 显示被拒绝的更新，后续候选清除该错误 | 查询不写入数据 | `Integration` ([`apps/cli/src/doctor.bun.test.ts`](../../apps/cli/src/doctor.bun.test.ts)，`reports rejected updates and clears the error for the next candidate without writing data`) | `tested` |
| `CLI-027` | 仍有退役隔离配置 | doctor | 非零退出并给出移除指引 | 不静默启用其他运行模式 | `Integration` ([`apps/cli/src/doctor.bun.test.ts`](../../apps/cli/src/doctor.bun.test.ts)，`exits nonzero with removal guidance for legacy isolation configuration`) | `tested` |
| `CLI-028` | 服务正在运行 | SIGTERM 或 SIGINT | 停止 HTTP，等待运行时停止并记录完成，退出 0 | 超时或停止失败记录原因，退出 1 | `Integration` ([`apps/cli/src/shutdown.bun.test.ts`](../../apps/cli/src/shutdown.bun.test.ts)，`[CLI-028]`) | `tested` |
| `CLI-029` | 发行包 start 未传 bind flags | 使用环境或 JSON 的 bind 和数据库配置启动 | 继承已配置的 host、port、数据库 URL | 当前 parser 默认值会覆盖 HOST/PORT，待实现优先级 | 未启用的目标用例 `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`packaged start with no bind flags honors environment and JSON bind settings and the configured database URL`)；[当前源码](../../apps/cli/src/program.ts) | `planned` |
| `CLI-030` | 需要本地管理 | 解析 admin 子命令 | 登记 modules、catalog、install、diagnostics、approvals、rollback、disable、enable、remove、approve、reject、secret-set、secret-remove | 仅登记的子命令可用 | `Unit` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin commands are registered`) | `tested` |
| `CLI-031` | 空内核运行中 | 启动第二服务、停止后重启 | 第二服务拒绝；两种关闭信号均允许随后重启 | 条件用例不在 Windows 运行 | `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`starts an empty kernel, rejects a second process and restarts after both shutdown signals`) | `tested` |
| `CLI-032` | CLI 仅请求帮助或已移除的命令 | 解析 CLI 入口 | 帮助正常退出，移除命令未知且非零退出 | 不会初始化私有服务状态 | `Integration` ([`apps/cli/src/program.bun.test.ts`](../../apps/cli/src/program.bun.test.ts)，`${entry} help and removed commands never initialize private server state or execute a child`) | `tested` |

---

## 3. 模块级不变量与状态转换

- 只读管理允许服务持锁期间查询，应用生命周期写入持运行锁；见 `CLI-011`。
- Setup 和管理安装按固定回执继续，参见 `CLI-009`、`CLI-015`、`CLI-017`。
- **主要待补证据**：Setup 的用户确认、重试、登录链接及缺资源分支缺直接自动化证据；无 bind flags 的配置优先级目标见 `CLI-029`，Windows 实际启停尚待验证。
- **关联全局不变量**：[系统不变量](invariants.md)。

---

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | `CLI-001` 至 `CLI-032` | 初版建立，静态核对当前工作树。 |
