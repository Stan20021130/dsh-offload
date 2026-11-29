import { resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'
import type { ResolvedOffloadConfig } from '../config.js'
import { observeFilesInSession } from '../dsh/fs-observe.js'
import { runLiveServerVerify, type LiveProbeSpec, type LiveServiceSpec } from '../graphs/live-server/index.js'
import { planLiveServices } from '../graphs/live-server/server.js'
import type { OffloadLlmClient } from '../llm/client.js'
import { resolveOffloadToolContext, resolveOffloadToolCwd } from './context.js'

/**
 * DSH tool offloading live local server boot -> readiness wait -> sequential HTTP probe matrix ->
 * runtime stack-trace diagnosis & self-healing -> clean process-tree teardown.
 */
export function createOffloadLiveServerVerifyTool(ctx: Context, config: ResolvedOffloadConfig) {
  return defineTool({
    name: 'offload_live_server_verify',
    description:
      'Boot a local service and optional ordered dependencies, run setup commands such as migrations or seed, then run HTTP probes or project checks such as Playwright. Reports readiness, shutdown, and port release for each service. Can repair and restart before repeating checks. Set maxIterations to 0 for verification only.',
    parameters: {
      startCommand: {
        type: 'string',
        required: true,
        description:
          'Command to start the local server (e.g. "node src/server.mjs" or "pnpm exec tsx src/index.ts"). Supports `{{PORT}}` placeholder and automatically receives `PORT` and `HOST=127.0.0.1` in env.',
      },
      services: {
        type: 'array',
        description: 'Dependencies in start order. All commands receive DSH_<NAME>_PORT and DSH_<NAME>_URL for each service. The primary service is named main.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            name: { type: 'string', required: true, description: 'Unique name matching [a-zA-Z][a-zA-Z0-9_]*. The name main is reserved.' },
            startCommand: { type: 'string', required: true, description: 'Foreground launch command. Receives PORT and HOST.' },
            port: { type: 'integer', description: 'Optional fixed loopback port.' },
            readiness: { type: 'string', enum: ['http', 'tcp'], description: 'Use tcp for non-HTTP services such as a database.' },
            readyPath: { type: 'string', description: 'HTTP readiness path. Defaults to /.' },
            readyStatus: { type: 'integer', description: 'Optional expected HTTP readiness status.' },
            readyTimeoutMs: { type: 'integer', description: 'Optional readiness timeout in milliseconds.' },
            setupCommands: {
              type: 'array',
              items: { type: 'string' },
              description: 'Run after earlier dependencies are ready and before this service starts.',
            },
          },
        },
      },
      setupCommands: {
        type: 'array',
        items: { type: 'string' },
        description: 'Run after dependencies are ready and before the primary service starts. These repeat on each verification cycle.',
      },
      probes: {
        type: 'array',
        description: 'Up to 20 ordered HTTP probes. Provide at least one probe or project check command.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            service: { type: 'string', description: 'Named HTTP service to probe. Defaults to main.' },
            name: { type: 'string', description: 'Optional human-readable label for this probe.' },
            method: { type: 'string', description: 'HTTP method (default: "GET").' },
            path: { type: 'string', required: true, description: 'Relative path + optional query string (e.g. "/api/items").' },
            headers: {
              type: 'object',
              additionalProperties: true,
              description: 'Optional request headers map (string -> string).',
            },
            body: { type: 'string', description: 'Optional raw request body string (auto-sets JSON content-type when JSON-like).' },
            expectStatus: { type: 'integer', description: 'Expected exact HTTP status code (e.g. 200, 201, 401).' },
            expectBodyContains: {
              type: 'array',
              items: { type: 'string' },
              description: 'Substrings that must appear in the response body.',
            },
            expectBodyNotContains: {
              type: 'array',
              items: { type: 'string' },
              description: 'Substrings that must NOT appear in the response body.',
            },
            expectHeaders: {
              type: 'object',
              additionalProperties: true,
              description: 'Expected response headers (case-insensitive header name -> expected substring).',
            },
            timeoutMs: { type: 'integer', description: 'Optional per-probe timeout in ms (default: 10000).' },
          },
        },
      },
      commands: {
        type: 'array',
        items: { type: 'string' },
        description: 'Existing project smoke, Playwright, or other live checks. Runs sequentially after HTTP probes with BASE_URL and PORT set for the managed server.',
      },
      commandTimeoutMs: {
        type: 'integer',
        description: 'Timeout per project check command in milliseconds (defaults to fixLoop.checkTimeoutMs).',
      },
      goal: {
        type: 'string',
        required: true,
        description: 'Clear specification of expected server behavior and constraints.',
      },
      port: {
        type: 'integer',
        description: 'Optional fixed TCP port. Omit to let the OS select an ephemeral loopback port.',
      },
      readyPath: {
        type: 'string',
        description: 'Optional relative HTTP path polled until server accepts connections (default: "/").',
      },
      readyStatus: {
        type: 'integer',
        description: 'Optional exact HTTP status required on `readyPath` (default: any HTTP response confirms server is listening).',
      },
      readyTimeoutMs: {
        type: 'integer',
        description: 'Optional startup wait timeout in ms (default: 15000, max: 60000).',
      },
      targetFiles: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional relative source file paths to prioritize if the server fails.',
      },
      allowEditTests: {
        type: 'boolean',
        description: 'Allow editing test files (default: false).',
      },
      rollbackOnFailure: {
        type: 'boolean',
        description: 'Atomically roll back all edits if live verification still fails, aborts, or times out (default: false).',
      },
      maxIterations: {
        type: 'integer',
        description: 'Maximum diagnose-patch-restart-check rounds (default: 4, max: 6). Set 0 to only verify.',
      },
      cwd: {
        type: 'string',
        description: 'Optional workspace root directory (defaults to active session workspace).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          report: { type: 'string', required: true },
          resolved: { type: 'boolean', required: true },
          iterations: { type: 'integer', required: true },
          llmCalls: { type: 'integer', required: true },
          probesPassed: { type: 'integer', required: true },
          probesTotal: { type: 'integer', required: true },
          commandsPassed: { type: 'integer', required: true },
          commandsTotal: { type: 'integer', required: true },
          modifiedFiles: {
            type: 'array',
            required: true,
            items: { type: 'string' },
          },
          stoppedCleanly: { type: 'boolean', required: true },
          processesStopped: { type: 'boolean', required: true },
          portReleased: { type: 'boolean', required: true },
          services: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string', required: true },
                port: { type: 'integer', required: true },
                started: { type: 'boolean', required: true },
                ready: { type: 'boolean', required: true },
                processStopped: { type: 'boolean', required: true },
                portReleased: { type: 'boolean', required: true },
              },
            },
          },
          rolledBackAll: { type: 'boolean', required: true },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.report }],
    },
    isConcurrencySafe: () => false,
    timeoutMs: config.liveServer.timeoutMs,
    async execute(args, exec) {
      const startedAtMs = performance.now()
      const startCommand = (args.startCommand ?? '').trim()
      if (!startCommand) {
        throw new ToolArgsError(['`startCommand` must be a non-empty command to launch the local server'])
      }
      const goal = (args.goal ?? '').trim()
      if (!goal) {
        throw new ToolArgsError(['`goal` must describe the expected live server behavior'])
      }
      const rawProbes = Array.isArray(args.probes) ? args.probes : []
      const commands = (args.commands ?? []).map((command) => command.trim())
      if (rawProbes.length === 0 && commands.length === 0) {
        throw new ToolArgsError(['Supply at least one HTTP probe or project check command.'])
      }
      if (commands.some((command) => !command)) {
        throw new ToolArgsError(['`commands` must contain non-empty commands.'])
      }
      if (args.commandTimeoutMs !== undefined && (args.commandTimeoutMs < 1 || args.commandTimeoutMs > 2_147_483_647)) {
        throw new ToolArgsError(['`commandTimeoutMs` must be an integer from 1 to 2147483647.'])
      }
      if (rawProbes.length > 20) {
        throw new ToolArgsError(['`probes` supports at most 20 sequential probes per run'])
      }
      const setupCommands = (args.setupCommands ?? []).map((command) => command.trim())
      const services: LiveServiceSpec[] = (args.services ?? []).map((value) => {
        const spec = value as LiveServiceSpec
        return { ...spec, name: spec.name.trim(), startCommand: spec.startCommand.trim(),
          setupCommands: spec.setupCommands?.map((command) => command.trim()),
        }
      })

      const probes: LiveProbeSpec[] = rawProbes.map((p, idx) => {
        const rec = p as Record<string, unknown>
        const path = typeof rec['path'] === 'string' ? rec['path'].trim() : ''
        if (!path) throw new ToolArgsError([`probes[${idx}].path must be a non-empty relative path`])
        const service = typeof rec['service'] === 'string' ? rec['service'].trim() : undefined
        return {
          path,
          ...(service !== undefined ? { service } : {}),
          ...(typeof rec['name'] === 'string' && rec['name'].trim() ? { name: rec['name'].trim() } : {}),
          ...(typeof rec['method'] === 'string' && rec['method'].trim() ? { method: rec['method'].trim() } : {}),
          ...(rec['headers'] && typeof rec['headers'] === 'object' ? { headers: rec['headers'] as Record<string, string> } : {}),
          ...(typeof rec['body'] === 'string' ? { body: rec['body'] } : {}),
          ...(typeof rec['expectStatus'] === 'number' ? { expectStatus: rec['expectStatus'] } : {}),
          ...(Array.isArray(rec['expectBodyContains']) ? { expectBodyContains: rec['expectBodyContains'] as string[] } : {}),
          ...(Array.isArray(rec['expectBodyNotContains']) ? { expectBodyNotContains: rec['expectBodyNotContains'] as string[] } : {}),
          ...(rec['expectHeaders'] && typeof rec['expectHeaders'] === 'object' ? { expectHeaders: rec['expectHeaders'] as Record<string, string> } : {}),
          ...(typeof rec['timeoutMs'] === 'number' ? { timeoutMs: rec['timeoutMs'] } : {}),
        }
      })
      try {
        planLiveServices({ startCommand, services, setupCommands, probes, port: args.port, readyTimeoutMs: args.readyTimeoutMs })
      } catch (error) {
        throw new ToolArgsError([error instanceof Error ? error.message : String(error)])
      }

      const effectiveCwd = resolve(resolveOffloadToolCwd(ctx, exec, args.cwd))
      let repairClient: Promise<OffloadLlmClient> | undefined
      const loadRepairClient = () => {
        repairClient ??= resolveOffloadToolContext(
          ctx, config, exec, effectiveCwd, 'offload-live-server-verify', config.liveServer.inheritParentContext,
        ).then((context) => context.llmClient)
        return repairClient
      }

      const run = await runLiveServerVerify({
        input: {
          cwd: effectiveCwd,
          startCommand,
          services,
          setupCommands,
          probes,
          commands,
          ...(args.commandTimeoutMs !== undefined ? { commandTimeoutMs: args.commandTimeoutMs } : {}),
          goal,
          ...(args.port !== undefined ? { port: args.port } : {}),
          ...(args.readyPath ? { readyPath: args.readyPath } : {}),
          ...(args.readyStatus !== undefined ? { readyStatus: args.readyStatus } : {}),
          ...(args.readyTimeoutMs !== undefined ? { readyTimeoutMs: args.readyTimeoutMs } : {}),
          ...(args.targetFiles && args.targetFiles.length > 0 ? { targetFiles: args.targetFiles } : {}),
          allowEditTests: args.allowEditTests ?? false,
          rollbackOnFailure: args.rollbackOnFailure ?? false,
          ...(args.maxIterations !== undefined ? { maxIterations: args.maxIterations } : {}),
          observeFiles: (paths) => observeFilesInSession(ctx, exec, paths, effectiveCwd),
        },
        config,
        llmClient: loadRepairClient,
        signal: exec.signal,
        startedAtMs,
      })

      const stats = run.state.stats
      const lifecycle = run.state.cleanupFailure ?? run.state.lastCycle
      return {
        report: run.state.report,
        resolved: stats?.resolved ?? false,
        iterations: stats?.iterations ?? run.state.iteration,
        llmCalls: stats?.llmCalls ?? run.state.llmCalls,
        probesPassed: stats?.probesPassed ?? 0,
        probesTotal: stats?.probesTotal ?? probes.length,
        commandsPassed: stats?.commandsPassed ?? 0,
        commandsTotal: stats?.commandsTotal ?? commands.length,
        modifiedFiles: [...run.state.modifiedFilesMap.values()].map((f) => f.file),
        stoppedCleanly: stats?.stoppedCleanly ?? false,
        processesStopped: stats?.processesStopped ?? false,
        portReleased: stats?.portReleased ?? false,
        services: [...(lifecycle?.services ?? [])],
        rolledBackAll: stats?.rolledBackAll ?? run.state.rolledBackAll,
      }
    },
  })
}
