# `dsh-offload` 项目交接文档（v0.5.0）

> **交接日期** 2026-11-29
>
> **工作区路径**：`f:\plug`（Git 仓库已初始化，`cordis.patch.yml` 已清理无秘钥，本地网关配置已隔离至 `.gitignore` 忽略的 `cordis.patch.local.yml`）  
> **当前工作区**　四个工具扩展了工程覆盖。修复图支持就近解析 TypeScript 别名、跨语言快验和可回滚的文件增删移动。复现图支持 TypeScript 入口与类实例场景。联调图支持有序依赖和前置命令。迁移图按预算扫描、按批读取，并可按 TypeScript 导出符号定位引用。第 4 节保留此前的真机 A/B 数据。
> - **`offload_fix_loop`**：`N=1 / 2 / 3 / 6 / 10` 全线 **5 战全胜**（耗时 `-23% ~ -51%`、合并费用 `-26% ~ -47%`、主会话污染 `-84% ~ -90%`，全部稳定 **3 步**、0 复检）。
> - **`offload_refactor_migrate`**：加固后 `M1`（8 文件）、`M2`（12 文件）、`M4`（8 文件 + 同文件脏改动保留 + 迁移后主 Agent 紧接二次 `edit`）三组全胜（耗时 `-11.3% ~ -44.9%`、合并费用 `-13.7% ~ -24.3%`、主污染 `-71.4% ~ -90.9%`，全绿零残留、`8/8` CAS 同步确认）；`M3` 为单文件负对照，两组均未触发迁移工具。
> - **`offload_live_server_verify`** 新增项目 smoke / Playwright 命令支持。HTTP 超时覆盖完整响应，成功回执要求托管进程退出且端口可重新绑定。第 4.3 节保留此前 `S1` / `S2` 的 HTTP 路线对照。
> - **`offload_repro_and_fix`** 的搜索竞态真机对照全部通过独立复核。相对「主 Agent 写复现后交给 `fix_loop`」，主会话由 7 步降为 3–4 步，两轮耗时分别增加 7.2% 和 38.2%，折算费用一降一升。

---

## 1. 项目目标与 5 条硬性产品铁律

`dsh-offload` 是面向 **DeepSeek Harness (DSH)** 的 Cordis 插件，目标是用**低成本、隔离上下文、可回滚的 LLM 微状态图（StateGraph）**接管主 Agent 的多轮机械试错循环，显著降低**主+子合并后的真实 API 成本**并保持主会话上下文干净。

所有设计与后续扩展必须严格遵守以下 **5 条铁律**：

1. **禁止纯 0-Token 工具箱**：LLM 推理必须是场景不可替代的核心环节（不是单纯做日志裁剪或正则脚本）。
2. **禁止依赖并发/并行加速**：所有 StateGraph 节点与验证命令必须**严格顺序执行**（`isConcurrencySafe: () => false`），优势必须来自架构与上下文隔离本身。
3. **日常开发高频触发且无侵入**：通过 DSH 官方 `tools/post-execute` 挂载 `additionalContexts`（`form: 'notice'`）+ 启动期静态 `ctx.systemPrompt.section` 路由，**绝不篡改原始命令 stdout/stderr，绝不在会话中途修改 System Prompt**（100% 保护 Prefix KV Cache）。
4. **合并成本诚实算账，真实跑赢主 Agent 裸跑**：必须把 **主 Agent + 子 Agent 的全部 Token 合并**，按 **DeepSeek-V4.1-Flash 真实 RMB 费率**评估：
   - **空闲时段**：Cache Hit `0.02 元/M` | Uncached Input `1.00 元/M` | Output（含 Reasoning）`4.00 元/M`
   - **高峰时段（×2）**：Cache Hit `0.04 元/M` | Uncached Input `2.00 元/M` | Output `8.00 元/M`
   - **核心经济学规律**：Cache Hit 比输出便宜 **200 倍**，**输出/思考 Token 同时主导成本与耗时**。
5. **主 Agent 无缝验收（“像自己亲手做的一样”）**：修改完成后必须同步 DSH `fs/observed` CAS 文件版本号、输出纯快照 Unified Diff、`allowEditTests=false` 严格保护测试文件、附带真实 exit-0 验证回执，让主 Agent 无需额外 `read` / `git diff` / 复跑测试即可直接收工或继续编辑。

### 统一模型与依赖约束
- **统一模型**：`DeepSeek-V4.1-Flash`（DSH ID `deepseek-flash`，继承父会话时复用父会话 Flash alias 以实现 ~100% KV Cache 命中）。
- **推理配置**：`reasoningEffort: 'low'`，**严禁设置 `max_tokens` / `maxTokens`**（防止思考链被截断导致空输出/残缺 JSON）。
- **零运行时外部依赖**：仅 `peerDependencies` 对接 `@deepseek-ai/cordis` / `dsh-llm` / `dsh-tools` / `schemastery`；跨平台支持 Windows / macOS / Linux（Node `>= 20.12.0`）。

---

## 2. 当前仓库状态

- **Git 与安全配置已就绪**：
  - `f:\plug\cordis.patch.yml` 仅保留干净的 `- insert: [{ id: offload, name: 'dsh-offload' }]`，不含任何网关 URL 或秘钥；
  - 本地测试网关配置位于被 `.gitignore` 忽略的 `cordis.patch.local.yml`（绝不提交）；
  - 已完成 `v0.3.1` 全部加固 commit（显式验证回执、验证时间预算与事务一致性、有界修复上下文与扩窗重试、验证反馈透传与 `resolved` 收尾提示、薄 Barrel 降权 + KV 原地续聊兜底）。

### 目录结构
```text
f:\plug\
├── package.json                    # dsh-offload@0.4.0, exports: ., ./engine, ./fix-loop, ./migrate
├── cordis.patch.yml                # 干净的 DSH bundle patch（无秘钥）
├── README.md                       # 对外使用说明（v0.4.0）
├── HANDOFF.md                      # 本文档
├── src\
│   ├── index.ts                    # Cordis 插件入口（注册双工具、路由器、静态 systemPrompt sections）
│   ├── config.ts                   # Schema、默认值与配置解析（fixLoop + migrate）
│   ├── engine\
│   │   ├── types.ts                # 零依赖 StateGraph 类型定义
│   │   ├── graph.ts                # 严格顺序状态图执行引擎（超时、Abort、步数上限、trace）
│   │   └── index.ts
│   ├── dsh\
│   │   ├── parent-context.ts       # 只读捕获父会话完整 prefix（system+tools+messages+闭合工具结果）
│   │   ├── fs-observe.ts           # DSH ctx.fs.resolve/stat + emit('fs/observed') CAS 同步桥
│   │   └── failure-router.ts       # tools/post-execute 路由器 + RecentFailedCheckCache + S3 防抖 + resolved 提示
│   ├── llm\
│   │   └── client.ts               # DSH 原生流式客户端（原生 edit 拦截 + 空编辑速返 + KV 原地续聊）+ HTTP SSE 客户端
│   ├── tools\
│   │   ├── offload-fix-loop.ts     # 注册给主 Agent 的 offload_fix_loop 工具定义与执行胶水
│   │   └── offload-refactor-migrate.ts # 注册给主 Agent 的 offload_refactor_migrate 工具定义与执行胶水
│   └── graphs\
│       ├── triage\
│       │   ├── cleaner.ts          # ANSI/进度条/冗余堆栈清洗器
│       │   ├── parsers.ts          # 多语言错误解析与聚类（TS/Vitest/Jest/ESLint/Pytest/Unittest/Go/Rust/Java）
│       │   └── types.ts
│       ├── fix-loop\
│       │   ├── types.ts            # FixLoopState / FocusedModuleTask / CheckCommandResult
│       │   ├── checks.ts           # 顺序命令执行、120 行回执提取、错误计分、纯 TS LCS 快照 Diff
│       │   ├── localize.ts         # 分层定位器、薄 Barrel 穿透提权并降权、符号锚定/重试扩窗、单测快验命令合成
│       │   ├── patch.ts            # O(1) 固定窗口 Prompt 构建（含已保留文件与回滚思路反馈）、唯一替换与快照回滚
│       │   ├── formatter.ts        # 主 Agent 验收报告（先列实际执行回执，再列逐文件根因、观察状态与快照 Diff）
│       │   ├── graph.ts            # 核心循环状态图（两段式调度 + 隔离/整轮回滚 + 中断恢复 + 预算收尾）
│       │   └── index.ts
│       └── migrate\
│           ├── types.ts            # MigrateInput / MigrateBatch / MigrateState / MigrateStats
│           ├── discover.ts         # 0-Token 全量目标发现（files/pattern/symbols/scopeHints/excludeFiles）+ 4文件分批 + 残留计数
│           ├── prompts.ts          # O(1) 单批迁移 Prompt 构建与补丁 JSON 解析
│           ├── formatter.ts        # 主 Agent 迁移回执（验证回执 + 逐文件变更 + 残留计数 + 全量快照 Diff）
│           ├── graph.ts            # 顺序批改 StateGraph（discover -> migrate_batch* -> verify_all -> heal_step* -> finalize）
│           └── index.ts
└── test\
    ├── engine.test.ts              # 5 tests
    ├── parsers.test.ts             # 11 tests
    ├── plugin.test.ts              # 7 tests（含双工具注册、路由器、S3 防抖、resolved 提示、父前缀继承 + KV 原地续聊）
    ├── fix-loop.test.ts            # 13 tests（含回滚、中断恢复、重试扩窗、薄 Barrel 降权、Focused 隔离回滚、4+ 小批量）
    └── migrate.test.ts             # 3 tests（含 0-Token 发现/excludeFiles/4文件分批、6文件2批+图内自愈+0残留、原子整单回滚）
```

---

## 3. 核心架构与关键机制详解

### 3.1 `offload_fix_loop` 状态机流程图

```mermaid
flowchart TD
    A["run_initial_checks<br/>(优先复用 60s 内未截断失败缓存, 0ms)"] --> B{"全部通过?"}
    B -- 是 --> F["finalize<br/>(fs/observed 同步 + LCS 快照 Diff + 验证回执)"]
    B -- 否 --> C["localize<br/>(分层定位: 2~3 模块建 Focused 队列; 1 或 4+ 走有界小批量)"]
    C --> D["generate_patch<br/>(Flash low + 父前缀 KV Cache + 原生 edit 拦截)"]
    D -- "proposal 有效" --> E["apply_and_verify<br/>(快照 -> 唯一替换 -> 单模块快验或全量验 -> 锁定或回滚)"]
    D -- "LLM 报错 (2连错/超预算)" --> F
    E -- "全部通过 / 剩余<35s / 达到上限" --> F
    E -- "队列仍有模块 或 仍有可修错误" --> C
```

### 3.2 六大关键工程设计

1. **父会话只读前缀继承 + 原生 `edit` Tool-Call 拦截**（`src/dsh/parent-context.ts`、`src/llm/client.ts`）
   - `captureParentPrefix(exec)` 只读快照父会话的 `system + tools + toolHistory + derivedMessages`，并为当前挂起的 `offload_fix_loop` tool-call 补齐轻量合成 `tool-result`，保持消息协议合法且**不污染父会话日志**。
   - **收益**：① 零交接信息损失；② DeepSeek Prefix KV Cache 命中率 ~97%–100%（`17k~51k` tokens 仅需几厘钱）；③ 直接激活 Flash RL 训练过的原生 `edit` tool-call（**Direct Edit Mode**），在发出 `edit` 前输出 `- \`relative/path\`: 根因与修复` 逐文件摘要，再由 StateGraph 拦截 `edit` 参数并交由事务层安全落盘。
   - **KV Cache 原地续聊兜底**（`v0.3.1` 新增）：若模型在 `DIRECT EDIT MODE` 下条件反射误调 `read`/`grep`/`pwsh`，**不再立刻丢缓存掉进冷启动裸 JSON fallback**，而是在原前缀消息流内直接追加 `isError: true` 的工具拒收消息，保持 ~97.6% KV Cache 命中（仅 ~490 uncached input tokens / ~7s）引导模型立即发原生 `edit`；仅当原地续聊仍失败时才走最终独立 JSON 兜底。

2. **两段式严格顺序调度阈值（经真机实测锁定）**（`src/graphs/fix-loop/localize.ts`、`graph.ts`）
   - **`2 ~ 3` 个失败测试模块**（且可从 `vitest` / `jest` / `pytest` 命令安全提取单文件快验命令）：启用 **Focused Sequential Mode**。每次 LLM 仅聚焦 **1 个模块**（超时钳位 `40s`），修完即跑该单文件快验；通过即锁定、失败则**仅回滚当前模块**（绝不连累已锁定的模块）；每模块最多尝试 2 次，队列清空后统一跑 1 次完整命令做最终验收。
   - **`1` 个或 `4+` 个失败模块**：走 **有界小批量模式**（`MAX_IMPL_FILES = 4`、`MAX_TOTAL_IMPL_CHARS = 28,000`、`llmTimeoutMs = 65,000`），2–3 轮收工，避开单轮塞 5–6 文件触发长尾思考（240s 超时）和 6–10 轮串行 LLM RTT 延迟墙。
   - **总预算优雅收尾与中断回滚**：为回滚和回执预留时间；验证中断自动恢复当轮未验收写入；回滚后的下一轮携带失败断言、被拒绝的修改思路与已保留文件清单，并优先扩展涉及文件窗口。

3. **确定性零 LLM 分层定位器**（`src/graphs/fix-loop/localize.ts`）
   - **Tier 1**：显式 `targetFiles`、直接编译/运行时报错文件、失败单测的同目录 sibling 实现文件、以及**薄 Barrel 文件（`<= 20` 行纯 `export`）穿透提权**后的真正实现文件（`score = 205`，同时**将薄 Barrel 自身降权为 Tier-3 / `score = 10`**，彻底杜绝 28 字节 `export * from './jwk'` 挤掉真正 `jwk.ts` 坑位）。
   - **大文件（`> 450` 行或 `> 18 KB`）按单测符号锚定**：仅提取**该文件自身失败测试**的标识符（防止其他嘈杂套件淹没），支持 TS 泛型类箭头属性（如 `redirect = <T extends number = 302>(...)`），精确提取 `±22` 行窗口。
   - **带行号只读单测摘录**：测试片段每行带 `> 0040 |` 精确行号标记（避免模型数错行浪费数千思考 Token），路由注册在顶部时自动附带前 75 行 setup。
   - **Python 跨语言支持**：支持 `from a.b import c` / `import a.b` 的工作区根目录解析（`@pyroot:`）及 `python -m unittest` 的 `FAILED (failures=N, errors=M)` 计分。

4. **无侵入路由器与防抖机制**（`src/dsh/failure-router.ts`）
   - `tools/post-execute` 保留原始 shell 输出，通过 `additionalContexts` 提供修复调用。项目 `check` 预设包含原命令、任务要求整套验收时，提示使用该预设。
   - `RecentFailedCheckCache` 以会话、实际工作目录和原样命令为键保留 60 秒。只收录有真实非零退出码和完整诊断的单条命令。每份失败证据在修复的首次检查中最多复用一次。文件修改工具使会话缓存失效，同一命令的更新结果覆盖旧观察。修后检查全部实跑。
   - **S3 单文件已读防抖**：当失败数 `<= 1` 且主 Agent 在 30s 内刚 `read` 过该唯一失败文件（或其 sibling 实现）时，跳过 offload 提示，让主 Agent 直接 1 步 `edit`（消除负 ROI 边界场景）。

5. **脏工作区免疫的事务与 Diff 机制**（`src/graphs/fix-loop/checks.ts`、`patch.ts`）
   - 放弃 `git diff HEAD`（会把用户未提交的脏改动混进 diff），改用**纯 TS LCS 算法对比 `initialSnapshots` 与落盘内容**生成标准 Unified Diff，无 git 仓库也照常工作。
   - `allowEditTests: false` 硬拦截一切测试路径修改；连续 2 次 `llm-error` / `patch-error` / `rolled-back` 提前终止；零净进展时将 `initialSnapshots` 100% 恢复至一尘不染。
   - 验证回执扫描末尾 **120 行**（防止 Vitest v8 coverage 表格把 `Test Files / Tests` 顶出视野）。

6. **关键默认配置**（`src/config.ts`）
   - `fixLoop.maxIterations = 5`（上限 8；与 `fullCycles` 解耦，Focused 单模块步骤最多 14 次 LLM 调用）
   - `fixLoop.checkTimeoutMs = 120_000`
   - `fixLoop.llmTimeoutMs = 65_000`（Focused 单模块钳位 `40_000`）
   - `fixLoop.timeoutMs = 240_000`
   - `fixLoop.inheritParentContext = true`

---

## 4. 全量真机实测基准数据（DeepSeek-V4.1-Flash）

所有真机数据均在真实 Hono 仓库（及独立 Python 项目）上通过 `dsh headless` 实测，**成本为“主 Agent + 子 Agent 合计”的空闲时段真实 RMB 费用（高峰 ×2）**。交互式折线图见本次会话产物：[offload-scaling-curve.html](file:///C:/Users/pc/.gemini/antigravity/brain/76e39fd7-dd73-46de-bc48-c758333fb85c/offload-scaling-curve.html)。

### 4.1 规模曲线汇总（`v0.3.1` 100% 同环境 `verify-retained.mjs` 代理抓包实测：`bare` vs `retained`）

| 规模 | 场景说明 | Arm A 裸跑（耗时 / 步数 / 主污染 / 费用） | Arm C 卸载（耗时 / 步数 / 主污染 / 费用） | 相对 Arm A |
| :--- | :--- | :--- | :--- | :--- |
| **N=1** | `cookie`（1 模块） | 60.9s / 7步 / 38.7KB / ¥0.03894 | **41.9s** (子9.2s) / **3步** / **6.2KB** / **¥0.02061** | **快 31.2%，省钱 47.1%，主污染 -84.0%** |
| **N=2** | `cookie + jwt`（2 模块 Focused） | 60.8s / 9步 / 47.9KB / ¥0.03318 | **42.5s** (子19.4s) / **3步** / **7.6KB** / **¥0.02212** | **快 30.0%，省钱 33.3%，主污染 -84.2%** |
| **N=3** | `cookie + jwt + cors`（3 模块 Focused） | 75.5s / 10步 / 58.4KB / ¥0.03688 | **48.2s** (子24.6s) / **3步** / **8.9KB** / **¥0.02703** | **快 36.2%，省钱 26.7%，主污染 -84.8%** |
| **N=6** | 5 失败模块（含 `jwk` barrel + `context.ts`） | 121.7s / 11步 / 111.1KB / ¥0.07809 | **59.1s** (子36.0s) / **3步** / **11.2KB** / **¥0.04474** | **快 51.4% (2.1×)，省钱 42.7%，主污染 -89.9%** |
| **N=10** | 9 失败模块（68 错，3 轮小批量） | 93.6s / 17步 / 95.0KB / ¥0.07970 | **72.1s** (子45.2s) / **3步** / **13.1KB** / **¥0.05866** | **快 22.9%，省钱 26.4%，主污染 -86.2%** |

> **关键一致性指标**：全部 5 个规模均实现 **`steps = 3`、`redundantChecks = 0`、`postResolvedTools = 0`、`testsUntouched = true`**，收尾仅 `2.9s ~ 5.9s`。
>
> **补充稳定性套测结果（早期 v0.3.0 验证）**：
> - **S1（级联导出崩溃 + 逻辑错误）**：PASS，28.9s（子 8.6s），3 步，¥0.0194。
> - **S3（脏未提交特性 + 修复 + 同文件紧接 `edit`）**：确认保留未提交特性、快照 Diff 排除脏改动、主 Agent 凭借 `fs/observed` 零 `read` 直接 `edit`；并已通过 30s 单文件已读防抖消除负 ROI 边界。
> - **S4（不可修复的 `assertEqual(1, 2)` 且 `allowEditTests=false`）**：2 轮 / 4.4s 干净早停，0 测试文件被改，实现文件 100% 零残留回滚。
> - **S5（40 行迷你 Python `unittest`）**：`21.7s / ¥0.0082` vs 裸跑 `21.6s / ¥0.0074`（小项目盈亏平衡点）。

#### 命名预设复用失败结果（2026-11-29）

用同一个含两处错误的临时项目跑两组 DSH 真机对照，第二组交换顺序。每次先实跑 `pnpm test` 看到失败，再使用 `check` 预设修复。样例测试每次等待 1.8 秒，另外实跑 TypeScript 检查和构建。四次修复的最终三项检查和独立断言均通过。

| 对照 | `pnpm test` 次数（旧 → 新） | 端到端耗时（旧 → 新） | 主 + 子合计 token（旧 → 新） | 输出 token（旧 → 新） | 折算费用（旧 → 新） |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | 3 → 2 | 48.86s → 32.44s | 39,292 → 49,324 | 798 → 851 | ¥0.00631 → ¥0.00722 |
| 2 | 3 → 2 | 34.83s → 34.63s | 50,888 → 63,517 | 1,121 → 1,305 | ¥0.00859 → ¥0.01023 |

新流程每组省去一次首次诊断的测试执行。两组新流程的主 Agent 在交给修复图前都做了更多读取和查找，合计 token 均上升。[原始计数与网关用量](C:/Users/pc/AppData/Local/Temp/dsh-preset-ab-f4764ed71c264fc195d77d56aa902633/results.jsonl)

### 4.2 `offload_refactor_migrate` 实测汇总（`v0.4.0` 同环境 `run-migrate-ab.mjs` 代理抓包实测：`bare` vs `offload`）

真实 Hono 语义迁移任务：将 `new HTTPException(status, options)` 迁移为单参数对象工厂 `createHTTPException({ status, ...options })`（需跨多行合并位置参数并按类型注解保留 `import type { HTTPException }` 或清理无用值导入，随后跑 `pnpm exec tsc --noEmit` + 全套相关 Vitest + 残留清零检查）：

| 任务 | 场景说明 | Bare 裸跑（耗时 / 步数 / 主污染 / 费用） | Offload 卸载（耗时 / 步数 / 主污染 / 费用） | 相对 Bare |
| :--- | :--- | :--- | :--- | :--- |
| **M1** | 8 个 middleware 文件（加固后复测） | 85.6s / 15步 (34工具) / 51.8KB / ¥0.04856 | **47.2s** (子18.0s, 2批) / **2步** (1工具) / **8.2KB** / **¥0.04190** | **快 44.9%，省钱 13.7%，主污染 -84.2%** |
| **M2** | 全 `src/` 12 文件（跨 4 子系统，加固后复测） | 72.1s / 13步 (54工具) / 89.7KB / ¥0.07334 | **59.5s** (子23.0s, 3批) / **2步** (1工具) / **8.2KB** / **¥0.05551** | **快 17.5%，省钱 24.3%，主污染 -90.9%** |
| **M3** | 负对照：显式单文件 `body-limit/index.ts` | 25.2s / 5步 / 12.1KB / ¥0.01059 | **22.4s** / **5步** / **8.1KB** / **¥0.00865** | **两组均未触发迁移工具（0 误触发）** |
| **M4** | 深度交接：8 文件迁移 + 同文件脏改动保留 + 迁移后主 Agent 紧接二次 `edit` | 78.1s / 16步 (48工具) / 76.1KB / ¥0.06165 | **69.3s** (子图22.6s) / **8步** (11工具) / **21.8KB** / **¥0.05032** | **快 11.3%，省钱 18.4%，主污染 -71.4%，8/8 CAS 确认，脏改动完整保留且不混入快照 Diff** |

> M1 与 M2 均实现 **`tsc=true`、`vitest=true`、`residual=0`、`testsUntouched=true`、`postResolvedTools=0`、`redundantChecks=0`**；M4 紧接二次 `edit` 前主 Agent 补了 1 次 `read` 核对同文件原有未提交代码，随后 `edit` 与校验一次通过无版本冲突。

### 4.3 `offload_live_server_verify` 实测汇总（`v0.5.0` 同环境 `run-live-server-ab.mjs` 代理抓包实测：`bare` vs `offload`）

| 任务 | 场景说明 | Bare 裸跑（耗时 / 步数 / 主污染 / 费用） | Offload 卸载（耗时 / 步数 / 主污染 / 费用） | 相对 Bare |
| :--- | :--- | :--- | :--- | :--- |
| **S1** | 3 文件无单测 Node.js REST 服务（4 运行时 Bug × 6 探针） | 83.3s / 18步 (23工具) / 10.8KB / ¥0.03463 | **33.1s** (子LLM 4.0s) / **2步** (1工具) / **3.0KB** / **¥0.01926** | **快 60.3% (2.52×)，省钱 44.4%，主污染 -72.2%，0 进程泄漏** |
| **S2** | 启动即崩 (`ReferenceError`) + 多接口 Header/JSON 错误（3 探针） | 49.7s / 9步 (11工具) / 5.7KB / ¥0.01488 | **40.8s** (子LLM 5.5s) / **2步** (1工具) / **2.4KB** / ¥0.01775* | **快 17.9%，主污染 -57.9%，输出 -38.7%，100% Prefix KV Cache 命中** |

> \* 注：S2 `offload` 首轮系统提示词遭遇冷缓存（`cache=0, in=8813`，而 `bare` 复用了前序热缓存 `cache=5376`）；子 Agent 侧 `cache=8704` 100% 命中父前缀，若按同等热缓存折算 S2 `offload` 仅约 `¥0.0099`（省钱 ~33%）。

2026-11-29 本地验收覆盖了完整 HTTP 响应超时、smoke 失败日志进入修复步骤、重启后复跑同一命令、已通过的命令发生回归时回滚、挂起命令的子进程端口释放，以及固定端口被占用时返回未解决。在独立临时项目中通过 `pnpm exec playwright test tests/page.spec.mjs` 驱动 Edge 完成页面点击和结果断言。该轮实际为 1/1 通过、子模型调用 0 次，服务端口已通过重新绑定复验。

### 4.4 `offload_repro_and_fix` 搜索竞态实测

Docker 启动后，`wb-proxy` 恢复服务。裸跑执行一轮，两个卸载组各执行两轮并交换顺序。各组从同一个有缺陷的 JavaScript 模块开始，指定执行路线。修前复现旧结果覆盖，修后统一在 5 个独立 Node 进程复核。所有运行通过，样例工作区只保留实现文件。

| 轮次 | 路线 | 耗时 | 主会话步数 | 输出 token（含思考） | 费用（折算） |
| :--- | :--- | ---: | ---: | ---: | ---: |
| 1 | 裸跑 | 61.3s | 8 | 5,034 | ¥0.02468 |
| 1 | 主 Agent 写复现后调用 `fix_loop` | 40.4s | 7 | 2,756 | ¥0.02440 |
| 1 | `offload_repro_and_fix` | 43.4s | 3 | 1,890 | ¥0.02080 |
| 2 | 主 Agent 写复现后调用 `fix_loop` | 37.8s | 7 | 2,930 | ¥0.01770 |
| 2 | `offload_repro_and_fix` | 52.2s | 4 | 2,633 | ¥0.02507 |

相对 `fix_loop` 对照，新工具两轮都减少了主会话步数与输出 token。第二轮 `fix_loop` 对照的首个主请求命中 8,448 个缓存 token，新工具的首个主请求两轮均为冷缓存。费用受缓存差异影响。首轮裸跑的补丁将加载器调用推迟到微任务，统一复核脚本等待加载器发起后再执行原断言。

复核数据与可重放脚本位于 `C:/Users/pc/.gemini/antigravity/brain/76e39fd7-dd73-46de-bc48-c758333fb85c/scratch/dsh-cli/dsh-repro-live-ab-q15btigu.0ev`。

前两轮回执之后各有一次源码读取和一次工作区清理检查。回执和 DSH 收尾提示现已注明复现用例通过 IPC 传递，生成的工作区复现文件为 0。单轮真机复测 `r3` 在调用工具前读了一次源码，收到回执后直接结束。独立复核 5/5 通过，耗时 29.4 秒，网关记录未缓存输入 11,328、缓存输入 29,056、输出 2,290 token（含思考 1,287），折算 ¥0.02107。

#### 偶发测试命令验收

在临时项目中实跑 Playwright 和 Edge，第二次命令执行捕获断言失败，同种子重放时原用例通过。工具随后在原有 `tests/labels.spec.mjs` 追加一条用例，修前连续两次确认该用例的断言失败，修后两次完整套件均通过，原捕获命令也通过。浏览器和测试命令使用真实执行，模型使用固定验收响应。本地还核验了种子重放、只执行到空套件时的报告、回归用例追加，以及未获得通过证据时恢复测试和实现文件。

### 4.5 已经证伪的负收益实验（接手人请勿重复踩坑！）

| 已证伪假设 | 实测结果 | 根因结论 |
| :--- | :--- | :--- |
| 单轮塞 `MAX_IMPL_FILES = 6` + `llmTimeoutMs = 90s` + 无总预算收尾 | Scale=6 **撞 240s 外层超时**（端到端 `298.4s`） | 单轮同时推理 5–6 个不相关模块引发思维链长尾暴走。已降为 `MAX_IMPL_FILES = 4` + 预算早退。 |
| `N >= 4` 按 1 模块逐个拆单（无论单文件快验还是 `deferVerify` 延迟批验） | Scale=6 `111.8s ~ 181.6s` | 串行 LLM 调用有不可压缩的往返底噪，6–7 轮串行反而不如 2–3 轮 4 文件小批量。只保留 `2..3` 模块 Focused、`4+` 模块有界小批量。 |
| **`offload_codebase_locate`（纯只读跨文件定位卸载，L1–L4 真机 A/B）** | L1 输（`97.8s / ¥0.075` vs `33.4s / ¥0.024`）、L3 打平（`38.6s / ¥0.031` vs `32.0s / ¥0.031`）、仅 L2 深摸排省步数但费用略高（`¥0.093` vs `¥0.074`） | **物理胜负规律**：DSH 主 Agent 单步可并行发 3–5 个 `grep`/`read`，纯读探索很难靠串行子图跑赢；且带着 `parentPrefix.tools` 要求模型吐纯 JSON 极易误调工具。**已整套回滚砍掉**。 |

---

## 5. 踩坑备忘与工程约定

1. **System Prompt 静态化**：`src/index.ts` 使用 Cordis `ctx.effect(() => systemPrompt.section!(...))`（不能写 `ctx.on('dispose', ...)`，会触发 TS2345）。
2. **原生 `edit` 模式下必须要求先写根因摘要**：若子 Agent 只吐 `edit` tool-call 而不写文本摘要，主 Agent 会不信任结果进而补跑 `read`/`pwsh`（已在 `src/llm/client.ts` 第 189 行强制约束）。
3. **测试文件 `> lineNo |` 标记不可删**：去掉行号会导致模型错判失败断言行号（曾实测因此多烧 6,000+ 思考 Token）。
4. **Windows PowerShell 5.1 兼容性**：命令串联用 `; if ($LASTEXITCODE -eq 0) { ... }` 而非 `&&`；`checks.ts` 对含 PowerShell 语法的命令自动切 `powershell.exe -NoProfile -NonInteractive`。
5. **基准脚本资产位置**（位于本次会话 scratch 目录，可直接复用重跑回归）：
   - 目录：`C:\Users\pc\.gemini\antigravity\brain\76e39fd7-dd73-46de-bc48-c758333fb85c\scratch\dsh-cli\`
   - `stability-overlay.yml` / `stability-control-overlay.yml`：Arm C / Arm A 的 DSH patch 配置。
   - `run-scaling-curve.mjs`：Scale=6 & Scale=10（支持 `--only-6c`）A/B 对照脚本。
   - `run-variance-bench.mjs`：N=3 × 3 & N=6 × 2（支持 `--only-6`）方差压测脚本。
   - 被测模板仓：`C:\Users\pc\.gemini\antigravity\brain\76e39fd7-dd73-46de-bc48-c758333fb85c\scratch\ab-bench\repo-template`（脚本通过 orphan branch 注入故障并在 `finally` 还原 `ORIG_SHA`）。

---

## 6. 常用命令与下一步建议

### 本地开发与验收命令（在 `f:\plug` 执行）

本仓库在 `.dsh-offload.json` 定义了 `check` 预设。通过 `offload_fix_loop` 传 `{"preset":"check","mode":"verify"}` 可以运行类型检查、测试和构建。需要失败后继续修复时传 `mode:"repair"`。

```powershell
# 安装依赖
pnpm install

# 类型检查、测试和构建
pnpm run typecheck; if ($LASTEXITCODE -eq 0) { pnpm test }; if ($LASTEXITCODE -eq 0) { pnpm run build }
```

### 下一步候选方向（均符合“强串行外部反馈循环 / 脏活麻烦活”胜负铁律）
> 经验铁律：**凡主 Agent 能 1 步并行 `grep`/`read` 搞定的纯读任务一律不做；只做“必须多轮串行执行外部工具 + 噪音大 + 需事务清理/回滚”的重活，且先建真机 A/B，打不赢就砍。**

1. **`offload_fix_loop`** 用 `mode:"change"` 处理基线已通过的改动请求。用 `fileOperations` 精确指定文件结构变化，用 `allowEditTests:true` 授权更新已有测试文件。结构操作和文本补丁一起经过完整检查。
2. **`offload_live_server_verify`** 用 `services` 按序托管数据库、缓存、API 等依赖。各阶段可运行 `setupCommands`。完成后逆序停进程并重新绑定各端口验证释放。
3. **`offload_repro_and_fix`** 支持结构化 JavaScript/TypeScript 用例和项目测试命令。命令模式先限次捕获，再固定条件重放。需要补回归时追加到已有测试文件，并实测修前失败、修后通过。
4. **`offload_refactor_migrate`** 用 `reference` 按 TypeScript 导出符号选择迁移范围，也接受显式文件、正则、符号文本和目录。按预算覆盖文件并顺序分批处理。`RESOLVED` 需要覆盖完整、验证命令通过，并在提供 `pattern` 时确认范围内零残留。
