# 通用发行与应用 Git 材料

通用内核归档包含内核、宿主、CLI、数据库、SDK、解释器声明及进程监督资源。具体应用自行构建和发布完整材料，用户通过普通安装与审批接入。完整用户包可以内附经验证的应用材料。

应用材料需保留源码、依赖锁、构建输入、制品字节和可执行模式。通用 kernel Git 生命周期仍核对真实 commit、tree、bundle 完整性、来源关联及当前批准身份；缺失材料不能用临时最新构建或手填 hash 替代。参见[Git 工作流](module-git.md)及[API 规范](kernel-api-design.md)。

主仓 `scripts/build/` 维护通用打包和 release identity，identity 记录源码提交、工作树状态、依赖锁及实际文件字节和模式。发行冒烟使用隔离配置、临时数据库及空应用内核，不隐式安装应用或批准 owner 权限。

## 联网用户发行包

将官方 Web 仓库的完整 40 位提交配置为 GitHub Actions 仓库变量 `CHRONA_SETUP_WEB_COMMIT`。完整包另需 `CHRONA_SETUP_CHAT_COMMIT`、`CHRONA_SETUP_DIRECT_COMMIT` 和 `CHRONA_SETUP_AUTHOR_COMMIT`。本地构建使用同名环境变量。完整包内的 `resources/setup-pins.json` 记录四个提交，`resources/setup/` 含对应 Git 历史、锁定的依赖和经摘要校验的便携 Git。仅设置 Web 提交可构建联网包；没有固定提交的更新包不能首装。Linux、Windows 和 macOS 原生包均使用 `chrona-<平台>-<架构>.tar.gz` 命名。

Linux 用 `tar -xpzf` 解压保留权限。完整包在用户确认后校验随包材料并一次启用四个基础应用；需要系统 shell、tar 和 gzip。服务器可用 `./chrona setup --yes --no-open` 前台启动，经 SSH 转发本机回环端口后打开终端中的一次性链接。不要公开首登链接或把它写入共享日志。

联网包在用户确认后仅下载、校验并启用固定提交的 Web。后续应用通过配置源或发行包绑定选择，在应用中心或 CLI 预览并确认。发行冒烟验证首登，完整包另验证模拟模型回复。

## macOS 虚拟机完整包

发布为 Apple Silicon 和 Intel 分别生成 `chrona-macos-arm64-vm-full.tar.gz` 与 `chrona-macos-x64-vm-full.tar.gz`。每个包内附对应架构已验收的 Linux 联网发行包，以及固定 Ubuntu 镜像的 Lima 配置。macOS 13.5+ 安装 Lima 2.x 后，在解包目录运行 `./chrona-vm setup`，再在 Mac 浏览器打开终端给出的链接。完整操作见[随包说明](../../scripts/build/macos-vm/README.md)。

macOS 虚拟机打包任务验证 Lima 配置、解包和载荷摘要。Linux runner 验收 Setup 到模拟模型回复。Lima 启动、Mac 浏览器回环转发和来宾 cgroup 委派需在支持 VZ 的 Mac 上验收。
