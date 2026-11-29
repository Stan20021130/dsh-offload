import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ResolvedOffloadConfig } from '../config.js'
import { observeFilesInSession } from '../dsh/fs-observe.js'
import { runRefactorMigrate } from '../graphs/migrate/index.js'
import { resolveOffloadToolContext } from './context.js'

/**
 * DSH tool offloading cross-file (3-20+ files) semantic API/contract migrations into a
 * strictly sequential, bounded-batch transactional StateGraph with in-graph `fix-loop` healing.
 */
export function createOffloadRefactorMigrateTool(ctx: Context, config: ResolvedOffloadConfig) {
  return defineTool({
    name: 'offload_refactor_migrate',
    description:
      'Call this tool IMMEDIATELY (do NOT pre-grep or pre-read all target files first) when applying a consistent semantic migration, API replacement, helper adoption, or contract refactor across 3+ files and verifying with build/typecheck/test commands. '
      + 'Do NOT use for trivial 1-2 file edits (call `edit` directly), or when a failing build/test command already prints all errors (use `offload_fix_loop` directly). '
      + 'Discovers scoped targets without LLM calls, applies bounded sequential batches, runs verification with optional healing, and returns a verification receipt, per-file CAS observation, optional residual pattern check, and exact snapshot diff. RESOLVED requires complete migration coverage, passing verification, and zero residual matches when a pattern was provided.',
    parameters: {
      rule: {
        type: 'string',
        required: true,
        description:
          'Exact migration specification: what old pattern/contract to replace, what new idiom/API/imports to produce, and any edge-case constraints.',
      },
      commands: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description:
          'Verification commands to run sequentially after migration (e.g. ["pnpm exec tsc --noEmit", "pnpm exec vitest run ..."]).',
      },
      files: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional explicit relative targets. When given alone, writes are limited to these files.',
      },
      symbols: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional literal symbols/identifiers to discover call sites across the workspace.',
      },
      reference: {
        type: 'object', additionalProperties: false,
        description: 'Locate references to a specific TypeScript export by compiler identity, including aliased imports.',
        properties: {
          declarationFile: { type: 'string', required: true },
          exportName: { type: 'string', required: true },
          tsconfig: { type: 'string', description: 'Optional workspace-relative project config for cross-package references.' },
        },
      },
      pattern: {
        type: 'string',
        description: 'Optional JS regex without slashes. Discovers targets and verifies zero residual matches. With reference, used for residual checks only.',
      },
      scopeHints: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional relative directories or files defining the scan scope (e.g. ["src/middleware"]).',
      },
      excludeFiles: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional relative files or directories to exclude from discovery, migration and heal edits, and residual checks (e.g. ["src/http-exception.ts"]).',
      },
      allowEditTests: {
        type: 'boolean',
        description: 'Allow editing test files during migration and healing (default: false).',
      },
      rollbackOnFailure: {
        type: 'boolean',
        description: 'Restore all edits made by the run if migration cannot be verified or is interrupted (default: false).',
      },
      maxHealIterations: {
        type: 'integer',
        description: 'Maximum in-graph self-healing rounds if verification fails after migration (default: 2, max: 4).',
      },
      cwd: {
        type: 'string',
        description: 'Optional project root directory (defaults to the active session workspace).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          report: { type: 'string', required: true },
          resolved: { type: 'boolean', required: true },
          discoveredFiles: { type: 'integer', required: true },
          batchesCompleted: { type: 'integer', required: true },
          healIterations: { type: 'integer', required: true },
          llmCalls: { type: 'integer', required: true },
          modifiedFiles: {
            type: 'array',
            required: true,
            items: { type: 'string' },
          },
          residualMatches: { type: 'integer', required: true },
          residualCheckComplete: { type: 'boolean', required: true },
          rolledBackAll: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    isConcurrencySafe: () => false,
    timeoutMs: config.migrate.timeoutMs,
    async execute(args, exec) {
      const startedAtMs = performance.now()
      const rule = (args.rule ?? '').trim()
      if (!rule) {
        throw new ToolArgsError(['`rule` must be a non-empty migration specification'])
      }
      const commands = (args.commands ?? []).map((c) => c.trim()).filter((c) => c.length > 0)
      if (commands.length === 0) {
        throw new ToolArgsError(['`commands` must include at least one non-empty verification command'])
      }

      const { cwd: effectiveCwd, llmClient } = await resolveOffloadToolContext(
        ctx, config, exec, args.cwd, 'offload-refactor-migrate', config.migrate.inheritParentContext,
      )

      const run = await runRefactorMigrate({
        input: {
          cwd: effectiveCwd,
          rule,
          commands,
          ...(args.files && args.files.length > 0 ? { files: args.files } : {}),
          ...(args.symbols && args.symbols.length > 0 ? { symbols: args.symbols } : {}),
          ...(args.reference ? { reference: args.reference } : {}),
          ...(args.pattern && args.pattern.trim() ? { pattern: args.pattern.trim() } : {}),
          ...(args.scopeHints && args.scopeHints.length > 0 ? { scopeHints: args.scopeHints } : {}),
          ...(args.excludeFiles && args.excludeFiles.length > 0 ? { excludeFiles: args.excludeFiles } : {}),
          allowEditTests: args.allowEditTests ?? false,
          rollbackOnFailure: args.rollbackOnFailure ?? false,
          ...(args.maxHealIterations !== undefined ? { maxHealIterations: args.maxHealIterations } : {}),
          observeFiles: (paths) => observeFilesInSession(ctx, exec, paths, effectiveCwd),
        },
        config,
        llmClient,
        startedAtMs,
        signal: exec.signal,
      })

      const stats = run.state.stats
      return {
        report: run.state.report,
        resolved: stats?.resolved ?? false,
        discoveredFiles: stats?.discoveredFiles ?? run.state.discoveredFiles.length,
        batchesCompleted: stats?.batchesCompleted ?? run.state.batchAttempts.length,
        healIterations: stats?.healIterations ?? run.state.healIteration,
        llmCalls: stats?.llmCalls ?? run.state.llmCalls,
        modifiedFiles: [...run.state.modifiedFilesMap.values()].map((m) => m.file),
        residualMatches: stats?.residualMatches ?? run.state.residualMatches,
        residualCheckComplete: stats?.residualCheckComplete ?? false,
        rolledBackAll: stats?.rolledBackAll ?? run.state.rolledBackAll,
      }
    },
  })
}
