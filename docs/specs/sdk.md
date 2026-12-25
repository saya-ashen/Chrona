# SDK 与合同预期表现表

> **规范依据**：[预期表现表规范](README.md)。只描述对外可观测行为，后续测试标题引用 `[SDK-NNN]`。

- **模块 / 子系统**：`sdk`
- **仓库位置**：`packages/app-sdk`、`packages/contracts/src/steward`
- **ID 前缀**：`SDK`
- **最近核对**：`2026-12-07`（权限模型收口为 `uses` + `admin` + `agentCallable`，新增 `SDK-068`）

初版通过静态核对关联了既有自动化用例（`StaticRef`），是否已挂接 `[SDK-NNN]` 标签可通过 `bun run check:specs --filter SDK` 查看。`implemented` 表示找到实现而无对应的完整测试证据；`planned` 只用于有明确目标且当前源码仍有缺口的行为（跳过或 TODO 用例不计作测试覆盖）。无 `verified` 条目。

---

## 1. 职责范围与非目标

- **职责范围**：应用 SDK 调用、事件、宿主便利入口（`secret / token / exec / serve / invokeDelegated / self / paths / dependencies`）、预览和测试辅助，以及公开 wire、manifest、Agent 与材料合同。
- **明确非目标（Out of Scope）**：内核授权、审批、业务执行结果和真实进程生命周期由对应执行方保证。
- **入口依据**：[SDK 入口](../../packages/app-sdk/sdk.ts)、[测试辅助](../../packages/app-sdk/testing.ts)、[传输](../../packages/app-sdk/transport.ts)、[进程](../../packages/app-sdk/process.ts)、[合同导出](../../packages/contracts/src/steward/index.ts)。

---

## 2. 核心功能预期表现表

### 2.1 SDK 调用、分页、宿主绑定与便利接口（`packages/app-sdk`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `SDK-079` | 作者用 `defineModule` 声明工具 | `defineHandlers<typeof config>` | 由工具、设置与存储声明推断参数、返回值和资源名；`agent` 为 `default`、`explicit` 或 `never` | 拒绝类型不符、旧 Agent 布尔字段、未声明资源及未授权执行源码 | `Integration` [standard-build](../../packages/host/src/runtime/standard-build.bun.test.ts) `[SDK-079]` | `implemented` |
| `SDK-078` | Bun 模块启动时提供声明的重建函数 | `storage.prepareDerived` | 按来源顺序重建缺失或版本变化的派生目录；并发合并，重启复用，来源版本变化传递给下游 | 仅发布完整目录；失败可重试，不覆盖旧版，未准备不得读取；业务写入后增量更新由应用负责 | `Integration` [`[SDK-078]`](../../packages/host/src/runtime/script-sandbox.bun.test.ts) | `implemented` |
| `SDK-076` | 声明临时、缓存或派生资源 | 访问具名目录 | 临时及缓存随实例结束释放，派生数据按声明版本隔离 | 缺少宿主临时根时拒绝，派生来源不得成环或使用易失资源 | `Integration` [`[SDK-076]`](../../packages/host/src/runtime/script-sandbox.bun.test.ts) | `implemented` |
| `SDK-075` | 模块采用具名资源 | `storage.resource` | 宿主和 SDK 测试子进程按运行包传入资源声明，命名 KV、SQLite、Blob、文件树各自隔离，文件树须指定 data 或 content，只有前者可在私有数据迁移中使用 | 未声明、类型错配、越界或链接拒绝；trusted-local 仍有宿主权限 | `Integration` [`packages/app-sdk/storage.bun.test.ts`](../../packages/app-sdk/storage.bun.test.ts) `[SDK-075]` | `implemented` |
| `SDK-074` | 模块打开既有库、处理附件或执行离线升级 | chrona/storage | 具名库支持只读、整数与完整性校验，附件支持分块读写 | 不支持的版本、路径越界或不完整数据失败 | `Integration` storage.bun.test.ts | `implemented` |
| `SDK-073` | 应用有私有目录 | 通过 chrona/storage 读写 | SQLite、KV 和附件隔离并可重新打开 | 无目录或非法名称拒绝访问，查询缺失键不创建库 | `Unit` [存储测试](../../packages/app-sdk/storage.bun.test.ts) | `implemented` |
| `SDK-001` | 分页读取接口存在 nextCursor | readItems | 持续取页至 null cursor | 游标不前进时报错 | `Unit` ([`packages/app-sdk/helpers.bun.test.ts`](../../packages/app-sdk/helpers.bun.test.ts)，`readItems follows pages until null cursor and rejects non-advancing cursors`) | `tested` |
| `SDK-002` | 有空页与筛选条件 | readItems | 空页仍继续且保留筛选 | 长游标环报错 | `Unit` ([`packages/app-sdk/helpers.bun.test.ts`](../../packages/app-sdk/helpers.bun.test.ts)，`readItems preserves filters across empty pages and rejects a longer cursor cycle`) | `tested` |
| `SDK-003` | 声明的符号依赖已有实际绑定 | applicationCall | 解析为应用目标并保留回执 key | 参数里错误的 command-key 别名拒绝 | `Unit` ([`packages/app-sdk/helpers.bun.test.ts`](../../packages/app-sdk/helpers.bun.test.ts)，`applicationCall resolves symbolic dependencies, preserves receipt query keys and rejects command-key aliases in args`) | `tested` |
| `SDK-004` | 使用 SDK 测试替身 | async call / callStatus | 按原 key 及 ID 保留同一回执 | delivered unknown 结果也保留 | `Integration` ([`packages/app-sdk/testing.bun.test.ts`](../../packages/app-sdk/testing.bun.test.ts)，`testing preserves the original async receipt by key and ID, including delivered unknown results`) | `tested` |
| `SDK-005` | 并行 SDK 请求 | 接收 wire 回复或断连 | 按 ID 结算并映射错误 | 断连不自动重放 | `Integration` ([`packages/app-sdk/sdk-wire.bun.test.ts`](../../packages/app-sdk/sdk-wire.bun.test.ts)，`wire replies settle parallel calls by ID, map errors and never replay calls on disconnect`) | `tested` |
| `SDK-006` | 并发事件处理及嵌套调用 | chrona.on 与调用接口 | 保留跨 await 的事件调用归属 | 不把并发事件混为一个归属 | `Integration` ([`packages/host/src/module-sdk-agent.bun.test.ts`](../../packages/host/src/module-sdk-agent.bun.test.ts)，`SDK overlaps handlers and preserves nested call ownership across awaits`) | `tested` |
| `SDK-007` | 请求指定 expectedTarget 版本 | sync/async 应用调用 | 传递精确版本绑定 | 保留请求约束 | `Integration` ([`packages/host/src/module-sdk-agent.bun.test.ts`](../../packages/host/src/module-sdk-agent.bun.test.ts)，`SDK forwards exact expectedTarget versions for sync and async application calls`) | `tested` |
| `SDK-008` | Agent 使用同步入口 | 调用 admission/read/control | 保留原返回结构 | 普通应用名为 run 的工具仍支持 async | `Integration` ([`packages/host/src/module-sdk-agent.bun.test.ts`](../../packages/host/src/module-sdk-agent.bun.test.ts)，`real SDK preserves sync admission and read/control results, and async application targets named run`) | `tested` |
| `SDK-009` | Agent Run 调用 | 以 async 模式调用 Agent Run | SDK 在发送前以 invalid 拒绝 | 不调用 fixture 处理器 | `Integration` ([`packages/host/src/module-sdk-agent.bun.test.ts`](../../packages/host/src/module-sdk-agent.bun.test.ts)，`real SDK rejects Chat's async Agent-then-callStatus pattern before sending or invoking stubs`) | `tested` |
| `SDK-059` | 测试 host 收到不支持的异步 Agent 请求 | 处理调用 | 返回 invalid | 无论是否有 fixture stub 都不执行 | `Integration` ([`packages/host/src/module-sdk-agent.bun.test.ts`](../../packages/host/src/module-sdk-agent.bun.test.ts)，`testing host rejects raw async Agent requests before both default fixtures and explicit stubs`) | `tested` |
| `SDK-062` | 应用已声明凭据 | chrona.secret / chrona.token | 向 kernel 返回当前声明凭据或短时 token 的路由结果 | 未配置凭据返回 unavailable，授权失效需重新授权 | `Integration` ([`packages/app-sdk/sdk-wire.bun.test.ts`](../../packages/app-sdk/sdk-wire.bun.test.ts)，`[SDK-062]`) | `tested` |
| `SDK-063` | SDK 执行命令并提供 stdin 与输出上限 | chrona.exec | 输入送达，独立返回 stdout/stderr 和截断信息 | 交付凭据脱敏并保持监督 | `Integration` ([`packages/host/src/module-sdk-exec.bun.test.ts`](../../packages/host/src/module-sdk-exec.bun.test.ts)，`secret redaction, stdin and independent output limits survive supervision`) | `tested` |
| `SDK-064` | 应用声明 listener 并通过 SDK 启动 HTTP | chrona.serve | 应用 HTTP 请求通过宿主按[公网 HTTP 与应用入口](../../../chrona-design/architecture.md#公网-http-与应用入口)路由，获准入口保留应用客户端鉴权 | 宿主 API key 和传输身份不暴露给应用请求处理器 | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`generic listener preserves application authentication and replaces the transport token`) | `tested` |
| `SDK-065` | 已有合法工具委托 reference | chrona.invokeDelegated | 路由引用和原生 args，使用指定 key 或生成 key | 失败由路由调用返回 | `Integration` ([`packages/app-sdk/sdk-wire.bun.test.ts`](../../packages/app-sdk/sdk-wire.bun.test.ts)，`[SDK-065]`) | `tested` |
| `SDK-066` | 应用调用 SDK 读取身份及路径 | chrona.self / chrona.paths / chrona.dependencies | 返回宿主绑定的身份、目录和依赖映射 | 事件与 HTTP 请求在各自处理期间使用进入时的依赖映射 | `Integration` ([`packages/app-sdk/sdk-wire.bun.test.ts`](../../packages/app-sdk/sdk-wire.bun.test.ts)，`[SDK-066]` 含并发 HTTP 与事件) | `tested` |

### 2.2 传输帧协议、进程入口与类型检查生成（`transport` / `process` / `typecheck`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `SDK-010` | 任意合法 wire 帧 | 分块及合并传输 | 顺序和内容保留 | 不丢失或重复帧 | `Integration` ([`packages/app-sdk/transport.bun.test.ts`](../../packages/app-sdk/transport.bun.test.ts)，`generated legal wire frames survive byte splits and joins with no loss, duplication or reordering`) | `tested` |
| `SDK-011` | ACK 前有应用消息 | 完成握手、上报 readiness、断开 | ACK 后按序刷新 | HTTP readiness 仅一次，断连每端仅通知一次 | `Integration` ([`packages/app-sdk/transport.bun.test.ts`](../../packages/app-sdk/transport.bun.test.ts)，`pre-ACK sends flush in order, HTTP readiness is single-use, and disconnect fires once per side`) | `tested` |
| `SDK-012` | 有多字节消息及排队数据 | 检查传输上限 | 按 UTF-8 字节计算 | LF 不计入单帧长度 | `Integration` ([`packages/app-sdk/transport.bun.test.ts`](../../packages/app-sdk/transport.bun.test.ts)，`frame and pre-ACK queue limits use UTF-8 bytes and exclude LF from the frame size`) | `tested` |
| `SDK-013` | 握手响应不合法 | 完成握手 | 失败 | 待发应用消息丢弃且不写入连接 | `Integration` ([`packages/app-sdk/transport.bun.test.ts`](../../packages/app-sdk/transport.bun.test.ts)，`a malformed ready ACK drops queued application frames without writing them`) | `tested` |
| `SDK-014` | endpoint 或握手状态无效 | 建立通道 | 无法就绪 | 空闲 peer 有限等待 | `Integration` ([`packages/app-sdk/transport.bun.test.ts`](../../packages/app-sdk/transport.bun.test.ts)，`invalid endpoints, handshake limits and idle peers cannot establish readiness`) | `tested` |
| `SDK-015` | 显式入口声明 | 解析执行文件及参数 | 普通文件与独立 argv 参数边界保留 | 不将 argv 合并成 shell 命令 | `Unit` ([`packages/app-sdk/module-entry.bun.test.ts`](../../packages/app-sdk/module-entry.bun.test.ts)，`entry paths resolve regular files and explicit argv preserves argument boundaries`) | `tested` |
| `SDK-016` | 进程结束状态返回 | 检查 SDK 进程结果 | 仅完整后代退出证据允许释放 | 命令退出码不足以证明已停止 | `Unit` ([`packages/app-sdk/process.bun.test.ts`](../../packages/app-sdk/process.bun.test.ts)，`only complete descendant evidence permits release regardless of command status`) | `tested` |
| `SDK-017` | 无效进程参数或后端不可用 | 发起进程 | 明确拒绝 | 不启动命令 | `Unit` ([`packages/app-sdk/process.bun.test.ts`](../../packages/app-sdk/process.bun.test.ts)，`invalid process options and unsupported guardians fail before launch`) | `tested` |
| `SDK-060` | SDK 进程收到完整私有停止证据但输出管道仍打开 | 等待退出 | 完整退出证据保持有效 | 私有停止通道缺少完整证据时仍返回 unknown；Linux 条件用例 | `Integration` ([`packages/app-sdk/process.bun.test.ts`](../../packages/app-sdk/process.bun.test.ts)，`[SDK-060]`) | `tested` |
| `SDK-061` | 可用原生监督后端 | SDK 进程正常非零退出或取消 | 保留非零退出码和原生停止范围；Linux/Windows 验证后代清空，macOS 验证进程组停止 | 重复停止不破坏结果，未知停止拒绝；脱组进程不受 macOS 保证 | `Integration` ([`packages/app-sdk/process.bun.test.ts`](../../packages/app-sdk/process.bun.test.ts)，`native SDK process maps nonzero exit and cancellation to platform stop evidence`) | `tested` |
| `SDK-018` | 已生成 calls JSON | 生成 ChronaCalls 声明 | 保留接口、目标及属性名字 | 处理需转义的名字 | `Unit` ([`packages/app-sdk/typecheck/calls.bun.test.ts`](../../packages/app-sdk/typecheck/calls.bun.test.ts)，`calls JSON renders the existing ChronaCalls interface, escaping targets and properties`) | `tested` |
| `SDK-019` | 无效调用或无法读取写入文件 | 运行 calls 生成命令 | 非零退出并报告 | 缺 JSON、损坏 JSON 或写失败均明确拒绝 | `Unit` ([`packages/app-sdk/typecheck/calls.bun.test.ts`](../../packages/app-sdk/typecheck/calls.bun.test.ts)，`calls CLI reports usage, missing JSON, malformed JSON and write failures as nonzero`) | `tested` |
| `SDK-020` | 已有声明文件但新 JSON 不完整 | 生成声明 | 拒绝无效输入 | 保留已有声明 | `Unit` ([`packages/app-sdk/typecheck/calls.bun.test.ts`](../../packages/app-sdk/typecheck/calls.bun.test.ts)，`generated truncated JSON cannot replace the last declaration`) | `tested` |
| `SDK-021` | 对应用运行 SDK 类型检查 | check | 根据清单 `uses` 和 `admin` 重新生成应用及系统工具签名，并报告诊断 | 签名排除内核钩子和无权治理工具，类型检查拒绝不符合签名的调用 | `Unit` ([`packages/app-sdk/typecheck/calls.bun.test.ts`](../../packages/app-sdk/typecheck/calls.bun.test.ts)，`[SDK-021]`) | `tested` |

### 2.3 公开命名空间、Agent、Provider 与 Hook 合同（`packages/contracts`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `SDK-022` | 公共合同加载 | 读取命名空间词汇 | 七个注册服务的词汇一致 | 不增加其他公共命名空间 | `Unit` ([`packages/contracts/src/steward/public-boundary.bun.test.ts`](../../packages/contracts/src/steward/public-boundary.bun.test.ts)，`public kernel namespace vocabulary matches the seven registered services`) | `tested` |
| `SDK-023` | 公共包加载 | 读取导出 | 退役请求合同不再导出 | 旧消费者无该公开接口 | `Unit` ([`packages/contracts/src/steward/public-boundary.bun.test.ts`](../../packages/contracts/src/steward/public-boundary.bun.test.ts)，`retired request contracts are absent from the package exports`) | `tested` |
| `SDK-024` | Agent Run 参数可序列化 | JSON roundtrip | 保留默认与显式工具权限 | 两类权限输入保持区别 | `Unit` ([`packages/contracts/src/steward/agent-provider.bun.test.ts`](../../packages/contracts/src/steward/agent-provider.bun.test.ts)，`Agent Run defaults and explicit tool permissions survive a JSON round trip`) | `tested` |
| `SDK-025` | Agent 请求字段组合不合法 | 解析 | 拒绝错误角色、权限和 Provider endpoint 组合 | 不接受无效组合 | `Unit` ([`packages/contracts/src/steward/agent-provider.bun.test.ts`](../../packages/contracts/src/steward/agent-provider.bun.test.ts)，`Agent rejects invalid role, permission and Provider endpoint combinations`) | `tested` |
| `SDK-026` | Run 有版本绑定的工具 | JSON roundtrip | 保留每个绑定 | 不退化为无版本工具 | `Unit` ([`packages/contracts/src/steward/agent-provider.bun.test.ts`](../../packages/contracts/src/steward/agent-provider.bun.test.ts)，`Agent Run preserves each tool version binding through parsing and JSON`) | `tested` |
| `SDK-027` | Agent 进度、转录及终态数据 | 解析 read 合同 | 区分事件默认、转录游标和终态视图 | 保留各读取模式的约束 | `Unit` ([`packages/contracts/src/steward/agent-provider.bun.test.ts`](../../packages/contracts/src/steward/agent-provider.bun.test.ts)，`Agent read distinguishes event defaults, transcript cursors and terminal views`) | `tested` |
| `SDK-028` | Run 限额和工具回执 | JSON roundtrip | 保留显式边界和 unknown output | 不把 unknown 变成成功输出 | `Unit` ([`packages/contracts/src/steward/agent-provider.bun.test.ts`](../../packages/contracts/src/steward/agent-provider.bun.test.ts)，`hard limits and Run tool receipts preserve explicit boundaries and unknown output`) | `tested` |
| `SDK-029` | 合法 Hook 来源与贡献 | 解析并序列化 | JSON 值保留，重复解析一致 | 不丢结构 | `Unit` ([`packages/contracts/src/steward/agent-hook.bun.test.ts`](../../packages/contracts/src/steward/agent-hook.bun.test.ts)，`Hook sources and contributions preserve JSON values and parse idempotently`) | `tested` |
| `SDK-030` | Hook 字段及长度边界 | 解析 | 合法边界接受 | 非法字段拒绝 | `Unit` ([`packages/contracts/src/steward/agent-hook.bun.test.ts`](../../packages/contracts/src/steward/agent-hook.bun.test.ts)，`Hook wire contracts reject invalid fields and accept their exact length limits`) | `tested` |
| `SDK-031` | Provider 问题及答案依类型区分 | JSON roundtrip | 保留各类型字段 | 混用字段受判别约束 | `Unit` ([`packages/contracts/src/steward/provider.bun.test.ts`](../../packages/contracts/src/steward/provider.bun.test.ts)，`Provider questions and answers preserve discriminator-specific fields in JSON`) | `tested` |
| `SDK-032` | Provider 使用量 | 解析 | 非负安全整数可表达 | 拒绝负数、小数、无限及不安全计数 | `Unit` ([`packages/contracts/src/steward/provider.bun.test.ts`](../../packages/contracts/src/steward/provider.bun.test.ts)，`Provider usage cannot represent negative, fractional, infinite or unsafe counts`) | `tested` |
| `SDK-033` | runtime 事件与退出证据 | JSON roundtrip | 仅保留匹配类型的退出证据 | 类型不符拒绝 | `Unit` ([`packages/contracts/src/steward/local-runtime.bun.test.ts`](../../packages/contracts/src/steward/local-runtime.bun.test.ts)，`runtime events round-trip only exact stop evidence and matching discriminants`) | `tested` |
| `SDK-034` | runtime 转录数据 | 解析 | 保留模型输出 `messageId`、思考摘要标记及有界 `batchDetails`。Provider 可按转录顺序发出仅含摘要指纹的用户输入定位项。接受旧条目 | 拒绝混合变体、额外的批次字段及超量条目 | `Unit` ([`packages/contracts/src/steward/local-runtime.bun.test.ts`](../../packages/contracts/src/steward/local-runtime.bun.test.ts)，`[SDK-034]`) | `tested` |
| `SDK-070` | 工具在活动执行中提供部分输出 | 读取规范化转录 | 工具调用可携带 `output` 文本快照，正式工具结果仍单独配对 | 旧调用可省略 `output`，最终结果优先展示 | `Unit`、Provider 与 Chat 回归检查 | `implemented` |
| `SDK-069` | 工具调用或结果携带可选的版本 1 子代理投影 | 构造投影或解析转录、`agent.read` | 单个 `subagent` 字段保留稳定 ID，多个条目可共享 `batchId`。构造时裁剪显示文本和步骤，保留最近最多 30 条及裁剪前总数，投影 JSON 沿用 `SDK-034` 的 128 KiB UTF-8 字节预算 | 接受无投影的旧条目；运行时拒绝文本条目携带投影、非法深度（仅 1 至 2）、嵌套或额外字段、超限的投影，以及 Provider 投影携带 Chrona Run、会话或审批字段。Provider 清单可用精简的版本 1 投影形状声明输出 | `Unit` ([`packages/contracts/src/steward/subagent-projection.bun.test.ts`](../../packages/contracts/src/steward/subagent-projection.bun.test.ts)，`[SDK-069]`) | `tested` |

### 2.4 模块 Manifest、输入输出、材料版本与 Wire 消息合同（`packages/contracts`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `SDK-035` | 声明脚本简写或显式 native/interpreter 入口 | 解析 entry | 保留入口形式与 argv | 不混淆两种形式 | `Unit` ([`packages/contracts/src/steward/module-entry.bun.test.ts`](../../packages/contracts/src/steward/module-entry.bun.test.ts)，`module entries retain script shorthand and explicit native/interpreter argv`) | `tested` |
| `SDK-036` | 显式入口声明 | 解析 entry | 合法参数通过 | argv 过限或不合法路径及 runtime 拒绝 | `Unit` ([`packages/contracts/src/steward/module-entry.bun.test.ts`](../../packages/contracts/src/steward/module-entry.bun.test.ts)，`explicit entry validation bounds argv and rejects unsafe paths and runtime commands`) | `tested` |
| `SDK-037` | 有结构化参数合同 | 解析 | 数组、对象和嵌套 closed object 语义保留 | 不将结构值转换为字符串 | `Unit` ([`packages/contracts/src/steward/module-input.bun.test.ts`](../../packages/contracts/src/steward/module-input.bun.test.ts)，`structured parameters retain array/object shape and explicit nested closed-object semantics`) | `tested` |
| `SDK-038` | 参数合同不完整或深度超限 | 解析 | 合法结构可声明 | 缺 items、悬空 required 及超深拒绝 | `Unit` ([`packages/contracts/src/steward/module-input.bun.test.ts`](../../packages/contracts/src/steward/module-input.bun.test.ts)，`parameter schema rejects missing items, dangling required fields and excessive depth`) | `tested` |
| `SDK-039` | 多字段输入合同 | 校验 | 总输入预算覆盖所有属性 | 数值约束保留 | `Unit` ([`packages/contracts/src/steward/module-input.bun.test.ts`](../../packages/contracts/src/steward/module-input.bun.test.ts)，`input budgets cover all properties together and retain practical numeric constraints`) | `tested` |
| `SDK-040` | 已声明返回 JSON Schema | 验证返回值 | 嵌套记录及 union 得到验证 | 不符合合同的返回被拒绝 | `Unit` ([`packages/contracts/src/steward/module-output.bun.test.ts`](../../packages/contracts/src/steward/module-output.bun.test.ts)，`output contracts compile once and validate nested records and unions`) | `tested` |
| `SDK-041` | 返回合同处在大小边界 | 校验合同 | 上限等值合法，空 schema 保留一般 JSON | 超限拒绝 | `Unit` ([`packages/contracts/src/steward/module-output.bun.test.ts`](../../packages/contracts/src/steward/module-output.bun.test.ts)，`output contract size is inclusive and empty schemas round trip without narrowing JSON`) | `tested` |
| `SDK-042` | manifest 声明工具 | 解析 | 每个应用最多声明 64 个工具，每个工具必填 output 合同 | 超过 64 个工具或缺失 output 时拒绝 | `Unit` ([`packages/contracts/src/steward/module-output.bun.test.ts`](../../packages/contracts/src/steward/module-output.bun.test.ts)，`tool output is mandatory in strict manifests`)；`Unit` ([`packages/contracts/src/steward/module-manifest-boundary.bun.test.ts`](../../packages/contracts/src/steward/module-manifest-boundary.bun.test.ts)，`[SDK-042]`) | `tested` |
| `SDK-043` | manifest 声明 `uses` | 解析 | 原样保留精确工具 `<module>.<tool>`、整模块 `<module>.*` 与全通配 `"*"` | 非法通配格式（如 `*.tool`、`a.*.b`）与重复项拒绝；退役字段不推断授权 | `Unit` ([`packages/contracts/src/steward/module-manifest-boundary.bun.test.ts`](../../packages/contracts/src/steward/module-manifest-boundary.bun.test.ts)（`[SDK-043]`）) | `tested` |
| `SDK-044` | manifest 声明权限与交互字段 | 解析 | `admin` 可选布尔（默认 `false`，取代旧 8 个 `KERNEL_SCOPES`）；工具独立保留 `agentTool`、`policy` 与 `agentCallable` | 非布尔 `admin` 或非法工具策略组合（如 `readOnly: true` 且 `policy: "ask"`）拒绝 | `Unit` ([`packages/contracts/src/steward/module-manifest-boundary.bun.test.ts`](../../packages/contracts/src/steward/module-manifest-boundary.bun.test.ts)（`[SDK-044]`）) | `tested` |
| `SDK-045` | 凭据声明存在 OAuth endpoint | 校验 | 保留合法 HTTPS endpoint 和可选字段 | 不合法定义拒绝 | `Unit` ([`packages/contracts/src/steward/module-manifest-boundary.bun.test.ts`](../../packages/contracts/src/steward/module-manifest-boundary.bun.test.ts)，`manifest secret declarations accept bare HTTPS endpoints and preserve optional fields`) | `tested` |
| `SDK-046` | 声明 Agent 启动前 Hook | 校验 | 要求命名的 kernel-visible read-only 工具 | 无对应工具或声明不符拒绝 | `Unit` ([`packages/contracts/src/steward/module-manifest-boundary.bun.test.ts`](../../packages/contracts/src/steward/module-manifest-boundary.bun.test.ts)，`before-agent-start declarations require a named kernel-visible read-only tool`) | `tested` |
| `SDK-047` | manifest 含 listener、参数、模型和工具元数据 | 校验 | 各有效声明独立接受 | 各约束分别验证 | `Unit` ([`packages/contracts/src/steward/module-manifest-boundary.bun.test.ts`](../../packages/contracts/src/steward/module-manifest-boundary.bun.test.ts)，`manifest listener, parameter, model and tool metadata constraints are independent`) | `tested` |
| `SDK-048` | 固定材料记录 | JSON roundtrip | 保留路径、摘要、可执行位 | 不丢失精确材料身份 | `Unit` ([`packages/contracts/src/steward/module-material.bun.test.ts`](../../packages/contracts/src/steward/module-material.bun.test.ts)，`material preserves exact paths, digests and executable modes through JSON`) | `tested` |
| `SDK-049` | 材料记录不合法 | 解析 | 拒绝不合法元数据 | 路径或别名不合法也拒绝 | `Unit` ([`packages/contracts/src/steward/module-material.bun.test.ts`](../../packages/contracts/src/steward/module-material.bun.test.ts)，`material rejects aliases, unsafe paths and malformed artifact metadata`) | `tested` |
| `SDK-050` | 版本材料 identity | 解析 | 保留应用身份 | 退役 Git hash 拒绝 | `Unit` ([`packages/contracts/src/steward/module-version.bun.test.ts`](../../packages/contracts/src/steward/module-version.bun.test.ts)，`material versions preserve module identity and reject retired Git hashes`) | `tested` |
| `SDK-051` | 候选准入和固定材料 | 解析 | 区分新身份和升级 | 各自合同字段须匹配 | `Unit` ([`packages/contracts/src/steward/module-version.bun.test.ts`](../../packages/contracts/src/steward/module-version.bun.test.ts)，`candidate admission and fixed material distinguish new identities from upgrades`) | `tested` |
| `SDK-052` | 候选查询选择器 | 解析 | 仅准确选择器可用 | 多余字段拒绝 | `Unit` ([`packages/contracts/src/steward/module-version.bun.test.ts`](../../packages/contracts/src/steward/module-version.bun.test.ts)，`candidate checks accept only exact selectors with no extra fields`) | `tested` |
| `SDK-053` | 候选回执 | JSON roundtrip | 保留精确材料及审批身份 | 不用模糊版本替换 | `Unit` ([`packages/contracts/src/steward/module-version.bun.test.ts`](../../packages/contracts/src/steward/module-version.bun.test.ts)，`candidate receipts retain exact material and approval identity through JSON`) | `tested` |
| `SDK-054` | 审批与安装生命周期合同 | JSON roundtrip | 区分决定和结果证据 | 状态专属字段受到约束 | `Unit` ([`packages/contracts/src/steward/module-version.bun.test.ts`](../../packages/contracts/src/steward/module-version.bun.test.ts)，`approval and install lifecycle contracts distinguish decisions and outcome evidence`) | `tested` |
| `SDK-055` | 生命周期回执 | JSON roundtrip | 保留各状态允许的字段 | 混合状态字段拒绝 | `Unit` ([`packages/contracts/src/steward/kernel-api.bun.test.ts`](../../packages/contracts/src/steward/kernel-api.bun.test.ts)，`lifecycle receipts round-trip with the exact fields allowed by each status`) | `tested` |
| `SDK-056` | 发布 wire JSON | 验证应用消息 | 握手、HTTP origin 与应用消息符合合同 | 非法组合拒绝 | `Unit` ([`packages/contracts/src/steward/module-wire.bun.test.ts`](../../packages/contracts/src/steward/module-wire.bun.test.ts)，`committed wire JSON validates handshakes, HTTP origins and application messages`) | `tested` |
| `SDK-057` | wire call 参数 | 解析 | 默认值与 async 约束在投递前生效 | 不合法 dispatch 组合拒绝 | `Unit` ([`packages/contracts/src/steward/module-wire.bun.test.ts`](../../packages/contracts/src/steward/module-wire.bun.test.ts)，`wire call defaults and asynchronous dispatch constraints apply before delivery`) | `tested` |
| `SDK-058` | SDK 消息经过 JSON | 解析 | 已提交 wire 合同与消息验证一致 | 非法选择器拒绝 | `Unit` ([`packages/contracts/src/steward/module-wire.bun.test.ts`](../../packages/contracts/src/steward/module-wire.bun.test.ts)，`JSON message round trips agree with committed wire on valid and invalid selectors`) | `tested` |
| `SDK-067` | 工具清单声明用户 Agent 发现选项 | 解析 `module.json` | 内核和发行 JSON Schema 均接受省略 `agentTool` 或声明布尔值 | 拒绝非布尔值 | `Unit` ([`packages/contracts/src/steward/module-manifest-boundary.bun.test.ts`](../../packages/contracts/src/steward/module-manifest-boundary.bun.test.ts)，`[SDK-067]`) | `tested` |
| `SDK-068` | manifest 包含已退役的旧 `scopes` 字段 | 解析 `module.json` | 彻底拒绝旧 `scopes` 字段，仅接受 `admin` 与 `uses`，不保留兼容层 | 非法 `scopes` 值或混合非法字段均拒绝 | `Unit` ([`packages/contracts/src/steward/module-manifest-boundary.bun.test.ts`](../../packages/contracts/src/steward/module-manifest-boundary.bun.test.ts)（`[SDK-068]`）) | `tested` |

---

### 架构审计新增目标

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| `SDK-071` | 调用方启动或继续 Agent 会话 | 提交会话请求 | 省略 `content` 时正常运行，保留消息正文及 `attachments` 文件引用语义（[契约](../../../chrona-design/architecture.md#sdk-071)，审计 #12） | 启动和续接时携带旧 `content` 字段均拒绝，包含空数组；旧 MCP 记录的文件引用保存后仍可读取 | `Integration` [HTTP 会话合同](../../apps/server/src/__tests__/api/execution-workbench.bun.test.ts)；[MCP 兼容用例](../../../chrona-module-mcp/conversation-snapshot.bun.test.ts)；[MCP、Mind、QQ 回归](../../../.stage2-cli-probe.A2KxFdmR/final-business.log) | `tested` |
| `SDK-072` | Provider 通过自身原生插件服务会话 | 在同一会话连续运行两轮并变更工具授权和系统指令 | 各轮用原生 hook 获取当轮指令和工具权限，并延续已有对话（[契约](../../../chrona-design/architecture.md#sdk-072)，审计 #7、#11、#12） | 撤销工具不可调用；兼容升级延续原生会话，已完成 Run 仍绑定原版本；不兼容时拒绝续接 | Linux 真机：[Pi 同进程](../../../.stage2-cli-probe.A2KxFdmR/pi-two-turn-probe.log)及[冷恢复](../../../.stage2-cli-probe.A2KxFdmR/pi-cold-resume.log)、[Codex 卸载线程并恢复](../../../.stage2-cli-probe.A2KxFdmR/codex-plugin-approval-probe.log)、[Chat 批准升级后经内核和 Pi 续接](../../../.stage2-cli-probe.A2KxFdmR/chat-pi-upgrade.log)；[Chat 升级与旧 Run 权限夹具](../../../chrona-module-chat/host-agent.integration.test.ts)；[Antigravity 插件](../../../.stage2-cli-probe.A2KxFdmR/antigravity-release-plugin.log)及 [ACP、Remote 夹具](../../../.stage2-cli-probe.A2KxFdmR/final-native-modules.log)已检查，待验有凭据的 Antigravity 模型请求与其他平台的真实 CLI | `implemented` |

Antigravity 1.5.27 在新建空配置目录的复测中允许匿名 ACP 创建、关闭和恢复空会话，模型清单为云端模型。官方离线 OpenAI 兼容端点配置属于 Python SDK。当前 CLI 文档和 `agy acp --help` 未列出可供 Chrona ACP Provider 使用的免认证本地生成入口。[匿名 ACP 复测](../../../.stage2-cli-probe.A2KxFdmR/agy-anonymous-acp.log) · [CLI 能力核对](../../../.stage2-cli-probe.A2KxFdmR/agy-cli-capabilities.log) · [官方 ACP 文档](https://antigravity.google/docs/cli/acp/) · [官方 SDK 本地模型文档](https://antigravity.google/docs/sdk/local-models/)

## 3. 模块级不变量与状态转换

- SDK 请求按原 key 和目标身份恢复，断连结束等待且不自动重放（`SDK-003`、`SDK-005`）。
- 合同验证涵盖输入输出、明确版本和严格字段；业务执行及授权证据见 [内核](kernel.md)。
- **主要待补证据**：完整私有停止证据与输出管道生命周期的独立性已补 Linux 运行测试（`SDK-060`）；SDK 便利接口的独立入口调用与 Windows 原生进程均需补充运行证据。
- **关联全局不变量**：[系统不变量](invariants.md)。

---

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | `SDK-001` 至 `SDK-066` | 初版建立并按 SDK 运行时、传输/进程/类型生成、Agent/Hook 合同与模块材料/Wire 合同拆分二级子表。 |
| 2026-12-07 | `SDK-043`、`044`、`068` | manifest 合同收口为 `uses`（支持 `<module>.*`）+ `admin` 单开关 + `agentCallable`，新增 `SDK-068`（`planned`）。 |
