# dsh-offload

面向 **DeepSeek Harness (DSH)** 的**零运行时依赖 LLM 微图任务卸载插件**。

核心设计原则：**不做纯 0-Token 字符串工具包，不靠多路并发刷速度**，而是通过内置零依赖 `StateGraph` 确定性状态机 + O(1) 隔离小上下文窗口 + 事务性回滚 + DSH 官方 `fs/observed` 观测同步，把日常开发中最高频、最容易发散滚雪球的多轮试错与跨文件批改任务整段卸载出去，并让主 Agent 像自己亲手完成一样无缝接管。


## 核心能力

### 1. `offload_fix_loop` — 串行确定性报错自愈闭环
当编译、类型检查、Lint 或多模块单测失败时，将整段 **「校验 → 解析定位 → 生成补丁 → 落盘复测 → 失败回滚重试」** 卸载到隔离的串行 `StateGraph` 中闭环执行：

1. **高触发率官方路由触发与失败缓存复用（零日志压缩、零 System Prompt 篡改）**：结合静态启动期 `systemPrompt.section` 与 DSH 官方 `tools/post-execute`（`additionalContexts` + `form: 'notice'`），在 `pwsh` / `bash` 跑出的构建/类型检查/单测失败瞬间，**原样保留终端输出**并递送精准路由提示（100% 保护 DeepSeek Prefix KV Cache）；同时通过短 TTL `RecentFailedCheckCache` 复用刚失败的校验输出（任何 `edit`/`write` 立即失效），免去首轮重复跑命令的时间，而落盘后的复测始终 100% 实跑。
2. **按失败位置定位**。识别 TypeScript、Vitest、Jest、ESLint、Pytest、Go、Rust、Java 和 GCC/Clang/MSVC 诊断。JS/TS 按源码就近的 `tsconfig.json` 解析继承配置和路径别名，也能跟进薄 Barrel 的 re-export。其他语言可沿 Python `src` 布局、Go 本地包、Rust 模块、Java 限定类名和 C/C++ 工作区头文件定位。模型收到有限额的可编辑原文和带行号的失败证据。
3. **只读父上下文继承 + 原生 `edit` 补丁模式**：默认开启 `inheritParentContext: true`，只读复用父会话完全一致的 `system + tools + derivedMessages` 前缀通过 DSH 原生 `ctx.llm.stream()`（**DeepSeek-V4.1-Flash，`reasoningEffort: low`，不设 `max_tokens`**）直接吃到 **~97%–100% Prefix KV Cache 命中（0.02 元/M）** 且零父→子信息差；模型直接发出原生 `edit` tool-call，由 `StateGraph` 拦截并统一执行事务落盘与校验，若偶发误调非 `edit` 工具则在原前缀内拒收续聊（保留 KV Cache，不掉入冷启动回退），绝不向主会话灌入多轮试错垃圾。
4. **事务安全网与严格保护**：
   * 默认 `allowEditTests: false`，硬性拒绝任何修改测试文件的补丁；
   * 自动快验支持 Vitest、Jest、Pytest、常规 `go test` 命令、Cargo 集成测试和 Maven Surefire。使用 `focusedCommands` 可以按失败文件填写项目自己的快验命令，例如 CMake 构建和 CTest 的组合。快验结束后会执行原始命令验收；
   * 总预算为回滚和交付留出时间，验证中断自动恢复当轮未验收写入；回滚后的下一轮携带失败断言、被拒绝的修改思路与已保留文件清单；保留文件原有 CRLF / LF 行尾格式。
5. **主 Agent 无缝自然接受**：
   * 所有修改后的文件自动通过 DSH `ctx.fs` 发射带最新 CAS 版本号的 `fs/observed` 事件，主 Agent 后续可直接 `edit`；
   * 回执先列实际执行命令、退出码和可提取的测试数，再列逐文件根因、文件版本同步状态和本次改动的完整快照 Unified Diff；验证通过后通过 `additionalContexts` 提示主 Agent 直接使用回执。

#### 项目验收预设

在项目目录（工具的 `cwd`）放置 `.dsh-offload.json`，按顺序列出各预设的命令。

```json
{
  "presets": {
    "check": ["pnpm run typecheck", "pnpm test", "pnpm run build"]
  }
}
```

- `{"preset":"check","mode":"verify"}` 实际跑完检查并返回各命令的结果。插件不调用模型或生成补丁，命令仍可按自身行为生成构建产物。
- `{"preset":"check","mode":"repair"}` 先运行检查，失败后进入修复和复测。首次检查全绿时子模型调用为零。
- `mode:"change"` 用于实现新需求、补充测试或调整文件结构。即使首次检查全绿也会按 `goal` 生成补丁，随后运行完整检查。
- 每次传入 `preset` 或 `commands`。省略 `mode` 时，预设默认 `verify`，直接传 `commands` 默认 `repair`。
- 如果 `check` 包含刚失败的命令，DSH 会在路由提示中给出该预设的修复调用。修复模式可以复用同一会话、同一实际工作目录下 60 秒内的完整失败结果，命令须完全匹配。回执标明首次诊断复用了几次，修后通过的检查均来自实际执行。

#### 文件结构调整和补单测

`fileOperations` 列出本轮授权且需要完成的结构操作。每项提供相对路径 `file`，移动另外提供目标路径 `to`。支持 `create`、`delete`、`rename`。同一事务可以更新现有文件的导入或在已有测试文件追加用例。需要编辑测试时传 `allowEditTests: true` 并将相关文件加入 `targetFiles`。完整检查通过后保留变更，失败时恢复原文件并移除当轮新建文件及空目录。

```json
{
  "mode": "change",
  "goal": "把现有设置模块移入 config 目录，更新入口引用，并在已有测试中补上默认值用例",
  "targetFiles": ["src/index.ts", "test/config.test.ts"],
  "fileOperations": [{"op": "rename", "file": "src/settings.ts", "to": "src/config/settings.ts"}],
  "allowEditTests": true,
  "commands": ["pnpm test"]
}
```

多个已有测试文件需要同一类改动时，可以用 `offload_refactor_migrate` 传入这些 `files`、`allowEditTests: true` 和完整检查命令。

### 2. `offload_refactor_migrate` — 跨文件语义迁移与契约重构闭环

用于跨文件的 API 替换、Helper 迁移、参数对象重构或契约升级。

1. **按范围发现候选文件**。支持 `files`、`pattern`、`symbols` 和 `scopeHints`。传入 `reference` 时按 TypeScript 编译器识别的导出符号查找别名导入、re-export 和命名空间访问。填写 `declarationFile` 与 `exportName`，可通过 `tsconfig` 指定项目配置或含 project references 的根配置。发现阶段不调用模型。`excludeFiles` 和测试文件保护适用于发现、批改、自愈与残留检查。
2. **顺序分批编辑**。总覆盖由 `migrate.timeoutMs` 和扫描范围决定。每批默认最多 4 个文件、34,000 源码字符。进入一批时才加载此批原文并校验指纹，发现后有外部改动的文件会报告冲突。超时或覆盖有缺口会记录在回执中。
3. **验证与回滚**。顺序执行用户指定的命令，自愈只保留完整复验中得到改善且没有让已通过检查失败的改动。开启 `rollbackOnFailure: true` 后，验收未通过、取消、超时或图执行异常都会恢复本次编辑。
4. **验收回执**。覆盖范围完整且全部检查通过后才能返回 `RESOLVED`。指定 `pattern` 时，还要求在同一范围内完成残留扫描并确认零匹配。与 `reference` 一起使用时，`pattern` 仅用于残留检查。回执包含逐文件 CAS 同步状态和最终快照差异。结构化输出用 `residualCheckComplete` 标明残留计数是否覆盖了整个范围。

### 3. `offload_live_server_verify` — 本地 HTTP、smoke 和页面测试

工具按顺序启动 `services` 中的依赖，等待各服务的 TCP 或 HTTP 就绪条件，再启动主服务并顺序执行 `probes` 和 `commands`。省略 `port` 可自动分配回环端口。每个命令可用 `DSH_<NAME>_PORT` 和 `DSH_<NAME>_URL` 读取服务地址。当前服务的地址通过 `PORT` 和 `BASE_URL` 提供，命令中的 `{{PORT}}` 也会替换为当前端口。主服务名为 `main`。

- `services[].setupCommands` 在前面的依赖就绪后、当前服务启动前执行。顶层 `setupCommands` 在全部依赖就绪后、主服务启动前执行。每次重启复测都会按此顺序重跑迁移和 seed。
- `probes` 支持最多 20 条 HTTP 检查，断言状态码、响应头和响应体。每条探针的超时覆盖收到完整响应，失败项附带该请求期间的服务端日志。
- 探针可用 `service` 指定命名服务，默认探测主服务。
- `commands` 运行项目现有的 smoke、Playwright 等命令。每条命令可用 `commandTimeoutMs` 指定上限，默认继承 `fixLoop.checkTimeoutMs`。回执记录退出码、测试摘要或超时。
- 开启修复时，工具根据失败证据定位源码，每轮重启并复跑相同的检查。已通过的检查发生回归时回滚当轮补丁。`rollbackOnFailure: true` 可恢复本次全部编辑。
- 完成后按逆序停止托管进程，并逐个重新绑定端口验证释放。回执与结构化输出给出每个服务的就绪和清理结果。启动命令应以前台方式运行，使工具能够托管进程树。

下面的调用在数据库就绪后运行迁移和 seed，随后启动 API 和前端。Playwright 配置从 `process.env.BASE_URL` 读取 `use.baseURL`。

```json
{
  "services": [
    {"name": "db", "startCommand": "pnpm run dev:db", "readiness": "tcp"},
    {
      "name": "api",
      "startCommand": "pnpm run dev:api",
      "setupCommands": ["pnpm run db:migrate", "pnpm run db:seed"],
      "readyPath": "/health",
      "readyStatus": 200
    }
  ],
  "startCommand": "pnpm run dev:web",
  "probes": [{"service": "api", "path": "/health", "expectStatus": 200}],
  "commands": ["pnpm exec playwright test tests/login.spec.ts"],
  "goal": "验证登录页能正常打开并完成登录",
  "maxIterations": 0
}
```

### 4. `offload_repro_and_fix` — 先复现，再修复

适用于触发条件和预期行为已知的本地 JavaScript 或 TypeScript 缺陷。传入 `.js`、`.mjs`、`.cjs`、`.ts`、`.mts` 或 `.cts` 入口，模型可以复现函数返回值、类实例或工厂对象的顺序调用、状态及异常，也可以控制异步加载器的完成顺序。TypeScript 入口要求 Node 支持同步模块钩子（如 Node 22.15+），并可使用工作区 TypeScript 编译器解析 `tsconfig` 别名。需要 JSX、自定义转译或者框架启动时，使用项目自己的 `reproCommand`。 [Node.js TypeScript 文档](https://nodejs.org/api/typescript.html)

```json
{
  "entryFile": "src/search.mjs",
  "goal": "先 select('old') 再 select('new')。让 new 先完成并返回 ['new']，old 后完成并返回 ['old']。最终 rows 保持 ['new']。",
  "verifyRuns": 5,
  "commands": ["pnpm test"]
}
```

模型生成结构化用例，固定运行器在独立 Node 子进程中执行。命中实际断言失败后，`fix_loop` 才开始修复。每次验证都重新导入模块，默认要求同一用例连续通过 5 次，再执行可选的项目检查。复现子进程使用空环境和只读文件权限，用例通过进程消息传输。[Node 权限模型](https://nodejs.org/docs/latest-v22.x/api/permissions.html#permission-model)

入口模块与 `targetFiles` 指定的其他实现文件是本次编辑范围。复测或项目检查失败时回滚补丁。回执包含修前断言、修后通过次数、生成的工作区复现文件数（0）、CAS 状态、快照 Diff，以及规划和修复合计的子模型用量。时间和修复轮数使用 `fixLoop` 配置。

#### 从已有测试捕获偶发失败

传入 `reproCommand` 时，工具限次运行现有测试命令。默认从种子 1 开始尝试 10 次，每次把当前值提供给 `DSH_REPRO_SEED`，并替换命令中的 `{{SEED}}`（如有）。捕获断言失败后，用同一命令和种子连续重放两次，确认同一个断言再次失败。使用种子的项目需要从环境变量或命令参数读取该值。

```json
{
  "reproCommand": "pnpm exec playwright test tests/search.spec.ts --grep \"latest request\" --retries=0 --reporter=list",
  "testFile": "tests/search.spec.ts",
  "regressionCommand": "pnpm exec playwright test tests/search.spec.ts --retries=0 --reporter=list",
  "goal": "旧请求晚完成时，页面仍只显示最新一次搜索的结果",
  "targetFiles": ["src/search.ts"],
  "captureRuns": 10,
  "verifyRuns": 5
}
```

- 原用例能稳定重放时直接复用。需要补回归时，在指定的已有 JS/TS 测试文件追加一条用例。省略 `testFile` 时，从失败诊断中选择唯一能定位的测试文件。
- `regressionCommand` 应运行新增用例所在的测试套件，并输出每条用例的结果，例如 Playwright 的 list reporter 或 Vitest 的 verbose reporter。修前要观察到新增用例两次断言失败。修后要观察到该用例和套件连续通过，额外的 `commands` 也实跑验收。
- 回执列出捕获与重放的次数、实际命令和种子。追加用例与实现补丁通过验收后一起保留，失败、超时或取消时恢复本次修改。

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
| `registerTools` | `true` | 是否向 DSH 注册 offload 工具 |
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
| `liveServer.maxIterations` | `4` | `offload_live_server_verify` 最大修复-重启-复测轮次（上限 6） |
| `liveServer.readyTimeoutMs` | `15000` | 本地服务启动就绪等待超时（ms） |
| `liveServer.probeTimeoutMs` | `10000` | 单条 HTTP 探针超时（ms） |
| `liveServer.llmTimeoutMs` | `65000` | 单轮 Flash 补丁超时（ms） |
| `liveServer.timeoutMs` | `240000` | 单次 `offload_live_server_verify` 总超时（ms） |
| `liveServer.inheritParentContext` | `true` | 只读继承父会话前缀，吃满 Prefix KV Cache |

---

## 验证

```bash
pnpm run typecheck
pnpm test
pnpm run build
```
