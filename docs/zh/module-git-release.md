# 通用发行与应用 Git 材料

通用内核归档包含内核、宿主、CLI、数据库、SDK、解释器声明及进程监督资源。具体应用自行构建和发布完整材料，用户通过普通安装与审批接入。完整用户包可以内附独立 Setup 项目组装的应用材料。

应用材料需保留源码、依赖锁、构建输入、制品字节和可执行模式。通用 kernel Git 生命周期仍核对真实 commit、tree、bundle 完整性、来源关联及当前批准身份；缺失材料不能用临时最新构建或手填 hash 替代。参见[Git 工作流](module-git.md)及[API 规范](kernel-api-design.md)。

主仓 `scripts/build/` 维护通用打包和 release identity，identity 记录源码提交、工作树状态、依赖锁及实际文件字节和模式。发行冒烟使用隔离配置、临时数据库及空应用内核，不隐式安装应用或批准 owner 权限。

## Linux x64 与 Windows x64 用户发行包

发行方在独立的 Setup 项目组装 `tar.gz`，归档根包含 `setup.mjs`、`catalog.json` 和 `modules/{web,chat,direct,store}/`。商店目录保存在 `modules/store/catalog.json`，按固定 Git 提交从官方仓库获取应用材料。

发 tag 前，把这个归档的正式 HTTPS 下载地址和 SHA-256 分别配置为 GitHub Actions 仓库变量 `CHRONA_LINUX_X64_SETUP_URL` 和 `CHRONA_LINUX_X64_SETUP_SHA256`。Linux x64 构建会核验并内附这些材料，发行制品名为 `chrona-linux-x64-full.tar.gz`。Windows x64 使用单独固定的 `CHRONA_WINDOWS_X64_SETUP_URL` 与 `CHRONA_WINDOWS_X64_SETUP_SHA256`，核验并内附 Web、Chat、Direct 和 Store 的解释型材料，输出 `chrona-windows-x64-full.tar.gz`。ARM64 Linux 完整包使用 `CHRONA_LINUX_ARM64_SETUP_URL` 和 `CHRONA_LINUX_ARM64_SETUP_SHA256`，输出 `chrona-linux-arm64-full.tar.gz`。发行后从公开入口下载完整包，用 `SHA256SUMS` 校验，并在新数据目录验证 Setup、首设密码及 Web 商店安装。

## macOS 原生完整包

Apple Silicon 和 Intel 分别生成 `chrona-darwin-arm64-full.tar.gz` 与 `chrona-darwin-x64-full.tar.gz`。原生包内附 Bun、进程监督组件和固定 Setup 材料。解包后可直接运行 `./chrona setup`。两个构建任务分别使用 `CHRONA_DARWIN_ARM64_SETUP_URL`、`CHRONA_DARWIN_ARM64_SETUP_SHA256` 和 `CHRONA_DARWIN_X64_SETUP_URL`、`CHRONA_DARWIN_X64_SETUP_SHA256`，在对应架构上验证 Setup、Web 首次登录和模拟模型 Chat 回复。

## macOS 虚拟机完整包

发布为 Apple Silicon 和 Intel 分别生成 `chrona-macos-arm64-vm-full.tar.gz` 与 `chrona-macos-x64-vm-full.tar.gz`。每个包内附对应架构已验收的 Linux 完整包，以及固定 Ubuntu 镜像的 Lima 配置。macOS 13.5+ 安装 Lima 2.x 后，在解包目录运行 `./chrona-vm setup`，再在 Mac 浏览器打开终端给出的链接。完整操作见[随包说明](../../scripts/build/macos-vm/README.md)。

macOS 虚拟机打包任务验证 Lima 配置、解包和载荷摘要。Linux runner 验收 Setup 到模拟模型回复。Lima 启动、Mac 浏览器回环转发和来宾 cgroup 委派需在支持 VZ 的 Mac 上验收。
