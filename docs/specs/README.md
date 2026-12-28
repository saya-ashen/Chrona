# 预期表现表规范（Behavioral Specification Standard）

本文档定义 Chrona 及其独立应用模块的 **预期表现表（Behavioral Specification / Expected Behavior Matrix）** 编写规范、编号规则、模板结构与开发测试联动流程。

已迁入 [chrona-design](../../../chrona-design/README.md) 的跨仓行为以设计仓正文为准。本表保留对应行为编号、验证用例和实施状态。尚未迁入的行为仍以所属规范正文为准。

---

## 1. 定位与边界

### 1.1 只写什么 / 不写什么
- **只写外部可观测表现**：用户看到的页面状态与文案、CLI 输出与退出码、HTTP/SDK 返回结构、持久化的业务结果、触发的通知/审批/拦截动作、日志可诊断性。
- **不写内部实现细节**：不写内部函数名、私有类结构、内部账本行或临时缓存策略（除非它本身是对外合同），保证重构实现时规范依然稳定。
- **目标与现状分离**：每条预期表现必须标注当前状态，并通过验证列与测试标签区分“仅静态关联既有测试”与“已挂接行为 ID 追溯”，不把“代码已存在”等同于“真实环境已验收”。

### 1.2 两层归属（对齐 Chrona 架构边界）

遵循 [开发指引](../../AGENTS.md) 与 [独立应用边界](../zh/independent-applications.md)，预期表现表分两层维护，**不在主仓维护具体应用的页面或业务细则**：

| 层级 | 存放位置 | 负责内容 |
| :--- | :--- | :--- |
| **系统与内核层** | `Chrona/docs/specs/` | 全局不变量（`invariants.md`）、端到端核心旅程（`journeys.md`）、内核/宿主/CLI/HTTP/DB/SDK 子系统规范、运行底座（`runtime-foundation.md`）与发行部署规范（`release.md`） |
| **独立应用层** | `chrona-module-<name>/docs/behavior-spec.md` | 各独立应用自身的工具、页面、状态流转、异常边界与验收用例映射 |

---

跨仓实施顺序见[全工作区架构审计执行方案](../../../chrona-design/plans/architecture-audit-execution.md)。Provider 插件、页面与 Files 等应用级验收由各独立仓维护。

## 2. 目录与模板

```text
Chrona/docs/specs/
├── README.md                                  # 本规范与全局 ID 前缀注册表
├── invariants.md                              # 全局系统不变量（INV-xxx）
├── journeys.md                                # 跨模块端到端核心用户旅程（JOURNEY-xxx）
├── kernel.md                                  # 通用内核与 50 个公开工具（KERNEL-xxx）
├── host.md                                    # 模块宿主、脚本环境与资源计量（HOST-xxx）
├── sdk.md                                     # 应用 SDK 与公开 wire/manifest 合同（SDK-xxx）
├── db.md                                      # SQLite 迁移、事务、运行锁与备份恢复（DB-xxx）
├── http.md                                    # HTTP 传输、listener 转发与健康端点（HTTP-xxx）
├── cli.md                                     # 本地 CLI 命令、Setup、管理与诊断（CLI-xxx）
├── runtime-foundation.md                      # 跨平台进程监督、敏感信息脱敏、日界与运行配置（FOUND-xxx）
├── release.md                                 # 发行二进制、资源清单、容器入口与部署前检查（REL-xxx）
└── _templates/
    ├── system-invariants.template.md          # 全局不变量模板（INV-xxx）
    ├── journey-spec.template.md               # 端到端旅程模板（JOURNEY-xxx）
    └── module-behavior-spec.template.md       # 子系统 / 独立应用预期表现表模板
```

新建规范时，从 `_templates/` 复制对应模板，不要自创列结构。条目较多（超过 30 条）的子系统表应按职责或命名空间拆分二级/三级子表，避免百行平铺巨表，且每张子表均须保留完整的表头与列数。

---

## 3. 编号规则（ID Registry）

每条预期表现必须拥有**全局唯一、不可复用**的编号，格式为：

```text
<PREFIX>-<NNN>
```

- `<PREFIX>`：全大写字母，标识所属域或模块。
- `<NNN>`：三位递增数字（如 `001`、`002`）；条目废弃时标记为 `deprecated`，**禁止**把旧编号重新分配给新行为。

### 3.1 系统与主仓前缀

| 前缀 | 归属范围 | 推荐文件 |
| :--- | :--- | :--- |
| `INV` | 全局系统不变量（安全、授权、凭据、状态机底线） | `Chrona/docs/specs/invariants.md` |
| `JOURNEY` | 跨模块端到端核心用户旅程 | `Chrona/docs/specs/journeys.md` |
| `KERNEL` | 通用内核（7 个公共命名空间 47 工具、Run 队列、授权、审批、定时器、有限事实） | `Chrona/docs/specs/kernel.md` |
| `HOST` | 模块宿主、脚本/环境准备与资源计量 | `Chrona/docs/specs/host.md` |
| `CLI` | `@chrona-org/cli` 命令行（setup、start、backup、doctor、admin 等） | `Chrona/docs/specs/cli.md` |
| `HTTP` | `apps/server` 通用传输、listener 转发与内核端点 | `Chrona/docs/specs/http.md` |
| `DB` | SQLite/Prisma 迁移、事务作用域、备份恢复与运行锁 | `Chrona/docs/specs/db.md` |
| `SDK` | `packages/app-sdk` 与 `packages/contracts` 公共合同 | `Chrona/docs/specs/sdk.md` |
| `FOUND` | `packages/process`、`packages/logging`、`packages/domain`、`packages/runtime-config` 运行底座 | `Chrona/docs/specs/runtime-foundation.md` |
| `REL` | `scripts/build`、`Dockerfile`、`scripts/deployment-controls.ts` 发行构建与部署门禁 | `Chrona/docs/specs/release.md` |

### 3.2 独立应用前缀（维护在各自仓库 `docs/behavior-spec.md`）

| 前缀 | 对应仓库 | 当前模块状态 |
| :--- | :--- | :--- |
| `AUTHOR` | `chrona-module-author` | 活跃 |
| `CHAT` | `chrona-module-chat` | 活跃 |
| `FILES` | `chrona-module-files` | 活跃 |
| `VIEWER` | `chrona-module-files` | 合并到 Files，保留预览编号 |
| `MAIL` | `chrona-module-mail-attachments` | 活跃 |
| `MCP` | `chrona-module-mcp` | 活跃 |
| `MERMAID` | `chrona-module-mermaid` | 活跃 |
| `MIND` | `chrona-module-mind` | 活跃 |
| `NOTIFY` | `chrona-module-notify` | 活跃 |
| `PI` | `chrona-module-pi` | 活跃 |
| `QQ` | `chrona-module-qq` | 活跃 |
| `REMIND` | `chrona-module-remind` | 活跃 |
| `REMOTE` | `chrona-module-remote` | 活跃 |
| `SETUP` | `chrona-module-setup` | 已退役，保留历史编号 |
| `STORE` | `chrona-module-store` | 活跃 |
| `DIRECT` | `chrona-module-direct` | 活跃 |
| `WEB` | `chrona-module-web` | 活跃 |
| `PKIT` | `chrona-provider-kit` | 活跃 |

### 3.3 暂停与归档模块前缀（保留编号防重用）

以下模块按[退役契约](../../../chrona-design/architecture.md#页面与模块退役)移出常规补测与发行验收范围。前缀登记保留供查询历史。

| 前缀 | 对应仓库 | 归档说明 |
| :--- | :--- | :--- |
| `MEM` | [归档参考](../../../archive/chrona-module-memory-local/docs/behavior-spec.md) | 保留历史编号 |
| `EVENTS` | 已退役 | 保留历史编号 |

> 新增模块时，先在本表登记唯一前缀，再创建该模块的 `docs/behavior-spec.md`。

---

## 4. 核心字段与状态定义

### 4.1 表格列定义
1. **ID**：唯一编号（如 `KERNEL-001`）。
2. **场景 / 前置条件 (Given)**：触发前的系统状态、权限、配置或数据条件。
3. **触发动作 (When)**：用户操作、CLI 命令、API/工具调用、定时唤醒或外部事件。
4. **预期表现 (Then)**：正向场景下的外部可观测结果（界面、返回值、持久状态、副作用）。
5. **异常 / 边界表现**：超时、断连、未授权、重复提交、空数据、结果未知等情况下的预期表现（**必填**，不能省略）。
6. **验证层级与用例**：测试层级（`Unit` / `API` / `Integration` / `E2E` / `Browser` / `Manual`）+ 具体测试文件路径或用例标识（不得空白或填“无”）。
7. **状态**：严格区分以下 5 种状态，禁止混用：

| 状态值 | 含义 | 验证深度说明 |
| :--- | :--- | :--- |
| `planned` | 已确认预期表现，尚未实现或源码仍有已知缺口 | 允许指向未启用的目标用例或 `待补` |
| `implemented` | 代码已实现，但尚无完整对应的正反例自动化断言 | 验证列注明已有局部覆盖及待补缺口 |
| `tested` | 已有明确对应的自动化测试覆盖该条正反例行为 | `check:specs` 自动区分两档深度：**StaticRef**（静态关联既有测试文件）与 **[ID]Tag**（测试声明中显式标注 `[PREFIX-NNN]` 并建立双向追溯）；未实际运行的静态核对须在文档头部如实声明 |
| `verified` | 已在隔离真实环境、目标平台或真实浏览器完成端到端验收 | 必须同时具备有效验收证据与 `[ID]` 追溯（或明确验收记录） |
| `deprecated` | 行为已下线或被新条目替代 | 保留原编号禁止重用，并在说明中注明下线原因或替代 ID |

---

## 5. 编写质量要求

1. **可判定（Testable）**：避免“体验流畅”“合理报错”等模糊词；明确写出“返回 HTTP 403 且不执行副作用”“按钮禁用并显示明确原因”。
2. **必须覆盖反例与异常**：
   - 涉及队列、配额、显式重试、跨事务等待的行为，必须显式写出终态释放、不饿死尾任务、幂等/不重复执行等反例预期。
   - 涉及外部副作用时，必须写明“结果未知”如何标记，且不得静默猜测重放。
3. **UI 模块覆盖五态与三视口**：
   - 带页面的模块必须覆盖 `空 / 加载 / 错误 / 等待（审批/处理中） / 完成` 五种状态。
   - 响应式布局需在 `1440×900`、`1024×768`、`390×844` 下验证，手机端无横向滚动。
4. **可诊断性**：对调用方隐藏敏感细节的失败场景，需明确日志必须保留结构化失败原因。
5. **跨层可追溯**：`journeys.md` 的每条端到端旅程除关联 `INV-xxx` 外，还应关联关键子系统或模块规范 ID（如 `KERNEL-xxx`、`CLI-xxx`、`WEB-xxx`），便于评估底层改动的影响面。

### 5.1 过程行为的测试粒度

用户在操作结束前就能观察或操作的行为，必须测过程。五态截图、最终数据正确和单元测试通过，均不能单独证明过程正确。编写和评审时逐项核对：

1. **按实际运行路径选模式。** 从当前注册声明、配置或协商结果找出改变数据来源、传输方式或展示时机的能力组合。必须包含实际使用的组合；有不同路径时，用同一输入对照测试，标题标明模式。无需穷举无关配置。测试替身从真实边界提供输入，不得直接注入已合并的页面状态来证明跨层行为。
2. **按用户能分辨的变化设断言。** 对每个关键转换写明“已发生什么 → 暂不允许什么发生 → 此刻应看见什么、能做什么、哪些内容不得出现”。至少区分首次出现、进行中更新、局部完成但整体仍在进行、整体结束中适用的阶段。并发对象分别核对身份、顺序、数量和状态；重复更新不能产生重复项。
3. **让测试控制下一步。** 用可释放的事件或响应暂停推进，先在用户实际使用的界面或公开接口上做有界断言，再放行下一步。确认操作尚未结束，失败时也要释放等待。不要用固定睡眠、等待最终响应、刷新后补看或仅检查事件已发出来代替过程断言。必需元素不存在时必须失败，不能用条件分支跳过验证。
4. **用反例审查覆盖。** 假设系统把全部中间变化推迟到最后一次性展示，终态完全正确：指出哪条断言会在放行终态之前失败。若没有，过程仍未覆盖。回归用例须记录故障模式、失败阶段及可用的对照结果；未运行、未覆盖和已复现但未修复分别说明，不能以其他模式通过代替。

---

## 6. 开发、测试与门禁联动流程

1. **先表后码（Spec-First）**：新增功能或调整对外行为前，先在对应预期表现表新增/修改条目（状态标为 `planned`），再进行实现。
2. **ID 进测试**：新增或修改自动化测试时，必须在 `describe`、`test` 或 `it` 的用例标题中引用对应 ID（如 `test("[KERNEL-001] ...", ...)`），禁止仅写在普通代码注释里充数。存量 `StaticRef` 用例在后续触及或补测批次中逐步补齐 `[ID]` 标签。
3. **行为变更同步更新**：若实现过程中因设计调整改变了对外表现，必须在同一批改动中同步更新预期表现表。
4. **自动化校验门禁**：
   - `scripts/*.bun.test.ts` 和 `packages/kernel/src/__testing__/*.bun.test.ts` 中的元测试验证测试夹具与 CI 门禁，不作为产品行为规范覆盖。
   - 运行 `bun run check:specs`（或只查主仓 `bun run check:specs --repo-only`）查看各文件的 `Plan / Impl / Test / Verif` 分布，以及 `StaticRef` 与 `[ID]Tag` 比例。
   - `bun scripts/chrona.ts check all`、`bun scripts/chrona.ts check specs` 及改动 `docs/specs/` 或校验脚本时的 `bun run verify:slice` 会自动执行主仓规范完整性检查，拦截未登记前缀、重复 ID、非法状态、破损表格列数及不存在的测试文件路径。
