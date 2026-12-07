# 全局系统不变量（System Invariants）

> **说明**：本表定义系统公共边界必须维持的安全、授权、状态收敛和数据安全规则。
> 规范与编号规则见 [预期表现表规范](README.md)。产品依据见 [PRODUCT.md](../../PRODUCT.md)、[设计目标](../zh/steward-goals.md)及[内核公开 API 目标规范](../zh/kernel-api-design.md)。

- **前缀**：`INV`
- **归属**：Chrona 全系统（内核、宿主、CLI、应用公共边界）
- **最近核对**：`2026-12-07`（权限模型收口为 `uses` + `admin`，见 `INV-003`）

`tested` 标注现有自动化断言覆盖的不变量正反例（`StaticRef` 与 `[INV-NNN]` 标签分布见 `bun run check:specs --filter INV`）。测试路径相对于 Chrona 根目录，以 `../` 开头的路径指向同工作区独立应用。模板中的触发列包含 Given 和 When，表现列包含 Then 及异常与边界表现。

---

## 1. 安全、授权与凭据不变量

| ID | 不变量描述（必须始终成立） | 违背风险 / 保护对象 | 触发验证场景 (When) | 预期拦截 / 表现 (Then) | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `INV-001` | 已管理的凭据值不进入发给 Agent 的提示词。普通运行详情和日志中的已知凭据须脱敏 | 凭据和可诊断的运行信息 | **Given** 应用已保存凭据，Provider 失败诊断或日志对象含可识别凭据。**When** 开始受治理执行，继而读取失败详情或写日志 | **Then** 凭据通过受控交付面提供给获准应用，提示词不附带凭据。**异常 / 边界** 已知凭据脱敏，合法的历史正文和失败原因仍可读 | `Integration` `packages/kernel/src/agent/agent-provider-kernel.bun.test.ts`（`[INV-001]`，凭据交付、Provider 实际收到的请求、失败详情与诊断对象脱敏）、`apps/server/src/logger.bun.test.ts`（`[INV-001]`，验证实际日志输出）；`Unit` `packages/logging/src/redaction.bun.test.ts`（可识别凭据与循环错误）；`Integration` [`packages/kernel/src/workspace-files.bun.test.ts`](../../packages/kernel/src/workspace-files.bun.test.ts)（Agent 输入的应用归属及符号链接边界） | `tested` |
| `INV-002` | 一次批准只绑定原动作，版本升级不得扩大其权限 | 用户决定、已批准版本 | **Given** 已有待决定动作或绑定精确材料的版本审批。**When** 用户批准，随后重复决定、提交新动作或更换升级基线 | **Then** 原动作获得一次批准，重复原决定不再次触发外部回调。**异常 / 边界** 反向决定返回 `conflict`，新动作独立审批，过期或过时的候选不会借旧批准激活 | `Integration` `packages/kernel/src/modules/module-requests.bun.test.ts`（一次批准、过期）、`packages/kernel/src/modules/module-exact-release.bun.test.ts`（复查精确基线、禁止复用旧批准）、`packages/kernel/src/kernel-api.bun.test.ts`（重复和反向决定） | `tested` |
| `INV-003` | 授权以实际调用方及当前获批版本为准，业务参数不会授予调用权 | 调用身份、Run 归属、治理权限 | **Given** 已获准的 Agent 工具、普通应用及获批 `admin: true` 的管理应用。**When** 各方调用工具，或获准方在投递前被停用 | **Then** 工具事件关联已鉴别的来源及其实际 Run；所有跨工具调用受当前批准版本的 `uses` 声明约束，内核治理写操作另需获批的 `admin: true` 权限。**异常 / 边界** 普通调用参数不改变事件的调用方或 Run 归属，`uses: ["*"]` 不授予 `admin` 治理权限，未在 `uses` 声明或投递前停用均返回 `forbidden` 且设置保持原值 | `Integration` `packages/kernel/src/modules/module-call-run-provenance.bun.test.ts`（`selected Agent tool delivery`、`ordinary module wire calls`）、[`packages/kernel/src/kernel-api.bun.test.ts`](../../packages/kernel/src/kernel-api.bun.test.ts)（`[INV-003]`）；`Integration` ([`packages/kernel/src/workspace-files.bun.test.ts`](../../packages/kernel/src/workspace-files.bun.test.ts)，只有原应用可读取自身 contentRef) | `tested` |
| `INV-004` | 私密凭据读取由当前获批的应用声明约束，读取失败仍有脱敏诊断 | 凭据文件和授权范围 | **Given** 活跃获批应用声明了凭据。**When** 应用从凭据接口读取 | **Then** 读取用户保存的值，未保存时可取宿主默认值。**异常 / 边界** 非活跃版本和未声明的调用返回 `forbidden`。读取失败返回 `unavailable`，结构化日志保留来源及失败原因，异常文件不回退到宿主默认值 | `Integration` `packages/kernel/src/system/system-secrets.bun.test.ts`（`approved declarations read host defaults`、`declarations bind to workspace`、`host failure is sanitized`） | `tested` |
| `INV-005` | 显式不受支持的执行模式必须拒绝 | 启动时的信任边界 | **Given** 宿主按本地可信模型运行。**When** 启动时读取执行模式配置 | **Then** 默认配置和显式 `trusted-local` 选用同一 OS 用户权限。**异常 / 边界** 已退役的隔离模式或隔离程序设置给出配置错误，中止启动 | `Unit` `packages/host/src/runtime/module-runtime.bun.test.ts`（执行模式及旧隔离配置） | `tested` |

---

## 2. 状态机与外部副作用不变量

| ID | 不变量描述（必须始终成立） | 违背风险 / 保护对象 | 触发验证场景 (When) | 预期拦截 / 表现 (Then) | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `INV-010` | 丢回复后保留原调用的可查询身份，外部效果未知时不得猜测重放 | 重复外部副作用 | **Given** 同步应用调用携带固定目标和 key。**When** 请求结果已确认，或目标接到请求后连接中断 | **Then** 调用方按原目标和 key 核对结果，已确认结果保持原回执，重复提交不执行第二次。**异常 / 边界** 无结果证据返回 `unknown`，同 key 参数变化返回 `conflict`。调用方不换 key 猜测结果 | `Integration` `packages/kernel/src/kernel-api.bun.test.ts`（`keyed synchronous calls retain their result`）、`packages/kernel/src/modules/module-calls.bun.test.ts`（`sync lost replies persist unknown without proof`） | `tested` |
| `INV-011` | Run 确认终态后释放同上下文容量，受阻队头不会饿死可运行队尾 | 并发容量、排队任务进度 | **Given** 队头有同上下文执行中或停止未知的任务，另有可运行队尾。**When** 调度推进并接到原任务的终止证据 | **Then** 可运行队尾获得执行，原上下文在确认终态后允许下一次执行。**异常 / 边界** 停止未知期间仍保留原上下文占用，同一上下文前后台都不会并行 | `Integration` `packages/kernel/src/execution/v3-runtime.bun.test.ts`（`one session never runs two lanes concurrently`、`a long queue blocked by running and unknown Runs`）、`packages/kernel/src/execution/run-recovery.bun.test.ts`（`confirmed terminal Runs release foreground capacity`） | `tested` |
| `INV-012` | 停止请求与实际停止分别判定 | 取消、超时、重复执行 | **Given** 运行中任务收到取消请求或达到期限。**When** Provider 只回确认收到请求、暂时报空闲或停止观察失联 | **Then** 回执保持停止 `unknown`、执行仍占用原上下文。**异常 / 边界** 原执行取得退出证据后一次性收敛到取消或超时终态，重复结算保持同一结果 | `Integration` `packages/kernel/src/execution/run-recovery.bun.test.ts`（过期租约的 abort、Provider 空闲、取消与观察者失联交错） | `tested` |
| `INV-013` | 显式重试已确认失败的执行会产生新的尝试 | 执行身份和旧权限 | **Given** 上一次执行已失败且确认停止。**When** 应用明确发起一次新尝试 | **Then** 返回新 Run，并按新尝试授权。**异常 / 边界** 旧执行凭证失效。上一次若仍为停止未知，原上下文拒绝新尝试，不自动排入一次替代执行 | `Integration` `packages/kernel/src/execution/run-recovery.bun.test.ts`（`an explicit application retry`、`unknown Agent stop holds the context`） | `tested` |
| `INV-014` | 持久唤醒须有属主、节奏和失效边界 | 后台重复执行与跨应用公平性 | **Given** 活跃应用登记周期唤醒，另一应用也有已到期工作。**When** 系统处理跨多个周期的积压、取消或更换活动版本 | **Then** 错过的多次周期合并为一次，等待最短间隔的应用不阻塞其他应用。**异常 / 边界** 低于最短间隔返回 `invalid`，取消或过时版本不再发出旧事件，迟到结果不恢复已取消排程 | `Integration` `packages/kernel/src/kernel-api.bun.test.ts`（timer 归属、版本漂移、自取消、跨应用公平性） | `tested` |
| `INV-015` | 审批等待、决议与超时收敛到原请求 | 挂起任务、重复决定和等待容量 | **Given** 应用有待决定请求及独立的另一个请求。**When** 用户在等待建立前后作决定，或其中一个请求到达截止时间 | **Then** 决定归原回执，已决请求只交付一次结果。**异常 / 边界** 已过期请求拒绝迟到批准并结束等待，另一未决请求仍保持自己的待决定状态 | `Integration` `packages/kernel/src/modules/module-requests.bun.test.ts`（`approval $decision converges before or after waiting`、`a timed tool approval`、`settled approval delivers its fixed call_result`） | `tested` |
| `INV-016` | 有限模型补全遵守获准用量，晚回执与实时结算只记一次 | 模型预算与结果一致性 | **Given** 应用已获准一次受预算约束的模型补全。**When** 执行产生用量，或实时观察与恢复同时看到结果 | **Then** 请求按获准时限与 token 上限执行，重复结算保留一次结果和一次用量。**异常 / 边界** 超出输出上限显式失败，未报告用量仍标为未报告 | `Integration` `packages/kernel/src/agent/agent-provider-kernel.bun.test.ts`（`completion uses the same queue`）、`packages/kernel/src/agent/agent-completion-settlement.bun.test.ts`（output overrun、late recovery）、`packages/kernel/src/modules/module-model-budget.bun.test.ts`（`unreported usage remains explicit`） | `tested` |

---

## 3. 数据与恢复不变量

| ID | 不变量描述（必须始终成立） | 违背风险 / 保护对象 | 触发验证场景 (When) | 预期拦截 / 表现 (Then) | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `INV-020` | 通知事实先持久化、再确认、再投递，恢复时核对撤回 | 崩溃丢通知、重复通知、推送已撤回事项 | **Given** 唯一选定的活动应用有待消费事实。**When** 消费者重启、确认回复丢失，或投递前出现撤回 | **Then** 未确认事实仍可读取，已私有持久化的事实在核实确认后才可投递，重复事实只投递一次。**异常 / 边界** 过时消费者拒绝确认，已撤回且未发送的通知被压制，晚到的已送达回执仍如实保留 | `Integration` `packages/kernel/src/notification-facts.bun.test.ts`（lost ack、消费者失效、切换后撤回）、`../chrona-module-notify/integration/notify-facts.bun.test.ts`（lost ACK 跨日、后页撤回、晚回执） | `tested` |
| `INV-021` | 完整还原的数据库与私有数据目录保持同一次恢复的状态 | 数据一致性和运行中的数据目录 | **Given** 已有完整备份及当前数据，工作区进入整库恢复。**When** 整库恢复完成或在移除 WAL 旁文件后失败 | **Then** 成功时保留所选备份的数据库与私有目录。**异常 / 边界** 恢复失败时一并取回当前数据库（含 WAL 已提交的数据）和原目录，另一进程不能在恢复持锁时备份或还原 | `Integration` `packages/db/src/sqlite-backup-recovery.bun.test.ts`（提交后丢回复、进程竞争、WAL 恢复） | `tested` |
| `INV-022` | 授权和历史回执绑定应用身份，同名重装不接管旧请求 | 同名应用的新旧身份和历史结果 | **Given** 原应用拥有确定的调用回执。**When** 移除或停用原应用后以同名安装另一应用 | **Then** 新应用调用返回独立回执，按旧身份仍可查询获准可见的原回执。**异常 / 边界** 原版本审批不能删除当前应用，重装后原移除操作仍为已完成 | `Integration` `packages/kernel/src/kernel-api.bun.test.ts`（同名重装）、`packages/kernel/src/kernel-api-receipts.bun.test.ts`（旧版本移除审批、重启后同名重装） | `tested` |
