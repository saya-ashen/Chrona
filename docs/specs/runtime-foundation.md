# 运行底座预期表现表

> **规范依据**：[预期表现表规范](README.md)。只描述对外可观测行为，后续测试标题引用 `[FOUND-NNN]`。

- **模块 / 子系统**：`runtime-foundation`
- **仓库位置**：`packages/process`、`packages/logging`、`packages/domain`、`packages/runtime-config`
- **ID 前缀**：`FOUND`
- **最近核对**：`2026-12-05`（HEAD: `e6e56709` + 当前工作树）

初版通过静态核对关联了既有自动化用例（`StaticRef`），是否已挂接 `[FOUND-NNN]` 标签可通过 `bun run check:specs --filter FOUND` 查看。`implemented` 表示找到实现而无对应的完整测试证据；`planned` 只用于有明确目标且当前源码仍有缺口的行为（跳过或 TODO 用例不计作测试覆盖）。无 `verified` 条目。

---

## 1. 职责范围与非目标

- **职责范围**：
  - **跨平台原生进程监督（`packages/process`）**：Linux/macOS/Windows guardian 能力判定、后代进程树生命周期回收、私有状态帧协议与持久停止回执验证。
  - **敏感信息与日志脱敏（`packages/logging`）**：已知凭据文本、敏感键名与容器字段、URL 签名参数、嵌套循环 Error 及集合长度有界脱敏。
  - **无 I/O 领域规则（`packages/domain`）**：治理时区与本地日界（含夏令时/闰日）、Provider 运行窗口与请求投影优先级、模块通道基础边界。
  - **运行配置与数据目录解析（`packages/runtime-config`）**：跨平台默认数据目录、数据库 URL、`CHRONA_CONFIG_FILE` / XDG 加载优先级与退役字段拦截。
- **明确非目标（Out of Scope）**：模块依赖准备与 cgroup 资源记账归 [宿主](host.md)；Run 队列、授权与审批状态机归 [内核](kernel.md)；HTTP 监听与 Pino 输出流绑定归 [HTTP](http.md)。
- **入口依据**：[进程监督](../../packages/process/src/index.ts)、[脱敏](../../packages/logging/src/redaction.ts)、[本地日界](../../packages/domain/src/steward/local-day.ts)、[Provider 领域规则](../../packages/domain/src/steward/provider.ts)、[运行配置](../../packages/runtime-config/src/runtime-config.ts)。

---

## 2. 核心功能预期表现表

### 2.1 跨平台原生进程监督与停止证据（`packages/process`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `FOUND-001` | 平台无原生监督后端或 guardian 二进制缺失/不可执行 | `processCapability` 或 `spawnSupervised` | 按需返回 `available: false` 及明确原因，不阻塞无关启动；直接发起受监督进程时抛出不可用错误 | 绝不静默降级为无监督裸进程；超时参数非法或预取消信号在启动前拒绝 | `Unit` ([`packages/process/src/process.bun.test.ts`](../../packages/process/src/process.bun.test.ts)，`missing guardian is unavailable and cannot launch a task`、`exec failure and pre-aborted launches are explicit`) | `tested` |
| `FOUND-002` | Linux 原生 guardian 监督多层子孙进程 | 触发 `stop`、`abort`、`timeout` 或任务主进程提前退出 | 清理全部三代进程并在后代清空后返回 `state: "stopped", scope: "descendants", treeClean: true` | 准备完成前取消或重复调用 `stop` 仍以原生停止证据收敛 | `Integration` ([`packages/process/src/process.bun.test.ts`](../../packages/process/src/process.bun.test.ts)，`kills three generations and reports native stop evidence`、`task leader exit retains its group and kills inherited grandchildren before exit resolves`) | `tested` |
| `FOUND-003` | JS 宿主进程异常退出或被 `SIGKILL` | 观察原生生命周期管道与子进程树 | 内核关闭私有生命周期管道后 guardian 自动终止任务进程组 | guardian 自身被 `SIGKILL` 时状态必须标为 `unknown`，不伪造树清理成功且不卡死在继承管道 | `Integration` ([`packages/process/src/process.bun.test.ts`](../../packages/process/src/process.bun.test.ts)，`owner $mode closes the native lifetime pipe and kills the task group`、`guardian SIGKILL is unknown, never successful tree cleanup`) | `tested` |
| `FOUND-004` | 私有双工控制/状态传输经历任意字节拆包与粘包 | 解析 readiness 与 exit 记录 | 保持帧顺序与完整停止证据；子进程延迟关闭 `stdout` 不破坏已收到的私有停止记录 | 控制流异常、PID/PGID 不一致或非完整 `descendants` 证据均不能放行后代容量 | `Unit` ([`packages/process/src/protocol.bun.test.ts`](../../packages/process/src/protocol.bun.test.ts)，`legal frame sequences preserve readiness and exit evidence across generated splits and joins`、`a delayed stdout close keeps the complete private stop record`) | `tested` |
| `FOUND-005` | 宿主失联后通过持久停止回执核对进程代次 | `readStopReceipt` | 仅 `0600` 权限、无硬链接/符号链接、≤512 字节且精确匹配 64 位 `generation` 的普通文件可证明后代已停止 | 权限过宽、超长、目录/软硬链接、代次不符或字段矛盾一律拒绝；重用同一回执路径启动新进程返回 `unknown` | `Integration` ([`packages/process/src/receipt.bun.test.ts`](../../packages/process/src/receipt.bun.test.ts)，`owner loss leaves generation-bound descendant stop proof without replay`、`only a private regular receipt at or below 512 bytes can prove stop`) | `tested` |
| `FOUND-006` | macOS（darwin）使用进程组监督后端 | 子进程执行 `setsid` 等脱离进程组操作后停止 | 报告 `scope: "process-group", treeClean: false`，不宣称逃逸后代已清空 | `requireSupervisedStop` 允许原生 macOS 已确认的组内停止完成普通执行；`requireDescendantStop` 仍拒绝组级证据，未知停止不放行 | `Integration` ([`packages/process/src/darwin.bun.test.ts`](../../packages/process/src/darwin.bun.test.ts)，`a detached child escapes the group; group cleanup cannot release descendant capacity`) | `tested` |
| `FOUND-007` | Windows 使用原生 Job Object guardian | 启动含脱离标志或嵌套 Job 的多层子进程并取消/退出 | 拒绝显式 breakaway，外层 Job 清理三代脱离进程并返回 `descendants` 停止证据；保留 Unicode/引号/反斜杠 argv 边界 | 可执行文件缺失在 readiness 前失败且不宣称后代停止；跨平台常规 CI 仍待独立真机 `verified` 标记 | `Integration` ([`packages/process/src/windows.bun.test.ts`](../../packages/process/src/windows.bun.test.ts)，`explicit breakaway denied; nested Job survives leader until outer cleanup`、`argv Unicode/empty/quotes/backslashes and status-like output`) | `tested` |

### 2.2 敏感信息与结构化日志脱敏（`packages/logging`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `FOUND-010` | 文本或 URL 含可识别凭据、Bearer token 或签名查询参数 | `redactSensitiveText` | 敏感值替换为 `[Redacted]`，保留普通说明文本及 URL 中相邻的非敏感查询参数 | 已脱敏文本再次脱敏保持幂等；超长文本按上限截断并保留省略计数 | `Unit` ([`packages/logging/src/redaction.bun.test.ts`](../../packages/logging/src/redaction.bun.test.ts)，`URL signature redaction preserves surrounding query parameters`、`recognized synthetic secrets disappear and redaction is idempotent below the truncation limit`)；`[FOUND-010]` | `tested` |
| `FOUND-011` | 对象含敏感键名（如 `apiKey`、`token`、`password`、`cookie`）或原始载荷容器（`headers`、`prompt`、`raw`、`tool_output` 等） | `redactSensitiveValue` | 敏感键与敏感容器整段替换为 `[REDACTED]`，普通业务键值保留且每层数组/对象元素数量受限 | 嵌套对象每层独立应用集合上限，避免深层大对象撑爆日志 | `Unit` ([`packages/logging/src/redaction.bun.test.ts`](../../packages/logging/src/redaction.bun.test.ts)，`recursive logging keeps ordinary values and applies collection bounds at each level`) | `tested` |
| `FOUND-012` | Error 含自引用或相互引用的 `cause` 链 | `redactSensitiveValue` | 保留脱敏后的 `name`、`message`、`stack` 及数值或字符串 `code`、数值 `status`，循环节点标为 `[Circular]` | 字符串 code 中可识别凭据也需脱敏；循环引用不触发无限递归或栈溢出 | `Unit` ([`packages/logging/src/redaction.bun.test.ts`](../../packages/logging/src/redaction.bun.test.ts)，`redaction bounds self-referencing and mutually referencing Error causes`)；`[FOUND-012]` | `tested` |

### 2.3 治理日界与无 I/O 领域规则（`packages/domain`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `FOUND-020` | 指定 IANA 时区（含半点/45 分偏移、夏令时切换日与闰日）及时间戳 | `localDayKey` | 精确按当地午夜切换 `YYYY-MM-DD` 日界，覆盖春秋夏令时跳变与闰年 2 月 29 日 | 非法 `Date(NaN)` 或无效时区标识符显式抛出 `RangeError`，不回退系统本地时区 | `Unit` ([`packages/domain/src/steward/local-day.bun.test.ts`](../../packages/domain/src/steward/local-day.bun.test.ts)，`day %s %s`、`invalid dates and timezone identifiers fail explicitly`) | `tested` |
| `FOUND-021` | Provider 交互问题、运行时间窗与请求状态输入 | 执行领域校验与状态投影 | 多行输出保留换行、制表符和段首链接，去除 ANSI CSI 序列。允许的提示格式保留，时间推进仅可关闭已连接的运行窗口；请求投影以持久回执为第一优先级、到期为第二优先级 | 任何含凭据特征的控制/问题字段被拒绝，秘密文本与控制文本绝不混同 | `Unit` ([`packages/domain/src/steward/provider.bun.test.ts`](../../packages/domain/src/steward/provider.bun.test.ts)，`secret and control text never crosses`、`request projection gives receipt first priority and expiry second`) | `tested` |
| `FOUND-022` | 模块声明与模块通道事件回复 | 校验领域合同 | 仅受路由应用调用可通过模块通道；`secrets` 声明只代表凭据接口，不隐式授予其他 `uses` | 拒绝已退役的入站触发器字段（外部来源均作为独立模块接入） | `Unit` ([`packages/domain/src/steward/modules.bun.test.ts`](../../packages/domain/src/steward/modules.bun.test.ts)，`rejects inbound triggers: outside sources are modules now`、`secrets stand for the secrets interfaces without inferring other uses`) | `tested` |

### 2.4 运行配置与跨平台数据目录解析（`packages/runtime-config`）

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `FOUND-030` | 不同平台环境变量（`CHRONA_DATA_DIR`、`XDG_DATA_HOME`、`APPDATA`、`DATABASE_URL`） | 解析数据目录与默认数据库 URL | 显式非空 `CHRONA_DATA_DIR` 与 `DATABASE_URL` 最高优先；否则按 Linux XDG、macOS `Application Support`、Windows `APPDATA` 派生 `chrona` 目录与 `chrona.db` | 空白覆盖值不生效 | `Unit` ([`packages/runtime-config/src/runtime-config.bun.test.ts`](../../packages/runtime-config/src/runtime-config.bun.test.ts)，`loads config file and applies env defaults`、`keeps explicit environment variables above config values`) | `tested` |
| `FOUND-031` | 默认 XDG 配置路径或显式 `CHRONA_CONFIG_FILE` | `loadChronaRuntimeConfig` | 默认配置文件不存在时返回空配置且不注入多余环境变量；存在时加载并让显式环境变量优先于文件值 | 显式指定的 `CHRONA_CONFIG_FILE` 缺失时不静默回退 XDG；传入目录、畸形 JSON 或退役字段时报错并指明路径与字段 | `Unit` ([`packages/runtime-config/src/runtime-config.bun.test.ts`](../../packages/runtime-config/src/runtime-config.bun.test.ts)，`does not fall back to XDG when the explicit file is missing`、`rejects retired $field config with path and field diagnostics`) | `tested` |

---

## 3. 模块级不变量与状态转换

- Linux/Windows 执行结束要求 `state === "stopped"`、`scope === "descendants"` 与 `treeClean === true`。macOS trusted-local 的普通执行接受原生 `state === "stopped"`、`scope === "process-group"` 与 `treeClean === false`，脱组工作不受此保证。未知停止和持久后代回执仍严格核验（`FOUND-002`–`FOUND-007`）。
- 日志与错误脱敏有界且对循环引用安全，任何情况下不因日志序列化抛出二次未捕获异常（`FOUND-010`–`FOUND-012`）。
- **主要待补证据**：Windows Job Object 与 macOS 进程组边界需在对应原生 CI/真机持续核验；`local-day` 属性测试（PBT）按测试补全计划批次推进。
- **关联全局不变量**：[系统不变量](invariants.md)（`INV-001`、`INV-005`、`INV-012`）。

---

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | `FOUND-001` 至 `FOUND-031` | 初版建立，补齐 `packages/process`、`logging`、`domain`、`runtime-config` 运行底座规范。 |
