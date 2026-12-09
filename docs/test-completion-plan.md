# Chrona 测试补全计划

待确认。主仓扫描基线为 `f000a9c8` 加当前工作树，包含尚未提交的 Agent 启动前 Hook 等变更。兄弟应用按当前可见源码盘点，供各仓实施和跨仓验收。本次验证了 runner 发现结果和覆盖率小样，尚未跑全量测试、测全仓覆盖率或验证发行组合。

Events（`chrona-module-events`）和 Memory Local（`chrona-module-memory-local`）暂时废弃，移出本轮补测、测试夹具与验收范围。Chat 与 Mind 的观察及撤回流程使用 Chat 自身的观察接口。

## 1. 测试基础设施与目录约定

| 范围 | 现有入口 | 约定与证据 |
| --- | --- | --- |
| 主仓 Bun | `bun run test:bun --list`，`bun run test:bun [具体测试文件...]` | `scripts/run-bun-tests.ts` 在 `packages/`、`apps/cli/`、`scripts/`、`examples/` 发现 `*.bun.test.{ts,tsx}`。本次发现 150 个文件，其中 14 个在 `scripts/`。runner 构建本机 guardian，每文件隔离进程、迁移 SQLite 和数据目录，单测试超时 20 秒，默认文件并发 2。 |
| HTTP/API | `bun run test:api --list`，`bun run test:api [具体测试文件...]` | 同一隔离 runner，`scripts/run-api-tests.ts` 在 `apps/server/src`、`config/`、`middleware/`、`__tests__/`、`__tests__/api/` 定点发现，本次共 10 文件，默认并发 4。新增目录时验证发现结果。 |
| 定向和全量 | `bun test ./path/to/file.bun.test.ts`，`bun run verify:slice <paths>`，`bun run verify:slice`，`bun run test`，`bun run ci:local` | 纯逻辑可直跑，涉及 DB 或进程优先走隔离 runner。`bun run test` 汇总 Bun 和 API。`verify:slice` 串联 lint ratchet、类型、guardrails、依赖边界和关联测试。`ci:local` 先准备临时迁移库，再运行 `check all` 和 `test all`。 |
| 夹具 | `packages/kernel/src/__testing__/`、相邻 `*.fixture.ts`、`apps/server/src/__tests__/bun-test-helpers.ts`、`packages/app-sdk/testing.ts` | 复用合成 Provider、应用 SDK 对端、测试 DB、发布材料夹具。测试名用文件职责，单元优先与源码同目录。DB、进程及 HTTP 集成沿用所属包目录。 |
| CI 和发行 | `.github/workflows/{ci,process-native-acceptance,windows-release-smoke,release}.yml` | 常规 Linux CI 固定 Bun 1.4.2，并发 1，构建 guardian、检查入口及 Docker 构建。原生进程在 Linux/macOS/Windows 跑。Windows 验证 owner-only ACL，发行按目标构建并 smoke。主仓包脚本未设统一浏览器 runner 或覆盖率门槛。 |
| 独立应用 | 就近 `*.bun.test.ts(x)`、部分 `*.test.ts`、`integration/`、Manifest 声明的检查入口 `test.ts` 等 | Chat、Mind、Pi、Remote、Provider Kit 有各自 `bun run test`，命令所含用例各异。MCP 有 `bunfig.toml` preload。Author、Notify、Files、Remind、QQ 等有脚本或测试文件，按各仓入口调用。 |
| 浏览器 | 现有入口包括 `chrona-module-web` 的 `bun run ./chat-viewport.browser-test.ts`、浏览器相关 Bun 用例和 Remote 的 `chat.integration.test.ts`。目标是统一迁移到 Playwright。 | Web 直接依赖 `puppeteer-core`，Remote 集成测试从 Web 借用该依赖。Chat README 的现有入口依赖 Chromium 和 Web/Chat/File Viewer/Mermaid 制品。迁移安排见第 09 批。 |

### 浏览器测试迁移到 Playwright

- [ ] 先迁移 Web 的 `chat-viewport.browser-test.ts`、`provider-dashboard.browser-test.ts`、`registered-page-browser.bun.test.ts`、`react-pages-browser.bun.test.ts`、`inline-settings.bun.test.ts`、`settings-timeout.bun.test.ts`，再迁移 Remote 的 `chat.integration.test.ts`。保留各用例已有的行为断言、真实页面注册和离线服务夹具。
- [ ] 为 Web 和 Remote 提供明确的 Playwright 运行入口与依赖归属，保留各自 Bun 测试套件。默认使用与 Playwright 配套的 Chromium，确需外部 Chromium 时保留显式配置。更新 Chat README、相关浏览器入口说明及调用它们的自动化。
- [ ] 在临时实例中跑通现有场景，核对三个视口、设置和页面注册、dashboard、Remote Chat，以及失败后浏览器与服务清理。随后移除 `puppeteer-core` 的 import、Web 开发依赖和锁文件条目，确认 Remote 不再通过 Web 解析浏览器依赖。迁移验收通过后，用 Playwright 编写新增浏览器端到端用例。

### 覆盖率执行清单

- [ ] 主仓从以下 Bun 命令收集行、函数和未覆盖行。用 `bun run test:bun --list`、`bun run test:api --list` 对照纳入的源文件和测试入口。当前本机 Bun 1.4.4 实测两个小样 LCOV 有 `DA`、`FNF/FNH`、`LF/LH`，无 `BRDA/BRF/BRH`。`.sonarcloud.properties` 已有覆盖率排除项，当前 runner 和 CI 未接入报告。

```sh
report_dir=$(mktemp -d)
bun test --coverage-reporter=text --coverage-reporter=lcov --coverage-dir="$report_dir" ./packages/domain/src/steward/local-day.bun.test.ts
printf '%s\n' "$report_dir/lcov.info"
```

- [ ] 单元和集成测试统一使用 Bun runner。结合未覆盖行、表驱动用例和状态转移清单，逐项检查关键分支的输入、结果与副作用，包括边界相等、明确失败、未知结果及并发顺序。第 01–08 批中的 P0 核心逻辑按第 6 节追加对抗审查或定向变异校验。
- [ ] DB/API 报告随测试文件在隔离子进程生成独立 LCOV，再合并。当前 runner 固定构造 `bun test` 参数，直接向 `bun run test:bun` 传 `--coverage` 会按文件参数处理。后续如确有需要，给 runner 增加显式覆盖率选项。报告注明零命中源码、平台条件、生成代码和跨仓合并口径，先出基线再定阈值。
- [ ] 首次实施 **PBT** 时，在实际运行该测试的仓库将 `fast-check` 加入 `devDependencies` 并更新锁文件。在 Bun 测试中用 `fast-check` 的生成器、属性和自动缩减覆盖合同往返、帧拆合、游标分页及 Mind 事件序列等不变量。分别生成合法和非法数据。失败记录 seed、重放路径和缩减后的反例，必要时把该反例固化成回归用例。

## 2. 单元测试清单

按表内路径定位源码和现有测试，后续优先扩展已有对应文件。仅直接测试已暴露的纯函数或确定性映射，其余通过同模块公开入口断言。括号内路径相对该行列出的目录。

### 内核与通用包

| 模块 | 补测清单 |
| --- | --- |
| Contracts，`packages/contracts/src/steward` | [ ] `agent.ts`、`agent-provider.ts`、`provider.ts`、`local-runtime.ts` 覆盖判别字段、可选权限、hook source/contribution、页游标、停止证据。**PBT** 合法对象 JSON 往返、非法组合拒绝。 [ ] `module-entry.ts`、`module-input.ts`、`module-output.ts`、`module-tool.ts`、`module-wire.ts` 各测缺省值、严格字段、长度和空结构、正常帧的往返。 [ ] `module-candidates.ts`、`module-material.ts`、`module-lifecycle.ts`、`index.ts` 匹配材料版本、审批和生成的 `schemas/*.json`。 |
| Domain，`packages/domain/src/steward` | [ ] `local-day.ts` 补日界前后、DST 回拨、闰日、时区偏移。 [ ] `provider.ts` 对提问和答案、空白、脱敏、deadline/lease 相等边界、连接状态与请求状态做真值表。**PBT** 时间窗口和状态优先级。 |
| Logging 与 Runtime Config | [ ] `packages/logging/src/{redaction,redaction-text}.ts` 测多条匹配、已脱敏输入、嵌套 Error/数组、正常文本保留。**PBT** 脱敏幂等及合成秘密不出现在结果。 [ ] `packages/runtime-config/src/runtime-config.ts` 测显式配置、环境和默认值优先级、空值、平台切换、坏配置诊断。 |
| App SDK | [ ] `packages/app-sdk/{helpers,preview,module-entry,transport,windows-transport,process}.ts` 分别测 schema、预览响应归一化、wire 错误、取消与退出映射。 [ ] `typecheck/{calls,check}.ts` 测调用名称与参数、错误位置、生成声明和来源一致。**PBT** 合同和消息编解码。 |
| DB / 进程纯逻辑 | [ ] `packages/db/src/sqlite-url.ts` 测 URL、空格、Unicode、Windows drive 和路径往返。 [ ] `windows-private-storage.ts` 测 SID、ACL 输出与转义命令构造。 [ ] `packages/process/src/{index,windows-transport}.ts` 测协议帧、receipt 解析、退出状态归一。**PBT** 自然合法路径与帧往返、拆帧/合帧。 |
| Kernel 路由与输入输出，`packages/kernel/src` | [ ] `api-page.ts`、`catalog.ts` 测排序、游标边界及过滤的一致性。 [ ] `modules/{module-request-digest,module-tool-input,module-call-error,module-call-output,module-operation-result}.ts` 测对象顺序与数组顺序、空参数、公开错误映射、未送达和丢回复分类。**PBT** digest 规范化、schema 归一幂等、稳定游标遍历。需要 DB 的 operation settlement 见集成。 |
| Kernel 材料与诊断 | [ ] `modules/{module-reference,module-identity,module-artifacts,module-remove-payload,module-build-review,module-supervisor-state}.ts` 纯分支覆盖材料摘要、版本身份、审批 payload、review 格式、指数退避及上限、事件和代次键、结构化错误。**PBT** 摘要的稳定性和单字节改变检测、退避有界。 |
| Kernel Agent / Run / timer | [ ] `agent/{provider-start,agent-context-state,agent-provider-redaction}.ts` 和 `execution/{run-auth,run-events,run-content}.ts` 分别测启动门闩、状态投影、敏感字段、授权有效期和游标。 [ ] `timers/timer-delivery.ts` 的 `nextTimerAt` 测间隔整倍数、漏跑多次、一次性返回及合法时间边界。 [ ] `settings.ts`、`modules/module-model-budget.ts` 测默认值、预算日界、实际值与预留值边界。**PBT** 定期下一时刻严格晚于 `now` 且落在计划格点（合法输入范围）、游标不丢不重、容量和账目不变量。 |
| Kernel Secret / Host / CLI 工具 | [ ] `secrets/{secret-fields,oauth-definition}.ts` 测 optional、错误配置及回调定义。 [ ] `packages/host/src/runtime/{module-resources,script-sandbox}.ts` 已暴露的路径优先级和启动参数映射。 [ ] `apps/server/src/{config/env,request-peer,middleware/auth,middleware/host}.ts` 测解析与拒绝分支。 [ ] `apps/cli/src/{program,doctor,setup}.ts` 测参数、诊断映射、缺省与互斥组合。 |
| 构建和仓库工具 | [ ] `scripts/build/{manifest,portable-elf,release-identity,verify-release}.ts` 测平台目标与文件匹配、摘要和模式位、ELF 头截断。 [ ] `scripts/{run-bun-tests,run-api-tests,verify-slice,lint-ratchet,generate-contract-schemas}.ts` 测包含/排除、路径移动、空集合、失败传播、生成稳定性。**PBT** 合成清单规范化与输入变序稳定性。 |

### 独立应用及 Provider Kit

| 应用 | 补测清单 |
| --- | --- |
| Chat | [ ] `engine/reconciler.ts`、`engine/channels.ts` 测回执合并、乱序和重复，`engine/store.ts` 的数据映射走公开读写。 [ ] `projects.ts`、`tool-selection.ts`、`file-links.ts`、`provider-catalog.ts`、`controller/provider-telemetry.ts` 测缺省继承、不同节点同路径、链接解析、模型页过滤、缺字段与用量。 [ ] `ui/thread/tool-trace.tsx`、`controller/use-chat-session.ts` 测可见消息配对、加载错误、恢复后草稿。**PBT** 链接往返、回执合并幂等。 |
| Web | [ ] `pages.ts`、`declarative-settings.ts`、`file-preview.ts`、`browser-auth*.ts`、`src/registered-page.ts`、`src/router.tsx` 测路由归一、旧页/新版选择、表单类型、预览错误映射和会话过期。 [ ] `src/module-loader.tsx`、`module-host.tsx`、`overlays.tsx` 测异步失败、切页后旧请求返回、资源释放。**PBT** 路由、文件引用和设置声明往返。 |
| Mind | [ ] `core-{admission,pursuit-transition,observation,organizer,delivery-admission,verification,task-view,redaction}.ts` 与 `prompts/` 分别测状态迁移、撤回、授权与投递投影、空/坏结果、重放输入及脱敏。 [ ] `core-store.ts` 新旧存储版本的转换和事务见集成。**PBT** 事件序列与终态单调、遗忘后无重新引入、投影对重复输入稳定。 |
| Provider Kit | [ ] `src/transport/{remote-protocol,files,directories,preview-bridge}.ts` 测帧、节点绑定、字节与记录上限、空结果。 [ ] `src/shell/{tool-discovery,tool-namespace,transcript-store}.ts` 与 `src/drivers/pi/adapter/pi-{transcript,session-resume,launch}.ts` 测工具名映射、会话关联、历史分页、退出归因。**PBT** 帧往返、分页完整性、重复事件收敛。 |
| Pi 与 Remote | [ ] Pi `configuration.ts`、`registration.ts`、`completions.ts`、`operations.ts`、`journal.ts` 测设置差量、取消/回复映射、绑定身份。 [ ] Remote `hosts-config.ts`、`schema.ts`、`application.ts` 测端点、节点排序和默认值、下线节点、错误归类。**PBT** 配置往返、合法远端能力映射。 |
| Author | [ ] `contracts.ts`、`material.ts`、`files.ts`、`publish.ts`、`plan.ts` 测文件与摘要、exe 模式、receipt 映射、路径错误、计划持久字段。**PBT** 材料 hash、声明与回执往返。 |
| Notify 与 Remind | [ ] Notify `budget.ts`、`facts.ts`、`approval.ts`、`registry.ts` 测预算日界、安静时段跨午夜、同事实重复和渠道不可用。 [ ] Remind `rules.ts`、`reminders.ts` 测一次性及重复计算、DST、分页游标、取消。**PBT** 重复计划向前推进、同实例同 key 不重复投递。 |
| QQ 与 MCP | [ ] QQ `agent-conversations.ts`、`delivery.ts`、`official.ts`、`configuration.ts` 测归属、消息类型、附件和分片顺序、绑定生命周期。 [ ] MCP `authentication.ts`、`validation.ts`、`delivery.ts`、`agent-conversations.ts`、`redaction.ts` 测身份分流、游标和可见字段。**PBT** 合成消息/分片往返；真实调用见集成。 |
| Files、File Viewer、Mermaid | [ ] Files `files.ts` 测路径规范、历史排序、恢复冲突。 [ ] File Viewer `index.ts`、`src/page.tsx` 测文件与目录分派、空文件、编码和不支持格式。 [ ] Mermaid `index.ts`、`page.tsx` 测有效输入、错误图、显示切换和清理。**PBT** Files 路径映射、预览数据往返。 |
| Mail Attachments、Setup | [ ] Mail `attachment-refs.ts`、`draft-mime.ts`、`message-attachments.ts`、`server-drafts.ts` 测 MIME、编码、大小限制、draft id。 [ ] Setup `setup.mjs` 的可独立判断逻辑与 `catalog.json` 测合同和非法条目，安装结果走公开入口。**PBT** MIME 与引用往返。 |

## 3. 集成测试清单

使用真实临时文件系统、SQLite、套接字或合成子进程。Provider、邮件、QQ 和 OAuth 外部服务用本地 fixture。按调度边界设 barrier 或可控时钟，逐个断言外部副作用次数及可见回执。每个新增分支优先复用表中现有测试和夹具。

| 编号 | 功能链路 | 验收要点与现有入口 |
| --- | --- | --- |
| I01 | 配置与 CLI 启动 → DB → Hono | 配置来源优先级、空内核启动、坏配置、同一数据目录二次启动、端口占用、停止信号和锁释放。走 `apps/cli/src/run.ts` 的一次独立子进程，扩展 `start-server.bun.test.ts`、`admin.bun.test.ts` 和现有入口 smoke。 |
| I02 | SQLite 迁移、事务、备份恢复 | 以合成 `0001` 库升级 `0002`，校验旧 context，覆盖 checksum 拒绝、DDL 回滚、并发进程锁、WAL 和文件根一致性。故障插入覆盖 marker、换库、换数据根和 cleanup。对 `transaction-context.ts` 增加组合事务成功/回滚、after-commit、并行和已关闭 scope。复用 `sqlite-migrations`、`sqlite-backup-{recovery,restore-generation}`。 |
| I03 | Host / SDK / 原生进程 | 真进程握手、包断帧、已有请求中断、晚回复、generation 判定、进程树退出证据、资源释放。复用 `module-sdk-transport`、`module-channel`、`module-supervisor`、原生平台测试。验证 socket 写失败与超时的不同交付语义。 |
| I04 | 模块调用、审批与精确回执 | owner/module/Run 的公开权限表、版本切换前后、同一 key 并发提交/丢回复重读、审批重复/拒绝/过期、嵌套调用和目标输出不符。复用 `kernel-api-receipts`、`module-call-run-provenance`、`module-calls`、`module-channel`，观察审批与调用结果。 |
| I05 | Author 精确材料 → 内核 Install/Upgrade/Rollback/Remove | 同一材料摘要经 staging、审批、激活和回执读取。验证依赖不可用、活跃 Run、未确认停止、激活失败、数据迁移中止、恢复原代次，以及 GC 保留活跃/备份/待恢复引用。按应用原生生命周期操作临时实例。复用 `fixed-candidate-recovery`、`module-exact-release`、`module-migration-ownership`、Author `integration/`。 |
| I06 | Agent Run → Provider → Stop/Recover | 同 context 串行、共享 cwd 的不同 context 独立、队头阻塞、租约过期、停止/完成交错、重启后迟到证据、唯一账目、转录游标。Hook 另覆盖 scope 变更、过期贡献、单侧失效和 Run 取消。复用 `agent-provider-kernel`、`run-recovery`、`provider-fence-recovery`、`agent-completion-settlement` 和 `__testing__/state-machine-invariants.ts`。 |
| I07 | Timer → 有限事实 → Notify → 通道 | 取消或换版本与持久派发交错，恢复核对证据，事实持久化后 ack，撤回碰到晚回执，安静时段、额度、未知投递和显式重试。复用 `kernel-api-timers`、`notification-facts`、Notify `integration/`、Remind `builtin-remind`，渠道由本地接收端计数。 |
| I08 | 密钥、OAuth、预算与 HTTP 传输 | 用合成秘密做设置、更新、撤回和版本切换。验证公共输出及日志脱敏、OAuth 状态一次消费与过期、跨日预算结算、反向代理鉴权和 Cookie、SSE 断开及清理。复用 `system-secrets`、`oauth`、`module-model-budget`、`listen`、`steward-server`。 |
| I09 | Chat 工程与会话 → Pi/Remote → Web | 现有项目默认值、工作目录、离线浏览与编辑、发起/追问/重连/回执对齐、远端换节点、历史恢复。加入附件引用失效、文件大小边界、预览身份固定和页面可打开。复用 Chat `host-agent.integration.test.ts`、Remote `chat.integration.test.ts`、Web `integration/workspace-files.bun.test.ts`。 |
| I10 | Chat 观察接口 → Mind → 验证和用户更新 | 事件重放与游标、多个 Chat 同时更新、批准/撤回和执行竞态、遗忘 checkpoint、结果验证凭据与通知状态同步。复用 Chat `integration/chat-mind-updates.bun.test.ts`、Mind `integration/{mind-runtime,observation-pilot,storage-version}.bun.test.ts`。 |
| I11 | 外部入口和工具应用 | QQ/MCP 同一会话键和回执、断线重投和分片；Mail 用本地 IMAP fixture 验证 TLS 配置、页游标、草稿附件、删草稿与重连；Files 测版本恢复与并发冲突；Mermaid、File Viewer 测 Web 注册、升级换页和打开路由。 |
| I12 | 构建与发行 | CLI 打包后的资源定位、完整性和可执行位、干净目录启动、SDK 加载、Docker entrypoint 参数和退出码、原生及 Windows ACL smoke。复用 `scripts/build/*.bun.test.ts`、`smoke:entrypoints`、`process-native-acceptance.yml` 和 `windows-release-smoke.yml`。 |

## 4. 端到端主干（5 条）

执行于隔离临时实例，复用已登记页面、真实 HTTP/SSE 和 CLI/原生应用工具。外部 Provider、通知和账号使用确定性替身。涉及浏览器的步骤在第 09 批迁移验收后使用 Playwright，按主要控件、可见状态及下一步操作断言。失败保留终态与必要日志。

- [ ] **E01 初次启动与安装应用**。从干净目录启动 CLI，验证可用；通过原生应用生命周期安装 Web/示例应用，批准后页面可访问；投递重复请求验证引用同一回执；独立实例重启后已装应用和用户状态可用。
- [ ] **E02 开始并恢复 Chat 会话**。在浏览器选项目、工作目录和 Provider，发送含附件的消息，看到文本、工具轨迹和待处理提问，回答或取消；刷新/重连后保留顺序、草稿及回执，无重复消息；用第二会话验证可并行。
- [ ] **E03 作者发布和升级恢复**。Author 提交固定材料，用户审阅并升级运行中的示例应用；升级失败时原数据和可用版本能按回执恢复；随后成功激活，再用原生回滚核对页面、版本与数据。整个应用生命周期由原生功能执行，运行宿主持续提供服务。
- [ ] **E04 提醒和通知**。页面建重复提醒，控制时钟触发一次，看到通知和回执；模拟渠道丢回复以及临时实例恢复，校验可观察投递结果、取消与无重复发送。
- [ ] **E05 同意、观察、核对与撤回**。在 Chat 允许合成活动进入 Mind，触发观察、执行和结果验证，在 Web 查看结果，再暂停或撤回范围并等待迟到事件，确认公开视图和后续投递符合新权限。

## 5. 高风险盲区

以下是源码分支、当前工作树和已检查的测试断言推导出的补测项。P0 指数据安全、授权或重复副作用优先，P1 指主业务可用性或跨平台回归。批次中先查关联断言，再扩充缺失矩阵。

| 优先级 | 当前证据 | 优先补齐 |
| --- | --- | --- |
| P0 | `before-agent-start.ts` 并行收集贡献、使用 1.4 秒期限并二次读 scope。当前 `agent-provider-kernel.bun.test.ts` 有正常贡献及慢 Hook 继续执行。 | 收集时 scope revision、epoch、context/channel、活跃 hash 变更与 Run 取消的交错。拒绝的贡献和迟到贡献不会进入实际 Provider 请求；确定失败和超时均有可诊断原因。 |
| P0 | `v3-runtime.bun.test.ts` 已测并发、队头阻塞，`run-recovery` 和 `agent-completion-settlement` 已测部分停止/结算竞态。 | 用多运行记录、持久游标跨页、夹杂 unknown 的更长序列检验进度；失联与新旧 Provider 回调交错时由精确证据结算一次，并复用现有四个不变量助手。以当前同 context 容量和模型/timer 预算为契约。 |
| P0 | `module-channel` 现有早回复、晚回复和 drain；`timer-delivery.ts` 在 DB 提交后写入传输。 | 在提交前、已提交未写、部分写、已写丢回复、晚完成逐点故障注入。已知未发送和效果未知的公开状态、回执和重试行为逐条断言。 |
| P0 | `sqlite-backup*.bun.test.ts` 已覆盖 WAL 和恢复，`sqlite-migrations.bun.test.ts` 已覆盖 0001→0002 与回滚。开发指引仍写唯一 0001，当前迁移和测试明确有 0002。 | 以当前 schema 为准逐步补齐 marker 损坏、空间/权限失败、并发获取锁、恢复后应用数据根与 WAL 同代。事务 after-commit 在回滚及异常回调中单独验证。 |
| P0 | `fixed-candidate-recovery` 有精确审批和实际停止等待；`module-migration.ts` 有目录换入、回滚和孤立目录恢复。 | 逐点测试版本审批失效、进程停止证据迟到、覆盖后的数据归属、回执重读以及 GC 与备份/活跃进程交错。 |
| P0 | Mind 已有 `core-execution-privacy-race`、`core-forget-checkpoint`；Web/Chat/Provider Kit 的文件预览和 Hook 均有在途改动。 | 补跨仓 scope 撤回、节点离线再连接、旧引用及游标对新版本的可见性。用合成身份、夹具目录与受限路径，检查允许和拒绝分支。 |
| P1 | `kernel-api-timers` 已测换版本和恢复，Notify 有预算/事实集成，浏览器仅有独立脚本和夹具。 | 增补跨日/DST/日界并发，投递后 ack 及撤回，浏览器 SSE 重连、页加载失败与重复操作。覆盖桌面、中屏和窄屏下的可操作性。 |
| P1 | 原生 guardian 有三平台验收，Windows ACL 有发行 smoke。File Viewer、Mermaid、Setup 可见源码中没有发现独立常规测试文件。 | 原生后代退出、长路径、运行锁及资源文件验证保持真实平台覆盖；为这三个应用补应用入口 happy-path 和错误/清理路径。 |

## 6. 分批执行顺序

按依赖顺序执行。每个带字母的子批次独立开会话、验收和交接，单个会话聚焦一个核心状态机或一个子应用。若一行仍涉及多个独立写入范围，按模块分开执行。跨仓场景指定一个测试归属仓，其余仓库作为夹具或依赖。交接只记录改动路径、已跑检查、缺口及下一子批次。U 对应第 2 节，I/E 对应第 3/4 节，同一编号可以分别对应支撑用例与流程验收。

| 批次 | 范围 | 交付和验收 |
| --- | --- | --- |
| 01 | Contracts、Domain、Logging | 分模块执行 U 表驱动、`fast-check` 属性测试与生成 schema 对照。 |
| 02 | Runtime Config、SQLite 迁移/事务 | U、I02 前半，临时库、事务收敛与失败原子性。 |
| 03 | SQLite 备份恢复、原生 Process | I02 后半、I03 原生部分，按恢复阶段验证完整快照与实际退出。 |
| 04a | App SDK | U/I03，wire 合同、编解码与错误映射。 |
| 04b | Host | I03，真实进程握手、代次与资源释放。 |
| 04c | Module Channel | I03，超时、晚回复与传输故障的公开结果。 |
| 05a | Kernel 路由授权 | I04，身份、版本和调用可见性。 |
| 05b | Secrets | I08，读写、撤回、脱敏和 OAuth。 |
| 05c | HTTP Server | I08，listener、Cookie 和 SSE 生命周期。 |
| 06a | Agent Context 与启动前 Hook | I06，Context 状态、scope 变更、超时与取消后的贡献处理。 |
| 06b | Run 调度与停止恢复 | I06，同 Context 串行、队尾进度、租约与实际停止证据。 |
| 06c | Provider 结算 | I06，失联与迟到回执、一次结算和转录游标。 |
| 06d | 模型预算 | I08，日界、预留、超额和结算后的账目。 |
| 07a | 模块材料 | I05，固定摘要、来源、模式位、依赖和 staging。 |
| 07b | 审批与精确回执 | I04/I05，同 key、审批绑定、丢回复后的回执重读。 |
| 07c | 模块激活与回滚 | I05，版本切换、停止证据、安装和移除的状态收敛。 |
| 07d | 应用数据迁移 | I05，目录换入中断、恢复数据代次及原数据可读性。 |
| 07e | 材料 GC | I05，保留活跃、备份和待恢复引用。 |
| 08a | Kernel Timers | I07，派发、取消、版本切换及恢复。 |
| 08b | 有限事实 | I07，事实持久化、确认、撤回与迟到回执。 |
| 09a | Web 浏览器测试 | 迁移 Web 用例到 Playwright，保留已有行为断言。 |
| 09b | Remote 浏览器测试 | 迁移 Remote 的 Chat 集成测试，明确其 Playwright 依赖归属。 |
| 09c | Web 依赖清理、Chat 验证文档 | 分两次执行。09b 后清理 Web 的 `puppeteer-core` 并复验入口，随后更新 Chat 文档。完成后开始新增浏览器端到端用例。 |
| 10 | CLI、Web、Setup | I01、E01；配置起停仅针对临时实例，应用通过原生生命周期安装。 |
| 11 | Provider Kit、Pi、Remote | U/I06/I09 的 Provider 侧，转录、远端连接、Hook 接收和恢复。 |
| 12 | Chat、Web、File Viewer | I09、E02；真实 Web 注册、聊天恢复、附件及预览。 |
| 13 | Author、Web | I05、E03；用户审阅固定材料、应用升级与恢复。 |
| 14 | Notify、Remind | I07、E04，模拟渠道和重复提醒。 |
| 15a | Chat 观察范围 | I10，观察同意、范围变更、撤回及迟到事件。 |
| 15b | Mind 观察消费 | I10，重放、游标、并发消费与遗忘 checkpoint。 |
| 15c | Mind 执行与结果验证 | I10，执行时权限变化、结果归属和验证凭据。 |
| 15d | Mind 用户更新 | I10，更新投影、通知同步及撤回后的投递。 |
| 15e | Chat 与 Mind 端到端 | E05，仅新增跨应用验收，复用前序夹具和测试合同。 |
| 16 | QQ、MCP、Mail Attachments | U/I11，合成本地端点，外部协议和回执边界。 |
| 17 | Files、Mermaid | U/I11，独立应用正常入口、失败、恢复和清理。 |
| 18 | 测试脚本、构建发行脚本、Docker 入口 | U/I12，runner 发现、覆盖率合并、平台发行 smoke。 |

### 执行纪律

- [ ] **禁止在补测批次改生产代码。** 每次开工记录现有 diff，保留未提交的 Hook 等用户改动。交付范围限测试、夹具、测试依赖与锁文件、测试配置和验证文档。发现疑似 Bug 时记录最小复现、预期行为、实际结果和相关路径，并标明受影响验收项。生产修复单独征得授权后处理。禁止通过削弱断言让失败用例通过。
- [ ] **重验收仅强制用于第 01–08 批及其子批次中的 P0 核心逻辑。** 对照第 5 节，选取对应的授权、数据恢复或副作用不变量，由第二个 Agent 独立只读对抗审查，或执行定向变异校验。审查记录缺失的状态转移或反例。变异只在一次性隔离副本中做，先确认原版通过，再验证相关断言能识别指定行为变化，记录结果并清理副本。涉及 `AGENTS.md` 明确要求的状态机或跨模块改动，仍按其要求安排独立 reviewer。
- [ ] P1 和兄弟应用（包括 Mermaid、File Viewer、Setup）按常规验收公开契约与异常路径。每批确认新增用例被 `--list` 或应用入口纳入，用公开结果、事件及实际副作用计数验收。
- [ ] 有 DB 或进程的改动执行对应隔离 runner。主仓实施批次按 `AGENTS.md` 运行定向检查和收工前全量 `bun run verify:slice`，平台用例在对应 runner 记录结果。浏览器重点批次覆盖 `1440×900`、`1024×768`、`390×844`。
- [ ] 对每批记录执行命令、状态转移或故障覆盖、覆盖率来源和跳过条件。关键风险保留能独立复现的 fixture 和断言，避免用总覆盖率替代行为验收。

## 扫描范围与依据

- 主仓 `apps/{cli,server}`、`packages/{contracts,domain,logging,runtime-config,db,process,app-sdk,host,kernel}`、`scripts/`、`.github/workflows/`、`docs/` 和当前未提交的相关源码。入口依据为 `AGENTS.md`、`docs/zh/architecture.md`、`package.json`、`scripts/{run-bun-tests,run-api-tests,verify-slice,local-ci}.ts` 及相邻测试。
- 同级 `chrona-module-*` 和 `chrona-provider-kit` 做了源码入口、构建/测试脚本、签入测试及组合链路盘点。File Viewer、Mermaid、Mail Attachments 是当前工作区可见源码快照。部署快照、生成 bundle、依赖目录、审计材料与临时结果按其实际用途排除在生产源码覆盖基线之外。
