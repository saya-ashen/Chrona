# 通用发行与应用 Git 材料

通用内核归档包含内核、宿主、CLI、数据库、SDK、解释器声明及进程监督资源。具体应用自行构建和发布完整材料，用户通过普通安装与审批接入。完整用户包可以内附独立 Setup 项目组装的应用材料。

应用材料需保留源码、依赖锁、构建输入、制品字节和可执行模式。通用 kernel Git 生命周期仍核对真实 commit、tree、bundle 完整性、来源关联及当前批准身份；缺失材料不能用临时最新构建或手填 hash 替代。参见[Git 工作流](module-git.md)及[API 规范](kernel-api-design.md)。

主仓 `scripts/build/` 维护通用打包和 release identity，identity 记录源码提交、工作树状态、依赖锁及实际文件字节和模式。发行冒烟使用隔离配置、临时数据库及空应用内核，不隐式安装应用或批准 owner 权限。

## Linux x64 用户发行包

发行方在独立的 Setup 项目组装 `tar.gz`，归档根直接包含 `setup.mjs`、`catalog.json` 和 `modules/{web,pi,chat}/`。应用仓库提供各自的完整固定发行材料。完整包可使用 `{"schema":1,"targets":{}}`，向导会从包内获取应用材料。

发 tag 前，把这个归档的正式 HTTPS 下载地址和 SHA-256 分别配置为 GitHub Actions 仓库变量 `CHRONA_LINUX_X64_SETUP_URL` 和 `CHRONA_LINUX_X64_SETUP_SHA256`。Linux x64 构建会核验并内附这些材料，发行制品名为 `chrona-linux-x64-full.tar.gz`。其他平台的 tag 构建提供通用内核归档。发行后从公开入口下载完整包，用 `SHA256SUMS` 校验，并在新数据目录验证 Setup、首设密码和应用页。
