# 预期表现表规范（Behavioral Specification Standard）

本文档定义 Chrona 及其独立应用模块的 **预期表现表（Behavioral Specification / Expected Behavior Matrix）** 编写规范、编号规则、模板结构与开发测试联动流程。

预期表现表是**外部可观测行为的唯一事实来源（Single Source of Truth）**：开发以它明确边界与交付标准，测试以它作为验收基准。

---

## 1. 定位与边界

### 1.1 只写什么 / 不写什么
- **只写外部可观测表现**：用户看到的页面状态与文案、CLI 输出与退出码、HTTP/SDK 返回结构、持久化的业务结果、触发的通知/审批/拦截动作、日志可诊断性。
- **不写内部实现细节**：不写内部函数名、私有类结构、内部账本行或临时缓存策略（除非它本身是对外合同），保证重构实现时规范依然稳定。
- **目标与现状分离**：每条预期表现必须标注当前验证状态，不把“代码已存在”等同于“测试已通过”或“真实环境已验收”。

### 1.2 两层归属（对齐 Chrona 架构边界）

遵循 [开发指引](../../AGENTS.md) 与 [独立应用边界](../zh/independent-applications.md)，预期表现表分两层维护，**不在主仓维护具体应用的页面或业务细则**：

| 层级 | 存放位置 | 负责内容 |
| :--- | :--- | :--- |
| **系统与内核层** | `Chrona/docs/specs/` | 全局不变量（`invariants.md`）、端到端核心旅程（`journeys.md`）、内核/宿主/CLI/HTTP/DB/SDK 子系统规范 |
| **独立应用层** | `chrona-module-<name>/docs/behavior-spec.md` | 各独立应用自身的工具、页面、状态流转、异常边界与验收用例映射 |

---

## 2. 目录与模板

```text
Chrona/docs/specs/
├── README.md                                  # 本规范与 ID 注册表
└── _templates/
    ├── system-invariants.template.md          # 全局不变量模板（INV-xxx）
    ├── journey-spec.template.md               # 端到端旅程模板（JOURNEY-xxx）
    └── module-behavior-spec.template.md       # 子系统 / 独立应用预期表现表模板
```

新建规范时，从 `_templates/` 复制对应模板，不要自创列结构。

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
| `KERNEL` | 通用内核（Run 队列、授权、审批、定时器、通知事实） | `Chrona/docs/specs/kernel.md` |
| `HOST` | 模块宿主、进程生命周期与资源边界 | `Chrona/docs/specs/host.md` |
| `CLI` | `@chrona-org/cli` 命令行（setup、start、backup、doctor 等） | `Chrona/docs/specs/cli.md` |
| `HTTP` | `apps/server` 通用传输与内核端点 | `Chrona/docs/specs/http.md` |
| `DB` | SQLite/Prisma 迁移、备份恢复与运行锁 | `Chrona/docs/specs/db.md` |
| `SDK` | `packages/app-sdk` 与 `packages/contracts` 公共合同 | `Chrona/docs/specs/sdk.md` |

### 3.2 独立应用前缀（维护在各自仓库 `docs/behavior-spec.md`）

| 前缀 | 对应仓库 |
| :--- | :--- |
| `AUTHOR` | `chrona-module-author` |
| `CHAT` | `chrona-module-chat` |
| `FILES` | `chrona-module-files` |
| `VIEWER` | `chrona-module-file-viewer` |
| `MAIL` | `chrona-module-mail-attachments` |
| `MCP` | `chrona-module-mcp` |
| `MEM` | `chrona-module-memory-local` |
| `MERMAID` | `chrona-module-mermaid` |
| `MIND` | `chrona-module-mind` |
| `NOTIFY` | `chrona-module-notify` |
| `PI` | `chrona-module-pi` |
| `QQ` | `chrona-module-qq` |
| `REMIND` | `chrona-module-remind` |
| `REMOTE` | `chrona-module-remote` |
| `SETUP` | `chrona-module-setup` |
| `WEB` | `chrona-module-web` |
| `PKIT` | `chrona-provider-kit` |

> 新增模块时，先在本表登记唯一前缀，再创建该模块的 `docs/behavior-spec.md`。

---

## 4. 核心字段与状态定义

### 4.1 表格列定义
1. **ID**：唯一编号（如 `KERNEL-001`）。
2. **场景 / 前置条件 (Given)**：触发前的系统状态、权限、配置或数据条件。
3. **触发动作 (When)**：用户操作、CLI 命令、API/工具调用、定时唤醒或外部事件。
4. **预期表现 (Then)**：正向场景下的外部可观测结果（界面、返回值、持久状态、副作用）。
5. **异常 / 边界表现**：超时、断连、未授权、重复提交、空数据、结果未知等情况下的预期表现（**必填**，不能省略）。
6. **验证层级与用例**：测试层级（`Unit` / `API` / `Integration` / `E2E` / `Browser` / `Manual`）+ 具体测试文件路径或用例标识。
7. **状态**：严格区分以下 5 种状态，禁止混用：

| 状态值 | 含义 |
| :--- | :--- |
| `planned` | 已确认预期表现，尚未实现 |
| `implemented` | 代码已实现，但缺少对应自动化验证 |
| `tested` | 已有自动化测试覆盖并通过（本地/CI） |
| `verified` | 已完成隔离验收或真实浏览器/端到端验证 |
| `deprecated` | 行为已下线或被新条目替代（保留编号并注明替代 ID） |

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

---

## 6. 开发与测试联动流程

1. **先表后码（Spec-First）**：新增功能或调整对外行为前，先在对应预期表现表新增/修改条目（状态标为 `planned`），再进行实现。
2. **ID 进测试**：编写自动化测试时，在 `describe` 或 `test` 标题中引用对应 ID，便于反向追溯与覆盖率盘点：
   ```ts
   test("[KERNEL-001] 批准仅绑定具体动作且不产生 standing grant", async () => {
     // ...
   });
   ```
3. **行为变更同步更新**：若实现过程中因设计调整改变了对外表现，必须在同一批改动中同步更新预期表现表。
4. **收工核对**：提交前确认改动涉及的条目状态准确（`implemented` vs `tested` vs `verified`），测试路径有效。
