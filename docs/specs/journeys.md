# 端到端核心用户旅程（E2E User Journeys）

> **说明**：本表描述用户视角下跨模块串联的核心主线，用于指导 E2E、Browser 和 Manual 验收。单个模块的行为归各自预期表现表。规范见 [预期表现表规范](README.md)。

- **前缀**：`JOURNEY`
- **依据文档**：[PRODUCT.md](../../PRODUCT.md)、[steward-goals.md](../zh/steward-goals.md)、[kernel-api-design.md](../zh/kernel-api-design.md)
- **最近核对**：`2026-12-05`（Chrona commit: `0b56dc87`，含当前工作树及兄弟应用目录）

`tested` 标注现有自动化断言覆盖的旅程边界，证据列注明受控 Provider、通道或应用夹具。`planned` 条目为产品目标，组件证据仅用于定位已有能力。路径以 Chrona 根目录为准。

---

## 旅程总览

| ID | 旅程名称 | 涉及模块 / 边界 | 核心验收目标 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `JOURNEY-001` | 交代一次性工作并查看成果 | `WEB` / `CHAT` / `KERNEL` / `FILES` | 以自然语言交代开放式调研，得到有依据的成果及直达入口 | `E2E` 待补 | `planned` |
| `JOURNEY-002` | 持续关注、中断恢复与人工纠正 | `CHAT` / `KERNEL` / `NOTIFY` | 用自然语言开始、调整、暂停和结束同一项持续工作 | `E2E` 待补 | `planned` |
| `JOURNEY-003` | 处理一次具体决定 | `KERNEL` / 申请应用 / owner 入口 | 查看待决定事项，为原请求作决定，并交付一次固定结果 | `Integration` `packages/kernel/src/modules/module-requests.bun.test.ts`、`packages/kernel/src/kernel-api.bun.test.ts` | `tested` |
| `JOURNEY-004` | 恢复原对话中的中断执行 | `CHAT` / `KERNEL` / Provider | 回到同一对话，保留旧消息、草稿及未确认操作，实现安全接续 | `Browser` [chat-recovery.browser-test.ts](../../../chrona-module-web/integration/chat-recovery.browser-test.ts)；`Integration` [reconcile.bun.test.ts](../../../chrona-module-chat/reconcile.bun.test.ts)（`[JOURNEY-004]`） | `tested` |
| `JOURNEY-005` | 回到工作台查看变化和待办 | `WEB` / `KERNEL` / `CHAT` / `NOTIFY` | 在今日页定位待决定事项、故障、已达通知及可继续会话 | `Browser` [chat-recovery.browser-test.ts](../../../chrona-module-web/integration/chat-recovery.browser-test.ts)、[react-pages-browser.bun.test.ts](../../../chrona-module-web/react-pages-browser.bun.test.ts)（`[JOURNEY-005]`） | `tested` |
| `JOURNEY-006` | 提交精确应用材料并升级或恢复版本 | `AUTHOR` / `KERNEL` / `HOST` | 查询原提交结果，确认版本和数据影响，恢复到指定已批准版本 | `Integration` `../chrona-module-author/integration/author-runtime.bun.test.ts` | `tested` |
| `JOURNEY-007` | 通知消费中断后安全恢复投递 | `KERNEL` / `NOTIFY` / 通知通道 | 确认回复丢失后只送达一次，撤回后抑制尚未发出的通知 | `Integration` `packages/kernel/src/notification-facts.bun.test.ts`、`../chrona-module-notify/integration/notify-facts.bun.test.ts` | `tested` |
| `JOURNEY-008` | 网页入口无法使用时从命令行恢复 | `CLI` / `DB` / `KERNEL` / listener 应用 | 诊断本地服务，选择已批准版本，重启后恢复可用入口 | `Browser` [initial-installation.browser-test.ts](../../../chrona-module-web/integration/initial-installation.browser-test.ts)；`Integration` `apps/cli/src/admin.bun.test.ts`（`[JOURNEY-008]`） | `tested` |
| `JOURNEY-009` | 简单问题直接回答 | `CHAT` / `KERNEL` / Provider | 在会话内直接完成一次简单问答，保持应用、文件和后台事项不变 | `E2E` 待补 | `planned` |
| `JOURNEY-010` | 回到原会话修订已交付成果 | `CHAT` / `KERNEL` / `FILES` | 一次纠正落到原事项及同一成果，并能读到新版本 | `E2E` 待补 | `planned` |

---

## 旅程详情

### `JOURNEY-001` 交代一次性工作并查看成果

- **前置条件 (Given)**：owner 已登录本地工作台，Chat、Files 和可用 Provider 已启用，有一项需要查证并保存成果的开放式任务。
- **主流程步骤**：
  1. **When**：用户在会话中自然描述目标及交付要求。**Then**：会话保留原话并反馈任务受理，耗时任务出现处理中状态。
  2. **When**：Agent 查证来源并完成调研。**Then**：回复给出结论和可核查来源，成果保存在 Files，回复提供可打开的直达入口。
  3. **When**：用户离开后重新打开工作台并进入原会话。**Then**：可定位完成的事项并打开已保存成果，工作台区分已完成及仍待处理的事项。
- **异常 / 边界表现**：来源不可用时标明未核实的部分并给出可用的部分结果。需要修改外部状态时显示待决定事项。执行或外部投递结果未知时保留原任务及回执，显示待核对，不重复执行。
- **关联细粒度规范**：`INV-002`、`INV-010`、`INV-012`。
- **验收证据**：`E2E` 待覆盖从未预设的调研需求到重开后阅读成果的完整链路。`../chrona-module-chat/file-links.bun.test.ts`（文件链接和源行）、`../chrona-module-files/integration/files-runtime.bun.test.ts`（已保存文件的重启恢复）覆盖组件边界。

### `JOURNEY-002` 持续关注、中断恢复与人工纠正

- **前置条件 (Given)**：owner 有一个可定期查证的对象，来源与通知均已授权。
- **主流程步骤**：
  1. **When**：用户在对话提出持续关注要求并补充判断条件。**Then**：在原事项保留目标、条件和下次检查安排。
  2. **When**：到期检查发现符合条件的变化。**Then**：用户收到包含事实、重要性及下一步的通知，可返回原事项查看依据。
  3. **When**：用户自然语言修改条件、暂停或结束。**Then**：原事项反映最新设置，之后的检查按新设置进行，结束后停止未来检查。
- **异常 / 边界表现**：服务恢复合并错过的周期，避免补发一串相同通知。无法读取来源时说明覆盖缺口。结果未知保留原回执供核对，停止未确认时显示该状态。用户已经确认撤回的待发通知不再发送。
- **关联细粒度规范**：`INV-010`、`INV-012`、`INV-014`、`INV-020`。
- **验收证据**：`E2E` 待覆盖自然语言发起与纠正、真实唤醒、重启、通知和结束。`packages/kernel/src/kernel-api.bun.test.ts`（错过唤醒合并和取消）、`../chrona-module-notify/integration/notify-facts.bun.test.ts`（确认丢回复与撤回）覆盖分段行为。

### `JOURNEY-003` 处理一次具体决定

- **前置条件 (Given)**：活跃应用获准请求决定，owner 可查看和处理待办。
- **主流程步骤**：
  1. **When**：应用为具体操作提出请求。**Then**：owner 可读到待决定事项、描述和预览，原请求保持等待。
  2. **When**：owner 批准或拒绝该事项。**Then**：原请求取得对应决定，待办关闭，申请应用收到一次可关联的结束通知。
- **异常 / 边界表现**：重复原决定不重复交付，翻转已作决定返回 `conflict`。过期请求拒绝迟到批准，按原回执显示已结束。处理新事项仍要独立作决定。
- **关联细粒度规范**：`INV-002`、`INV-015`。
- **验收证据**：`Integration` `packages/kernel/src/modules/module-requests.bun.test.ts`（一次批准、过期、固定结果交付，使用应用对端夹具）、`packages/kernel/src/kernel-api.bun.test.ts`（重复原决定和反向冲突）。

### `JOURNEY-004` 恢复原对话中的中断执行

- **前置条件 (Given)**：已有含草稿及进行中执行的会话，owner 可以重新打开该会话。
- **主流程步骤**：
  1. **When**：对话离开前积累了部分输出，随后用户重新打开。**Then**：保留原用户消息和草稿，读取可用的原执行输出及状态。
  2. **When**：收到原执行终态。**Then**：按原会话合入结果和可读历史，重复读取不会产生第二条已完成记录。
- **异常 / 边界表现**：读取错误时保留草稿及原停止请求。停止未确认继续可见，普通读取不重发未知命令。旧响应迟到不会覆盖新的执行或回退现有读取位置。
- **关联细粒度规范**：`INV-010`、`INV-012`、`INV-013`。
- **验收证据**：`Browser` [chat-recovery.browser-test.ts](../../../chrona-module-web/integration/chat-recovery.browser-test.ts) 在三种视口使用真实 Web、Chat 和内核，验证重开、保留草稿及恢复原回执。`Integration` [reconcile.bun.test.ts](../../../chrona-module-chat/reconcile.bun.test.ts) 验证读取失败保留并发草稿及停止状态、读取不重放、迟到响应不回退和终态只归档一次。两组用例均使用 Provider 夹具。

### `JOURNEY-005` 回到工作台查看变化和待办

- **前置条件 (Given)**：owner 重新登录运行中的实例，实例有待决定事项、应用故障、通知或可接续会话。
- **主流程步骤**：
  1. **When**：用户进入今日页。**Then**：页面给出待决定事项、故障和最近通知，提供原会话的接续入口。
  2. **When**：用户打开待决定事项或选择接续会话。**Then**：进入所选事项或会话，可查看现状与下一步。
- **异常 / 边界表现**：数据加载中保留查询反馈。无待处理事项时显示空态。通知来源不可用时保留其余可用信息，Provider 不可用显示明确告警。打开已处理的审批链接时显示事项已处理或不在当前待决定列表。
- **关联细粒度规范**：`INV-002`、`INV-020`。
- **验收证据**：`Browser` [chat-recovery.browser-test.ts](../../../chrona-module-web/integration/chat-recovery.browser-test.ts)（`[JOURNEY-005]`，真实 Web、kernel、Chat 与 Notify，使用合成 Provider 和持久诊断夹具，在 `1440×900`、`1024×768`、`390×844` 核对审批、诊断、通知与原会话入口及无横向滚动；覆盖空态、打开并处理审批、接续会话、可选来源及 Provider 不可用）。[react-pages-browser.bun.test.ts](../../../chrona-module-web/react-pages-browser.bun.test.ts) 补充独立加载、查询失败与空态。

### `JOURNEY-006` 提交精确应用材料并升级或恢复版本

- **前置条件 (Given)**：Author 已安装，有可导出的精确材料，owner 有生命周期管理权限。
- **主流程步骤**：
  1. **When**：通过 Author 固定并提交所选材料。**Then**：提交回执关联材料摘要，owner 可查看需要决定的精确版本。
  2. **When**：owner 批准涉及已有数据迁移的升级。**Then**：上线的是审批所指版本，迁移结果可由应用读取。
  3. **When**：owner 选择批准恢复到原版本及原数据。**Then**：原版本及数据可读，回执区分曾获批准的版本和当前所选版本。
- **异常 / 边界表现**：提交回复丢失时按原 key 取得原回执。修改摘要后重用 key 返回 `conflict`。缺少依赖或迁移中断时，候选被拒绝、旧版本材料及数据仍可用。
- **关联细粒度规范**：`INV-002`、`INV-010`、`INV-022`。
- **验收证据**：`Integration` `../chrona-module-author/integration/author-runtime.bun.test.ts`（`Author stages exact Git workspace bytes, replays fixed receipts, and preserves app data across native lifecycle`，走原生 SDK、临时实例和应用夹具）。

### `JOURNEY-007` 通知消费中断后安全恢复投递

- **前置条件 (Given)**：已选定事实消费者，存在一条应投递事实及已配置的通道。
- **主流程步骤**：
  1. **When**：消费者读取事实并持久保存，确认回复丢失后重启。**Then**：恢复时保留原事实，不先发送；原确认核对完成后提交一次通道投递。
  2. **When**：再次收到相同事实或重复通道回执。**Then**：只有原通知及其一次送达结论。
- **异常 / 边界表现**：恢复前发现撤回则压制未发通知。若通道稍后确认此前已送达，保留实际结果，不再发送。切换事实消费者时，旧消费者不确认新选择下的事实。
- **关联细粒度规范**：`INV-010`、`INV-020`。
- **验收证据**：`Integration` `packages/kernel/src/notification-facts.bun.test.ts`（lost ack、换消费者、撤回）、`../chrona-module-notify/integration/notify-facts.bun.test.ts`（丢回复恢复、撤回和晚回执，使用受控通道）。原确认回执在提交中断后是否必定落为 `unknown` 仍有 TODO，现有恢复用例接受 `running` 或 `unknown`。

### `JOURNEY-008` 网页入口无法使用时从命令行恢复

- **前置条件 (Given)**：网页入口应用异常，owner 有本机 CLI 访问权，且保留一个已批准可选择的版本。
- **主流程步骤**：
  1. **When**：owner 运行 `chrona doctor` 检查本地实例。**Then**：CLI 输出数据库完整性与运行锁等诊断，失败项可辨识。
  2. **When**：运行服务停下后，owner 经 `chrona admin` 选择已批准的版本并启用应用，再启动服务。**Then**：应用按指定版本重新启用，工作台随入口应用重新上线。
- **异常 / 边界表现**：运行锁仍被占用时拒绝离线写入，未批准或缺失版本不可选，失败时保留原版本选择。畸形锁由诊断明确报告。
- **关联细粒度规范**：`INV-005`、`INV-021`、`INV-022`。
- **验收证据**：`Browser` [initial-installation.browser-test.ts](../../../chrona-module-web/integration/initial-installation.browser-test.ts)（`[JOURNEY-008]`，真实 CLI 与 Web，暂停入口后验证 HTTP 404、doctor、占锁、畸形锁、缺失版本拒绝、已批准版本恢复与重启后访问）；`Integration` `apps/cli/src/admin.bun.test.ts`（`[JOURNEY-008]`，待审批版本与缺失版本拒绝）。

### `JOURNEY-009` 简单问题直接回答

- **前置条件 (Given)**：对话与 Provider 可用，用户的问题可以就给定信息直接回答，无保存或自动化需求。
- **主流程步骤**：
  1. **When**：用户在对话中提出简单问题。**Then**：答案在原会话出现，文件、已启用应用和后台事项均保持原状。
- **异常 / 边界表现**：信息不足时只问影响结果的关键条件。Provider 不可用时显示失败或受阻原因，不把未回答的会话记为完成，也不自动建立后台工作。
- **关联细粒度规范**：`INV-003`、`INV-012`。
- **验收证据**：`E2E` 待补未预设问题集，核对可见回答以及会话外无新增文件、应用或后台事项。

### `JOURNEY-010` 回到原会话修订已交付成果

- **前置条件 (Given)**：原会话已交付一个可打开、有历史版本的成果。
- **主流程步骤**：
  1. **When**：用户在原会话说明成果哪里有误。**Then**：系统将纠正接在原事项，并在有权限时实际修订相应成果。
  2. **When**：用户再次打开成果。**Then**：可看到更新后的内容、保留的旧版本及会话里的改动说明。
- **异常 / 边界表现**：无法判断指代时澄清，写入冲突、授权不足或结果未知时显示待处理原因并保留原版可读。未知写入先按原回执核对，不静默重做。
- **关联细粒度规范**：`INV-002`、`INV-010`。
- **验收证据**：`E2E` 待补自然语言纠正到同一成果修订。`../chrona-module-files/integration/files-runtime.bun.test.ts` 覆盖文件历史、竞争写入和明确恢复。
