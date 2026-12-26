# 版本材料与 Git 边界

## 两种输入

- **Git 工程**用应用名和完整提交标识版本。内核从提交读取声明、静态引用和列出的构建输入。未提交的工作树修改不会进入候选。提交回执的 `member.sourceCommit` 表示源码提交，`member.hash` 表示版本，批准的运行包另有内容摘要。
- **独立运行包**以完整材料的 SHA-256 标识版本。它能导出已保存的材料，不能凭运行文件生成 Git 历史。

源码工程使用 `module.config.ts` 和 `build.config.ts`，可选 `settings.config.ts` 和 `storage.config.ts`。Linux 发行程序使用内嵌 Bun 和随包进程监督器。源码构建需要 bubblewrap，获取 Git 源码需要 Git。先用 `chrona package prepare <root> --cache <dir>` 准备依赖，再用 `chrona package build <root> <output> --cache <dir>` 独立构建。页面还需指定目标 Web 的 `--web-sdk <file>`。生成的 `module.json`、可选 `meta.json` 和 `chrona-material.json` 只属于运行包。具体提交参数见 [SDK 构建合同](../../packages/app-sdk/build-contract.md) 和 [Author 对话创作](../../../chrona-module-author/docs/author-current-conversation.md)。

## 更新与恢复

协调升级时，先将新版 Web 的独立运行包交给 `chrona package submit <directory>`。停服检查后，用 `chrona admin approvals` 查看审批内容，核对后用 `chrona admin approve <id>` 批准。对 Chat 和 Files 使用该 Web 包的 `sdk/build-page.js` 构建，再分别提交和批准。通过 Author 提交 Git 版本时，Web 使用 `item.intent.prepare = {}`，页面使用 `item.intent.prepare = { web: <已批准的 Web 版本 hash> }`。此时旧组合仍然生效。将各项批准的 hash 写入同一配置，执行下文的预览和切换。

推送、抓取和本地提交均不改变活动选择。通过 Author 或 Store 提交精确版本，核对提交回执、检查和审批，再确认完整代际已激活及实际业务可用。丢失响应时用原请求键查询回执。普通卸载保留身份和业务数据，显式删除数据需要单独批准。

停服后用 `chrona generation list` 查看历史，用 `chrona generation activate <id>` 选择已有完整代际。仅调整指定应用时，修改声明或锁，使用 `chrona config plan <root>` 预览，再用 `chrona config switch <root> --plan <digest>` 切换完整目标。软件回滚不会还原用户文件或数据库。若计划中有数据格式变更，请先备份再停服。`config switch` 会在副本上迁移一个应用，成功后与其余应用一起发布。涉及多个应用的数据格式时分阶段处理。恢复旧快照会丢失快照之后的写入，命令返回 `pending_approval` 时检查 `chrona admin approvals`，保持停服并用 `chrona admin approve <id>` 确认或 `chrona admin reject <id>` 取消。确认前的现有数据另存为 `before-rollback-<iso>`。

## 材料保留

运行目录缺失时，`chrona admin prepare <module> <hash>` 可从已保存的批准材料准备对应版本。Git 运行包按批准时的运行摘要恢复，无需 Git 仓库、网络或编译器。材料缺失或损坏时拒绝切换，保留当前选择。备份与跨实例恢复见[运维说明](operations.md)。

默认保留最近五个不同代际，`systemConfig.retainGenerations` 可设置为 1 到 100。当前、稳定、直接前驱、最近构建的候选、在途调用和旧客户端仍引用的材料继续保留。已完成的候选回执可用于核对结果，无法替代已回收的运行材料。
