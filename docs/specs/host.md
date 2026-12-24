# 宿主预期表现表

> **规范依据**：[预期表现表规范](README.md)。只描述对外可观测行为，后续测试标题引用 `[HOST-NNN]`。

- **模块 / 子系统**：`host`
- **仓库位置**：`packages/host`（跨平台原生进程监督底座详见 [运行底座预期表现表](runtime-foundation.md)）
- **ID 前缀**：`HOST`
- **最近核对**：`2026-12-05`（HEAD: `e6e56709` + 当前工作树）

初版通过静态核对关联了既有自动化用例（`StaticRef`），是否已挂接 `[HOST-NNN]` 标签可通过 `bun run check:specs --filter HOST` 查看。`implemented` 表示找到实现而无对应的完整测试证据；`planned` 只用于有明确目标且当前源码仍有缺口的行为（跳过或 TODO 用例不计作测试覆盖）。无 `verified` 条目。

---

## 1. 职责范围与非目标

- **职责范围**：模块环境、进程监督、资源计量、材料依赖准备和开发预览。
- **明确非目标（Out of Scope）**：业务路由权限、审批和 Run 状态决策归 kernel；trusted-local 使用运行账号权限。

- **入口依据**：[宿主运行时](../../packages/host/src/runtime/module-runtime.ts)、[脚本与进程](../../packages/host/src/runtime/script-sandbox.ts)、[依赖](../../packages/host/src/packages/module-packages.ts)、[计量](../../packages/host/src/runtime/module-resources.ts)。

---

## 2. 核心功能预期表现表

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `HOST-001` | 配置数据目录或 SQLite 文件 | 选择宿主数据目录 | 优先非空显式目录，否则使用数据库所在目录 | 空白显式值不生效 | `Unit` ([`packages/host/src/runtime/module-runtime.bun.test.ts`](../../packages/host/src/runtime/module-runtime.bun.test.ts)，`data directory prefers a nonblank override and otherwise follows the SQLite file`) | `tested` |
| `HOST-002` | 启动宿主 | 解析运行模式 | 缺省与显式 trusted-local 可用 | 已移除的隔离配置明确失败 | `Unit` ([`packages/host/src/runtime/module-runtime.bun.test.ts`](../../packages/host/src/runtime/module-runtime.bun.test.ts)，`execution mode accepts defaults and rejects the removed configuration`) | `tested` |
| `HOST-003` | 发行包资源或显式 helper | 解析资源 | 发行包资源位置优先，helper 显式覆盖优先 | 发行资源缺失时不回退开发路径 | `Unit` ([`packages/host/src/runtime/module-runtime.bun.test.ts`](../../packages/host/src/runtime/module-runtime.bun.test.ts)，`resource resolution uses the packaged path even for an absent resource, and explicit helpers win`)；`Integration` ([`packages/host/src/runtime/module-packaged-helper.bun.test.ts`](../../packages/host/src/runtime/module-packaged-helper.bun.test.ts)，独立 cwd 的打包 helper) | `tested` |
| `HOST-004` | 进程监督后端可用或不可用 | 运行模块 | 可用后端启动模块；macOS confirmed process-group stop 可完成普通执行 | 缺失后端或未知停止拒绝；不以无监督进程替代，也不将进程组记录当作后代回执 | `Integration` ([`packages/host/src/runtime/script-sandbox-process.bun.test.ts`](../../packages/host/src/runtime/script-sandbox-process.bun.test.ts)，`missing native backend reports unavailable instead of silently launching unsupervised`) | `tested` |
| `HOST-005` | 应用进程已退出 | 观察退出 | 保存宿主控制的退出证据 | 不写入应用业务数据 | `Integration` ([`packages/host/src/runtime/script-sandbox-process.bun.test.ts`](../../packages/host/src/runtime/script-sandbox-process.bun.test.ts)，`application stop evidence stays outside business data`) | `tested` |
| `HOST-006` | 应用停止时仍有请求 | 停止并重启 | 原请求断开 | 原退出证据不能证明新一代应用已停止 | `Integration` ([`packages/host/src/runtime/script-sandbox-process.bun.test.ts`](../../packages/host/src/runtime/script-sandbox-process.bun.test.ts)，`a stopped application disconnects its in-flight request and cannot certify the replacement generation`) | `tested` |
| `HOST-007` | 进程监督者失联 | 等待脚本结果 | 以 unknown stop 拒绝 | 不返回成功脚本结果 | `Integration` ([`packages/host/src/runtime/script-sandbox-process.bun.test.ts`](../../packages/host/src/runtime/script-sandbox-process.bun.test.ts)，`guardian loss rejects with unknown stop instead of returning a successful script result`) | `tested` |
| `HOST-008` | helper 返回零退出码但没有停止证据 | 等待 exec | 拒绝结果 | 不据此确认子进程已停止 | `Integration` ([`packages/host/src/module-sdk-exec.bun.test.ts`](../../packages/host/src/module-sdk-exec.bun.test.ts)，`a helper exiting zero without stop evidence cannot produce success`) | `tested` |
| `HOST-009` | 命令正常结束且 code 127 | exec | 返回已完成命令及退出码 | 区分已退出的非零命令与未知停止 | `Integration` ([`packages/host/src/module-sdk-exec.bun.test.ts`](../../packages/host/src/module-sdk-exec.bun.test.ts)，`a command that intentionally exits 127 remains a completed command`) | `tested` |
| `HOST-010` | SDK 连接断开且有命令运行 | 停止 | 请求停止并等待原生监督范围内的进程 | 未确认退出前保持等待 | `Integration` ([`packages/host/src/module-sdk-exec.bun.test.ts`](../../packages/host/src/module-sdk-exec.bun.test.ts)，`IPC disconnect requests stop and waits for descendants`) | `tested` |
| `HOST-011` | exec 有 stdin 与输出上限 | 运行受监督命令 | stdin 生效，stdout/stderr 独立截断且脱敏 | 输出到达限制时维持监督 | `Integration` ([`packages/host/src/module-sdk-exec.bun.test.ts`](../../packages/host/src/module-sdk-exec.bun.test.ts)，`secret redaction, stdin and independent output limits survive supervision`)；`Integration` ([`packages/kernel/src/modules/module-exec.bun.test.ts`](../../packages/kernel/src/modules/module-exec.bun.test.ts)，标准输出和标准错误独立上限及凭据脱敏) | `tested` |
| `HOST-012` | 执行使用临时秘密文件 | 原生监督范围内的进程确认停止 | 清理文件 | 未知停止不提前移除；macOS 脱组进程不在监督范围 | `Integration` ([`packages/host/src/module-sdk-exec.bun.test.ts`](../../packages/host/src/module-sdk-exec.bun.test.ts)，`secret files are removed only after escaped descendants have stopped`) | `tested` |
| `HOST-013` | 上次运行留下只读 SDK | 本地启动 | 重装 SDK 可用于本次运行 | 能处理旧只读副本 | `Integration` ([`packages/host/src/runtime/script-sandbox.bun.test.ts`](../../packages/host/src/runtime/script-sandbox.bun.test.ts)，`a local start reinstalls a read-only SDK copy left by the previous start`)；`Integration` ([`packages/host/src/script-sdk-resources.bun.test.ts`](../../packages/host/src/script-sdk-resources.bun.test.ts)，独立发行 SDK 与 NODE_PATH) | `tested` |
| `HOST-014` | 已连接通道 | 连接断开 | readiness 结束并通知一次 | 重复断开不增加通知 | `Integration` ([`packages/host/src/module-transport.bun.test.ts`](../../packages/host/src/module-transport.bun.test.ts)，`authenticated disconnect settles readiness and notifies once`) | `tested` |
| `HOST-015` | 已认证模块报告监听就绪 | 上报 HTTP readiness | 仅接受准确 loopback origin | 非法地址拒绝 | `Integration` ([`packages/host/src/module-transport.bun.test.ts`](../../packages/host/src/module-transport.bun.test.ts)，`authenticated HTTP readiness accepts only an exact loopback origin and is intercepted`) | `tested` |
| `HOST-016` | 连接认证待完成 | 等待握手 | 字节限制和超时生效 | 慢连接过期不使 listener 失败 | `Integration` ([`packages/host/src/module-transport.bun.test.ts`](../../packages/host/src/module-transport.bun.test.ts)，`auth lines are byte bounded and slow peers expire without failing the listener`) | `tested` |
| `HOST-017` | 客户端握手中 | 提交应用消息 | 收到 ready ACK 后才发送 | ACK 前消息等待 | `Integration` ([`packages/host/src/module-transport.bun.test.ts`](../../packages/host/src/module-transport.bun.test.ts)，`client waits for ready ACK before flushing application sends`)；`Integration` ([`packages/kernel/src/modules/module-python.bun.test.ts`](../../packages/kernel/src/modules/module-python.bun.test.ts)，真实 Python TCP NDJSON 通道) | `tested` |
| `HOST-018` | ACK 未返回 | 等待握手 | 在限定时间失败 | 不无限等待 | `Integration` ([`packages/host/src/module-transport.bun.test.ts`](../../packages/host/src/module-transport.bun.test.ts)，`client bounds the ready ACK deadline`) | `tested` |
| `HOST-019` | 合法大消息 | 通道收发 | 保留附件信息 | 过限消息拒绝且后续帧不交付 | `Integration` ([`packages/host/src/module-transport.bun.test.ts`](../../packages/host/src/module-transport.bun.test.ts)，`shared framing preserves large attachments and rejects overflow before later frames`) | `tested` |
| `HOST-020` | 应用具备预览页面和 fixtures | 启动 preview | 在 127.0.0.1 提供页面并返回 fixture 结果 | 无匹配 fixture 返回 null | `Integration` ([`packages/host/src/module-preview.bun.test.ts`](../../packages/host/src/module-preview.bun.test.ts)，`preview serves the module's pages on 127.0.0.1 and answers its routed calls from fixtures, else with null`) | `tested` |
| `HOST-021` | 无 fixtures 或模块目录缺失 | preview | 路由调用返回 null | 模块目录缺失属于用法错误 | `Integration` ([`packages/host/src/module-preview.bun.test.ts`](../../packages/host/src/module-preview.bun.test.ts)，`without fixtures every routed call answers null; a missing module directory is a usage error`) | `tested` |
| `HOST-022` | 应用 HTTP 预览 | 转发到应用 listener | 保留 method/path/body 和响应 status | 内部传输凭据从响应移除 | `Integration` ([`packages/host/src/module-sdk-transport.bun.test.ts`](../../packages/host/src/module-sdk-transport.bun.test.ts)，`preview preserves HTTP method, path, body and response status while stripping transport credentials`) | `tested` |
| `HOST-023` | 模块未确认 HTTP readiness | 请求 preview | 返回 502 | 预览不会无限等待 | `Integration` ([`packages/host/src/module-sdk-transport.bun.test.ts`](../../packages/host/src/module-sdk-transport.bun.test.ts)，`preview settles requests with 502 when the module never reports HTTP readiness`) | `tested` |
| `HOST-024` | npm 依赖声明及 bun.lock 存在 | 准备依赖 | 按锁安装并可导入 | 不执行安装脚本 | `Integration` ([`packages/host/src/packages/module-packages.bun.test.ts`](../../packages/host/src/packages/module-packages.bun.test.ts)，`npm libraries install only from bun.lock, without install scripts, and modules import them`)；`Integration` ([`packages/host/src/packages/module-packages-material.bun.test.ts`](../../packages/host/src/packages/module-packages-material.bun.test.ts)，本地 vendor 材料保留单链接文件) | `tested` |
| `HOST-025` | 声明宿主程序依赖 | 准备依赖 | 记录已有程序 | 缺失程序失败并给出安装指引 | `Integration` ([`packages/host/src/packages/module-packages.bun.test.ts`](../../packages/host/src/packages/module-packages.bun.test.ts)，`host dependencies: present programs are recorded, missing ones fail with an install hint`) | `tested` |
| `HOST-026` | 空模块或缺锁文件 | 准备依赖 | 不额外探测宿主程序 | 缺锁时不从宿主推断依赖 | `Integration` ([`packages/host/src/packages/module-packages.bun.test.ts`](../../packages/host/src/packages/module-packages.bun.test.ts)，`empty modules and missing lockfiles never probe host programs`) | `tested` |
| `HOST-027` | 依赖链接缺失 | 准备已有依赖布局 | 检测为可修复 | 不误认残缺布局为完整 | `Integration` ([`packages/host/src/packages/module-dependency-store.bun.test.ts`](../../packages/host/src/packages/module-dependency-store.bun.test.ts)，`a deleted installed package link makes an otherwise intact layout repairable`) | `tested` |
| `HOST-028` | 显式配置离线缓存 | 清理依赖 | 保护已配置缓存 | 即使路径与 Chrona 默认缓存相同仍保留 | `Integration` ([`packages/host/src/packages/module-dependency-store.bun.test.ts`](../../packages/host/src/packages/module-dependency-store.bun.test.ts)，`an explicitly configured offline cache is protected even at Chrona's default path`) | `tested` |
| `HOST-029` | 多份 checkout、staging 与传递依赖引用 | 清理共享依赖 | 引用中的材料保留 | 不删除仍有引用的依赖 | `Integration` ([`packages/host/src/packages/module-dependency-store.bun.test.ts`](../../packages/host/src/packages/module-dependency-store.bun.test.ts)，`shared dependency collection preserves checkout, staging and transitive references`) | `tested` |
| `HOST-030` | 关闭资源计量 | 启动及读取资源 | 无记录、服务采样为空 | 不留下本地计量文件 | `Integration` ([`packages/host/src/runtime/module-resources.bun.test.ts`](../../packages/host/src/runtime/module-resources.bun.test.ts)，`disabled accounting leaves no records and exposes an empty service sample`) | `tested` |
| `HOST-031` | 开启计量但 cgroup 不可用 | 启动及重开资源 | state unavailable、reason cgroup_unavailable | 跨工作区不可读取；条件用例依赖运行环境 | `Integration` ([`packages/host/src/runtime/module-resources.bun.test.ts`](../../packages/host/src/runtime/module-resources.bun.test.ts)，`unavailable cgroup is reported and survives reopening without crossing workspaces`) | `tested` |
| `HOST-032` | 支持委派的 Linux cgroup 且进程退出 | 结算资源 | 各代际只结算一次，保留已完成计量 | 重开可读取；条件用例依赖 cgroup 委派 | `Integration` ([`packages/host/src/runtime/module-resources.bun.test.ts`](../../packages/host/src/runtime/module-resources.bun.test.ts)，`guardian accounts for an exited child and settles each module generation once`) | `tested` |
| `HOST-033` | 已登记但未完成资源录入 | 资源恢复 | launch_pending 不丢失 | 丢失计数标为 incomplete/counter_lost；条件用例依赖 cgroup 委派 | `Integration` ([`packages/host/src/runtime/module-resources.bun.test.ts`](../../packages/host/src/runtime/module-resources.bun.test.ts)，`recovery preserves pending enrollment and reports lost counters`) | `tested` |
| `HOST-034` | 计量结算写入失败 | 维护资源 | 恢复后重试结算 | cgroup 登记失败保留 unavailable/cgroup_join_failed；条件用例依赖 cgroup 委派 | `Integration` ([`packages/host/src/runtime/module-resources.bun.test.ts`](../../packages/host/src/runtime/module-resources.bun.test.ts)，`settlement retries a failed write and records failed cgroup enrollment`) | `tested` |
| `HOST-035` | Python 模块有已准备虚拟环境 | 运行模块 | 选中虚拟环境解释器及其私有 site packages | 条件用例依赖 Linux 及 Python | `Integration` ([`packages/host/src/runtime/script-sandbox-venv.bun.test.ts`](../../packages/host/src/runtime/script-sandbox-venv.bun.test.ts)，`Python virtual environment keeps its interpreter symlink and private site packages`) | `tested` |
| `HOST-036` | 无桌面会话及 IPC 的一次性脚本 | 运行 author 检查脚本 | 脚本可接收输入并完成，附实际停止证据 | 无桌面或 IPC 配置仍可执行；Linux 条件用例 | `Integration` ([`packages/host/src/runtime/script-sandbox-desktop.bun.test.ts`](../../packages/host/src/runtime/script-sandbox-desktop.bun.test.ts)，`headless one-shot author scripts still complete without session or IPC variables`) | `tested` |
| `HOST-037` | Python 模块有 uv.lock | 准备依赖并运行 | 使用锁定的 Python 环境 | 条件用例需 uv 和 Python | `Integration` ([`packages/host/src/packages/module-packages.bun.test.ts`](../../packages/host/src/packages/module-packages.bun.test.ts)，`Python modules run in the environment uv synced from uv.lock`) | `tested` |
| `HOST-038` | 运行一次性脚本 | runModule | JSON 输入直接传入脚本，输出分别受限 | timeout 返回 timed_out，非法入口拒绝；Linux 条件用例 | `Integration` ([`packages/host/src/runtime/script-sandbox.bun.test.ts`](../../packages/host/src/runtime/script-sandbox.bun.test.ts)，`interpreters launch directly with JSON stdin, bounded output and timeout`) | `tested` |
| `HOST-039` | 长运行模块输出 stderr | 读取日志 | 日志归属模块与版本，保留原故障文本 | 分块凭据脱敏；Linux 条件用例 | `Integration` ([`packages/host/src/runtime/script-sandbox.bun.test.ts`](../../packages/host/src/runtime/script-sandbox.bun.test.ts)，`long-running stderr is attributed and credentials split across chunks are redacted`) | `tested` |
| `HOST-040` | stderr 行尚不完整 | 读取实时诊断 | 返回不完整行省略提示 | 待行完整后输出脱敏内容；Linux 条件用例 | `Integration` ([`packages/host/src/runtime/script-sandbox.bun.test.ts`](../../packages/host/src/runtime/script-sandbox.bun.test.ts)，`live stderr snapshots omit incomplete credentials until the line is complete`) | `tested` |
| `HOST-041` | 宿主机 `PATH` 未安装可用 `git`（或本地运行时缓存为空） | 启动宿主 / CLI 并准备模块与源码仓库运行环境 | 自动下载并校验 SHA-256 的平台便携 Git 至 `<platform>/runtime/git/`，将其 `bin` 目录注入运行 `PATH`，使内核源码仓、模块构建与商店 Git 操作均可直接运行且无需 UI 降级 | 下载中断或校验和不匹配时清理临时目录并明确失败，不静默使用残缺文件；已缓存有效便携 Git 时离线复用不重复联网 | `Integration` `portable-git.bun.test.ts` 验证校验失败与清理。Linux x64 另用真实发行包验证无系统 Git 的启动、缓存复用和 CLI 安装 | `implemented` |

---

### 架构审计新增目标

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| `HOST-051` | 并发写入本机构建缓存 | 同一构建身份的多个发布者 | 在私有目录写完整产物和摘要后一次发布；相同字节可共用胜出结果，不同字节须显式报告冲突 | 不读取中断的暂存目录，异常与冲突不覆盖已发布结果；本地摘要不是发行信任证明 | `Integration` [`[HOST-051]`](../../packages/host/src/runtime/standard-build.bun.test.ts) | `implemented` |
| `HOST-049` | 页面组合试验 | 以私有 IPC 启动 Bun 应用 | 只读代码、临时数据与内容、无外部网络或生产绑定 | 无隔离能力即失败，试验目录随命名空间释放 | `Integration` [`[HOST-049]`](../../packages/host/src/runtime/script-sandbox.bun.test.ts) | `implemented` |
| `HOST-046` | 无状态 Bun 工具 | 启动隔离实例 | 只读代码及 SDK、私有临时目录、独立网络、通过认证 Unix 套接字通信 | 隔离不可用时拒绝启动，不降级为本地执行 | `Integration` [`[HOST-046]`](../../packages/host/src/runtime/script-sandbox.bun.test.ts) | `implemented` |
| `HOST-045` | 受限本地构建 | Bun、Python 和 Rust 标准步骤 | Linux 上通过独立挂载及网络命名空间运行，只读工具链、临时工作目录、固定输入与锁。发行程序使用内嵌 Bun 和随包进程监督器，准备和编译 Bun 应用不需要另装 Bun | 不可隔离则报错，缓存需复核输入及输出 | `Integration` [`[HOST-045]`](../../packages/host/src/runtime/standard-build.bun.test.ts) | `implemented` |
| `HOST-044` | 当前主机选择原生预构建包 | 读取指定本地制品 | 核验固定摘要、目标平台、架构和可执行入口，Linux 还需匹配 ELF ABI、可执行加载段和可用系统加载器，生成标准材料 | 不调用编译器、不隐式授予来源信任，拒绝错配与符号链接 | `Integration` [`[HOST-044]`](../../packages/host/src/runtime/rust-builder.bun.test.ts) | `implemented` |
| `HOST-043` | 用户明确选择本机 Rust 构建 | 使用固定 Cargo 清单、锁、工具链及源码离线构建可执行文件 | 独立输出可通过通用原生入口通信和停止；缓存身份区分源码、工具链和执行隔离，页面与原生产物分别缓存 | 不下载、无生产凭据、输出冲突和版本不匹配拒绝，trusted-local 不提供进程隔离 | `Integration` [`packages/host/src/runtime/rust-builder.bun.test.ts`](../../packages/host/src/runtime/rust-builder.bun.test.ts) `[HOST-043]` | `implemented` |
| `HOST-042` | 应用提供静态页面，或静态页面及按需工具 | 激活并重启宿主 | 见[设计契约 HOST-042](../../../chrona-design/architecture.md#host-042) | 无工具、无常驻声明且无激活入口的清单被拒绝 | `Unit` `packages/contracts/src/steward/module-manifest-boundary.bun.test.ts`（`[HOST-042]`）；`Browser` [tool-apps.browser-test.ts](../../../chrona-module-web/integration/tool-apps.browser-test.ts)（Linux 实机运行宿主和 Chromium，离线安装材料及 Provider 夹具，重启后两个组件保持原修订且无需模块进程，调用 `preview` 后启动 Mermaid） | `tested` |

## 3. 模块级不变量与状态转换

- 模块运行结果与实际进程退出证据独立，见 `HOST-005` 至 `HOST-008`。
- 依赖准备基于声明及锁，资源计量不改变业务结果。
- **主要待补证据**：计量测试依赖 Linux cgroup 委派、Python 运行测试依赖解释器和工具；原生监督、桌面与资源故障需适配目标平台后运行确认。
- **关联全局不变量与底座**：[系统不变量](invariants.md)、[运行底座](runtime-foundation.md)（`FOUND-001`–`FOUND-012`）。

---

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | `HOST-001` 至 `HOST-040` | 初版建立，静态核对当前工作树。 |
| 2026-12-10 | `HOST-041` | 新增运行时自动下载校验便携 Git 至运行时目录并注入 `PATH` 的规划预期。 |
