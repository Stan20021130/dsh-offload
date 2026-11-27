# `dsh-offload` 项目交接文档（v0.3.0）

> **交接日期**：2026-11-27  
> **工作区路径**：`f:\plug`  
> **当前状态**：`offload_fix_loop` v0.3.0 核心架构、稳定性加固、多规模真机 A/B 基准与两段式调度优化全部完成；`pnpm run typecheck`、`pnpm test`（**4 文件 / 30/30 通过**）、`pnpm run build` 均退出码 `0`。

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

## 2. 当前仓库状态与待封版提醒

> [!WARNING]
> **封版 / 提交前必查两项**：
> 1. **`f:\plug\cordis.patch.yml` 目前保留有本地临时测试网关的 `baseUrl` / `apiKey` / `model` 配置**。正式封版、提交 Git 或打包发布前，务必先恢复为不含秘钥的默认模板（参考 `.env.example`），切勿将秘钥提交到代码库或日志中。
> 2. **`f:\plug` 当前尚未初始化 Git 仓库**（`git status` 报错 `not a git repository`）；若需版本管理，清理 `cordis.patch.yml` 后再执行 `git init`。

### 目录结构
```text
f:\plug\
├── package.json                    # dsh-offload@0.3.0, exports: ., ./engine, ./fix-loop
├── cordis.patch.yml                # DSH bundle patch（⚠ 封版前需清理临时网关配置）
├── README.md                       # 对外使用说明
├── HANDOFF.md                      # 本文档
├── src\
│   ├── index.ts                    # Cordis 插件入口（注册工具、路由器、静态 systemPrompt section）
│   ├── config.ts                   # Schema、默认值与配置解析
│   ├── engine\
│   │   ├── types.ts                # 零依赖 StateGraph 类型定义
│   │   ├── graph.ts                # 严格顺序状态图执行引擎（超时、Abort、步数上限、trace）
│   │   └── index.ts
│   ├── dsh\
│   │   ├── parent-context.ts       # 只读捕获父会话完整 prefix（system+tools+messages+闭合工具结果）
│   │   ├── fs-observe.ts           # DSH ctx.fs.resolve/stat + emit('fs/observed') CAS 同步桥
│   │   └── failure-router.ts       # tools/post-execute 路由器 + RecentFailedCheckCache + S3 已读防抖
│   ├── llm\
│   │   └── client.ts               # DSH 原生流式客户端（含原生 edit tool-call 拦截）+ HTTP SSE 客户端
│   ├── tools\
│   │   └── offload-fix-loop.ts     # 注册给主 Agent 的 offload_fix_loop 工具定义与执行胶水
│   └── graphs\
│       ├── triage\
│       │   ├── cleaner.ts          # ANSI/进度条/冗余堆栈清洗器
│       │   ├── parsers.ts          # 多语言错误解析与聚类（TS/Vitest/Jest/ESLint/Pytest/Unittest/Go/Rust/Java）
│       │   └── types.ts
│       └── fix-loop\
│           ├── types.ts            # FixLoopState / FocusedModuleTask / CheckCommandResult
│           ├── checks.ts           # 顺序命令执行、120 行回执提取、错误计分、纯 TS LCS 快照 Diff
│           ├── localize.ts         # 分层定位器、薄 Barrel 提权、符号锚定窗口、单测快验命令合成
│           ├── patch.ts            # O(1) 固定窗口 Prompt 构建、JSON 解析、唯一替换与快照回滚
│           ├── formatter.ts        # 主 Agent 验收报告（Root Causes + Diff + Receipt + Stats）
│           ├── graph.ts            # 核心循环状态图（两段式调度 + 隔离/整轮回滚 + 优雅预算收尾）
│           └── index.ts
└── test\
    ├── engine.test.ts              # 5 tests
    ├── parsers.test.ts             # 11 tests
    ├── plugin.test.ts              # 5 tests（含路由器、S3 已读防抖、父前缀继承 + edit 拦截）
    └── fix-loop.test.ts            # 9 tests（含回滚、缓存复用、大文件符号锚定、2..3 模块 Focused、4+ 小批量）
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
   - **收益**：① 零交接信息损失；② DeepSeek Prefix KV Cache 命中率 ~100%（`17k~51k` tokens 仅需几厘钱）；③ 直接激活 Flash RL 训练过的原生 `edit` tool-call（**Direct Edit Mode**），在发出 `edit` 前输出每文件 1 行根因摘要，再由 StateGraph 拦截 `edit` 参数并交由事务层安全落盘，避免手写转义 JSON 引发的思维链暴涨。
   - 若模型误调了非 `edit` 工具（如 `read`），自动回退到无工具纯净 JSON 请求。

2. **两段式严格顺序调度阈值（经真机实测锁定）**（`src/graphs/fix-loop/localize.ts`、`graph.ts`）
   - **`2 ~ 3` 个失败测试模块**（且可从 `vitest` / `jest` / `pytest` 命令安全提取单文件快验命令）：启用 **Focused Sequential Mode**。每次 LLM 仅聚焦 **1 个模块**（超时钳位 `40s`），修完即跑该单文件快验；通过即锁定、失败则**仅回滚当前模块**（绝不连累已锁定的模块）；每模块最多尝试 2 次，队列清空后统一跑 1 次完整命令做最终验收。
   - **`1` 个或 `4+` 个失败模块**：走 **有界小批量模式**（`MAX_IMPL_FILES = 4`、`MAX_TOTAL_IMPL_CHARS = 28,000`、`llmTimeoutMs = 65,000`），2–3 轮收工，避开单轮塞 5–6 文件触发长尾思考（240s 超时）和 6–10 轮串行 LLM RTT 延迟墙。
   - **总预算优雅收尾**：每轮 LLM 超时按 `remainingMs - 15s` 动态裁剪；剩余总预算 `< 35s` 时直接进入 `finalize`，确保已修成果、Unified Diff 和 `fs/observed` 完整交付，**绝不撞外层 240s 强杀**。

3. **确定性零 LLM 分层定位器**（`src/graphs/fix-loop/localize.ts`）
   - **Tier 1**：显式 `targetFiles`、直接编译/运行时报错文件、失败单测的同目录 sibling 实现文件、以及**薄 Barrel 文件（`<= 20` 行纯 `export`）穿透提权**后的真正实现文件（如 `src/middleware/jwk/index.ts` → `src/middleware/jwk/jwk.ts`）。
   - **大文件（`> 450` 行或 `> 18 KB`）按单测符号锚定**：仅提取**该文件自身失败测试**的标识符（防止其他嘈杂套件淹没），支持 TS 泛型类箭头属性（如 `redirect = <T extends number = 302>(...)`），精确提取 `±22` 行窗口。
   - **带行号只读单测摘录**：测试片段每行带 `> 0040 |` 精确行号标记（避免模型数错行浪费数千思考 Token），路由注册在顶部时自动附带前 75 行 setup。
   - **Python 跨语言支持**：支持 `from a.b import c` / `import a.b` 的工作区根目录解析（`@pyroot:`）及 `python -m unittest` 的 `FAILED (failures=N, errors=M)` 计分。

4. **无侵入路由器与防抖机制**（`src/dsh/failure-router.ts`）
   - `tools/post-execute` 拦截失败的验证命令，保留原始输出一字不改，仅追加 `additionalContexts` 引导调用 `offload_fix_loop`。
   - **`RecentFailedCheckCache`（60s TTL）**：复用主 Agent 刚跑失败的完整输出，省去子 Agent 首次重复跑测试（5–10s）；任何 `edit`/`write`/`offload_fix_loop` 立即失效；**显式排除带 `Select-Object`/`head`/`tail`/`grep`/`rg` 截断管道的输出**，防止漏掉前半段失败用例。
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

### 4.1 规模曲线汇总（Arm A 裸跑 vs Arm C `offload_fix_loop` 定稿策略）

| 规模 | 场景说明 | Arm A 耗时 / 步数 / 主污染 / 成本 | Arm C 耗时 / 步数 / 主污染 / 成本 | 相对 Arm A |
| :--- | :--- | :--- | :--- | :--- |
| **N=0.5** | S5 Python `unittest`（40行, 3错） | 21.6s / 5步 / 3.5KB / ¥0.0074 | 21.7s (子2.9s) / 3步 / 2.5KB / ¥0.0082 | 盈亏平衡点（差价 0.08 分） |
| **N=1** | Task 2 未读 282行单文件（1错） | 33.7s / 7步 / 30.5KB / ¥0.0229 | **27.4s** / 3步 / 4.9KB / **¥0.0128** | **快 19%，省钱 44.1%** |
| **N=2** | S2 799行 `context.ts` + barrel `jwk`（25错） | 105.5s / 23步 / 66.1KB / ¥0.0608 | **35.8s** (子14.1s) / 3步 / 6.0KB / **¥0.0198** | **快 3.0×，省钱 67.5%**（甜点峰值） |
| **N=3** | 3 独立模块 Focused 连跑 3 轮均值（极差 `45.6~48.3s`） | 72.3s / 10步 / 86.1KB / ¥0.0676 *(Task 1基线)* | **47.3s** (子24.0s) / **3步** / **9.5KB** / **¥0.0244** | **快 34.6%，省钱 63.9%，极差 < 2.7s** |
| **N=6** | Scale 6（5失败模块, 29错，小批量 2 轮） | 72.3s / 16步 / 122.0KB / ¥0.0860 | 84.1s (子58.8s) / **4步** / **9.1KB** / **¥0.0791** | **省钱 8.0%，主污染 -92.5%，步数 -75%** |
| **N=10** | Scale 10（9失败模块, 68错，小批量 2 轮） | 87.9s / 14步 / 136.9KB / ¥0.1263 | **87.3s** (子39.0s) / **7步** / **16.6KB** / **¥0.0699** | **省钱 44.6%，主污染 -88%，耗时打平** |

> **补充稳定性套测结果**：
> - **S1（级联导出崩溃 + 逻辑错误）**：PASS，28.9s（子 8.6s），3 步，¥0.0194。
> - **S3（脏未提交特性 + 修复 + 同文件紧接 `edit`）**：确认保留未提交特性、快照 Diff 排除脏改动、主 Agent 凭借 `fs/observed` 零 `read` 直接 `edit`；该场景暴露了“已读单文件单错”负 ROI（`60.1s` vs `29.5s`），已通过 30s 已读防抖机制修复。
> - **S4（不可修复的 `assertEqual(1, 2)` 且 `allowEditTests=false`）**：2 轮 / 4.4s 干净早停，0 测试文件被改，实现文件 100% 零残留回滚。
> - **Task 1（38 `tsc` + 3 子系统，原小批量模式 4 轮实测）**：4 轮成本全部跑赢 Arm A 最佳值（均 `¥0.0503` vs `¥0.0676`，`-25.6%`），但耗时波动 `52.3s ~ 140s+`——正是该方差驱动了本次 `2..3` 模块 Focused Sequential 改造。

### 4.2 已经证伪的负收益实验（接手人请勿重复踩坑！）

| 已证伪假设 | 实测结果（Scale=6，5 失败模块） | 根因结论 |
| :--- | :--- | :--- |
| 单轮塞 `MAX_IMPL_FILES = 6` + `llmTimeoutMs = 90s` + 无总预算收尾 | **撞 240s 外层超时**（端到端 `298.4s`） | 单轮同时推理 5–6 个不相关模块引发思维链长尾暴走，且超时后已修成果丢失。已降为 `MAX_IMPL_FILES = 4` + 35s 预算早退。 |
| `N >= 4` 继续按 1 模块逐个拆单 + 单文件快验 | `111.8s / 179.8s`（`sub=87s/118s`，虽 `subOut` 降至 `1491~2905`、成本降至 `¥0.041~0.054`） | 6–7 次单独起 `pnpm exec vitest` 冷启动 + 6–7 次串行 LLM RTT 叠加，拉高总耗时。 |
| `N >= 4` 按 1 模块逐个拆单 + 延迟末尾一次全量批验（`deferVerify`） | `122.6s / 181.6s`（`sub=95.7s/110.5s`，成本 `¥0.068/0.084`） | **串行 LLM 调用存在 ~10s/轮不可压缩的 HTTP/TTFT 往返底噪**，6–7 轮串行本身就有 `70~95s` 下限。因此 `deferVerify` 分支已删除，只保留 `2..3` 模块 Focused、`4+` 模块有界小批量。 |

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
```powershell
# 安装依赖
pnpm install

# 一键全量校验（类型检查 + 30 个单测 + 构建 lib/）
pnpm run typecheck; if ($LASTEXITCODE -eq 0) { pnpm test }; if ($LASTEXITCODE -eq 0) { pnpm run build }
```

### 下一步待办 Roadmap
1. **封版 `v0.3.0`（优先级 P0）**
   - 清理 `f:\plug\cordis.patch.yml` 中的本地临时网关 `baseUrl`/`apiKey`/`model`；
   - 初始化 Git 仓库或合入目标仓库，打 `v0.3.0` tag；
   - 同步更新 `README.md` 补充“2–3 模块 Focused Sequential / 4+ 模块有界小批量”两段式调度说明与最新实测表。
2. **可选优化：进一步压低 `N >= 4` 的主 Agent 外壳耗时与小批量方差（优先级 P1）**
   - 当前 N=6/N=10 子 Agent 仅耗时 `39s~59s`，主 Agent 外壳偶尔占 `25s~48s`；可进一步检查 N=10 主 Agent 多走 3–4 步的触发原因（提示词收口或报告精简）。
   - `N >= 4` 也可以继续验证 `MAX_IMPL_FILES = 3` vs `4` 在多轮均值上的稳定性差异。
3. **扩展第二个满足 5 条铁律的 Offload 场景（优先级 P2）**
   - 候选方向：`offload_refactor_migrate`（跨多文件 API/签名迁移 + 编译验证事务闭环）或 `offload_review_fix`（按 Diff/规则扫描发现逻辑缺陷 + 自动修复验证）。
   - **立项准入标准**：先用真实仓库建 A/B 基准，确认同时满足「LLM 不可替代 + 严格顺序 + 高频自然触发 + 合并 RMB 成本稳赢裸跑 + `fs/observed` 无缝验收」再合入插件。
