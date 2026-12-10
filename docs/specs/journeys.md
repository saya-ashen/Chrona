# 端到端核心用户旅程（E2E User Journeys）

> **说明**：本表描述用户视角下跨模块串联的核心主线，用于指导 E2E、Browser 和 Manual 验收。单个模块的行为归各自预期表现表。规范见 [预期表现表规范](README.md)。

- **前缀**：`JOURNEY`
- **依据文档**：[PRODUCT.md](../../PRODUCT.md)、[steward-goals.md](../zh/steward-goals.md)、[kernel-api-design.md](../zh/kernel-api-design.md)
- **最近核对**：`2026-12-05`（Chrona commit: `e6e56709`，含当前工作树及兄弟应用目录）

`tested` 标注现有自动化断言覆盖的旅程边界，证据列注明受控 Provider、通道或应用夹具。`planned` 条目为产品目标，组件证据仅用于定位已有能力。Markdown 链接相对本文，代码路径相对 Chrona 根目录。

---

## 旅程总览

| ID | 旅程名称 | 涉及模块 / 边界 | 核心验收目标 | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `JOURNEY-001` | 交代一次性工作并查看成果 | `WEB` / `CHAT` / `KERNEL` / `FILES` | 自然语言发起调研，交付有依据的 Files 成果和可点开的预览链接 | 来源不可用标明缺口。未知外部效果保留原回执供核对 | `Browser` [chat-research-revision.browser-test.ts](../../../chrona-module-web/integration/chat-research-revision.browser-test.ts)（`[JOURNEY-001]`，与 `[JOURNEY-010]` 共用 S5 流程） | `tested` |
| `JOURNEY-002` | 持续关注、中断恢复与人工纠正 | `CHAT` / `KERNEL` / `MIND` / `NOTIFY` | 自然语言创建周期关注，推进时钟触发检查，在原会话修改阈值、暂停和结束 | 重启合并错过的周期。撤回通知被抑制，未知停止持续可见 | `Browser` [recurring-watch-digest.browser-test.ts](../../../chrona-module-web/integration/recurring-watch-digest.browser-test.ts)（`[JOURNEY-002]`、`[JOURNEY-013]`） | `tested` |
| `JOURNEY-003` | 处理一次具体决定 | `KERNEL` / 申请应用 / owner 入口 | 查看待决定事项，为原请求作决定，并交付一次固定结果 | 重复原决定幂等，反向 `conflict`，过期拒绝迟到批准 | `Integration` `packages/kernel/src/modules/module-requests.bun.test.ts`、`packages/kernel/src/kernel-api.bun.test.ts` | `tested` |
| `JOURNEY-004` | 恢复原对话中的中断执行 | `CHAT` / `KERNEL` / Provider | 回到同一对话，保留旧消息、草稿及未确认操作，实现安全接续 | 读取失败保留草稿与停止状态；旧响应不覆盖新执行 | `Browser` [chat-recovery.browser-test.ts](../../../chrona-module-web/integration/chat-recovery.browser-test.ts)；`Integration` [reconcile.bun.test.ts](../../../chrona-module-chat/reconcile.bun.test.ts)（`[JOURNEY-004]`） | `tested` |
| `JOURNEY-005` | 回到工作台查看变化和待办 | `WEB` / `KERNEL` / `CHAT` / `NOTIFY` | 在今日页定位待决定事项、故障、已达通知及可继续会话 | 空态清晰；部分来源故障或 Provider 不可用独立提示 | `Browser` [chat-recovery.browser-test.ts](../../../chrona-module-web/integration/chat-recovery.browser-test.ts)、[react-pages-browser.bun.test.ts](../../../chrona-module-web/react-pages-browser.bun.test.ts)（`[JOURNEY-005]`） | `tested` |
| `JOURNEY-006` | 提交精确应用材料并升级或恢复版本 | `AUTHOR` / `KERNEL` / `HOST` | 查询原提交结果，确认版本和数据影响，恢复到指定已批准版本 | 丢回复按原 key 找回；迁移失败保留旧版本与数据可用 | `Integration` `../chrona-module-author/integration/author-runtime.bun.test.ts`；`Browser` [author-upgrade.browser-test.ts](../../../chrona-module-web/integration/author-upgrade.browser-test.ts) | `tested` |
| `JOURNEY-007` | 通知消费中断后安全恢复投递 | `KERNEL` / `NOTIFY` / 通知通道 | 确认回复丢失后只送达一次，撤回后抑制尚未发出的通知 | 切换消费者隔离旧确认；晚到已送达回执如实保留 | `Integration` `packages/kernel/src/notification-facts.bun.test.ts`、`../chrona-module-notify/integration/notify-facts.bun.test.ts`；`Browser` [reminder-notifications.browser-test.ts](../../../chrona-module-web/integration/reminder-notifications.browser-test.ts) | `tested` |
| `JOURNEY-008` | 网页入口无法使用时从命令行恢复 | `CLI` / `DB` / `KERNEL` / listener 应用 | 诊断本地服务，选择已批准版本，重启后恢复可用入口 | 运行锁占用拒绝写入；畸形锁、未批或缺失版本明确拒绝 | `Browser` [initial-installation.browser-test.ts](../../../chrona-module-web/integration/initial-installation.browser-test.ts)；`Integration` `apps/cli/src/admin.bun.test.ts`（`[JOURNEY-008]`） | `tested` |
| `JOURNEY-009` | 简单问题直接回答 | `CHAT` / `KERNEL` / Provider | 在原会话直接作答。操作前后核对 Files、Timers 和后台任务各新增 0，Modules 不变 | 信息不足只问关键条件。Provider 失败时会话显示受阻，仍满足零副作用断言 | `Browser` [chat-research-revision.browser-test.ts](../../../chrona-module-web/integration/chat-research-revision.browser-test.ts)（`[JOURNEY-009]`） | `tested` |
| `JOURNEY-010` | 回到原会话修订已交付成果 | `CHAT` / `KERNEL` / `FILES` | 在原会话用自然语言修订同一成果，通过预览核对新版本及历史 | 指代不明先澄清。冲突或未知结果保留原版及原回执 | `Browser` [chat-research-revision.browser-test.ts](../../../chrona-module-web/integration/chat-research-revision.browser-test.ts)（`[JOURNEY-010]`、`[JOURNEY-001]`） | `tested` |
| `JOURNEY-011` | 零状态首次开箱引导与首登初始化 | `CLI` / `SETUP` / `WEB` / `CHAT` / Provider | 从空实例完成 `chrona setup`、一次性首登设密与 Provider 就绪引导 | 链接过期可停服补发；重用链接或已设密重置请求拒绝 | `Browser` [initial-installation.browser-test.ts](../../../chrona-module-web/integration/initial-installation.browser-test.ts)（`[SETUP-011]`）；`Integration` `apps/cli/src/admin.bun.test.ts`（`[CLI-009]`） | `tested` |
| `JOURNEY-012` | 对话驱动扩展或修改应用能力 | `CHAT` / `AUTHOR` / `KERNEL` / `WEB` | 对话中暂存 Author 候选并经沙箱检查。Web 审批卡批准后，立即从工作台导航打开新页面 | 用户仅要求查一次时不创建应用。拒绝审批保留原活动版本及数据 | `Browser` [chat-author-extension.browser-test.ts](../../../chrona-module-web/integration/chat-author-extension.browser-test.ts)（`[JOURNEY-012]`） | `tested` |
| `JOURNEY-013` | 遵守打扰预算、安静时段与日报汇总 | `MIND` / `NOTIFY` / 通知通道 / `WEB` | 每日主动上限、安静时段折叠、次日摘要汇总与无用反馈降级按用户时区生效 | 超额通知转入摘要不丢失；跨夏令时与重启不提前重置计数 | `Browser` [recurring-watch-digest.browser-test.ts](../../../chrona-module-web/integration/recurring-watch-digest.browser-test.ts)（`[JOURNEY-013]`、`[JOURNEY-002]`）；`Integration` `../chrona-module-notify/integration/notify-delivery.bun.test.ts`、`../chrona-module-notify/nonconsumer.bun.test.ts`（`[NOTIFY-008]`、`[NOTIFY-013]`） | `tested` |
| `JOURNEY-014` | 长期偏好引用、纠正与观察授权撤回 | `CHAT` / `MIND` / `KERNEL` / `WEB` | 记住并按需注入用户偏好，纠正或撤回观察范围后立即停止使用旧内容 | 局部纠正优先；撤回/遗忘后旧快照、详情与启动前 Hook 均不再暴露原内容 | `Integration` `../chrona-module-mind/integration/mind-runtime.bun.test.ts`（`[MIND-004]`、`[MIND-025]`）、`../chrona-module-chat/observation-scope.bun.test.ts`；`Browser` [mind-consent.browser-test.ts](../../../chrona-module-web/integration/mind-consent.browser-test.ts)。`Integration` [mind-compaction-privacy-race.bun.test.ts](../../../chrona-module-mind/integration/mind-compaction-privacy-race.bun.test.ts)（`[JOURNEY-014]`，Provider 启动钩子的撤回竞态） | `tested` |
| `JOURNEY-015` | 外部消息通道交代事项、审批与网页协同 | `QQ` / `CHAT` / `NOTIFY` / `WEB` | 从外部私聊交代工作或处理单次审批，与网页工作台共享同一会话与事项进展 | 非绑定用户拒绝；被动窗口过期转 Notify outbox，丢回执不重复发送 | `Integration` `../chrona-module-qq/integration/qq-loopback.bun.test.ts`（`[QQ-007]`、`[QQ-014]`、`[QQ-017]`）、`../chrona-module-qq/integration/builtin-qq-bot.bun.test.ts`。`Integration` [qq-web-dual-approval.bun.test.ts](../../../chrona-module-qq/integration/qq-web-dual-approval.bun.test.ts)（`[JOURNEY-015]`，Web Today 与受控 QQ 通道） | `tested` |
| `JOURNEY-016` | 持续目标自治推进、独立验收与工作台协同 | `CHAT` / `MIND` / `AUTHOR` / `NOTIFY` / `WEB` | 跨周期目标经双盲准入、受审工具与 Author 候选推进。用户处理单次审批和核对后，独立验收实读产物再结案 | 丢回执持原请求核对。激活不自动结案，「仍未解决」重开原 ID | `Browser` [mind-workbench.browser-test.ts](../../../chrona-module-web/integration/mind-workbench.browser-test.ts)（`[JOURNEY-016]`、`[MIND-041]`、`[MIND-042]`）；后台准入、工具授权和 Author 实际提交见 Mind 第 1 层 `MIND-035`–`MIND-038` | `tested` |
| `JOURNEY-017` | 不可信外部内容隔离预览与跨协议受控写操作 | `MAIL` / `MCP` / `VIEWER` / `MERMAID` / `KERNEL` / `WEB` | 邮件与外部入口内容在沙箱/CSP 内只读预览，无外联泄露。草稿变更与调用遵守精确合同和写入授权 | 授权缺失或合同过期拒绝写入。未知写入仅按原 `key` 对账，转录与日志无凭据值 | `Browser` [external-isolation-gated-write.browser-test.ts](../../../chrona-module-web/integration/external-isolation-gated-write.browser-test.ts)（`[JOURNEY-017]`） | `tested` |

| `JOURNEY-018` | 用 Git 管理应用开发、官方更新与回滚 | `AUTHOR` / `KERNEL` / `HOST` / `STORE` | 在应用仓库中保留本地历史，按 Git 提交安装、更新及回滚 | 上游冲突保留本地工作，构建失败保留当前活动版本 | `Integration` 与 `Browser` 已覆盖主要路径，见本条验收证据 | `implemented` |
| `JOURNEY-019` | 统一应用中心管理全量应用、私有/自定义远程更新与一键发布到 GitHub | `HOST` / `KERNEL` / `WEB` / `STORE` / `AUTHOR` | 在 `/apps` 统一视图查看所有已安装应用的运行态与 Git 来源（官方 / GitHub 私有 / GitHub 公开 / 自定义远程 / 仅本地），支持从 Git URL 安装、经 Chrona `secrets` 凭据拉取私有/自定义仓库更新并审批激活，以及将本地应用一键建仓（默认 Private）推送到 GitHub | 宿主机缺 `git` 时运行时自动备齐便携 `git`；未配置 GitHub 凭据时明确提示授权，凭据不写入 `.git/config`、日志或 prompt；自定义远程更新仍须经 Chrona 审批；推送仅含源码仓，不泄露运行数据与凭据 | `Browser` `chrona-module-store/integration/store.browser-test.ts` | `implemented` |

---

## 旅程详情

### `JOURNEY-001` 交代一次性工作并查看成果

- **前置条件 (Given)**：owner 已登录本地工作台，Chat、Files 和可用 Provider 已启用，有一项需要查证并保存成果的开放式任务。
- **主流程步骤**：
  1. **When**：用户在会话中自然描述目标及交付要求。**Then**：会话保留原话并反馈任务受理，耗时任务出现处理中状态。
  2. **When**：Agent 查证来源并完成调研。**Then**：回复给出结论和可核查来源，成果保存在 Files，回复提供可打开的直达入口。
  3. **When**：用户离开后重新打开工作台并进入原会话。**Then**：可定位完成的事项并打开已保存成果，工作台区分已完成及仍待处理的事项。
- **异常 / 边界表现**：来源不可用时标明未核实的部分并给出可用的部分结果。需要修改外部状态时显示待决定事项。执行或外部投递结果未知时保留原任务及回执，显示待核对，不重复执行。
- **关联细粒度规范**：`INV-002`、`INV-010`、`INV-012`、`KERNEL-030`、`KERNEL-062`、`CHAT-048`、`WEB-001`。
- **验收证据**：S5 `Browser` [chat-research-revision.browser-test.ts](../../../chrona-module-web/integration/chat-research-revision.browser-test.ts)（`[JOURNEY-001]`、`[JOURNEY-010]`）。受控 Provider 读取一个可用来源和一个返回 HTTP 503 的来源，将事实、来源和缺口写入 Files。浏览器从原回复打开预览，再经 Today 回到原会话并重新打开同一成果。

### `JOURNEY-002` 持续关注、中断恢复与人工纠正

- **前置条件 (Given)**：owner 有一个可定期查证的对象，来源与通知均已授权。
- **主流程步骤**：
  1. **When**：用户在对话提出持续关注要求并补充判断条件。**Then**：在原事项保留目标、条件和下次检查安排。
  2. **When**：到期检查发现符合条件的变化。**Then**：用户收到包含事实、重要性及下一步的通知，可返回原事项查看依据。
  3. **When**：用户自然语言修改条件、暂停或结束。**Then**：原事项反映最新设置，之后的检查按新设置进行，结束后停止未来检查。
- **异常 / 边界表现**：服务恢复合并错过的周期，避免补发一串相同通知。无法读取来源时说明覆盖缺口。结果未知保留原回执供核对，停止未确认时显示该状态。用户已经确认撤回的待发通知不再发送。
- **关联细粒度规范**：`INV-010`、`INV-012`、`INV-014`、`INV-020`、`KERNEL-156`、`KERNEL-165`、`MIND-022`、`MIND-035`、`MIND-040`、`NOTIFY-018`。
- **验收证据**：S7 `Browser` [recurring-watch-digest.browser-test.ts](../../../chrona-module-web/integration/recurring-watch-digest.browser-test.ts)（`[JOURNEY-002]`、`[JOURNEY-013]`）。从 Chat 自然语言创建周期票价检查，重启跨过多个周期后只补查一次。在原会话修改阈值、暂停、恢复及停止，核对定时器与通知记录，以及撤回内容未进入摘要。票价来源、Provider、时钟和发送通道使用受控夹具。`packages/kernel/src/kernel-api.bun.test.ts` 与 `../chrona-module-notify/integration/notify-facts.bun.test.ts` 补充唤醒合并、丢回执与撤回边界。

### `JOURNEY-003` 处理一次具体决定

- **前置条件 (Given)**：活跃应用获准请求决定，owner 可查看和处理待办。
- **主流程步骤**：
  1. **When**：应用为具体操作提出请求。**Then**：owner 可读到待决定事项、描述和预览，原请求保持等待。
  2. **When**：owner 批准或拒绝该事项。**Then**：原请求取得对应决定，待办关闭，申请应用收到一次可关联的结束通知。
- **异常 / 边界表现**：重复原决定不重复交付，翻转已作决定返回 `conflict`。过期请求拒绝迟到批准，按原回执显示已结束。处理新事项仍要独立作决定。
- **关联细粒度规范**：`INV-002`、`INV-015`、`KERNEL-136`、`KERNEL-137`、`KERNEL-140`、`KERNEL-178`。
- **验收证据**：`Integration` `packages/kernel/src/modules/module-requests.bun.test.ts`（一次批准、过期、固定结果交付，使用应用对端夹具）、`packages/kernel/src/kernel-api.bun.test.ts`（重复原决定和反向冲突）。

### `JOURNEY-004` 恢复原对话中的中断执行

- **前置条件 (Given)**：已有含草稿及进行中执行的会话，owner 可以重新打开该会话。
- **主流程步骤**：
  1. **When**：对话离开前积累了部分输出，随后用户重新打开。**Then**：保留原用户消息和草稿，读取可用的原执行输出及状态。
  2. **When**：收到原执行终态。**Then**：按原会话合入结果和可读历史，重复读取不会产生第二条已完成记录。
- **异常 / 边界表现**：读取错误时保留草稿及原停止请求。停止未确认继续可见，普通读取不重发未知命令。旧响应迟到不会覆盖新的执行或回退现有读取位置。
- **关联细粒度规范**：`INV-010`、`INV-012`、`INV-013`、`KERNEL-041`、`KERNEL-048`、`CHAT-049`、`CHAT-050`。
- **验收证据**：`Browser` [chat-recovery.browser-test.ts](../../../chrona-module-web/integration/chat-recovery.browser-test.ts) 在三种视口使用真实 Web、Chat 和内核，验证重开、保留草稿及恢复原回执。`Integration` [reconcile.bun.test.ts](../../../chrona-module-chat/reconcile.bun.test.ts) 验证读取失败保留并发草稿及停止状态、读取不重放、迟到响应不回退和终态只归档一次。两组用例均使用 Provider 夹具。

### `JOURNEY-005` 回到工作台查看变化和待办

- **前置条件 (Given)**：owner 重新登录运行中的实例，实例有待决定事项、应用故障、通知或可接续会话。
- **主流程步骤**：
  1. **When**：用户进入今日页。**Then**：页面给出待决定事项、故障和最近通知，提供原会话的接续入口。
  2. **When**：用户打开待决定事项或选择接续会话。**Then**：进入所选事项或会话，可查看现状与下一步。
- **异常 / 边界表现**：数据加载中保留查询反馈。无待处理事项时显示空态。通知来源不可用时保留其余可用信息，Provider 不可用显示明确告警。打开已处理的审批链接时显示事项已处理或不在当前待决定列表。
- **关联细粒度规范**：`INV-002`、`INV-020`、`KERNEL-069`、`KERNEL-122`、`WEB-001`、`WEB-055`、`WEB-056`。
- **验收证据**：`Browser` [chat-recovery.browser-test.ts](../../../chrona-module-web/integration/chat-recovery.browser-test.ts)（`[JOURNEY-005]`，真实 Web、kernel、Chat 与 Notify，使用合成 Provider 和持久诊断夹具，在 `1440×900`、`1024×768`、`390×844` 核对审批、诊断、通知与原会话入口及无横向滚动；覆盖空态、打开并处理审批、接续会话、可选来源及 Provider 不可用）。[react-pages-browser.bun.test.ts](../../../chrona-module-web/react-pages-browser.bun.test.ts) 补充独立加载、查询失败与空态。

### `JOURNEY-006` 提交精确应用材料并升级或恢复版本

- **前置条件 (Given)**：Author 已安装，有可导出的精确材料，owner 有生命周期管理权限。
- **主流程步骤**：
  1. **When**：通过 Author 固定并提交所选材料。**Then**：提交回执关联材料摘要，owner 可查看需要决定的精确版本。
  2. **When**：owner 批准涉及已有数据迁移的升级。**Then**：上线的是审批所指版本，迁移结果可由应用读取。
  3. **When**：owner 选择批准恢复到原版本及原数据。**Then**：原版本及数据可读，回执区分曾获批准的版本和当前所选版本。
- **异常 / 边界表现**：提交回复丢失时按原 key 取得原回执。修改摘要后重用 key 返回 `conflict`。缺少依赖或迁移中断时，候选被拒绝、旧版本材料及数据仍可用。
- **关联细粒度规范**：`INV-002`、`INV-010`、`INV-022`、`KERNEL-102`、`KERNEL-104`、`KERNEL-105`、`KERNEL-128`。
- **验收证据**：`Integration` `../chrona-module-author/integration/author-runtime.bun.test.ts`（`Author stages exact Git workspace bytes, replays fixed receipts, and preserves app data across native lifecycle`，走原生 SDK、临时实例和应用夹具）。 补充 `Browser` [author-upgrade.browser-test.ts](../../../chrona-module-web/integration/author-upgrade.browser-test.ts)（E03，真实 Web 审批精确材料、失败升级恢复及回滚）。

### `JOURNEY-007` 通知消费中断后安全恢复投递

- **前置条件 (Given)**：已选定事实消费者，存在一条应投递事实及已配置的通道。
- **主流程步骤**：
  1. **When**：消费者读取事实并持久保存，确认回复丢失后重启。**Then**：恢复时保留原事实，不先发送；原确认核对完成后提交一次通道投递。
  2. **When**：再次收到相同事实或重复通道回执。**Then**：只有原通知及其一次送达结论。
- **异常 / 边界表现**：恢复前发现撤回则压制未发通知。若通道稍后确认此前已送达，保留实际结果，不再发送。切换事实消费者时，旧消费者不确认新选择下的事实。
- **关联细粒度规范**：`INV-010`、`INV-020`、`KERNEL-078`、`KERNEL-083`、`KERNEL-084`、`NOTIFY-018`。
- **验收证据**：`Integration` `packages/kernel/src/notification-facts.bun.test.ts`（lost ack、换消费者、撤回）、`../chrona-module-notify/integration/notify-facts.bun.test.ts`（丢回复恢复、撤回和晚回执，使用受控通道）。原确认回执在提交中断后是否必定落为 `unknown` 仍有 TODO，现有恢复用例接受 `running` 或 `unknown`。 补充 `Browser` [reminder-notifications.browser-test.ts](../../../chrona-module-web/integration/reminder-notifications.browser-test.ts)（E04，通道丢回复后重启 CLI、读取原回执及取消计划）。

### `JOURNEY-008` 网页入口无法使用时从命令行恢复

- **前置条件 (Given)**：网页入口应用异常，owner 有本机 CLI 访问权，且保留一个已批准可选择的版本。
- **主流程步骤**：
  1. **When**：owner 运行 `chrona doctor` 检查本地实例。**Then**：CLI 输出数据库完整性与运行锁等诊断，失败项可辨识。
  2. **When**：运行服务停下后，owner 经 `chrona admin` 选择已批准的版本并启用应用，再启动服务。**Then**：应用按指定版本重新启用，工作台随入口应用重新上线。
- **异常 / 边界表现**：运行锁仍被占用时拒绝离线写入，未批准或缺失版本不可选，失败时保留原版本选择。畸形锁由诊断明确报告。
- **关联细粒度规范**：`INV-005`、`INV-021`、`INV-022`、`CLI-011`、`CLI-012`、`CLI-014`、`CLI-022`、`CLI-024`。
- **验收证据**：`Browser` [initial-installation.browser-test.ts](../../../chrona-module-web/integration/initial-installation.browser-test.ts)（`[JOURNEY-008]`，真实 CLI 与 Web，暂停入口后验证 HTTP 404、doctor、占锁、畸形锁、缺失版本拒绝、已批准版本恢复与重启后访问）；`Integration` `apps/cli/src/admin.bun.test.ts`（`[JOURNEY-008]`，待审批版本与缺失版本拒绝）。

### `JOURNEY-009` 简单问题直接回答

- **前置条件 (Given)**：对话与 Provider 可用，用户的问题可以就给定信息直接回答，无保存或自动化需求。
- **主流程步骤**：
  1. **When**：用户在对话中提出简单问题。**Then**：答案在原会话出现，文件、已启用应用和后台事项均保持原状。
- **异常 / 边界表现**：信息不足时只问影响结果的关键条件。Provider 不可用时显示失败或受阻原因，不把未回答的会话记为完成，也不自动建立后台工作。
- **关联细粒度规范**：`INV-003`、`INV-012`、`KERNEL-026`、`KERNEL-030`、`CHAT-003`。
- **验收证据**：S4 `Browser` [chat-research-revision.browser-test.ts](../../../chrona-module-web/integration/chat-research-revision.browser-test.ts)（`[JOURNEY-009]`）。受控 Provider 回答算术问题，另注入一次 Provider 失败并核对原会话的失败状态。逐轮对比 Files 内容和历史的文件摘要，以及 Timers、Modules 与版本、后台 Run 和排队工作的数据库快照。

### `JOURNEY-010` 回到原会话修订已交付成果

- **前置条件 (Given)**：原会话已交付一个可打开、有历史版本的成果。
- **主流程步骤**：
  1. **When**：用户在原会话说明成果哪里有误。**Then**：系统将纠正接在原事项，并在有权限时实际修订相应成果。
  2. **When**：用户再次打开成果。**Then**：可看到更新后的内容、保留的旧版本及会话里的改动说明。
- **异常 / 边界表现**：无法判断指代时澄清，写入冲突、授权不足或结果未知时显示待处理原因并保留原版可读。未知写入先按原回执核对，不静默重做。
- **关联细粒度规范**：`INV-002`、`INV-010`、`CHAT-048`、`WEB-047`。
- **验收证据**：S5 `Browser` [chat-research-revision.browser-test.ts](../../../chrona-module-web/integration/chat-research-revision.browser-test.ts)（`[JOURNEY-010]`、`[JOURNEY-001]`）。在原会话修订并预览同一路径的 Files 成果，从历史读取旧版。受控 Provider 触发回执参数冲突与已写入但回复丢失，核对冲突时历史不变、原 `key` 仅有一次写入回执，以及重开后原会话仍显示待核对。

### `JOURNEY-011` 零状态首次开箱引导与首登初始化

- **前置条件 (Given)**：全新本地实例尚无已安装应用或浏览器密码，发行包内附 `setup` 与固定材料目录。
- **主流程步骤**：
  1. **When**：owner 运行 `chrona setup` 选择安装网页聊天（或仅 Web）并确认待激活候选。**Then**：内核按精确材料摘要安装并启用所选应用，终端输出 15 分钟有效的一次性首登链接。
  2. **When**：owner 启动服务并在浏览器打开首登链接设置登录密码。**Then**：链接一次性兑换为浏览器会话，密码哈希私有保存，若安装了 Chat 则引导进入 Provider 配置页。
- **异常 / 边界表现**：链接过期且尚未设密时，停服运行 `chrona setup --login-link` 可补发新链接；已使用的链接重放或已设密后尝试借首登流程重置密码均明确拒绝；确认前候选变更则中止激活。
- **关联细粒度规范**：`INV-001`、`INV-002`、`CLI-009`、`SETUP-002`、`SETUP-008`、`SETUP-010`、`SETUP-011`、`WEB-002`、`WEB-003`。
- **验收证据**：`Browser` [initial-installation.browser-test.ts](../../../chrona-module-web/integration/initial-installation.browser-test.ts)（`[SETUP-011]`，覆盖首登消费、停服补发、过期/重用拒绝与拒绝重置已有密码）；`Integration` `apps/cli/src/admin.bun.test.ts`（`[CLI-009]`）。

### `JOURNEY-012` 对话驱动扩展或修改应用能力

- **前置条件 (Given)**：owner 在对话中遇到值得固化的重复工作或面板需求，Chat、Author、Web 与可用 Provider 已启用。
- **主流程步骤**：
  1. **When**：用户在当前对话提出新增或修改某项应用能力。**Then**：Agent 说明拟采用的处理方式及依据；在获准范围内通过 Author 准入基线、生成并验证候选材料、提交固定回执。
  2. **When**：涉及新增权限、凭据或数据迁移时，owner 审阅精确材料摘要与影响后批准；纯无提权更新按策略完成检查激活。**Then**：目标应用上线精确获批版本，新工具或注册页面在工作台中立即可用。
- **异常 / 边界表现**：用户回复“查一次就行，别建应用”时立即改为一次性完成且不残留未决应用；安装检查失败或用户拒绝审批时保留原活动版本与原数据完好。
- **关联细粒度规范**：`INV-002`、`INV-003`、`INV-022`、`KERNEL-104`、`KERNEL-113`、`KERNEL-114`、`WEB-045`。
- **验收证据**：S6 `Browser` [chat-author-extension.browser-test.ts](../../../chrona-module-web/integration/chat-author-extension.browser-test.ts)（`[JOURNEY-012]`）。受控 Provider 从 Chat 暂存、检查并提交精确 Author 材料。Web 审批卡显示版本摘要和影响，批准后从导航打开新注册页并保存笔记。另验证一次性查询不生成候选或审批，拒绝扩大权限后原版本及笔记仍可读。

### `JOURNEY-013` 遵守打扰预算、安静时段与日报汇总

- **前置条件 (Given)**：Notify 已启用并配置用户时区、每日主动推送上限（默认 5 条）、安静时段（默认 23:00–08:00）与日报时刻。
- **主流程步骤**：
  1. **When**：后台事项在正常时段产生需要告知的变化且未超日上限。**Then**：立即经主渠道推送包含事实、重要性与建议动作的通知；用户主动提问的直接回复不消耗主动预算。
  2. **When**：当日主动通知超出上限或处于安静时段。**Then**：通知自动折叠保留，到达摘要时刻后按应用分组发送单条日报汇总（无折叠内容则不发）。
  3. **When**：用户连续将某类普通主动通知标为“没用”或拒绝某建议。**Then**：30 天内同类普通即时通知自动降级折叠或不再重提同一建议。
- **异常 / 边界表现**：跨夏令时切换和进程重启不会提前清零当日计数或破坏安静窗口；摘要投递在途遇到撤回时不在确认失败前篡改在途正文。
- **关联细粒度规范**：`INV-010`、`INV-020`、`FOUND-020`、`NOTIFY-005`、`NOTIFY-006`、`NOTIFY-008`、`NOTIFY-013`、`MIND-034`、`MIND-035`、`MIND-040`。
- **验收证据**：S7 `Browser` [recurring-watch-digest.browser-test.ts](../../../chrona-module-web/integration/recurring-watch-digest.browser-test.ts)（`[JOURNEY-013]`、`[JOURNEY-002]`）。受控时钟验证本地日五条即时上限、静默、重启后计数保留，以及超额与静默结果汇入一条摘要。Today 可打开通知指向的原会话，摘要不含已撤回结果。`Integration` `../chrona-module-notify/integration/notify-delivery.bun.test.ts`、`../chrona-module-notify/nonconsumer.bun.test.ts`（`[NOTIFY-008]`、`[NOTIFY-013]`）补充通道边界。跨日待发共享次日配额缺口跟踪于 `NOTIFY-007`。

### `JOURNEY-014` 长期偏好引用、纠正与观察授权撤回

- **前置条件 (Given)**：Chat 与 Mind 已激活，owner 对指定会话或范围开启观察，并表达或保存了个人偏好。
- **主流程步骤**：
  1. **When**：后续新建或继续相关 Chat 回合。**Then**：内核通过 `before-agent-start` 从 Mind 注入至多 3 条有依据的相关偏好/背景，协助按偏好推进。
  2. **When**：用户在对话或 Mind 工作台纠正偏好、设为私密/排除观察范围或执行“遗忘”。**Then**：局部最新纠正优先于旧理解。设为私密时递增 Chat 的 `scopeRevision`，遗忘时递增 Mind 的 `visibilityRevision`。旧记忆停止注入后续回合，工作台详情清除撤回内容。
- **异常 / 边界表现**：Mind 读取慢或不可用时原 Chat Run 正常继续，不阻塞对话；撤回后重放旧事件或再次开启范围不会复活此前已撤回的历史内容。
- **关联细粒度规范**：`INV-001`、`INV-003`、`KERNEL-065`、`CHAT-045`、`CHAT-046`、`MIND-002`、`MIND-004`、`MIND-025`、`MIND-035`、`MIND-039`、`MIND-041`。
- **验收证据**：`Integration` `../chrona-module-mind/integration/mind-runtime.bun.test.ts`（`[MIND-004]`、`[MIND-025]`）、`../chrona-module-chat/observation-scope.bun.test.ts`。补充 `Browser` [mind-consent.browser-test.ts](../../../chrona-module-web/integration/mind-consent.browser-test.ts)（E05，撤回原会话、清除已展示内容并保留未撤回会话的后续结算）。
- **竞态证据**：S10 `Integration` [mind-compaction-privacy-race.bun.test.ts](../../../chrona-module-mind/integration/mind-compaction-privacy-race.bun.test.ts)（`[JOURNEY-014]`）。真实 Chat 保留长历史，受控 Provider 使用摘要夹具并检查基线只选入三条有依据偏好。挂起 Mind 的 `before-agent-start` 响应，再通过 Chat 将原会话设为私密。内核复核 `scopeRevision`，拦住当前启动中的旧注入。另测 `mind.forget` 后的 Run、上下文快照和详情均无撤回正文，未撤回会话仍可用。

### `JOURNEY-015` 外部消息通道交代事项、审批与网页协同

- **前置条件 (Given)**：QQ 网关应用已配置凭据并与当前工作区 owner 完成一次性挑战绑定，Chat 与 Notify 已启用。
- **主流程步骤**：
  1. **When**：已绑定 owner 在私聊直接发送需求或图片（无需命令前缀）。**Then**：消息关联固定 Chat 会话推进；慢任务先回等待提示再推结果，网页打开同一会话可见完整上下文与产物入口。
  2. **When**：后台产生待决定审批并经 Notify 推送至私聊。**Then**：owner 可在私聊直接点击单次批准/拒绝（或文本指令）完成决议，该命令不混入普通聊天消息。
- **异常 / 边界表现**：未绑定陌生人消息被拦截且不触达 Chat；被动回复窗口过期或重启后结果自动转入 Notify outbox；平台回执丢失标为 `outcome-unknown`，不静默重复发送；`/new` 切换新会话不影响原在途消息回推。
- **关联细粒度规范**：`INV-001`、`INV-002`、`INV-010`、`QQ-002`、`QQ-003`、`QQ-006`、`QQ-007`、`QQ-011`、`QQ-014`、`QQ-017`、`NOTIFY-014`、`WEB-013`。
- **验收证据**：`Integration` `../chrona-module-qq/integration/qq-loopback.bun.test.ts`（`[QQ-007]`、`[QQ-014]`、`[QQ-017]`）、`../chrona-module-qq/integration/builtin-qq-bot.bun.test.ts`。
- **竞态证据**：S8 `Integration` [qq-web-dual-approval.bun.test.ts](../../../chrona-module-qq/integration/qq-web-dual-approval.bun.test.ts)（`[JOURNEY-015]`）。受控 QQ 通道与真实 Web Today 指向同一 Chat 会话及审批。审批开放时并发提交相反决定，分别验证 QQ 和 Web 先到，各产生一个胜出决定、一次效果及一个 `conflict`。结算后再发送迟到文本指令返回 `missing`，效果计数保持不变。被动窗口过期后的原交付经 Notify outbox 只投递一次。

### `JOURNEY-016` 持续目标自治推进、独立验收与工作台协同

- **前置条件 (Given)**：Chat、Mind、Author、Notify 与 Web 已激活。owner 在原会话交代一个跨周期目标并给出可核实的完成条件，相关来源已授权。
- **主流程步骤**
  1. Mind 从原话产生候选，由独立准入角色实读原始证据并接受后建立单一持续目标。后台跨周期推进，工作台与原会话可见同一目标和当前进展。
  2. 后台按精确合同调用受审工具并准备 Author 候选。一次性写审批进入等待，owner 可在工作台决定并核对原回执，候选仅由显式提交进入 Author。
  3. 后台交付产物后，独立终态验收实际读取产物并确认满足完成条件，目标才置 `done`。原会话能读取同一结论，通知按设置投递。点击「仍未解决」后以原 ID 重开并保留历史。
- **异常 / 边界表现**：审批被拒绝时零外部写。副作用或提交丢回执时仅以原 `key` 核对。候选获批或应用激活后仍可能未达标。旧 worker 的迟到结果不能覆盖新修订。
- **关联细粒度规范**：`INV-002`、`INV-010`、`INV-012`、`MIND-014`、`MIND-016`、`MIND-017`、`MIND-035`、`MIND-036`、`MIND-037`、`MIND-038`、`MIND-041`、`MIND-042`。
- **验收证据**：`Browser` [mind-workbench.browser-test.ts](../../../chrona-module-web/integration/mind-workbench.browser-test.ts)（`[JOURNEY-016]`，三种视口）。真实 Mind 工作台验证同一目标在受控交付回执显示精确版本已激活后仍待独立核验，验收 Run 实读产物后才完成，随后以原 ID 重开。`Integration` [mind-scenarios-learning.bun.test.ts](../../../chrona-module-mind/integration/mind-scenarios-learning.bun.test.ts)、[mind-scenarios-control.bun.test.ts](../../../chrona-module-mind/integration/mind-scenarios-control.bun.test.ts)、[mind-scenarios-applications.bun.test.ts](../../../chrona-module-mind/integration/mind-scenarios-applications.bun.test.ts) 和 [mind-scenarios-delivery.bun.test.ts](../../../chrona-module-mind/integration/mind-scenarios-delivery.bun.test.ts) 覆盖双盲准入、修订围栏、受审工具和真实 Author 交付，使用确定性角色 Provider。

### `JOURNEY-017` 不可信外部内容隔离预览与跨协议受控写操作

- **前置条件 (Given)**：Mail、MCP、File Viewer、Mermaid、Kernel 和 Web 已接通。受控邮件与外部请求夹具包含正文、附件、外链资源、复杂富文本和图表，使用可追踪的合成凭据及外联探针。
- **主流程步骤**
  1. 拉取邮件与外部入口内容，从 Web 打开安全预览。验证允许的文字、附件和图表可读。沙箱与 CSP 阻止主动内容及外链资源加载，外联探针记录零请求且预览保持只读。
  2. 发起服务端草稿变更或 MCP 受控调用，核对当前目标版本及精确工具合同。需要审批的动作只在单次审批获准后执行，入口无法完成审批时明确拒绝。注入写入回执丢失后，恢复仅按原请求 `key` 对账。
- **异常 / 边界表现**：陈旧或缺失合同、未获授权和过期审批均拒绝写入。未知草稿追加不删除旧稿也不重复追加。成功和失败路径均从工具结果、转录、错误与日志核对凭据值已脱敏。
- **关联细粒度规范**：`INV-001`、`INV-002`、`INV-004`、`INV-010`、`MAIL-012`、`MAIL-016`、`MCP-007`、`MCP-008`、`WEB-036`、`WEB-047`。
- **验收证据**：S9 `Browser` [external-isolation-gated-write.browser-test.ts](../../../chrona-module-web/integration/external-isolation-gated-write.browser-test.ts)（`[JOURNEY-017]`）。使用受控邮件服务、外联探针及 MCP 写入目标，验证邮件、文件与 Mermaid 预览零外联、零业务写入。过期合同或缺失授权拒绝，单次审批后核对一次写入，丢回复按原 `key` 核对。检查已观察到的结果、转录和日志中合成凭据均已脱敏。

### `JOURNEY-018` 用 Git 管理应用开发、官方更新与回滚

- **状态** `implemented`
- **前置条件 (Given)**：用户可管理应用。获准的提交者可导入本地 Git 提交。宿主可为精确提交登记上游。商店也可依据固定目录来源与精确安装回执核实自身的官方来源关联。
- **主流程步骤**：
  1. 新建应用时，Agent 可在应用的持久 Git 工作区开发，也可从自选目录导入成果并提交。官方安装保留上游关联，用户之后可在应用仓库中提交自己的修改。
  2. 在持久工作区用 `git fetch upstream` 更新上游引用，用 `git status` 和 `git log` 查看本地改动与提交关系。应用已知的官方来源在本地修改后仍保留。可以安全快进时按目标提交更新，有分叉时由用户或 Agent 使用 Git 合并，再选定提交安装。
  3. Chrona 按选中的提交准备运行文件，通过检查和所需审批后激活，并在安装历史记录该提交。用户可用 `modules.rollback` 选择历史提交，也可在另一台受支持的机器用同一提交重新构建及安装。
- **异常 / 边界表现**：检查更新无需为计算整包指纹而下载、展开每个发行包。存在冲突或未提交改动时保留用户工作。构建、检查或审批失败时保留当前版本和数据。丢失结果时可核对原提交回执。
- **关联细粒度规范**：`KERNEL-194`、`KERNEL-195`、`KERNEL-196`、`KERNEL-197`、`KERNEL-198`。
- **验收证据**：`Integration` [module-git-install.bun.test.ts](../../packages/kernel/src/modules/module-git-install.bun.test.ts) 覆盖指定提交、旧材料接入、本地分支与工作区保留、实际合并冲突及解决后安装、启动失败和清理旧产物后回滚。`Browser` [store.browser-test.ts](../../../chrona-module-store/integration/store.browser-test.ts) 使用受控上游验证官方安装、快进、无预置来源记录的商店自更新、重启后沿用原请求键，以及本地分叉拦截。Author 在隔离内核中通过真实 SDK 验证了外部 checkout 与 bare repo 导入。跨平台安装仍待验收。

### `JOURNEY-019` 统一应用中心管理全量应用、私有/自定义远程更新与一键发布到 GitHub

- **状态** `implemented`
- **前置条件 (Given)**：owner 已登录 Web 工作台，`chrona-module-web` 与 `chrona-module-store` 已启用；宿主机若未预装系统 `git`，Chrona 启动时已自动备齐便携 `git`；涉及私有仓库或发布到 GitHub 时，owner 已通过 Chrona 声明式设置配置由 `secrets` 托管的 GitHub 凭据。
- **主流程步骤**：
  1. **When**：owner 打开 `/apps`，在「我的应用」与「发现」（`apps.tab` 槽位）之间切换。**Then**：所有已安装应用（官方与自建）使用统一卡片展示运行/打开入口、来源徽标（`官方` / `GitHub · 私有` / `GitHub · 公开` / `自定义远程` / `仅本地`）与 Git 同步状态；「发现」页展示官方目录并提供「从 Git URL 安装」入口，无重复入口与双层标题。
  2. **When**：owner 点击「检查更新」并对有上游更新的应用申请更新。**Then**：通过受控临时认证拉取远端引用，提供提交说明和差异。Chrona 对精确 commit 执行准入、构建检查与持有人审批，再激活新版本。
  3. **When**：owner 预览干净工作区的已批准提交并确认上传或推送。**Then**：本地应用可创建 GitHub 仓库（默认私有）并绑定 `origin`，已有 GitHub 仓库的应用可快进推送。其他设备可凭相应访问权限通过该 Git URL 安装。
- **异常 / 边界表现**：未配置 GitHub 凭据时明确提示先在设置中授权，不静默回退到宿主机 `.gitconfig` 或触发交互式密码提示；凭据仅在单次命令内存/临时注入，绝不写入 `.git/config`、日志、错误提示或 prompt；上游分叉或存在未提交改动时保留本地工作并引导对比/合并；推送范围严格限定为应用源码仓，不包含 `platform/data` 与 `secrets`；三档视口、深浅色与中英文均无横向溢出。
- **关联细粒度规范**：`INV-001`、`INV-002`、`INV-004`、`INV-022`、`HOST-041`、`KERNEL-194`、`KERNEL-195`、`WEB-041`、`WEB-063`、`WEB-064`、`WEB-065`、`STORE-014`、`STORE-015`、`STORE-016`。
- **验收证据**：`HOST-041` CLI 测试及 Linux x64 真实便携 Git 验证。Store 浏览器旅程使用模拟 GitHub API 和真实 Git 仓库，覆盖公开仓库安装、审批更新和快进推送，创建私有仓库及另一个隔离 Chrona 实例的安装，以及深浅色、中英文和三档视口。

## 场景测试分批实施路线（Agent 执行蓝图）

- **阶段 A（主仓底座全链路，仅 `Chrona`）**。落地 S1 `KERNEL-181` 五角色编排与中断对账、S2 `REL-011` 存量升级与 CLI 救援、S3 `KERNEL-182` 长流、受监督子进程与热切换/排空竞态。
- **阶段 B（Mind 核心状态机，联动 Chat 与 Notify）**。优先修复 `MIND-030`、`MIND-031`。用真实 Kernel 和 SDK 子进程实现第 1 层 M1–M6（`MIND-035`–`MIND-040`），在相应断言通过后将覆盖的 Mind `implemented` 条目标为 `tested`。
- **阶段 C（Web 浏览器端到端）**。Mind 第 2 层 `MIND-041`–`MIND-042`、`JOURNEY-016` 与 S4–S7 已接入 Playwright，证据见各条目。`WEB-061` 记录归档 `memory-local` 浏览器套件切换至 Mind 工作台。
- **阶段 D（真实模型语义与跨协议边界）**。S8–S10 的证据见 `JOURNEY-015`、`JOURNEY-017`、`JOURNEY-014`。Mind 第 3 层 `MIND-043`–`MIND-045` 已有离线评测回放，真实模型验收待运行。
