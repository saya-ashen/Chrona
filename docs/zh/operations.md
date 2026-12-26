# Chrona 运维

本仓库维护通用内核、宿主、CLI、数据库及 SDK。通用包启动时没有应用，联网用户包在首次安装时获取 Web 和 Store 的固定 Git 提交。应用页面、登录、客户端鉴权、Provider 配置和业务绑定由各应用维护。旧部署记录中的固定应用名单和环境桥接不适用于当前源码。

2026-11-17 已按用户明确授权停止 `chrona-local-3005.service` 与 `chrona-provider-preview.service`，未禁用其自动启动配置；已删除源码根 `prisma/` 的数据库和运行材料。两服务对应的外部数据、其他部署、历史恢复根及备份未删除。本轮只编辑源码和静态核对，未构建、运行检查或部署。

## 启动与数据

声明式部署只需解压 `chrona-<平台>-manager.tar.gz`，使用其中的单文件 `chrona`。新建配置、检查并部署可依次运行以下命令。

```sh
chrona init ./my-chrona
chrona config check ./my-chrona
chrona apply ./my-chrona
```

`chrona init [目录]` 默认在 `modules/` 下生成 `web.ts`、`store.ts`、`chat.ts` 和 `direct.ts`，四个应用均启用并跟随默认源。只需要内核和空应用列表时，改用 `chrona init --minimal ./my-chrona`。两种方式都会把系统入口、应用声明和初始 `chrona.lock` 保存为本地 Git 版本。初始化不会启动服务或覆盖已有配置。已有配置可直接执行 `chrona apply <目录>`。

内核默认按锁从签名发行源获取。使用本地内核包时，将 `kernel.source` 设为 `{ package: "../chrona-linux-x64-kernel.tar.gz" }`，路径相对配置目录。离线应用可分别指定本地运行包。完整离线套件和轻量套件需保留解压目录结构。

### 用户配置和编辑器提示

可以直接新建 `chrona.config.ts`，不必先运行 init。以下示例需要软件源中有对应的发行包。

```ts
export default {
  kernel: { timezone: "Asia/Shanghai", runTimeoutMinutes: 30 },
  modules: {
    web: {}, chat: { defaultProvider: "pi" }, pi: { thinking: "high" },
    notify: {},
    mail: { accounts: { personal: { provider: "gmail", user: "me@example.org" } } },
  },
};
```

空对象表示启用并使用默认设置；默认来源是 official。需要固定内核时，直接在 kernel 内加 version 或 source。邮箱等集合以对象键为身份，列表使用数组。凭据在应用设置中单独填写或授权；安装成功不代表已登录。缺少可选依赖只会禁用对应能力。

应用后，在配置目录执行 `chrona config types . > chrona.types.d.ts`，根据锁定的模块契约生成编辑器提示。将主文件末尾的 `};` 换成 `} satisfies import("./chrona.types").Config;`。拆分时将模块对象原样提到 `modules/mail.ts`，以 `export default` 导出，可用 `satisfies import("../chrona.types").Modules["mail"]`；主文件的 modules 中用 `...managedModules()` 替换原来的 mail 项。更换版本后重新生成类型。声明文件不参与求值。

### 具名软件源

在开发仓库中运行 `bun scripts/build/repository.ts ../repository dist/releases/chrona-linux-x64-kernel.tar.gz ../release`，把同平台内核和验证过的应用运行包目录发布到本地目录。保留已有版本，同版本同平台内容发生变化时需换版本或改用全新目录。将整个目录作为静态 HTTP(S) 站点即可提供网络源。

在新的默认配置目录中从本地源部署空内核，再单独安装 Web。下面的路径换成实际目录。应用名由文件名决定。相对源路径以配置目录为基准。

```sh
chrona init --minimal
chrona source add local /absolute/path/to/repository
chrona source default local
chrona source list
chrona inspect web
chrona apply
chrona install web
```

若想在首次 `apply` 时一并安装 Web，可提前在 `modules/web.ts` 中写入 `export const moduleConfig = { enabled: true };`，省略最后的 `chrona install web`。显式 `source` 优先，未指定时跟随 `defaultSource`。删除未使用的源用 `chrona source remove local`。

网络源可在 `systemConfig` 中配置 `sources: { team: { url: "https://example.org/repo", mirrors: ["https://mirror.example.org/repo"] } }, defaultSource: "team"`。镜像按顺序提供归档，索引与摘要来自原站。只使用你信任的原站，公网使用 HTTPS。修改后执行 `chrona apply`。刷新指定应用用 `chrona update pi`，更新内核与所有配置应用用 `chrona update --all`。

源码使用 `bun run dev` 或 `bun run server:start`；打包 CLI 使用 `chrona start --no-open`。默认监听 `127.0.0.1:3101`。空内核可启动，不提供应用首页；应用安装与批准完成前，连接成功不表示业务可用。

`CHRONA_DATA_DIR` 选择实例文件根；默认 Linux 使用 `$XDG_DATA_HOME/chrona` 或 `~/.local/share/chrona`，macOS 使用 `~/Library/Application Support/chrona`，Windows 使用 `%APPDATA%/chrona` 或用户目录下 `AppData/Roaming/chrona`。数据库默认 `<dataDir>/chrona.db`，显式 `DATABASE_URL` 优先。建议为每个开发实例指定独立目录：

```bash
export CHRONA_DATA_DIR="$PWD/.data/kernel-fresh"
export DATABASE_URL="file:$CHRONA_DATA_DIR/chrona.db"
bun run server:start
```

schema 和唯一初始 SQL 位于 `packages/db/prisma/`，Client 生成路径为 `packages/db/src/generated/prisma/`，发行迁移资源为 `resources/prisma/`。启动获取数据库运行锁、应用迁移并创建默认工作区，无需 seed。不要让多个服务共享同一数据库。旧库和修改过的已应用迁移由 checksum 守卫拒绝，不能通过修改迁移记录绕过。

配置文件使用 `CHRONA_CONFIG_FILE`；示例见 [chrona.config.example.json](../../chrona.config.example.json)。环境变量优先于文件，非法配置报告具体路径和字段。`HOST`、`PORT`、`API_KEY`、`ALLOWED_ORIGINS` 控制内核 HTTP；对外开放前须配置真实鉴权。应用 listener 自行验证客户端，代理透明转发其 Authorization、Cookie 和 Set-Cookie，仅替换内部传输 token。通用 Run 工具入口仍核对本机连接及绑定 token。

## 管理与安装

写管理前停止使用同一数据目录的服务。`chrona admin modules`、`catalog`、`approvals` 用于核对状态；`approve <approvalId>` 只批准具体动作。`chrona admin install` 使用 `CHRONA_MODULE_RESOURCES` 指定的材料。也可通过 Store 按官方 Git 提交安装。

停服后可在交互式终端运行 `chrona admin install <package>`，从固定发行材料构建并继续原安装回执。内核若产生待批版本，命令会展示该版本并询问是否激活。`--request-key <key>` 保留原有脚本排队入口，查询未知结果使用原 key，明确重试才使用新 key。已有应用用 `--update` 提交更新。首次登录链接过期时，停服后运行 `chrona setup --login-link` 补发。

Git 版本按完整提交构建并保留批准的运行包。恢复历史代际使用保存的运行包，无需连接上游或重新编译。参见[材料与 Git 边界](module-git.md)。

`chrona doctor` 检查本地运行配置、数据库、完整性、权限、锁、迁移及显式安装资源。它不调用真实模型、不验证应用业务。确认进程退出后才使用 `--repair-stale-lock`；畸形锁须核对原因。

## 用户级服务

运行 `chrona service install --start` 注册并启动当前用户的后台服务。可用 `--host`、`--port` 和 `--data-dir` 指定实例，使用 `--dry-run` 查看配置。`service start`、`stop`、`restart`、`status`、`logs` 和 `uninstall` 使用相同的 `--name` 选择实例。Linux 使用 systemd 用户服务，需注销后常驻时可为当前用户启用 `loginctl enable-linger $USER`。macOS 使用 LaunchAgent，Windows 使用用户登录触发的计划任务。服务会沿用显式的实例路径与 `BUN_INSTALL_CACHE_DIR`。对外监听所需的 API key 请通过 `CHRONA_CONFIG_FILE` 配置。

## 内核在线更新

Linux 和 macOS 独立发行包使用完整发行目录和持久 SQLite 数据目录，主机需提供 tar。Windows、源码和 Nix store 安装不自动替换。容器或外部包管理器维护的实例应设置 `CHRONA_UPDATE_MANAGED=external`。旧内核首次接入需要按原部署流程升级一次。服务入口所在发行目录必须保留。

在系统设置中选择更新源和策略。默认每天检查，下载与安装分别授权。只有官方稳定源可开启自动安装。商店「系统更新」显示版本、提交和摘要，确认后等待工作完成，备份数据库与应用数据再重启。等待期间仍可取消，`waitingFor` 区分 HTTP 请求和传输、运行任务、数据库未结算调用与写入。持续阻塞 15 分钟会终止本次安装并保留当前服务。切换前会通知并关闭声明可重连的事件订阅。重连后请核对运行摘要和应用登记状态。启动迁移失败时恢复备份及旧版本。若试启动中断，保留数据目录内的 `kernel-updates/trial.json` 及对应备份，停服核实数据库和恢复状态后再处理。不要删除正在使用的发行目录或回滚材料。

- 官方源读取 GitHub Releases 最新稳定版。发布环境在构建时设置仓库变量 `CHRONA_OFFICIAL_UPDATE_KEY`（Ed25519 公钥，SPKI DER 的 Base64），签名步骤使用同一密钥对的 `CHRONA_UPDATE_SIGNING_KEY`（PEM 私钥，Actions secret）。未配置签名时发布失败。
- 本地开发运行 `bun run build`，在目标服务环境中把 `CHRONA_UPDATE_DIRECTORY` 设为可信发行目录的绝对路径，在设置里选择对应的 `file:///绝对路径`。此目录允许无签名发行，只有可信构建者应有写权限。
- 跨机器开发在构建端提供独立的开发签名私钥 `CHRONA_UPDATE_SIGNING_KEY`，运行 `bun run build --serve`。默认监听 127.0.0.1:8080，可通过 `CHRONA_UPDATE_HOST` 和 `CHRONA_UPDATE_PORT` 指定局域网监听地址和端口。目标服务只配置对应的 `CHRONA_DEV_UPDATE_KEY` 公钥，格式同官方公钥。在设置中填写例如 `http://nikki:8080/`。重复构建后重新检查即可切换同版本不同摘要的发行包。开发源允许选择旧版本，仍须通过迁移兼容性检查。

也可在运行服务的主机上执行 `chrona update` 检查，`chrona update --source <地址或 official>` 切换来源并检查（重置为每日检查、手动下载和安装），`chrona update --apply <完整摘要>` 安排安装，`chrona update --status` 查询，`chrona update --cancel` 取消未切换的更新。非默认数据目录使用 `--data-dir <路径>`。

## 停止与恢复

停止依次关闭 HTTP 接单和 tick，等待 Provider、构建、唤醒及最终记录收尾，再关闭应用和数据库。取消、租约失效、超时或断线不能证明后代已经停止；未知停止继续占用容量，不自动重放外部效果。

Linux 长驻应用使用通用 guardian generation 与宿主 `platform/host-stops/` 停止回执；回执不写入应用业务目录，不参与业务快照或 schema 判空。`CHRONA_HOST_STOP_RECEIPT` 与 `CHRONA_HOST_GENERATION` 由宿主绑定。应用保存自身操作与 generation 的关联，停止证据只证明后代停止，不证明业务成功。

本地执行仅支持 `trusted-local`，以服务用户的 OS 权限运行。退役 isolation 配置明确报错，不静默降级。Manifest、路由、凭据读取审批和进程监管均不构成恶意代码的 OS 隔离。缺运行时或依赖应报告原因，不能通过关闭鉴权或脱敏解决。

## 完整备份

先停止服务，确认数据库及文件根属于同一实例，再执行：

```bash
chrona backup /absolute/private/path/before.db
chrona restore /absolute/private/path/before.db
```

备份必须同时保留 SQLite 副本与同名 `.tar`，后者包含 `platform`、`sessions`、`secrets`。应用私有数据位于 `platform/data/`；外部自定义目录需另行归档。归档未加密，数据库和 tar 应仅 owner 可读。运行锁及遗留进程检查拒绝仍存活的写入者；私有 SQLite 使用一致性快照包含已提交 WAL 页，不能用运行中的裸文件复制替代。

备份跳过可重建依赖及会话浏览器缓存；platform/sessions 内链接被列为遗漏，凭据根的链接和特殊文件拒绝。归档采用受限 ustar，路径或文件超限时失败。失败残留不是成功备份，重试使用新输出路径。

宿主在 `<dataDir>/module-dependencies` 管理 Bun 的共享 npm 依赖。每日版本回收会清理无人引用的共享安装条目，以及 Chrona 自管下载缓存中修改时间超过 30 天的条目。清理下载缓存后，现有安装仍可使用，从零重装可能需要联网。已有的独立安装仍可使用。显式配置 `BUN_INSTALL_CACHE_DIR` 时，宿主沿用该缓存和独立安装，适用于预先准备离线依赖的实例。备份恢复后的首次启动会按原锁文件补装缺失的 npm 依赖。若本机没有可用缓存，需能访问依赖来源。

恢复要求数据库及 tar 齐全，默认拒绝覆盖非空目标。`--force` 替换目录而不合并，须有具体授权和可用备份。跨 SQLite 与目录替换不是崩溃原子事务；断电后保留恢复标记、暂存和旧目录，核对后再启动，优先在全新目录演练。源码模式可用 `bun run apps/cli/src/index.ts` 调用同一管理入口。

## 部署边界

`deployment:preflight` 只读核对候选发行身份、进程资源根、数据库迁移、活动版本、未知停止及未结算工作；它不是排空或停止证据。`deployment:backup` 复用完整备份并验证可读性。`deployment:accept` 只检查指定 target 的实际归档资源和临时空内核冒烟，不操作真实部署。

实际发布、服务切换、恢复、Nix 激活和真实业务验收均需要具体任务授权。release identity、源码字节、模式和哈希各自保留，不把本地复制称为部署，不把健康接口当作业务验收。
