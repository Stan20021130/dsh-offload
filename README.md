# dsh-offload

面向 **DeepSeek Harness (DSH)** 的**零运行时依赖 LLM 微图任务卸载插件**。

核心设计原则：**不做纯 0-Token 字符串工具包，不靠多路并发刷速度**，而是通过内置零依赖 `StateGraph` 确定性状态机 + O(1) 隔离小上下文窗口 + 事务性回滚 + DSH 官方 `fs/observed` 观测同步，把日常开发中最高频、最容易发散滚雪球的多轮试错与跨文件批改任务整段卸载出去，并让主 Agent 像自己亲手完成一样无缝接管。

---

## 核心能力（v0.4.0）

### 1. `offload_fix_loop` — 串行确定性报错自愈闭环
当编译、类型检查、Lint 或多模块单测失败时，将整段 **「校验 → 解析定位 → 生成补丁 → 落盘复测 → 失败回滚重试」** 卸载到隔离的串行 `StateGraph` 中闭环执行：

1. **高触发率官方路由触发与失败缓存复用（零日志压缩、零 System Prompt 篡改）**：结合静态启动期 `systemPrompt.section` 与 DSH 官方 `tools/post-execute`（`additionalContexts` + `form: 'notice'`），在 `pwsh` / `bash` 跑出的构建/类型检查/单测失败瞬间，**原样保留终端输出**并递送精准路由提示（100% 保护 DeepSeek Prefix KV Cache）；同时通过短 TTL `RecentFailedCheckCache` 复用刚失败的校验输出（任何 `edit`/`write` 立即失效），免去首轮重复跑命令的时间，而落盘后的复测始终 100% 实跑。
2. **按失败位置定位**：自动解析 TypeScript、Vitest、Jest、ESLint、Pytest、Go、Rust 和 Java 报错。模型先收到按层级选出的实现原文窗口，再收到相关的带行号测试片段；薄 Barrel 导出文件穿透提权真正实现后自动降权，不抢占每轮 4 个文件、28,000 字符的实现上下文配额。验证回滚后，下一轮优先扩展涉及的文件窗口。
3. **只读父上下文继承 + 原生 `edit` 补丁模式**：默认开启 `inheritParentContext: true`，只读复用父会话完全一致的 `system + tools + derivedMessages` 前缀通过 DSH 原生 `ctx.llm.stream()`（**DeepSeek-V4.1-Flash，`reasoningEffort: low`，不设 `max_tokens`**）直接吃到 **~97%–100% Prefix KV Cache 命中（0.02 元/M）** 且零父→子信息差；模型直接发出原生 `edit` tool-call，由 `StateGraph` 拦截并统一执行事务落盘与校验，若偶发误调非 `edit` 工具则在原前缀内拒收续聊（保留 KV Cache，不掉入冷启动回退），绝不向主会话灌入多轮试错垃圾。
4. **事务安全网与严格保护**：
   * 默认 `allowEditTests: false`，硬性拒绝任何修改测试文件的补丁；
   * 2–3 个支持单文件快验的失败模块逐个验证，再跑一次原始命令。其余场景使用有界小批量，逐轮执行原始命令。只用完整的复测判断补丁是否通过或取得进展；
   * 总预算为回滚和交付留出时间，验证中断自动恢复当轮未验收写入；回滚后的下一轮携带失败断言、被拒绝的修改思路与已保留文件清单；保留文件原有 CRLF / LF 行尾格式。
5. **主 Agent 无缝自然接受**：
   * 所有修改后的文件自动通过 DSH `ctx.fs` 发射带最新 CAS 版本号的 `fs/observed` 事件，主 Agent 后续可直接 `edit`；
   * 回执先列实际执行命令、退出码和可提取的测试数，再列逐文件根因、文件版本同步状态和本次改动的完整快照 Unified Diff；验证通过后通过 `additionalContexts` 提示主 Agent 直接使用回执。

### 2. `offload_refactor_migrate` — 跨文件语义迁移与契约重构闭环
当需要在 **3–20+ 个文件** 中执行一致的 API 替换、Helper 迁移、参数对象重构或契约升级（正则/sed 无法安全处理语义参数映射与 `import` / `import type` 清理），并需要跑 `tsc` / 单测验收时：

1. **按范围发现候选文件**。支持 `files`、`pattern`、`symbols` 和 `scopeHints`，发现阶段无需模型调用。`excludeFiles` 和测试文件保护适用于发现、批改、自愈与残留检查。
2. **顺序分批编辑**。默认每批最多 4 个文件、34,000 源码字符。单次最多处理 32 个目标，达到上限而仍有目标待处理时会报告覆盖不完整。每批只允许写入该批选中的文件。
3. **验证与回滚**。顺序执行用户指定的命令，自愈只保留完整复验中得到改善且没有让已通过检查失败的改动。开启 `rollbackOnFailure: true` 后，验收未通过、取消、超时或图执行异常都会恢复本次编辑。
4. **验收回执**。覆盖范围完整且全部检查通过后才能返回 `RESOLVED`。指定 `pattern` 时，还要求在同一范围内完成残留扫描并确认零匹配。回执包含逐文件 CAS 同步状态和最终快照差异。结构化输出用 `residualCheckComplete` 标明残留计数是否覆盖了整个范围。

---

## 安装与使用

```bash
pnpm install
pnpm run build
dsh plugin --profile <your-profile> add /绝对路径/dsh-offload
```

### 配置项

| 字段 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `registerTools` | `true` | 是否向 DSH 注册 `offload_fix_loop` 与 `offload_refactor_migrate` |
| `showStats` | `true` | 是否在报告末尾附带迭代与耗时统计 |
| `llm.provider` | 自动继承/检测 DeepSeek | 可选 DSH 内部 provider 路由（模型统一为 `deepseek-flash`） |
| `llm.reasoningEffort` | `'low'` | Flash 思考强度（默认 `low`，不设 `max_tokens`） |
| `llm.endpoint` | 无 | 可选 OpenAI-Compatible 端点（`baseUrl`、`apiKey`、`model`） |
| `fixLoop.maxIterations` | `5` | `offload_fix_loop` 最大串行修复迭代轮次（上限 8） |
| `fixLoop.checkTimeoutMs` | `120000` | 单条校验命令超时（ms） |
| `fixLoop.llmTimeoutMs` | `65000` | 单次 Flash 补丁生成超时（ms） |
| `fixLoop.timeoutMs` | `240000` | 单次 `offload_fix_loop` 总超时（ms） |
| `fixLoop.inheritParentContext` | `true` | 只读继承父会话前缀，吃满 Prefix KV Cache |
| `migrate.batchMaxFiles` | `4` | `offload_refactor_migrate` 每批最大文件数（上限 6） |
| `migrate.batchMaxChars` | `34000` | `offload_refactor_migrate` 每批最大源码字符数（上限 44000） |
| `migrate.maxHealIterations` | `2` | 迁移后图内最大自愈轮次（上限 4） |
| `migrate.checkTimeoutMs` | `120000` | 单条校验命令超时（ms） |
| `migrate.llmTimeoutMs` | `65000` | 单批 Flash 迁移/自愈超时（ms） |
| `migrate.timeoutMs` | `240000` | 单次 `offload_refactor_migrate` 总超时（ms） |
| `migrate.inheritParentContext` | `true` | 只读继承父会话前缀，吃满 Prefix KV Cache |

---

## 验证

```bash
pnpm run typecheck
pnpm test
pnpm run build
```
