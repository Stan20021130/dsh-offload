import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import type { ResolvedOffloadConfig } from '../../config.js'
import type { OffloadLlmClient } from '../../llm/client.js'
import { buildUnifiedDiffsForFiles, formatFixLoopReport, isTestFilePath, localizeFailures, restoreSnapshots, runChecksSequentially } from '../fix-loop/index.js'
import type { AppliedFileRecord, CheckCommandResult, FileSnapshot } from '../fix-loop/types.js'
import { createScopedFileResolver, relativeFile } from '../scoped-files.js'
import { cleanBuildLog } from '../triage/cleaner.js'
import { parseAndClusterErrors } from '../triage/parsers.js'
import type { ErrorCluster } from '../triage/types.js'
import type { ReproCommandInput, ReproResult } from './index.js'
import { appendRegression, draftRegression, undoRegression, type AppendedRegression } from './regression.js'
import { addReproUsage, EMPTY_USAGE, repairReproducedCase, REPRO_TITLE } from './repair.js'

const CONFIRM_RUNS = 2
const NO_TESTS = /^\s*(?:no tests? (?:files? )?found|(?:#\s*tests\s+0|0 tests?)(?:\s*$|\s+(?:ran|executed|passed)))/im

function namedPass(output: string, name: string): boolean {
  return stripVTControlCharacters(output).split('\n').some((line) => line.includes(name)
    && /^\s*(?:ok\s+\d+\s+|[✓✔√]\s+|PASS(?:ED)?\s+)/.test(line) && !/\s+#\s*(?:skip|todo)\b/i.test(line))
}

function emptyNodeTestPlan(output: string): boolean {
  if (!/^1\.\.0[ \t]*\r?$/m.test(output)) return false
  return !output.split('\n').some((line) => {
    const name = /^\s*ok\s+\d+\s+-\s+(.+?)\s*$/.exec(line)?.[1]
    return name && !/\.[cm]?[jt]sx?$/i.test(name) && !/\s+#\s*(?:skip|todo)\b/i.test(name)
  })
}

function assertionEvidence(result: CheckCommandResult): readonly ErrorCluster[] {
  if (result.passed || result.exitCode === null || result.exitCode === 0 || result.timedOut || result.signalName || result.outputTruncated) return []
  return parseAndClusterErrors(cleanBuildLog(result.rawOutput).cleaned, 30).clusters
    .filter((cluster) => cluster.category === 'test-assertion')
}

function signature(assertions: readonly ErrorCluster[]): string {
  return assertions.map((item) => JSON.stringify([item.fingerprint, item.testNames, item.locations[0]?.file, item.locations[0]?.line])).sort().join('\n')
}

export async function runCommandRepro(options: {
  readonly input: ReproCommandInput
  readonly config: ResolvedOffloadConfig
  readonly llmClient: OffloadLlmClient
  readonly signal: AbortSignal
  readonly startedAtMs: number
  readonly deadline: number
  readonly verifyRuns: number
}): Promise<ReproResult> {
  const { input, config, llmClient, signal, deadline, verifyRuns } = options
  const cwd = resolve(input.cwd)
  const goal = input.goal.trim()
  const template = input.reproCommand.trim()
  const captureLimit = input.captureRuns ?? 10
  const firstSeed = input.seed ?? 1
  if (!template || (input.regressionCommand !== undefined && !input.regressionCommand.trim())) throw new Error('Provide non-empty test commands.')
  if (!Number.isInteger(captureLimit) || captureLimit < 1 || captureLimit > 20) throw new Error('captureRuns must be an integer from 1 to 20.')
  if (!Number.isSafeInteger(firstSeed) || firstSeed < 0 || !Number.isSafeInteger(firstSeed + captureLimit - 1)) {
    throw new Error('seed and all capture seeds must be non-negative safe integers.')
  }

  let seed = firstSeed
  let baselineRuns = 0
  let baselinePassed = 0
  let postRuns = 0
  let postPassed = 0
  let llmCalls = 0
  let subagentUsage = EMPTY_USAGE
  let reproduced = false
  const evidence: string[] = []
  const originals = new Map<string, FileSnapshot>()

  function finish(report: string, modifiedFiles: readonly string[] = []): ReproResult {
    const resolved = modifiedFiles.length > 0
    const parts = [report, `\nCapture before repair — ${baselinePassed}/${baselineRuns} command runs passed.`, ...evidence]
    if (postRuns > 0) parts.push(`Live replays after patch attempts — ${postPassed}/${postRuns} passed.`)
    if (config.showStats) {
      const { inputTokens, cacheReadTokens, outputTokens, reasoningTokens } = subagentUsage
      parts.push(`\nLLM calls ${llmCalls} | subagent tokens in=${inputTokens}, cache=${cacheReadTokens}, out=${outputTokens}, reason=${reasoningTokens}`)
    }
    return { report: parts.join('\n'), resolved, reproduced, baselineRuns, verifiedRuns: resolved ? verifyRuns : 0, llmCalls, subagentUsage, modifiedFiles }
  }

  const withSeed = (command: string) => command.replaceAll('{{SEED}}', String(seed))
  const seedEnv = () => ({ DSH_REPRO_SEED: String(seed) })
  async function execute(command: string, checkSignal: AbortSignal, deadlineAtMs: number): Promise<CheckCommandResult | undefined> {
    const run = await runChecksSequentially([command], cwd, config.fixLoop.checkTimeoutMs, checkSignal, { deadlineAtMs, env: seedEnv() })
    checkSignal.throwIfAborted()
    return run.results[0]
  }

  function isPass(check: CheckCommandResult): boolean {
    const output = stripVTControlCharacters(check.rawOutput)
    const onlySkipped = /^\s*\d+\s+skipped[ \t]*\r?$/im.test(output) && !/^\s*\d+\s+passed\b/im.test(output)
    return check.passed && !NO_TESTS.test(output) && !emptyNodeTestPlan(output)
      && !onlySkipped
      && !/^\s*(?:Test Files\s+\d+\s+skipped\s*\(|\d+\s+flaky\b)/im.test(output)
      && !(/^#\s+pass\s+0\s*$/im.test(output) && /^#\s+skipped\s+[1-9]/im.test(output))
  }

  let capture: { check: CheckCommandResult; assertions: readonly ErrorCluster[] } | undefined
  for (let attempt = 0; attempt < captureLimit; attempt++) {
    seed = firstSeed + attempt
    const check = await execute(withSeed(template), signal, deadline)
    if (!check) return finish(`[${REPRO_TITLE}] INCOMPLETE — Work budget elapsed during capture.`)
    baselineRuns++
    if (isPass(check)) {
      baselinePassed++
      continue
    }
    const assertions = assertionEvidence(check)
    if (!assertions.length) {
      return finish(`[${REPRO_TITLE}] INCOMPLETE — Capture ended without a usable assertion failure (seed ${seed}, exit=${check.exitCode ?? 'unavailable'}).\n${check.rawOutput.trim().slice(-700)}`)
    }
    capture = { check, assertions }
    break
  }
  if (!capture) return finish(`[${REPRO_TITLE}] NOT REPRODUCED — Every capture run passed.`)

  const captured = capture.check
  evidence.push(`Captured run ${baselineRuns} — \`${captured.command}\`, DSH_REPRO_SEED=${seed}, exit=${captured.exitCode}.`)
  for (const item of capture.assertions.slice(0, 3)) evidence.push(`- ${item.testNames[0] ?? item.locations[0]?.file ?? 'Assertion'} — ${item.message.slice(0, 270)}`)

  async function confirm(command: string, expected: string, name?: string): Promise<CheckCommandResult | undefined> {
    let matches = 0
    let tried = 0
    let proof: CheckCommandResult | undefined
    for (let run = 0; run < CONFIRM_RUNS; run++) {
      const check = await execute(command, signal, deadline)
      if (!check) break
      tried++
      const assertions = assertionEvidence(check).filter((item) => !name || item.testNames.some((title) => title.includes(name)))
      const actual = signature(assertions)
      if (!actual || (expected && actual !== expected)) break
      expected = actual
      proof = check
      matches++
    }
    evidence.push(`${name ? 'Appended test' : 'Original test'} before repair — ${matches}/${tried} replays matched the assertion, ${CONFIRM_RUNS} required.`)
    return matches === CONFIRM_RUNS ? proof : undefined
  }

  let replayCommand = captured.command
  let baseline = await confirm(replayCommand, signature(capture.assertions))
  reproduced = Boolean(baseline)
  const localized = !baseline || !input.targetFiles?.length
    ? await localizeFailures({ cwd, checkResults: [captured], targetFiles: input.targetFiles, signal })
    : undefined
  signal.throwIfAborted()
  let appended: AppendedRegression | undefined
  let appendAttempted = false
  let committed = false
  try {
    if (!baseline) {
      const candidates = localized?.testContextFiles.map((file) => file.file) ?? []
      const testFile = input.testFile?.trim() || (candidates.length === 1 ? candidates[0] : undefined)
      if (!testFile) {
        return finish(`[${REPRO_TITLE}] CAPTURED — Replay was inconclusive. Select an existing test file with testFile to try a deterministic case.`)
      }
      const planBudget = Math.min(config.fixLoop.llmTimeoutMs, Math.floor(deadline - performance.now()))
      if (planBudget < 1) return finish(`[${REPRO_TITLE}] CAPTURED — Work budget elapsed before drafting the regression.`)
      try {
        appended = await draftRegression({
          cwd, file: testFile, goal, evidence: cleanBuildLog(captured.rawOutput).cleaned,
          implementation: (localized?.implFiles ?? []).map((file) => `${file.file}\n${file.content.slice(0, 4_000)}`).join('\n'),
          signal: AbortSignal.any([signal, AbortSignal.timeout(planBudget)]),
          async complete(request) {
            llmCalls++
            const result = await llmClient.complete(request)
            subagentUsage = addReproUsage(subagentUsage, result.usage)
            return result
          },
        })
        await appendRegression(appended, signal, () => { appendAttempted = true })
      } catch (error) {
        signal.throwIfAborted()
        return finish(`[${REPRO_TITLE}] CAPTURED — Could not append a deterministic regression. ${String(error).slice(0, 350)}`)
      }
      replayCommand = withSeed(input.regressionCommand?.trim() || template)
      baseline = await confirm(replayCommand, '', appended.name)
      if (!baseline) {
        return finish(`[${REPRO_TITLE}] CAPTURED — The appended case did not reproduce its assertion twice on the original implementation. ${appended.file} was rolled back.`)
      }
      reproduced = true
    }

    const discovered = input.targetFiles?.length ? input.targetFiles
      : (appended ? (await localizeFailures({ cwd, checkResults: [baseline], signal })).implFiles : localized?.implFiles)
        ?.map((file) => file.resolvedPath) ?? []
    const targets = [...new Set(discovered.map((file) => resolve(cwd, file)))]
    if (!targets.length) return finish(`[${REPRO_TITLE}] REPRODUCED — Supply targetFiles to identify the implementation to repair.`)
    const resolveAllowedFile = await createScopedFileResolver(cwd, targets)
    for (const file of targets) {
      const relative = relativeFile(cwd, file)
      if (isTestFilePath(relative) || /(?:^|\/)(?:\.git|node_modules)\//i.test(relative)
        || !await resolveAllowedFile(file) || !(await stat(file)).isFile()) {
        throw new Error(`Expected a local implementation file: ${relative}.`)
      }
    }

    const commands = (input.commands ?? []).map((command) => command.trim()).filter(Boolean).map(withSeed)
    if (replayCommand !== captured.command && !commands.includes(captured.command)) commands.unshift(captured.command)
    evidence.push(`Verified replay uses \`${replayCommand}\` with DSH_REPRO_SEED=${seed}.`)
    const readAppended = async (checkSignal: AbortSignal) => {
      if (appended && (!await appended.resolveAllowedFile(appended.path)
        || await readFile(appended.path, { encoding: 'utf8', signal: checkSignal }) !== appended.original + appended.suffix)) {
        throw new Error(`The regression test changed during verification: ${appended.file}.`)
      }
    }
    await readAppended(signal)
    const { state } = await repairReproducedCase({
      cwd, goal: `${goal.slice(0, 3_000)}\nReproduced by ${replayCommand.slice(0, 500)} with DSH_REPRO_SEED=${seed}.`,
      targets, resolveAllowedFile, originals, baseline, commands, env: seedEnv(), verifyRuns,
      replaySummary: `${verifyRuns}/${verifyRuns} fresh test command runs passed with seed ${seed}.`,
      config, llmClient, signal, startedAtMs: options.startedAtMs,
      async replay(checkSignal, deadlineAtMs) {
        await readAppended(checkSignal)
        const check = await execute(replayCommand, checkSignal, deadlineAtMs)
        await readAppended(checkSignal)
        if (!check) {
          return { command: replayCommand, passed: false, exitCode: null, timedOut: true, signalName: null,
            durationMs: 0, failureScore: 1, rawOutput: 'Work budget elapsed before a live replay.', summaryLines: [] }
        }
        postRuns++
        if (isPass(check)) {
          if (appended && !namedPass(check.rawOutput, appended.name)) {
            const message = `The reporter did not confirm a pass for "${appended.name}". Use a reporter that prints individual test results.`
            return { ...check, passed: false, exitCode: null, failureScore: 1,
              rawOutput: `${message}\n${check.rawOutput}`, summaryLines: [message] }
          }
          postPassed++
          return check
        }
        return check.passed ? { ...check, passed: false, exitCode: null, failureScore: 1,
          rawOutput: `No successful test execution reported.\n${check.rawOutput}`, summaryLines: ['No successful test execution reported.'] } : check
      },
    })
    llmCalls += state.llmCalls
    subagentUsage = addReproUsage(subagentUsage, state.subagentUsage)
    if (!state.allPassed) return finish(state.report)

    await readAppended(signal)
    const modified = new Map(state.modifiedFilesMap)
    let unifiedDiff = state.unifiedDiff
    if (appended) {
      const record: AppliedFileRecord = { file: appended.file, resolvedPath: appended.path, editsApplied: 1,
        reasons: [`Append deterministic regression: ${appended.name}`] }
      modified.set(appended.path, record)
      const testDiff = await buildUnifiedDiffsForFiles(cwd, [record], new Map([[appended.path, appended.original]]),
        (path) => readFile(path, { encoding: 'utf8', signal }), signal)
      unifiedDiff = [unifiedDiff, testDiff].filter(Boolean).join('\n')
      evidence.push(`Regression appended to existing test file \`${appended.file}\`.`)
    }
    const observed = await input.observeFiles?.([...modified.keys()]) ?? new Set<string>()
    signal.throwIfAborted()
    const observedFiles = [...modified.values()].filter((file) => observed.has(file.file) || observed.has(file.resolvedPath)).map((file) => file.file)
    const { report } = formatFixLoopReport({ ...state, input: { ...state.input, allowEditTests: Boolean(appended) },
      modifiedFilesMap: modified, unifiedDiff, observedFiles }, { showStats: false, title: REPRO_TITLE })
    const result = finish(report, [...modified.values()].map((file) => file.file))
    committed = true
    return result
  } finally {
    if (!committed) {
      try {
        await restoreSnapshots(originals)
      } finally {
        if (appended && appendAttempted) await undoRegression(appended)
      }
    }
  }
}
