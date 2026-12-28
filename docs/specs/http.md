# HTTP预期表现表

> **规范依据**：[预期表现表规范](README.md)。只描述对外可观测行为，后续测试标题引用 `[HTTP-NNN]`。

- **模块 / 子系统**：`http`
- **仓库位置**：`apps/server`
- **ID 前缀**：`HTTP`
- **最近核对**：`2026-12-05`（HEAD: `e6e56709` + 当前工作树）

初版通过静态核对关联了既有自动化用例（`StaticRef`），是否已挂接 `[HTTP-NNN]` 标签可通过 `bun run check:specs --filter HTTP` 查看。`implemented` 表示找到实现而无对应的完整测试证据；`planned` 只用于有明确目标且当前源码仍有缺口的行为（跳过或 TODO 用例不计作测试覆盖）。无 `verified` 条目。

---

## 1. 职责范围与非目标

- **职责范围**：通用 HTTP 健康端点、应用 listener 转发、配置与运行时装配。
- **边界**：宿主按[公网 HTTP 与应用入口](../../../chrona-design/architecture.md#公网-http-与应用入口)执行公网接入规则。获准自行处理客户端鉴权或公开回调的入口、业务 API 和页面由实际 listener 应用负责。Provider 工具走 SDK。

- **入口依据**：[HTTP 路由](../../apps/server/src/app.ts)、[Bun 服务](../../apps/server/src/index.bun.ts)、[配置](../../apps/server/src/config/env.ts)、[运行时装配](../../apps/server/src/steward-runtime.ts)。

---

## 2. 核心功能预期表现表

| ID | 场景 / 前置条件 (Given) | 触发动作 (When) | 预期表现 (Then) | 异常 / 边界表现 | 验证层级与用例 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `HTTP-001` | 未配置 Agent Provider | GET /health、/ready | health 返回 200 和 registered Provider 不可用，数据库可查询时返回 ready | Provider 不可用不阻止数据库就绪 | `Integration` ([`apps/server/src/steward-server.bun.test.ts`](../../apps/server/src/steward-server.bun.test.ts)，`health and database readiness do not require an execution engine`) | `tested` |
| `HTTP-002` | 数据库无法查询 | GET /ready | 返回 503 和 not_ready | 日志记录数据库失败原因 | `API` ([`apps/server/src/logger.bun.test.ts`](../../apps/server/src/logger.bun.test.ts)，`[HTTP-002]`) | `tested` |
| `HTTP-003` | 无匹配 listener 或已移除的内核路由 | 请求页面或旧 owner API | 返回 404 | 不再提供工作区发现和 owner HTTP API | `Integration` ([`apps/server/src/steward-server.bun.test.ts`](../../apps/server/src/steward-server.bun.test.ts)，`the owner HTTP API and workspace discovery are gone (v2-9): modules serve the user`) | `tested` |
| `HTTP-004` | Provider 工具存在于 SDK | 访问旧 Provider HTTP 路径 | 返回 404 | 不开放旧 Provider 工具端点 | `Integration` ([`apps/server/src/steward-server.bun.test.ts`](../../apps/server/src/steward-server.bun.test.ts)，`Provider tools use the SDK channel and have no HTTP endpoints`)；`Integration` ([`apps/server/src/steward-provider.bun.test.ts`](../../apps/server/src/steward-provider.bun.test.ts)，内部 Provider 问答与取消通道回归) | `tested` |
| `HTTP-005` | 应用声明 listener | 校验声明 | 要求 keepAlive 和可用路径 | 保留路径拒绝注册 | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`listen needs keepAlive and a path Chrona does not reserve`) | `tested` |
| `HTTP-006` | 已激活应用提供 listener | 转发应用请求 | 保留应用客户端凭据及响应，由宿主提供内部传输身份；获准入口按[公网 HTTP 与应用入口](../../../chrona-design/architecture.md#公网-http-与应用入口)执行应用鉴权或公开回调 | 声明监听不构成公开批准，宿主 key 和内部传输身份不作为应用客户端凭据转发 | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`generic listener preserves application authentication and replaces the transport token`)；`Integration` ([`apps/server/src/__tests__/api/execution-workbench.bun.test.ts`](../../apps/server/src/__tests__/api/execution-workbench.bun.test.ts)，HTTP Agent Run 与实际 SDK caller)；`Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，公网绑定、相邻入口与凭据隔离)；`Integration` ([`packages/kernel/src/modules/modules.bun.test.ts`](../../packages/kernel/src/modules/modules.bun.test.ts)，新增公开入口需审批) | `tested` |
| `HTTP-007` | 应用返回重定向及多个 cookie | 访问应用路径 | 保留路径、重定向与独立会话 cookie | 不合并不同会话 cookie | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`routes application paths and preserves the app's redirect and distinct session cookies`) | `tested` |
| `HTTP-008` | API 请求抵达代理 | 检查 origin 和请求大小 | 拒绝不允许的 origin（403）及超过 21 MiB 的请求（413） | 拒绝发生在 listener 调用前 | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`rejects disallowed origin and oversized API requests before invoking the listener`) | `tested` |
| `HTTP-009` | 应用返回 SSE | 客户端读取及断连 | 首帧及时转发，断连释放该客户端 | 新连接仍可读取 | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`SSE flushes first frames, cleans up one disconnected client, and allows a fresh connection`) | `tested` |
| `HTTP-010` | 已批准入口暂停、迁移、启动失败或代理在响应头前失败 | 请求已知入口 | 返回 503，首页文档显示最小维护页，API 返回 MODULE_UNAVAILABLE | 未登记路径仍为 404，匿名响应不泄露模块和故障详情 | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`[HTTP-010]`)； `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`a listener socket failure before headers returns MODULE_UNAVAILABLE`) | `tested` |
| `HTTP-011` | SSE 首帧已返回 | 上游流失败 | 终止流 | 不发出替代 HTTP 响应 | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`an upstream SSE error after the first frame ends the stream without a replacement response`) | `tested` |
| `HTTP-012` | API 发起预检 | OPTIONS | 允许 origin 返回 204 | 不允许 origin 返回 403 | `Integration` ([`apps/server/src/steward-server.bun.test.ts`](../../apps/server/src/steward-server.bun.test.ts)，`origin policy and body limit apply to /api routes`) | `tested` |
| `HTTP-013` | 未指定 HOST | 读取配置 | 默认本地绑定 | 未经明确配置不公开监听 | `Unit` ([`apps/server/src/config/env.bun.test.ts`](../../apps/server/src/config/env.bun.test.ts)，`defaults to local-only binding`) | `tested` |
| `HTTP-014` | 环境变量与配置文件均有值 | 读取配置 | 环境变量优先 | 配置文件不覆盖显式环境变量 | `Unit` ([`apps/server/src/config/env.bun.test.ts`](../../apps/server/src/config/env.bun.test.ts)，`keeps env values above server config file values`) | `tested` |
| `HTTP-015` | 显式端口 | 解析端口 | 接受合法绑定范围 | 非法语法或范围拒绝并报告 | `Unit` ([`apps/server/src/config/env.bun.test.ts`](../../apps/server/src/config/env.bun.test.ts)，`reports invalid port syntax and accepts only the inclusive bind range`) | `tested` |
| `HTTP-016` | 配置逗号分隔 origin 列表 | 判断 origin | 规范化列表并精确匹配 | 非匹配 origin 不被许可 | `Unit` ([`apps/server/src/config/env.bun.test.ts`](../../apps/server/src/config/env.bun.test.ts)，`matches exact origins and normalizes a comma-delimited allowlist`) | `tested` |
| `HTTP-017` | 无 API key 或批准公开配置 | 检查绑定安全 | 仅允许 loopback | 公开绑定要求保护或显式配置；无 key 时显式允许绑定也不开放未获批的模块入口，例外见[公网 HTTP 与应用入口](../../../chrona-design/architecture.md#公网-http-与应用入口) | `Unit` ([`apps/server/src/config/env.bun.test.ts`](../../apps/server/src/config/env.bun.test.ts)，`allows only loopback binds without an API key or explicit override`)；`Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，真实绑定及宿主鉴权) | `tested` |
| `HTTP-018` | CORS origin 配置为通配 | 校验配置 | 明确配置才能启用 | 默认拒绝 | `Unit` ([`apps/server/src/config/env.bun.test.ts`](../../apps/server/src/config/env.bun.test.ts)，`requires an explicit unsafe override for wildcard CORS`) | `tested` |
| `HTTP-019` | HTTP 连接已绑定真实 socket | 获取客户端 peer | 使用 socket peer 身份 | 请求字段不能改变该身份 | `Unit` ([`apps/server/src/request-peer.bun.test.ts`](../../apps/server/src/request-peer.bun.test.ts)，`takes peer identity from the server socket binding`) | `tested` |
| `HTTP-020` | runtime 启动 | 定时 tick、wake 与 stop | 默认每 30 秒 tick，立即 wake | 停止后不再 tick | `Integration` ([`apps/server/src/steward-runtime.bun.test.ts`](../../apps/server/src/steward-runtime.bun.test.ts)，`runtime ticks every 30 seconds, wakes immediately and stops cleanly`) | `tested` |
| `HTTP-021` | tick 阶段或执行发生异常 | 执行 tick | 将失败传给 onError | 两类异常均可报告 | `Integration` ([`apps/server/src/steward-runtime.bun.test.ts`](../../apps/server/src/steward-runtime.bun.test.ts)，`runtime forwards thrown and stage failures to onError`) | `tested` |
| `HTTP-022` | 未配置 onError | tick 失败 | 写入失败日志 | 健康接口不暴露诊断私密内容 | `Integration` ([`apps/server/src/steward-runtime.bun.test.ts`](../../apps/server/src/steward-runtime.bun.test.ts)，`runtime logs tick failures without onError and keeps health diagnostics private`) | `tested` |
| `HTTP-023` | 背景结算还在进行 | stop | 等待结算再关闭模块并返回 | 停止请求不抢先结束未完成的结算 | `Integration` ([`apps/server/src/steward-runtime.bun.test.ts`](../../apps/server/src/steward-runtime.bun.test.ts)，`shutdown waits for background finalization before closing modules and returning`) | `tested` |
| `HTTP-024` | 尚无应用配置 | 创建 runtime | 只暴露 kernel origin 并允许启动 | 无需预装应用 | `Integration` ([`apps/server/src/steward-runtime.bun.test.ts`](../../apps/server/src/steward-runtime.bun.test.ts)，`runtime exposes only the kernel origin and starts without application configuration`) | `tested` |
| `HTTP-025` | 日志开启 | 写入服务日志 | JSON 日志含 Chrona scope 与 event | 机器可解析 | `Unit` ([`apps/server/src/logger.bun.test.ts`](../../apps/server/src/logger.bun.test.ts)，`emits pino json logs with Chrona scope and event`) | `tested` |
| `HTTP-026` | 日志中含错误对象或私密内容 | 输出日志 | 敏感字段脱敏 | 嵌套错误及 URL 中的敏感值不输出 | `Unit` ([`apps/server/src/logger.bun.test.ts`](../../apps/server/src/logger.bun.test.ts)，`redacts nested errors, provider wire bodies, URLs, and bearer credentials from stdout`) | `tested` |
| `HTTP-027` | 配置日志级别 | 输出日志 | 按设定级别过滤 | 敏感字段保持脱敏 | `Unit` ([`apps/server/src/logger.bun.test.ts`](../../apps/server/src/logger.bun.test.ts)，`filters by CHRONA_LOG_LEVEL and redacts sensitive fields`) | `tested` |
| `HTTP-028` | 独立应用使用 listener 与真实 SDK | HTTP 请求、取得回执及重启宿主 | 可按持久回执和审批恢复 | 重启后保留原回执 | `Integration` ([`apps/server/src/kernel-api-consumer.bun.test.ts`](../../apps/server/src/kernel-api-consumer.bun.test.ts)，`independent consumer crosses HTTP and real SDK, then resumes persisted receipts and approvals after host restart`)；`Integration` ([`apps/server/src/__tests__/api/execution-workbench.bun.test.ts`](../../apps/server/src/__tests__/api/execution-workbench.bun.test.ts)，重启恢复、停止确认与旧 caller 隔离) | `tested` |
| `HTTP-029` | OAuth 浏览器回调到达 | GET OAuth 回调 | 返回 HTML 提示，成功 200，失败 400 | 消息 HTML 转义；禁止缓存和 referrer | `API` ([`apps/server/src/steward-server.bun.test.ts`](../../apps/server/src/steward-server.bun.test.ts)，`[HTTP-029]`) | `tested` |
| `HTTP-030` | 路由处理出现语法或其他异常 | HTTP 请求 | SyntaxError 返回 400 及 Malformed JSON request body；其他异常返回 500 及 Internal server error | 日志保留错误原因，响应不暴露堆栈 | `API` ([`apps/server/src/logger.bun.test.ts`](../../apps/server/src/logger.bun.test.ts)，`[HTTP-030]`) | `tested` |
| `HTTP-031` | 已允许的跨源应用请求 | 浏览器预检后请求 listener | 实际响应和预检均携带匹配的 Access-Control-Allow-Origin，并保留 Vary: Origin | 转发响应保留匹配的跨源策略及现有 Vary | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`[HTTP-031]`) | `tested` |
| `HTTP-032` | loopback 服务收到不认可的 Host | 发起请求 | 返回 421 Unknown Host | 在应用 listener 调用前拒绝并保留诊断 | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`rejects disallowed origin and oversized API requests before invoking the listener`)；`Integration` ([`apps/server/src/middleware/host.bun.test.ts`](../../apps/server/src/middleware/host.bun.test.ts)，Host guard) | `tested` |
| `HTTP-033` | 合法 API 请求恰好达到大小上限 | 发送请求 | 21 MiB 等值可传给应用 | 超过上限 413，应用未被调用 | `Integration` ([`apps/server/src/listen.bun.test.ts`](../../apps/server/src/listen.bun.test.ts)，`rejects disallowed origin and oversized API requests before invoking the listener`) | `tested` |
| `HTTP-034` | 服务器关闭中 | 新 HTTP 请求到达 | 返回 503 Server is shutting down | 停止后不再接收业务请求 | `API` ([`apps/server/src/steward-server.bun.test.ts`](../../apps/server/src/steward-server.bun.test.ts)，`[HTTP-034]`) | `tested` |
| `HTTP-035` | 已有 JSON 配置文件 | 读取服务器配置 | 文件配置先进入环境校验，保留 host、port、数据库、origin 等设置 | 显式环境变量优先见 HTTP-014 | `Unit` ([`apps/server/src/config/env.bun.test.ts`](../../apps/server/src/config/env.bun.test.ts)，`loads server config file before validating env`) | `tested` |

---

## 3. 模块级不变量与状态转换

- `HTTP-005` 至 `HTTP-010` 约束 listener 的转发与流终止语义。
- `HTTP-020` 至 `HTTP-023` 约束 runtime tick 与退出。
- **主要待补证据**：跨源实际响应头 `HTTP-031`、OAuth HTML 回调 `HTTP-029`、异常映射 `HTTP-030`、停止中 HTTP 响应 `HTTP-034` 已有带 `[ID]` 标签的端点测试。
- **关联全局不变量**：[系统不变量](invariants.md)。

---

## 5. 变更记录（仅记录行为级变更）

| 日期 | 涉及 ID | 变更说明 |
| :--- | :--- | :--- |
| 2026-12-05 | `HTTP-001` 至 `HTTP-035` | 初版建立，静态核对当前工作树。 |
