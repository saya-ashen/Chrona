# CLI预期表现表

> **规范依据**：[预期表现表规范](README.md)。只描述对外可观测行为，后续测试标题引用 `[CLI-NNN]`。

- **模块 / 子系统**：`cli`
- **仓库位置**：`apps/cli`
- **ID 前缀**：`CLI`
- **最近核对**：`2026-12-05`（HEAD: `e6e56709` + 当前工作树）

初版通过静态核对关联了既有自动化用例（`StaticRef`），是否已挂接 `[CLI-NNN]` 标签可通过 `bun run check:specs --filter CLI` 查看。`implemented` 表示找到实现而无对应的完整测试证据；`planned` 只用于有明确目标且当前源码仍有缺口的行为（跳过或 TODO 用例不计作测试覆盖）。无 `verified` 条目。

---

## 1. 职责范围与非目标

- **职责范围**：本地启动、Setup 协调、备份恢复、诊断及停服管理命令。
- **明确非目标（Out of Scope）**：应用业务、应用安装策略和应用页面由独立应用承担。

- **入口依据**：[命令注册](../../apps/cli/src/program.ts)、[启动](../../apps/cli/src/start-server.ts)、[Setup](../../apps/cli/src/setup.ts)、[管理](../../apps/cli/src/admin.ts)、[诊断](../../apps/cli/src/doctor.ts)。

---

## 2. 核心功能预期表现表

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `CLI-001` | CLI 可执行 | 解析命令 | 注册 start、update、setup、service、backup、restore、doctor、admin；start 和 setup 接收 host、port、no-open | 显式选项保留传入值 | `Unit` ([`apps/cli/src/program.bun.test.ts`](../../apps/cli/src/program.bun.test.ts)，`Chrona retains its local commands and explicit start options`) | `tested` |
| `CLI-002` | 未提供 no-open | 解析 start | 默认 open 为 true | 显式关闭见上一条 | `Unit` ([`apps/cli/src/program.bun.test.ts`](../../apps/cli/src/program.bun.test.ts)，`start parser enables browser opening by default`) | `tested` |
| `CLI-003` | 普通 CLI 未提供打包启动入口 | 请求 start 或 setup | 返回仅发行二进制支持该命令的明确错误 | 启动入口缺失时不继续运行 | `Integration` ([`apps/cli/src/program.bun.test.ts`](../../apps/cli/src/program.bun.test.ts)，`[CLI-003]`) | `tested` |
| `CLI-004` | 有发行资源及显式绑定参数 | start | 先初始化私有配置、数据和迁移路径，再启动服务；交互式首次安装 Web 与应用商店前，先说明本地代码以当前用户权限运行、应用审批不是系统沙箱，再询问一次是否安装，默认同意 | 显式 host/port 和 no-open 得以保留；后台启动沿用空内核行为 | `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`initializes packaged runtime paths before booting with explicit bind options`) | `tested` |
| `CLI-005` | 有多个资源目录候选 | 解析资源目录 | 根据当前 cwd、argv0、可执行文件和 package 优先级找到资源 | 相对路径按观察到的 cwd 解析 | `Unit` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`uses the observed cwd and preserves environment, argv0, executable and package priority`) | `tested` |
| `CLI-006` | 新数据库 | 启动运行时 | 创建默认工作区 | 再次启动保留用户编辑 | `Integration` ([`apps/cli/src/runtime.bun.test.ts`](../../apps/cli/src/runtime.bun.test.ts)，`fresh database gets default workspace without seed; repeated startup preserves user edits`) | `tested` |
| `CLI-007` | 迁移无法初始化存储 | 启动运行时 | 报告启动失败 | 释放运行锁 | `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`releases the runtime lock when configured migrations cannot initialize storage`) | `tested` |
| `CLI-008` | 目标端口已占用 | 启动服务 | 报告端口占用 | 已迁移数据库的运行锁释放 | `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`reports an occupied configured port and releases ownership of the migrated database`) | `tested` |
| `CLI-009` | 在线发行已固定 Web 与 Store 的官方提交 | 首次启动或运行 `setup` | 完整包和轻量包校验编译时固定的 Git 提交及标准运行包摘要，离线安装 Web、Store、Chat、Direct 和 Author。联网包拉取并校验固定提交，以同一标准构建器生成运行包。一次确认或显式 `--yes` 后逐项检查并记录审批，保留官方上游，全部通过才一次发布完整代际；交互终端原地更新阶段进度，Git 提供计数时显示下载百分比，构建按安装依赖、生成制品、运行检查、保存制品和准备审批的实际阶段更新进度条，结束时标记结果；重定向输出时每阶段只记录一行；就绪后打印 `/onboarding` 首登链接，桌面按配置打开 | `--login-link` 仅对未设密码的已安装 Web 补发；重启首装时继续同一提交的中断构建，复用已批准项，已拒绝版本须显式 `--retry`。缺材料或端口冲突给出诊断；`--no-open` 只打印链接 | `[CLI-009]` [admin.bun.test.ts](../../apps/cli/src/admin.bun.test.ts) 恢复中断安装，[module-git-install.bun.test.ts](../../packages/kernel/src/modules/module-git-install.bun.test.ts) 验证 Git 基线与后续升级，[initial-installation.browser-test.ts](../../../chrona-module-web/integration/initial-installation.browser-test.ts) 首登链接过期与补发 | `tested` |
| `CLI-010` | 单独指定数据目录和数据库 URL | backup 或 restore | 以独立的数据目录处理配套归档 | 数据目录不随数据库 URL 隐式改变 | `Integration` ([`apps/cli/src/backup.bun.test.ts`](../../apps/cli/src/backup.bun.test.ts)，`CLI backup/restore selects CHRONA_DATA_DIR independently of DATABASE_URL`) | `tested` |
| `CLI-011` | 运行服务持锁 | admin 只读查询或写入 | 查询可用，停服管理写入被拒绝 | 审批审计来源为 cli | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin reads while runtime locked but refuses writes; approval audit source is cli`) | `tested` |
| `CLI-012` | 有已批准版本 | config switch | 完整代际发布 | 非批准版本的拒绝见 CLI-014 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`[CLI-059] [CLI-047] source disable retains approved material and round-trips explicit intent`) | `tested` |
| `CLI-013` | 应用暂停 | admin enable | 恢复应用并生成新激活身份 | 运行锁存在时拒绝 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin enable respects the runtime lock and resumes with a new activation`) | `tested` |
| `CLI-014` | 未获批准或不存在的版本 | admin prepare | 拒绝变更 | 保留原状态 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin prepare rejects unapproved or absent material hashes`) | `tested` |
| `CLI-015` | 显式官方离线材料 | admin install | 提交固定安装并返回回执 | 重复请求 key 去重，管理操作保留锁约束 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin install queues trusted official code offline, preserves the lock and deduplicates request keys`) | `tested` |
| `CLI-016` | 已安装应用与新选定材料 | admin install --update | 只排入选定材料 | 执行时取得运行锁 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin update takes the runtime lock and queues only the selected material`) | `tested` |
| `CLI-017` | 有待处理候选 | admin install | 恢复原候选 | 发行文件不再存在时仍可继续原回执 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`automatic install resumes the pending candidate without release files`) | `tested` |
| `CLI-018` | 默认工作区存在目标 | admin remove | 默认移出代际并保留数据，`--delete-data` 请求独立删除审批 | 不存在目标拒绝，保留运行锁约束 | `Integration` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin remove requires a target in the default workspace and retains the runtime lock`) | `tested` |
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
| `CLI-033` | 当前用户的服务管理器可用 | `service install`, `start`, `stop`, `restart`, `status`, `logs`, `uninstall` | 管理对应系统的用户级 Chrona 服务；`setup --yes --service` 将初始化后的实例交给该服务 | `install --dry-run` 只输出配置；管理器不可用时给出明确错误；卸载保留数据与日志 | `[CLI-033]` `program.bun.test.ts` dry-run；Linux systemd 实测接管、启停、重启、状态、日志和卸载；macOS 与 Windows 原生验收待执行 | `implemented` |
| `CLI-029` | 发行包 start 未传 bind flags | 使用环境或 JSON 的 bind 和数据库配置启动 | 继承已配置的 host、port、数据库 URL | 显式 bind flags 优先，环境配置优先于 JSON；实际启停条件用例依赖 POSIX | `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`[CLI-029]`) | `tested` |
| `CLI-030` | 需要本地管理 | 解析 admin 子命令 | 登记 generation、prepare、recovery、modules、catalog、install、diagnostics、approvals、disable、enable、remove、approve、reject、secret-set、secret-remove | 仅登记的子命令可用 | `Unit` ([`apps/cli/src/admin.bun.test.ts`](../../apps/cli/src/admin.bun.test.ts)，`admin commands are registered`) | `tested` |
| `CLI-031` | 空内核运行中 | 启动第二服务、停止后重启 | 第二服务拒绝；两种关闭信号均允许随后重启 | 条件用例不在 Windows 运行 | `Integration` ([`apps/cli/src/start-server.bun.test.ts`](../../apps/cli/src/start-server.bun.test.ts)，`starts an empty kernel, rejects a second process and restarts after both shutdown signals`) | `tested` |

### 配置、构建与恢复

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `CLI-039` | 本机计划经交互确认或提供已审阅摘要 | `config switch` | 复核源码、目录和活动基线。纯配置沿用版本和锁，软件组合变化才准备对应制品并切换，`admin history` 列出修订 | 过期、待核对、超出版本选择范围或依赖不满足时拒绝；结果保持待验证 | `Integration` [`[CLI-039]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-038` | 停服且目标已批准 | `admin prepare` 或 `config prepare --plan` | 核验或显式重新准备指定材料及依赖，按已复核计划准备时使用目标 SDK | 不切换版本或启动业务，未批准目标拒绝 | `Integration` [`[CLI-038]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-037` | 独立恢复入口 | 持有人登录后选择历史代际 | 只提交代际 ID 和读取基线 | 拒绝跨源和过期状态 | `Integration` [`[CLI-037]`](../../apps/cli/src/recovery.bun.test.ts) | `implemented` |
| `CLI-036` | 读取当前组合 | `admin generation` | 从当前代际及其生效配置读取版本、启停、设置和保留策略，未发布时选择为空，审计与运行投影不决定选择 | 不允许按应用拼装恢复版本 | `Integration` [`[CLI-036]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-035` | 从本机或离线目录规划，自动收集相对导入、文本及 modules/*.ts | `config plan` | 只读解析目标材料、版本、契约、SDK 导出、构建顺序和差异 | 读取 chrona.lock，不从活动版本补锁，保持未指定更新的锁，冲突、同版多材料或构建环阻止生成可用锁，未知证据标明待验证 | `Integration` [`[CLI-035]`](../../apps/cli/src/config.bun.test.ts) | `implemented` |
| `CLI-047` | 候选只停用已选应用或需准备缺失 SDK | `config prepare/switch` | 允许单独准备待验证材料，切换仍需新计划且无待核验项；停用不改版本或数据并记录意图 | 违反依赖、切换时顺带停用新版本或未通过材料核验拒绝 | `Integration` [`[CLI-047]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-046` | 已切换组合 | `admin history` | 按切换时记录的激活身份展示登记、已观察能力及失败状态 | 无记录或未观察到业务调用不能判为已验证 | `Integration` [`[CLI-046]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-044` | 停服备份与还原 | `backup` / `restore` | 按实际配置根迁移工作副本、声明输入、锁和 Git 历史，预览列出配置提交、代际和内核材料；排除 `.env`、Git 本机配置和宿主凭据，保留目标登录，核对备份清单与数据库和归档摘要 | 错配、损坏或遗漏需要处理，缺少清单直接拒绝 | `Integration` [`[CLI-044]`](../../apps/cli/src/backup.bun.test.ts) | `implemented` |
| `CLI-043` | 已批准的页面与 Web 运行材料 | 生成目录、计划及停服恢复 | 静态比对实际页面和 vendor 导入与目标运行包导出，缺失时列出组件 | 材料缺失或无法分析时标为待验证，不能直接切换 | `Integration` [`[CLI-043]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-042` | 本机用户选择托管模块或已发布历史快照 | `config propose/restore` | 在新目录生成源码候选，按当前目录与发布基线重新预览 | 不覆盖草稿，不接管非托管来源，拒绝过期修订、损坏历史和跨项改写 | `Integration` [CLI-042](../../apps/cli/src/admin.bun.test.ts) [CLI-042](../../apps/cli/src/config.bun.test.ts) | `implemented` |
| `CLI-067` | 配置工作区有源码、声明输入和锁 | 保存版本、查看历史和比较版本 | 本地 Git 仅记录配置源码（含托管应用）、声明的文本输入和 `chrona.lock`。可查看提交时间、备注、求值后的字段变化和源码差异 | 无变化不重复提交，保留工作区编辑和用户暂存内容，不收录环境文件、凭据或无关文件 | `Integration` [`[CLI-067]`](../../packages/runtime-config/src/history.bun.test.ts) | `implemented` |
| `CLI-066` | 官方名称、已安装版本、Git、本地源码或本地及远程运行包 | `inspect <来源>`、`--installed`、`--json`、`--settings [key]`、`--template` | 只读展示精确来源、版本与声明。字段查询、含来源和凭据引用的模板及类型提示使用同一份已校验设置 | 缺失信息标为未知，拒绝无效示例、来源或材料。原生源码默认提示需授权；仅 `--build --cache <目录>` 隔离编译本地或 Git 声明，不安装、启动或改锁 | `Integration` [`[CLI-066]`](../../apps/cli/src/inspect.bun.test.ts) | `implemented` |
| `CLI-068` | 空机或已有实例，可运行求值的配置目录 | `apply [目录]`、`install`、`update [应用...]` 或 `update --all [--no-start]`、`kernel status/install/update` | 单文件 Manager 可独立初始化配置，按声明和锁取得并校验独立内核与指定应用，逐项准备和审批后统一应用，默认启动独立内核，显示实际状态与缺失凭据。外部服务管理器停服后可指定 `--no-start` 保持停止。支持 `stop`、`restart`、`status`、`logs [应用]` | 复用锁定材料，不追加默认应用，不覆盖手写配置。来源、版本、审批、排空或材料校验失败时不发布新选择 | `Integration` [`[CLI-068]`](../../apps/cli/src/manager.bun.test.ts) | `implemented` |
| `CLI-071` | 新配置或已有声明 | init [目录] [--minimal]、apply、install | 默认初始化五个基础应用，最小模式无应用。应用安装统一预览并一次确认，逐项校验审批。应用成功报告状态、Web 地址及交互首登链接 | 不覆盖用户设置，不向日志泄漏链接，已设密码不再签发，拒绝时不执行候选。保留内核信任和独立审批 | Integration [init](../../apps/cli/src/init.bun.test.ts)、[manager](../../apps/cli/src/manager.bun.test.ts)、[login](../../apps/cli/src/deploy-login.bun.test.ts) | `tested` |
| `CLI-070` | 配置入口可声明具名本地目录（相对配置根）或 HTTP(S) 目录与有序镜像 | `source list`、`source add <name> <path-or-url>`、`source default <name>`、`source remove <name>`，随后 `apply`、`install`、`update`、`inspect` 或安装与更新内核 | 单文件 Manager 离线列出内置 `official`、自定义源、镜像和默认项，仅在入口增量编辑，保留注释和自定义表达式，提示 `apply`。内核和应用缺省跟随默认源（初始 `official`），显式来源优先，保留 Git、独立 URL、本地源码和包。按平台和约束从原站目录选最高匹配版本，摘要取自原站，制品依次尝试镜像和原站，保留官方签名检查。锁记录源名、原站、精确版本和制品身份，同配置复用已安装制品，更新或换源重解析受影响项，仅换镜像不改锁、不换代 | 重名、未知源、删除默认或内核及应用仍引用的源、无法安全定位或并发修改时保留原稿。来源缺失或核验失败不跨源回退、不覆盖当前选择 | `Integration` [manager](../../apps/cli/src/manager.bun.test.ts) [`[CLI-070]`](../../apps/cli/src/source-commands.bun.test.ts) | `tested` |
| `CLI-069` | 真实配置目录 | `config show/check/plan/switch/history/commit/restore`、`rollback` | 展示默认、覆盖、生效与待应用差异，配置修改不换代，系统回滚恢复原配置及软件版本，连续无参数回滚沿首次发布的直接前驱逐代回退，指定代际可返回较新版本 | 到达首代或前驱不可恢复时停止，版本冲突或无效源码不得覆盖当前生效配置 | `Integration` ([`apps/cli/src/config-workspace.bun.test.ts`](../../apps/cli/src/config-workspace.bun.test.ts)，`[CLI-069]`) | `tested` |
| `CLI-065` | 目标代际包含数据格式变更 | 停服 `config switch --plan` | 在副本迁移并随完整目标一次发布。恢复旧快照先提示写入损失，需停服 `admin approve` 确认 | 直接激活历史不换数据。过期基线、迁移失败或多个目录同时迁移均不发布 | `Integration` [`[CLI-065]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-064` | 停服且已有独立运行包 | `package submit <directory>` 后逐项 `admin approve` | 检查、试启动并批准材料，允许目标依赖与旧组合不同。`config switch` 按完整计划一次发布 | 检查失败、等待审批或单独切换不兼容项均不改变运行选择 | `Integration` [`[CLI-064]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-063` | 显式准备 Bun 构建依赖 | `package prepare <root> --cache <directory>` 后离线 `package build` | 仅交给 Bun 安装锁定的 npm 包和声明补丁，禁安装脚本，构建只读入匹配的私有副本，复核内容并计入身份 | 未准备、输入或补丁漂移、缺少完整性摘要、篡改和链接均不得进入编译 | `Integration` [`[CLI-063]`](../../packages/host/src/runtime/standard-build.bun.test.ts) | `implemented` |
| `CLI-062` | 声明式应用源码 | `config eval --module`、`package build` | 从 `moduleConfig.metadata` 生成商店元数据，运行包独立保存只读清单与逐项固定摘要的辅助材料，`assets[].npm` 只从已核验的 Bun 依赖副本取文件，入口允许同名 | 缺少 `module.config.ts` 时提示缺少入口。源码含生成清单、路径冲突、摘要或执行模式变化均拒绝 | `Integration` [`[CLI-062]`](../../packages/host/src/runtime/standard-build.bun.test.ts) | `implemented` |
| `CLI-060` | 已审阅完整选择 | `config build`、`config switch` | 构建保存不可变清单和锁，不修改运行选择；切换按代际 ID 激活 | 过期和损坏目标拒绝 | `Integration` [`[CLI-060]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-059` | 停服激活历史代际 | `generation activate <id>` | 按完整清单协调成员加入和退出，保护未应用修改并恢复目标配置和锁，保留业务数据 | 身份、材料、权限、数据或并发检查失败时保持原代际 | `Integration` [`[CLI-059]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-058` | 标准包包含验证和迁移入口 | `package build` | 测试和迁移入口必须有对应步骤，可组合页面及独立辅助程序，各输出按构建声明缓存、校验并纳入包身份 | 不执行测试和迁移，不接受缺项、未声明输出或任意命令 | `Integration` [`[CLI-058]`](../../packages/host/src/runtime/standard-build.bun.test.ts) | `implemented` |
| `CLI-057` | 停服准备、试验和切换 | `admin generation --progress`，在线恢复后查询当前代际 | 记录最近一次操作、计划、基线、阶段、实际完成数和心跳；中断后按操作 ID 核实已提交记录 | 心跳过期或阶段停滞提示核对，不自动重放；进度文件不作为切换授权或成功证据，不含源码、凭据和错误原文 | `Integration` [`[CLI-057]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-056` | 旧工程准备迁移 | `config migrate-module <root> <output>` | 从旧清单和可选商店元数据生成独立声明候选，拆出设置和存储，重新求值验证运行契约等价，明确构建与材料仍需迁移 | 不运行旧脚本、不修改源、不覆盖输出；新入口与旧清单并存拒绝 | `Integration` [`[CLI-056]`](../../apps/cli/src/config.bun.test.ts) | `implemented` |
| `CLI-055` | 多项托管源码需要共同变更 | `config propose --name ... --replacement ... --also name=file ...` | 在同一修订和基线上一次求值、比较全组外的字段并生成候选 | 任一未托管、重复名称、越界修改或无效输入，整组不写出 | `Integration` [`[CLI-055]`](../../apps/cli/src/config.bun.test.ts) | `implemented` |
| `CLI-054` | 预览版本或设置变更 | 按新旧强依赖和 SDK 关联分组，列出需复核的既有消费者 | 缺导出时给出符合固定约束、契约与全部消费者导入的候选哈希 | 建议不改锁、不自动选择，不表示已批准；只有重新规划后的完整组合可以切换 | `Integration` [`[CLI-054]`](../../apps/cli/src/config.bun.test.ts) | `implemented` |
| `CLI-053` | 备份含具名资源 | `restore --preview` | 按备份中的模块声明列出持久数据、派生重建条件和易失数据 | 只读预览，不打开目标数据库 | `Integration` [`[CLI-053]`](../../apps/cli/src/backup.bun.test.ts) | `implemented` |
| `CLI-052` | 目标默认值变化或源码清空设置 | 审阅并切换 | 以已选版本实际值计算影响；显式空对象恢复目标默认值，省略设置也恢复目标默认值；维护级设置在独占停服窗口应用 | 在线拒绝维护级修改，重建和迁移仍需专门准备 | `Integration` [`[CLI-052]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-051` | 已审阅目标 Web 与页面组合 | `config trial --plan` | 复核基线并向标准输出仅写实际隔离登记 JSON，不提示重启或改变活动代际 | 需要已准备的 Bun 应用和 Linux 隔离，无降级；不是业务验证 | `Integration` [`[CLI-051]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-050` | 运行入口和页面组合构建 | `package build --web-sdk` | 用声明摘要锁定目标构建器，独立准备页面、样式和 vendor 文件并与运行入口一起发布 | 缺少 SDK、摘要漂移或未声明产物时保留原目录 | `Integration` [`[CLI-050]`](../../packages/host/src/runtime/standard-build.bun.test.ts) | `implemented` |
| `CLI-049` | 目标声明静态设置 | 评估和切换源码 | 显示受影响字段与生效方式，新修订保留原始配置 | 旧值冲突或需重建迁移时保留原选择 | `Integration` [`[CLI-049]`](../../apps/cli/src/admin.bun.test.ts) | `implemented` |
| `CLI-048` | 声明 Bun、Python 或 Rust 步骤 | `package build` | 默认隔离构建，输出独立运行材料并可选择本地缓存 | 缺少工具、锁、版本不匹配或缓存损坏时拒绝 | `Integration` [`[CLI-048]`](../../packages/host/src/runtime/standard-build.bun.test.ts) | `implemented` |
| `CLI-045` | 原生预构建步骤 | `package build` | 依据单一固定输入与摘要准备原生制品，不需要本地编译授权 | 仍需独立准入、试启动及审批 | `Integration` [`[CLI-045]`](../../apps/cli/src/config.bun.test.ts) | `implemented` |
| `CLI-041` | 模块声明 Rust 构建步骤 | `package build [--cache]` | 默认隔离构建，复用核验过的同身份产物，支持独立追加目标页面并输出摘要 | 不自动激活，不隐式执行其他配方，可信本地构建须显式选择 | `Integration` [`[CLI-041]`](../../packages/host/src/runtime/rust-builder.bun.test.ts) | `implemented` |
| `CLI-040` | 新模块的静态入口 | `config eval --module` | 组合固定声明，生成运行 Manifest，核验资源、设置和标准构建输入 | 禁止双重资源定义、任意命令及未声明依赖 | `Integration` [`[CLI-040]`](../../apps/cli/src/config.bun.test.ts) | `implemented` |
| `CLI-034` | 用户选择系统或模块配置以及显式输入 | `config check`、`config eval`、`config types` | 根据锁定的已批准契约输出可选的编辑器类型声明；内核版本、来源和设置可同层。用户配置在快照内运行 TypeScript，支持函数、循环、条件和动态键；模块材料仍静态检查。允许显式字段覆盖先前展开的字典字段，允许从同一应用声明继承设置并局部编辑，禁止重复应用与冲突展开。离线检查唯一入口导出（默认或约定名称）与具名片段，计算源码修订，eval 仅输出求值结果与输入摘要 | 越界、非 JSON 结果、重复定义、循环依赖及资源超限拒绝，不读取密钥、不启动模块、不发布 | `Integration` [`[CLI-034]`](../../apps/cli/src/config.bun.test.ts) | `implemented` |
| `CLI-032` | CLI 仅请求帮助或已移除的命令 | 解析 CLI 入口 | 帮助正常退出，移除命令未知且非零退出 | 不会初始化私有服务状态 | `Integration` ([`apps/cli/src/program.bun.test.ts`](../../apps/cli/src/program.bun.test.ts)，`${entry} help and removed commands never initialize private server state or execute a child`) | `tested` |

---

## 3. 模块级不变量与状态转换

- 只读管理允许服务持锁期间查询，应用生命周期写入持运行锁；见 `CLI-011`。
- Setup 和管理安装按固定回执继续，参见 `CLI-009`、`CLI-015`、`CLI-017`。
- **主要待补证据**：无 bind flags 的打包启动配置优先级已补测 `CLI-029`；Windows 实际信号启停尚待目标平台验证，跨模块向导见 [Web 行为规范](../../../chrona-module-web/docs/behavior-spec.md) 与 [发行规范](release.md)。
- **关联全局不变量**：[系统不变量](invariants.md)。

---

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | `CLI-001` 至 `CLI-032` | 初版建立，静态核对当前工作树。 |
