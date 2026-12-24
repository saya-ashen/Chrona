# 发行构建与部署门禁预期表现表

> **规范依据**：[预期表现表规范](README.md)。只描述对外可观测行为，后续测试标题引用 `[REL-NNN]`。

- **模块 / 子系统**：`release`
- **仓库位置**：`scripts/build`、`scripts/deployment-controls.ts`、`scripts/check-guardrails.ts`、`Dockerfile`
- **ID 前缀**：`REL`
- **最近核对**：`2026-12-05`（HEAD: `e6e56709` + 当前工作树）

初版通过静态核对关联了既有自动化用例（`StaticRef`），是否已挂接 `[REL-NNN]` 标签可通过 `bun run check:specs --filter REL` 查看。`implemented` 表示找到实现而无对应的完整测试证据；`planned` 只用于有明确目标且当前源码仍有缺口的行为。无 `verified` 条目。

---

## 1. 职责范围与非目标

- **职责范围**：目标平台解析、自包含内核二进制与资源打包、Linux 可移植 ELF 处理、发行身份摘要（release identity）、发行冒烟与验证门禁、SDK 独立打包、Docker 容器入口保护以及部署前只读预检/备份/验收工具。
- **明确非目标（Out of Scope）**：独立应用自身的构建与发行包由各应用仓库维护，主仓发行包不捆绑任何具体业务应用或默认预装列表；实际生产切换与服务启停须经用户单次明确授权。
- **入口依据**：[构建清单](../../scripts/build/manifest.ts)、[二进制构建](../../scripts/build/build-binaries.ts)、[可移植 ELF](../../scripts/build/portable-elf.ts)、[发行身份](../../scripts/build/release-identity.ts)、[发行验证](../../scripts/build/verify-release.ts)、[SDK 打包](../../scripts/build/pack-sdk.ts)、[部署控制](../../scripts/deployment-controls.ts)、[仓库守卫](../../scripts/check-guardrails.ts)。

---

## 2. 核心功能预期表现表

### 2.1 二进制构建、资源暂存与可移植性（`scripts/build`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `REL-001` | 给定宿主平台/架构或显式 `--target` | 解析发行目标 | 精确映射到受支持的发行目标（Linux/macOS/Windows 对应架构） | 不支持的宿主平台、缺失或未知显式 target 返回可操作错误；跨平台目标在构建原生资源前即拒绝 | `Unit` ([`scripts/build/manifest.bun.test.ts`](../../scripts/build/manifest.bun.test.ts)，`resolves to the $target release`；[`scripts/build/build-binaries.bun.test.ts`](../../scripts/build/build-binaries.bun.test.ts)，`release rejects a foreign target before building native resources`) | `tested` |
| `REL-002` | 父进程处于测试或生产环境变量下 | 编译发行二进制并暂存资源 | 固定以生产模式编译并关闭运行时测试守卫；仅暂存内核 `prisma`、`module-sdk`、`module-typecheck`、`runtimes.json`、`.env.example` 与原生 guardian，清理过期残留并保留字节与可执行位。应用源码通过联网安装。编译后的 Chrona 以同一个二进制安装依赖和运行 TypeScript 模块，子进程以 `BUN_BE_BUN=1` 进入 Bun CLI 模式 | 发行包无需另带 Bun 可执行文件，亦无需从 `PATH` 查找 Bun；普通 Chrona 启动仍进入自身入口 | `Integration` ([`scripts/build/build-binaries.bun.test.ts`](../../scripts/build/build-binaries.bun.test.ts)，`every release target pins production compilation`、`release manifest stages only kernel database, SDK and runtime resources`；[`packages/host/src/runtime/module-packaged-helper.bun.test.ts`](../../packages/host/src/runtime/module-packaged-helper.bun.test.ts)，`[REL-002]` 无系统 Bun 的依赖安装和模块运行) | `tested` |
| `REL-014` | 支持 VZ 的 macOS 13.5+，同架构 Lima 2.x 和固定 Ubuntu 24.04 镜像 | 从解压目录运行 `./chrona-vm setup` 或 `./chrona-vm start` | 首次安装、登录和模型对话在同架构 Linux 客体中运行。路径可含空格及非 ASCII 字符。数据保留在虚拟机，Web 只映射到 Mac 的 `127.0.0.1:43120`，模块继续使用 Linux 后代进程停止证据和委派 cgroup 统计 | 架构或载荷摘要不匹配时拒绝 | `Integration`（[`scripts/build/macos-vm/package-smoke.bash`](../../scripts/build/macos-vm/package-smoke.bash) 和 [`scripts/build/macos-vm/package.bun.test.ts`](../../scripts/build/macos-vm/package.bun.test.ts) 覆盖包装、启动器与拒绝路径，[`scripts/build/macos-vm/boot-smoke.ts`](../../scripts/build/macos-vm/boot-smoke.ts) 在 Mac 检查 VZ 启动、回环转发与 cgroup。实际 Mac 的 Setup、首次登录与模型对话待验收） | `implemented` |
| `REL-015` | arm64 或 x64 原生 macOS runner，配置官方 Web 和 Store 的固定 Git 提交 | 构建 `chrona-darwin-{arm64,x64}.tar.gz` 并运行完整包冒烟 | 完整包解压后离线安装四个基础应用。联网包解包后 CLI 联网安装 Web 与 Store 并保留官方 Git 上游。首登后经 Store 联网提交 Chat 与 Direct，并逐项审批激活。材料根可使用 macOS 标准 `/tmp`、`/var` 或 `/etc` 别名。材料遍历拒绝其他路径符号链接，接受普通硬链接并按记录核对字节与可执行位。并发发布保留既有目标。打包的 guardian 提供原进程组停止证据。Web 提供浏览器运行时文件，一次性链接可设密码并登录，Chat 收到本机模拟 Direct 模型的回复。手动工作流可验收同一构建流程，无需发布 | 输入摘要不符、固定材料缺失或任一冒烟步骤失败时中止发包 | `Integration`（[`packages/kernel/src/modules/module-files.bun.test.ts`](../../packages/kernel/src/modules/module-files.bun.test.ts)，`[REL-015]`，材料根、路径校验、存取和发布）；`E2E`（[`scripts/build/full-release-smoke.ts`](../../scripts/build/full-release-smoke.ts)，`[REL-015]`，macOS 原生 runner 的解包、Setup、Web 登录和 Chat 冒烟，待实际 runner 验收） | `implemented` |
| `REL-013` | Windows x64 原生 runner，配置官方 Web 和 Store 的固定 Git 提交 | 构建与验收完整包 | 完整包从随包 Git 材料取得四项基础提交，联网包通过 Git 取得固定模块提交，可用内嵌 Bun 安装并激活应用；材料拒绝符号链接、junction 和 Windows 保留名称，接受普通硬链接，并发发布保留既有目标；解包后验证首次登录、直连模拟模型的 Chat 回复和 Job 停止证据 | 摘要不符、材料要求 POSIX 可执行位或材料路径无效时拒绝 | `Integration`（`[REL-013]`，Windows 材料测试与完整包冒烟） | `implemented` |
| `REL-003` | Linux 构建产物含宿主特定动态库路径或 ELF 解释器（如 Nix store） | 执行 `portable-elf` 规范化 | 移除 `RPATH`/`RUNPATH` 并保留所需共享库与符号表，将宿主特定解释器重写为标准 Linux ABI 路径；已可移植或静态 ELF 字节保持不变 | 非 ELF 文件、损坏头或解释器段空间不足时明确报错拒绝，不产出半改写二进制 | `Unit` ([`scripts/build/portable-elf.bun.test.ts`](../../scripts/build/portable-elf.bun.test.ts)，`removes both path tags while preserving needed libraries`、`rewrites a host-specific interpreter to the portable Linux ABI path`、`rejects an interpreter that cannot fit`) | `tested` |
| `REL-004` | 已生成目标发行目录 | 生成与校验 `release-identity` | 产出与文件创建顺序无关的确定性清单摘要，覆盖文件路径、字节内容与可执行模式位 | 任何有效载荷字节、权限模式变化、新增或缺失文件均导致发行身份校验失败 | `Unit` ([`scripts/build/release-identity.bun.test.ts`](../../scripts/build/release-identity.bun.test.ts)，`release combination rejects changed payload bytes, modes and file sets`、`normalizes a synthetic manifest independent of file creation order`) | `tested` |
| `REL-005` | 已有打包发行目录 | 运行 `release-smoke` 与 `verify-release` | 冒烟隔离宿主的配置文件、数据库与继承凭据；`verify-release` 依次串联门禁、单独报告 lint 债务并完整保留 stdout/stderr 日志 | 二进制被篡改或缺失时冒烟拒绝；任一前置门禁失败立即中止后续门禁，环境前置不满足时拒绝开跑 | `Integration` ([`scripts/build/release-smoke.bun.test.ts`](../../scripts/build/release-smoke.bun.test.ts)，`isolates configuration, database and inherited application credentials`；[`scripts/build/verify-release.bun.test.ts`](../../scripts/build/verify-release.bun.test.ts)，`a failed $step gate stops release verification`) | `tested` |
| `REL-006` | 发布独立 `@chrona-org/sdk` 包 | 运行 `bun run pack:sdk` | 按 `packages/app-sdk` 导出表、静态加载器与类型声明生成干净 tarball 至 `dist/`，`--ignore-scripts` 打包并在退出后清理临时目录 | 缺少声明导出文件时复制失败并以非零码退出；外部目录校验包内容、导出和声明解析 | `Integration` ([`scripts/build/pack-sdk.bun.test.ts`](../../scripts/build/pack-sdk.bun.test.ts)，`[REL-006]`) | `tested` |
| `REL-012` | 已提供当前 Web 与 Store 的官方 Git 提交 | 构建发行包并验收 | Linux x64 轻量包包含四项固定 Git 提交、对应标准运行包及基础 Git，完整包另附标准构建缓存和便携 Git。构建时显式提供 `CHRONA_BUNDLED_MODULE_RESOURCES` 可随两包分发独立运行包，供 Store 按需安装。两者在空环境离线校验制品与启动，首次仅发布一个包含四项的代际，保留更新基线并验证首次回复。联网包包含内核及两个首次安装用的提交标识。Linux 上使用 Git、bubblewrap 和内嵌 Bun 现场构建并保留真实 Git 更新基线 | 缺少发行提交配置或端到端冒烟失败时拒绝发布 | `Integration` `scripts/build/full-release-smoke.ts`（`[REL-012]`） | `implemented` |
| `REL-019` | 已有独立内核归档和各应用的运行包目录 | `bun scripts/build/repository.ts <output> <kernel.tar.gz> <modules-directory>` | 生成可供本地或静态 HTTP 使用的[软件源](../../../chrona-design/generations.md#具名软件源与镜像)。`index.json` 按 `{schema:1,kernels:Entry[],modules:Record<string,Entry[]>}` 保留多版本，各条目列出实际版本、平台、相对归档路径和归档 SHA-256，应用另附完整 `module.json`，不推定 Git 身份 | 内核发行身份、平台、版本探测或应用材料校验失败时以非零码退出，不发布损坏的索引 | `Integration` ([`scripts/build/repository.bun.test.ts`](../../scripts/build/repository.bun.test.ts)，`[REL-019]`) | `tested` |

### 2.2 容器入口、部署控制与仓库契约守卫（`Dockerfile` / `scripts/`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `REL-007` | 启动内核容器入口 `docker-entrypoint.sh` | 传入 `API_KEY` 与命令参数 | 非空 `API_KEY` 时原样保留带空格、空串、通配符与 Unicode 的 `argv` 边界执行目标命令，且 stdout/stderr 不回显密钥值 | 未设置、空字符串或纯空白 `API_KEY` 时以退出码 1 拒绝启动并提示 `API_KEY is required` | `Integration` ([`scripts/docker-entrypoint.bun.test.ts`](../../scripts/docker-entrypoint.bun.test.ts)，`container entrypoint accepts a key without logging it`、`rejects ...`) | `tested` |
| `REL-008` | 准备切换或升级已有实例 | 运行 `deployment:preflight` | 只读核对进程锁属主 PID、活跃资源根、迁移兼容性、未知停止（`unknownStops`）、未结算 Run/调用与待处理回调，输出机器可读 JSON | PID 不持有锁、资源根不符、迁移 checksum 不兼容、缺核心状态表或存在未知停止/未结算工作时退出码为 1 且 `passed: false`；已确认停止的历史释放回执及普通未知回执仅报 `warning`。普通回执须已结束、无租约、无重试排程及无待回调，并关联同工作区已确认停止的终态 Run；无关联 Run 的同步调用可用本机在原调用结束后重启的证据。指定 systemd 服务时，在线预检可将这类调用标为需停服复检；停服复检须确认 unit 已停止、整个 cgroup 无进程、运行锁已释放且无其他阻塞，才允许切换。保留原结果及回执 ID | `Integration` ([`scripts/deployment-controls.bun.test.ts`](../../scripts/deployment-controls.bun.test.ts)，`preflight CLI binds PID, external database and resource root`、`terminal runs still block unknown stop`、`[REL-008]`) | `tested` |
| `REL-009` | 执行部署前完整归档或候选包验收 | 运行 `deployment:backup` 或 `deployment:accept` | `backup` 生成经校验的数据库及 `platform / sessions / secrets` 的 ustar 归档，使用 Chrona 即可完整恢复；`accept` 核对标准目标目录名、发行身份与临时空内核冒烟 | 数据库存在活跃运行锁时 `backup` 拒绝且不留残缺归档；目标目录名与请求 `--target` 不一致时 `accept` 即使存在相邻合法清单仍明确拒绝 | `Integration` ([`scripts/deployment-controls.bun.test.ts`](../../scripts/deployment-controls.bun.test.ts)，`backup CLI restores the selected external database and all four controlled roots`、`backup CLI refuses a live database runtime lock`、`accept rejects the wrong requested directory`) | `tested` |
| `REL-016` | 已安装可更新发行包 | 检查官方、本地或开发源并确认摘要 | 拒绝不支持试启动协议、错平台、签名或摘要变化的包，等待 HTTP 请求和任务结算，持锁备份并切换，失败恢复旧版 | 不支持的安装禁止替换；未知停止阻断更新 | `Integration` ([`apps/cli/src/kernel-update.bun.test.ts`](../../apps/cli/src/kernel-update.bun.test.ts)，`[REL-016]`) | `tested` |
| `REL-017` | 内核安装等待空闲 | 仅剩声明可重连的订阅 | 通知维护并关闭订阅，拒绝新请求，排空后切换 | 写入、文件流和未声明连接不得提前关闭，超时报告原因 | `Integration` `apps/server/src/update-drain.bun.test.ts`、`apps/server/src/listen.bun.test.ts`、`apps/cli/src/kernel-update.bun.test.ts`、`scripts/build/update-smoke.ts`（`[REL-017]`） | `tested` |
| `REL-018` | 仅有独立 Manager 和配置目录，目标平台匹配 | `chrona apply [目录]` 后启动、切换或恢复指定内核 | 校验所选发行身份、目标平台和可执行版本，复用发行资源和基础 Git。单文件 `chrona` 不链接内核、服务端和应用，不依赖旁置资源。`chrona-kernel` 及运行资源独立发行，离线材料另行打包，按生效代际启动 | 身份不符、锁定材料不可用或试启动失败时报告原因，保留原版恢复路径 | `Integration` [`[REL-018]`](../../apps/cli/src/manager.bun.test.ts) | `implemented` |
| `REL-010` | 提交代码、更新合同或调整构建/迁移文件 | 运行 `check:guardrails` | 校验暂存区无 `.db`/归档/`>1MiB` 大文件及 `plans/` 源码快照、提交的 JSON Schema 与 TypeScript 合同声明一致、Docker 构建闭包未被 `.dockerignore` 误排除、SQLite 初始迁移包含 `schema.prisma` 全部模型与列、包依赖边界未越界 | 任一守卫违例均返回具体违例项与修复命令并以非零码退出 | `Unit` ([`scripts/check-guardrails.bun.test.ts`](../../scripts/check-guardrails.bun.test.ts)，`evaluatePathHygiene`、`isIgnoredByDockerignore`、`checkMigrations`) | `tested` |
| `REL-011` | **带存量业务数据的跨版本升级、迁移失败回滚与 CLI 灾难恢复（S2 Stateful Upgrade & CLI Rescue）**。非空本地实例已持久化活跃会话、未决审批、活跃 Timer 和已安装应用数据，具备新版 Server/CLI、迁移候选及入口应用故障场景 | 用新版启动并迁移存量数据。注入候选应用迁移脚本中途失败。入口应用不可用时运行 `chrona doctor`，停服后用 `chrona generation activate <id>` 切回已批准的完整代际并重启 | 会话可读可续、未决审批可继续决定、活跃 Timer 按计划唤醒。应用迁移失败后原版本仍活动，原数据仍可用。CLI 准确诊断故障，恢复后 HTTP 入口就绪 | 运行锁被活进程持有时拒绝离线写入。畸形锁、未批准版本或缺失版本材料明确拒绝，原版本选择完好 | `E2E` [`apps/cli/src/stateful-upgrade-rescue.bun.test.ts`](../../apps/cli/src/stateful-upgrade-rescue.bun.test.ts)（`[REL-011]`，CLI 进程重启、迁移失败和入口恢复） | `tested` |

---

## 3. 模块级不变量与状态转换

- 发行产物内容、可执行位与 `release-identity` 严格绑定，任何事后字节修改都会在冒烟或部署验收阶段被拦截（`REL-004`、`REL-005`、`REL-009`）。
- `deployment:preflight` 是纯只读检查，绝不修改数据库中的未知回执或抢占运行锁（`REL-008`）。
- **主要待补证据**：`pack:sdk` 产物在外部临时目录的解包、导出及类型声明解析已补测（`REL-006`）；跨平台（macOS/Windows）发行包冒烟由对应平台 workflow 执行。
- **关联全局不变量**：[系统不变量](invariants.md)（`INV-001`、`INV-012`、`INV-021`）。

---

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | `REL-001` 至 `REL-010` | 初版建立，补齐发行二进制、可移植 ELF、容器入口、部署门禁与仓库守卫规范。 |
