# dsh-offload

面向 **DeepSeek Harness (DSH)** 的**零运行时依赖 LLM 微图任务卸载插件**。

核心设计原则：**不做纯 0-Token 字符串工具包，不靠多路并发刷速度**，而是通过内置零依赖 `StateGraph` 确定性状态机 + O(1) 隔离小上下文窗口 + 事务性回滚 + DSH 官方 `fs/observed` 观测同步，把日常开发中最高频、最容易发散滚雪球的多轮试错任务整段卸载出去，并让主 Agent 像自己亲手完成一样无缝接管。

---

## 核心能力（v0.3.0）

### `offload_fix_loop` — 串行确定性报错自愈闭环
当编译、类型检查、Lint 或多模块单测失败时，将整段 **「校验 → 解析定位 → 生成补丁 → 落盘复测 → 失败回滚重试」** 卸载到隔离的串行 `StateGraph` 中闭环执行：

1. **高触发率官方路由触发与失败缓存复用（零日志压缩、零 System Prompt 篡改）**：结合静态启动期 `systemPrompt.section` 与 DSH 官方 `tools/post-execute`（`additionalContexts` + `form: 'notice'`），在 `pwsh` / `bash` 跑出的构建/类型检查/单测失败瞬间，**原样保留终端输出**并递送精准路由提示（100% 保护 DeepSeek Prefix KV Cache）；同时通过短 TTL `RecentFailedCheckCache` 复用刚失败的校验输出（任何 `edit`/`write` 立即失效），免去首轮重复跑命令的时间，而落盘后的复测始终 100% 实跑。
2. **精准确定性定位（消除开放式 ReAct 发散摸索）**：自动解析跨语言报错（TypeScript / Vitest / Jest / ESLint / Pytest / Go / Rust / Java），保留全部独立失败用例与自定义异常栈帧；只读测试片段自动标注精确行号与 `>` 报错行高亮标记（并按需携带顶部测试路由 setup），实现文件按 Tier 分层全量加载且严防截断。
3. **只读父上下文继承 + 原生 `edit` 补丁模式**：默认开启 `fixLoop.inheritParentContext: true`，只读复用父会话完全一致的 `system + tools + derivedMessages` 前缀通过 DSH 原生 `ctx.llm.stream()`（**DeepSeek-V4.1-Flash，`reasoningEffort: low`，不设 `max_tokens`**）直接吃到 **~100% Prefix KV Cache 命中（0.02 元/M）** 且零父→子信息差；模型直接发出原生 `edit` tool-call，由 `StateGraph` 拦截并统一执行事务落盘与校验，绝不向主会话灌入多轮试错垃圾。
4. **事务安全网与严格保护**：
   * 默认 `allowEditTests: false`，硬性拒绝任何修改测试文件的补丁；
   * 每轮落盘前内存快照，若复测失败数未严格下降自动回滚该轮坏补丁，并带着失败教训继续下一轮（有界循环 `maxIterations: 5`）；
   * 保留文件原有 CRLF / LF 行尾格式。
5. **主 Agent 无缝自然接受**：
   * 所有修改后的文件自动通过 DSH `ctx.fs` 发射带最新 CAS 版本号的 `fs/observed` 事件，主 Agent 后续可直接 `edit`；
   * 结案报告基于工具运行前后精确快照生成 **纯本次改动的 Unified Diff**（不受脏工作区已有改动干扰），并附带显式 `0 test files modified` 守卫声明与 **真实命令绿灯凭证（`exit code 0` + `Test Files / Tests` 统计）**。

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
| `registerTools` | `true` | 是否向 DSH 注册 `offload_fix_loop` |
| `showStats` | `true` | 是否在报告末尾附带迭代与耗时统计 |
| `llm.provider` | 自动继承/检测 DeepSeek | 可选 DSH 内部 provider 路由（模型统一为 `deepseek-flash`） |
| `llm.reasoningEffort` | `'low'` | Flash 思考强度（默认 `low`，不设 `max_tokens`） |
| `llm.endpoint` | 无 | 可选 OpenAI-Compatible 端点（`baseUrl`、`apiKey`、`model`） |
| `fixLoop.maxIterations` | `5` | 最大串行修复迭代轮次（上限 8） |
| `fixLoop.checkTimeoutMs` | `120000` | 单条校验命令超时（ms） |
| `fixLoop.llmTimeoutMs` | `65000` | 单次 Flash 补丁生成超时（ms） |
| `fixLoop.timeoutMs` | `240000` | 单次 `offload_fix_loop` 总超时（ms） |
| `fixLoop.inheritParentContext` | `true` | 只读继承父会话前缀，吃满 Prefix KV Cache 并消除交接信息差 |

---

## 验证

```bash
pnpm run typecheck
pnpm test
pnpm run build
```
