import type { ErrorCluster, FailureCategory, ParsedError, SourceLocation, ToolchainKind } from './types.js'

/**
 * Node 2: Multi-toolchain deterministic error extraction, fingerprinting,
 * deduplication, and cascade prioritization (0 Token).
 */

const SKIP_STACK_PATH_RE = /(?:^|[\\/])(?:node_modules|\.pnpm|site-packages|dist-packages|node:internal|\.cargo[\\/]registry)[\\/]/i

function normalizePath(rawPath: string): string {
  return rawPath.trim().replace(/^["'`(]+|["'`):,]+$/g, '')
}

function isUserCodePath(filePath: string): boolean {
  if (!filePath || filePath.startsWith('node:') || filePath.startsWith('<')) return false
  return !SKIP_STACK_PATH_RE.test(filePath)
}

function priorityForCategory(category: FailureCategory, code?: string): number {
  if (category === 'syntax') return 100
  if (category === 'dependency-import') return 95
  if (category === 'build-config') return 90
  if (code && /^(?:TS1\d{3}|TS2307|TS2305|TS2304|E0432|E0433|E0425)$/.test(code)) return 92
  if (category === 'type') return 80
  if (category === 'runtime-exception') return 78
  if (category === 'test-assertion') return 75
  if (category === 'lint') return 65
  if (category === 'timeout-infra') return 60
  return 50
}

function classifyTsCode(code: string, message: string): FailureCategory {
  if (/^TS1\d{3}$/.test(code)) return 'syntax'
  if (/^(?:TS2307|TS2305|TS2792|TS5097)$/.test(code) || /cannot find module/i.test(message)) {
    return 'dependency-import'
  }
  if (/^TS5\d{3}$/.test(code)) return 'build-config'
  return 'type'
}

/** 1. TypeScript (`tsc` standard & `--pretty` formats) */
function parseTypeScript(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  // Standard: src/a.ts(12,5): error TS2322: Type ...
  const stdRe = /^(.+?)\((\d+),(\d+)\):\s*error\s+(TS\d+):\s*(.+)$/
  // Pretty: src/a.ts:12:5 - error TS2322: Type ...
  const prettyRe = /^(.+?):(\d+):(\d+)\s*-\s*error\s+(TS\d+):\s*(.+)$/

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const match = stdRe.exec(line) ?? prettyRe.exec(line)
    if (!match) continue

    const [, rawFile, rawLine, rawCol, code, firstMsg] = match
    if (!rawFile || !rawLine || !code || !firstMsg) continue

    const detailLines = [line]
    let fullMsg = firstMsg.trim()
    for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
      const next = lines[j] ?? ''
      if (/^\s{2,}\S/.test(next) && !stdRe.test(next) && !prettyRe.test(next)) {
        detailLines.push(next)
        if (detailLines.length <= 3) fullMsg += ` ${next.trim()}`
      } else {
        break
      }
    }

    const category = classifyTsCode(code, fullMsg)
    results.push({
      toolchain: 'typescript',
      category,
      code,
      message: fullMsg,
      location: {
        file: normalizePath(rawFile),
        line: Number(rawLine),
        column: rawCol ? Number(rawCol) : undefined,
      },
      excerpt: detailLines.join('\n'),
      priority: priorityForCategory(category, code),
      order: i,
    })
  }
  return results
}

/** 2. Vitest (v1-v5) / Jest / JS Test Runner */
function parseVitestJest(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  // Vitest v5 prints leading space + optional workspace project label: ` FAIL   main  src/foo.test.ts > ...`
  const failHeaderRe = /^\s*(?:FAIL|×|✕|●)\s+(.+)$/
  // Supports both `at fn (file:line:col)` and Vitest `❯ [fn] file:line:col`
  const stackLocRe = /(?:at\s+(?:.+?\s+)?\(?|❯\s+(?:[^\s]+\s+)?)([a-zA-Z]:[\\/][^():\s]+|[^():\s]+\.[cm]?[jt]sx?):(\d+)(?::(\d+))?\)?/
  const customErrorRe = /^[A-Z][A-Za-z0-9_]+:\s+\S/
  const nonErrorLabelRe = /^(?:Expected|Received|Actual|Diff|Hint|Note|Test Files|Tests|Duration|Start at)\b/i

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const header = failHeaderRe.exec(line)
    if (!header) continue

    const headerBody = (header[1] ?? '').trim()
    // Skip summary count headers like "FAIL  2 failed"
    if (/^\d+\s+failed\b/i.test(headerBody)) continue
    // Skip Vitest file-tree summary rows without a ` > ` test name if detailed `Failed Tests` section exists
    if (!headerBody.includes('>') && /^\s*(?:×|✕)/.test(line)) continue

    const headerFileMatch = /([a-zA-Z]:[\\/][^\s>]+|[^\s>]+\.[cm]?[jt]sx?)/.exec(headerBody)
    const headerFile = headerFileMatch?.[1] ? normalizePath(headerFileMatch[1]) : undefined

    const blockLines = [line.trim()]
    let message = ''
    const stackLocations: SourceLocation[] = []
    const seenStackLocs = new Set<string>()
    let isAssertion = false

    for (let j = i + 1; j < Math.min(lines.length, i + 30); j++) {
      const next = lines[j] ?? ''
      if (
        j > i + 1
        && (failHeaderRe.test(next)
          || /^⎯+\[\d+\/\d+\]⎯*/.test(next.trim())
          || /^Test Files\s+/i.test(next.trim())
          || /^Test Suites:/i.test(next.trim()))
      ) {
        break
      }
      if (blockLines.length < 18) blockLines.push(next)

      const trimmedNext = next.trim()
      if (
        !message
        && (
          /(?:AssertionError|TypeError|ReferenceError|RangeError|SyntaxError|Error:|expect\(.*?\)\.)/i.test(trimmedNext)
          || (customErrorRe.test(trimmedNext) && !nonErrorLabelRe.test(trimmedNext))
        )
      ) {
        message = trimmedNext.replace(/^→\s*/, '')
      }
      if (/(?:AssertionError|Expected:|Received:|- Expected|\+ Received|expect\()/i.test(next)) {
        isAssertion = true
      }
      const locMatch = stackLocRe.exec(next)
      if (locMatch?.[1] && locMatch[2] && isUserCodePath(locMatch[1])) {
        const file = normalizePath(locMatch[1])
        const ln = Number(locMatch[2])
        const key = `${file}:${ln}`
        if (!seenStackLocs.has(key)) {
          seenStackLocs.add(key)
          stackLocations.push({
            file,
            line: ln,
            column: locMatch[3] ? Number(locMatch[3]) : undefined,
          })
        }
      }
    }

    // Prefer the failing test file frame as primary `location` so test excerpts pinpoint the failing assertion;
    // keep all implicated implementation stack frames in `extraLocations`!
    let location: SourceLocation | undefined
    const extraLocations: SourceLocation[] = []
    if (stackLocations.length > 0) {
      const testFrameIdx = headerFile
        ? stackLocations.findIndex((s) => s.file === headerFile || s.file.endsWith(`/${headerFile}`))
        : -1
      const primaryIdx = testFrameIdx >= 0 ? testFrameIdx : 0
      location = stackLocations[primaryIdx]
      for (let k = 0; k < stackLocations.length; k++) {
        if (k !== primaryIdx) {
          const loc = stackLocations[k]
          if (loc) extraLocations.push(loc)
        }
      }
    } else if (headerFile) {
      location = { file: headerFile }
    }

    if (!message && !location) continue

    const finalMsg = message || headerBody
    const category: FailureCategory = /SyntaxError/i.test(finalMsg)
      ? 'syntax'
      : /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve import/i.test(finalMsg)
        ? 'dependency-import'
        : isAssertion
          ? 'test-assertion'
          : 'runtime-exception'

    results.push({
      toolchain: 'vitest-jest',
      category,
      message: finalMsg,
      ...(location ? { location } : {}),
      ...(extraLocations.length > 0 ? { extraLocations } : {}),
      testName: headerBody,
      excerpt: blockLines.join('\n').trim(),
      priority: priorityForCategory(category),
      order: i,
    })
  }
  return results
}

function parsePlaywright(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  const header = /^\s*\d+\)\s+(.+)$/
  for (const [order, line] of lines.entries()) {
    const testName = header.exec(line)?.[1]
    if (!testName) continue
    const parts = testName.split(/\s+›\s+/)
    const location = parts.map((part) => /^(.+\.[cm]?[jt]sx?):(\d+):(\d+)$/.exec(part)).find(Boolean)
    if (!location?.[1] || parts.length < 2) continue
    const block = [line.trim()]
    for (const detail of lines.slice(order + 1, order + 26)) {
      if (header.test(detail)) break
      block.push(detail)
    }
    const message = block.find((detail) => /^\s*(?:Error:\s*expect\(|AssertionError\b)/.test(detail))?.trim()
    if (!message) continue
    results.push({
      toolchain: 'playwright', category: 'test-assertion', message, testName,
      location: { file: normalizePath(location[1]), line: Number(location[2]), column: Number(location[3]) },
      excerpt: block.join('\n').trim(), priority: priorityForCategory('test-assertion'), order,
    })
  }
  return results
}

function parseNodeTap(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  const header = /^\s*(?:not )?ok\s+\d+\s+-\s+/
  for (const [order, line] of lines.entries()) {
    const testName = /^\s*not ok\s+\d+\s+-\s+(.+)$/.exec(line)?.[1]
    if (!testName) continue
    const block = [line.trim()]
    for (const detail of lines.slice(order + 1, order + 35)) {
      if (header.test(detail) || /^\s*\.\.\.\s*$/.test(detail)) break
      block.push(detail)
    }
    if (!block.some((detail) => /^\s*code:\s*['"]?ERR_ASSERTION\b/.test(detail))) continue
    const excerpt = block.join('\n')
    const location = /^\s*location:\s*['"]?(.+):(\d+):(\d+)['"]?\s*$/m.exec(excerpt)
    const message = /^\s*error:\s+(.+)$/m.exec(excerpt)?.[1]?.trim() ?? testName
    results.push({
      toolchain: 'node-test', category: 'test-assertion', code: 'ERR_ASSERTION', message, testName,
      ...(location?.[1] ? { location: { file: normalizePath(location[1]), line: Number(location[2]), column: Number(location[3]) } } : {}),
      excerpt, priority: priorityForCategory('test-assertion'), order,
    })
  }
  return results
}

/** 3. ESLint / Oxlint / Biome */
function parseEslint(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  let currentFile: string | undefined
  // Indented eslint stylish format: "  12:5  error  Message here  rule-name"
  const stylishRe = /^\s+(\d+):(\d+)\s+error\s+(.+?)\s{2,}([@a-z0-9_/-]+)\s*$/i
  // Compact format: "src/foo.ts:12:5: error Message [rule]"
  const compactRe = /^(.+?\.[a-z0-9]+):(\d+):(\d+):\s*error\s+(.+?)(?:\s+\[([^\]]+)\])?$/i
  // File header: standalone path ending in source extension
  const fileHeaderRe = /^((?:[a-zA-Z]:[\\/]|\/|\.?\.?[\\/])?[^\s:]+\.[cm]?[jt]sx?)$/

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    if (fileHeaderRe.test(line.trim()) && !line.startsWith(' ')) {
      currentFile = normalizePath(line)
      continue
    }

    const stylish = stylishRe.exec(line)
    if (stylish && currentFile) {
      const [, rawLine, rawCol, msg, rule] = stylish
      if (rawLine && msg) {
        results.push({
          toolchain: 'eslint',
          category: 'lint',
          ...(rule ? { code: rule } : {}),
          message: msg.trim(),
          location: { file: currentFile, line: Number(rawLine), column: rawCol ? Number(rawCol) : undefined },
          excerpt: `${currentFile}:${rawLine}:${rawCol ?? 1} error ${msg.trim()}${rule ? ` (${rule})` : ''}`,
          priority: priorityForCategory('lint', rule),
          order: i,
        })
      }
      continue
    }

    const compact = compactRe.exec(line)
    if (compact) {
      const [, rawFile, rawLine, rawCol, msg, rule] = compact
      if (rawFile && rawLine && msg) {
        results.push({
          toolchain: 'eslint',
          category: 'lint',
          ...(rule ? { code: rule } : {}),
          message: msg.trim(),
          location: { file: normalizePath(rawFile), line: Number(rawLine), column: rawCol ? Number(rawCol) : undefined },
          excerpt: line.trim(),
          priority: priorityForCategory('lint', rule),
          order: i,
        })
      }
    }
  }
  return results
}

/** 4. Python (`pytest` & standard tracebacks) */
function parsePytestPython(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  const pytestFailRe = /^FAILED\s+([^\s]+\.py)(?:::(\S+))?(?:\s+-\s+(.+))?$/
  const pyFileLineRe = /^\s*File\s+"([^"]+\.py)",\s+line\s+(\d+)/
  const pyInlineLocRe = /^([^\s:]+\.py):(\d+):\s*(.+)$/
  const pyExcRe = /^(?:E\s+)?([A-Z][a-zA-Z0-9_]*(?:Error|Exception|Warning)):\s*(.+)$/
  const pySectionRe = /^_{4,}\s+(.+?)\s+_{4,}$/

  // Pass A: Python Tracebacks (captures exact deepest user-code frame + surrounding pytest section name)
  const tracebackMessages = new Set<string>()
  let activePytestSection: string | undefined

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const sec = pySectionRe.exec(line.trim())
    if (sec?.[1]) {
      activePytestSection = sec[1].trim()
      continue
    }
    if (!/^Traceback \(most recent call last\):/.test(line.trim())) continue

    let lastUserLoc: SourceLocation | undefined
    let excType: string | undefined
    let excMsg = ''
    const excerptLines = [line]

    for (let j = i + 1; j < Math.min(lines.length, i + 40); j++) {
      const next = lines[j] ?? ''
      if (excerptLines.length < 14) excerptLines.push(next)
      const fl = pyFileLineRe.exec(next)
      if (fl?.[1] && fl[2] && isUserCodePath(fl[1])) {
        lastUserLoc = { file: normalizePath(fl[1]), line: Number(fl[2]) }
        continue
      }
      const ex = pyExcRe.exec(next.trim())
      if (ex?.[1] && ex[2]) {
        excType = ex[1]
        excMsg = `${ex[1]}: ${ex[2].trim()}`
        break
      }
    }

    if (!excMsg) continue
    tracebackMessages.add(excMsg.toLowerCase())
    const category: FailureCategory = /SyntaxError|IndentationError/.test(excType ?? '')
      ? 'syntax'
      : /ModuleNotFoundError|ImportError/.test(excType ?? '')
        ? 'dependency-import'
        : /AssertionError/.test(excType ?? '')
          ? 'test-assertion'
          : 'runtime-exception'

    results.push({
      toolchain: 'pytest',
      category,
      ...(excType ? { code: excType } : {}),
      message: excMsg,
      ...(lastUserLoc ? { location: lastUserLoc } : {}),
      ...(activePytestSection ? { testName: activePytestSection } : {}),
      excerpt: excerptLines.join('\n').trim(),
      priority: priorityForCategory(category),
      order: i,
    })
  }

  // Pass B: pytest summary `FAILED` lines (skip duplicates already captured with exact stack frame in Pass A)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const m = pytestFailRe.exec(line)
    if (!m) continue
    const [, rawFile, testName, summaryMsg] = m
    if (!rawFile) continue
    const msg = summaryMsg?.trim() || `Test failed: ${testName ?? rawFile}`

    // If Pass A already captured the exact traceback for this test/exception, avoid double-counting
    if (summaryMsg && tracebackMessages.has(summaryMsg.trim().toLowerCase())) {
      const existing = results.find(
        (r) => r.message.toLowerCase() === summaryMsg.trim().toLowerCase() && (!r.testName || r.testName === testName),
      )
      if (existing) continue
    }

    const excMatch = pyExcRe.exec(msg)
    const excType = excMatch?.[1]
    const category: FailureCategory = /SyntaxError|IndentationError/i.test(msg)
      ? 'syntax'
      : /ModuleNotFoundError|ImportError/i.test(msg)
        ? 'dependency-import'
        : /AssertionError|assert /i.test(msg)
          ? 'test-assertion'
          : 'runtime-exception'

    let exactLine: number | undefined
    for (let k = i - 1; k >= Math.max(0, i - 120); k--) {
      const prev = lines[k] ?? ''
      const loc = pyInlineLocRe.exec(prev)
      if (loc?.[1] && loc[2] && normalizePath(loc[1]).endsWith(normalizePath(rawFile))) {
        exactLine = Number(loc[2])
        break
      }
    }

    results.push({
      toolchain: 'pytest',
      category,
      ...(excType ? { code: excType } : {}),
      message: msg,
      location: { file: normalizePath(rawFile), ...(exactLine ? { line: exactLine } : {}) },
      ...(testName ? { testName } : {}),
      excerpt: line.trim(),
      priority: priorityForCategory(category),
      order: i,
    })
  }

  // Pass C: pytest short inline `path/file.py:42: AssertionError` when neither Traceback nor FAILED appeared
  if (results.length === 0) {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i] ?? ''
      const loc = pyInlineLocRe.exec(line)
      if (!loc?.[1] || !loc[2] || !loc[3]) continue
      if (!/(?:Error|Exception|assert|FAILED)/i.test(loc[3])) continue
      const category: FailureCategory = /AssertionError|assert/i.test(loc[3]) ? 'test-assertion' : 'runtime-exception'
      results.push({
        toolchain: 'pytest',
        category,
        message: loc[3].trim(),
        location: { file: normalizePath(loc[1]), line: Number(loc[2]) },
        excerpt: line.trim(),
        priority: priorityForCategory(category),
        order: i,
      })
    }
  }

  return results
}

/** 5. Go (`go build` / `go test`) */
function parseGo(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  // Compiler error: ./pkg/foo.go:19:12: undefined: Bar
  const goCompileRe = /^((?:[A-Za-z]:)?[^:]+\.go):(\d+):(\d+):\s*(.+)$/
  // Test failure: --- FAIL: TestFoo (0.01s) followed by indented `    foo_test.go:42: message`
  const goTestFailRe = /^---\s+FAIL:\s+(\S+)/
  const goTestLocRe = /^\s+((?:[A-Za-z]:)?[^:]+\.go):(\d+):\s*(.+)$/

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const comp = goCompileRe.exec(line)
    if (comp?.[1] && comp[2] && comp[4]) {
      const msg = comp[4].trim()
      const category: FailureCategory = /syntax error|expected/i.test(msg)
        ? 'syntax'
        : /could not import|no required module/i.test(msg)
          ? 'dependency-import'
          : 'type'
      results.push({
        toolchain: 'go',
        category,
        message: msg,
        location: { file: normalizePath(comp[1]), line: Number(comp[2]), column: comp[3] ? Number(comp[3]) : undefined },
        excerpt: line.trim(),
        priority: priorityForCategory(category),
        order: i,
      })
      continue
    }

    const tf = goTestFailRe.exec(line)
    if (tf?.[1]) {
      const testName = tf[1]
      const block = [line]
      let location: SourceLocation | undefined
      let msg = ''
      for (let j = i + 1; j < Math.min(lines.length, i + 15); j++) {
        const next = lines[j] ?? ''
        if (/^(?:---\s+(?:FAIL|PASS)|FAIL\s+|=== RUN)/.test(next)) break
        if (block.length < 10) block.push(next)
        const loc = goTestLocRe.exec(next)
        if (loc?.[1] && loc[2] && loc[3] && !location) {
          location = { file: normalizePath(loc[1]), line: Number(loc[2]) }
          msg = loc[3].trim()
        }
      }
      results.push({
        toolchain: 'go',
        category: 'test-assertion',
        message: msg || `Go test failed: ${testName}`,
        ...(location ? { location } : {}),
        testName,
        excerpt: block.join('\n').trim(),
        priority: priorityForCategory('test-assertion'),
        order: i,
      })
    }
  }
  return results
}

/** 6. Rust (`cargo` / `rustc`) */
function parseRust(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  const rustErrRe = /^error(?:\[(E\d{4})\])?:\s*(.+)$/
  const rustLocRe = /^\s*-->\s+(.+?):(\d+):(\d+)\s*$/
  const rustPanicRe = /^thread\s+'([^']+)'\s+panicked\s+at\s+([^:]+):(\d+):(\d+):?/

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const err = rustErrRe.exec(line)
    if (err?.[2]) {
      const code = err[1]
      const msg = err[2].trim()
      if (/^could not compile\b/i.test(msg) || /^aborting due to/i.test(msg)) continue

      let location: SourceLocation | undefined
      const excerptLines = [line]
      for (let j = i + 1; j < Math.min(lines.length, i + 8); j++) {
        const next = lines[j] ?? ''
        excerptLines.push(next)
        const loc = rustLocRe.exec(next)
        if (loc?.[1] && loc[2]) {
          location = { file: normalizePath(loc[1]), line: Number(loc[2]), column: loc[3] ? Number(loc[3]) : undefined }
          break
        }
      }
      const category: FailureCategory = /unresolved import|failed to resolve/i.test(msg)
        ? 'dependency-import'
        : /expected .*, found/i.test(msg) || code === 'E0308'
          ? 'type'
          : 'type'
      results.push({
        toolchain: 'rust',
        category,
        ...(code ? { code } : {}),
        message: msg,
        ...(location ? { location } : {}),
        excerpt: excerptLines.join('\n').trim(),
        priority: priorityForCategory(category, code),
        order: i,
      })
      continue
    }

    const panic = rustPanicRe.exec(line)
    if (panic?.[1] && panic[2] && panic[3]) {
      const detail = (lines[i + 1] ?? '').trim()
      results.push({
        toolchain: 'rust',
        category: 'runtime-exception',
        message: detail ? `panic (${panic[1]}): ${detail}` : `panic in ${panic[1]}`,
        location: { file: normalizePath(panic[2]), line: Number(panic[3]), column: panic[4] ? Number(panic[4]) : undefined },
        testName: panic[1],
        excerpt: detail ? `${line}\n${detail}` : line,
        priority: priorityForCategory('runtime-exception'),
        order: i,
      })
    }
  }
  return results
}

/** 7. Java / Maven / Gradle (`javac` & JVM stack traces) */
function parseJava(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  // Maven: [ERROR] /path/Foo.java:[42,10] cannot find symbol
  const mavenRe = /^\[ERROR\]\s+(.+?\.java):\[(\d+),(\d+)\]\s*(.+)$/
  // javac / gradle: /path/Foo.java:42: error: cannot find symbol
  const javacRe = /^(.+?\.java):(\d+):\s*error:\s*(.+)$/
  // JVM exception: Caused by: java.lang.NullPointerException: msg
  const jvmExcRe = /^(?:\[ERROR\]\s+)?(?:Caused by:\s+)?([A-Za-z0-9_.$]*(?:Exception|Error))(?::\s*(.*))?$/
  const jvmFrameRe = /^\s*at\s+([a-zA-Z0-9_.$]+)\(([^():]+\.java):(\d+)\)/

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? ''
    const m = mavenRe.exec(line) ?? javacRe.exec(line)
    if (m?.[1] && m[2]) {
      const isMaven = mavenRe.test(line)
      const msg = (isMaven ? m[4] : m[3])?.trim() ?? ''
      const col = isMaven && m[3] ? Number(m[3]) : undefined
      const category: FailureCategory = /package .* does not exist|cannot find symbol/i.test(msg) ? 'dependency-import' : 'type'
      results.push({
        toolchain: 'java',
        category,
        message: msg,
        location: { file: normalizePath(m[1]), line: Number(m[2]), ...(col ? { column: col } : {}) },
        excerpt: line.trim(),
        priority: priorityForCategory(category),
        order: i,
      })
      continue
    }

    const exc = jvmExcRe.exec(line.trim())
    if (exc?.[1] && exc[1].includes('.')) {
      let location: SourceLocation | undefined
      const excerpt = [line]
      for (let j = i + 1; j < Math.min(lines.length, i + 15); j++) {
        const next = lines[j] ?? ''
        if (excerpt.length < 8) excerpt.push(next)
        const fr = jvmFrameRe.exec(next)
        if (fr?.[1] && fr[2] && fr[3] && !/^(?:java|javax|sun|jdk|org\.junit|org\.opentest4j|org\.springframework|org\.apache\.maven)\./.test(fr[1])) {
          const pkg = fr[1].split('.').slice(0, -2)
          location = { file: [...pkg, fr[2]].join('/'), line: Number(fr[3]) }
          break
        }
      }
      const category = /Assertion(?:Failed)?Error$/.test(exc[1]) ? 'test-assertion' : 'runtime-exception'
      results.push({
        toolchain: 'java',
        category,
        code: exc[1].split('.').at(-1),
        message: exc[2] ? `${exc[1]}: ${exc[2].trim()}` : exc[1],
        ...(location ? { location } : {}),
        excerpt: excerpt.join('\n').trim(),
        priority: priorityForCategory(category),
        order: i,
      })
    }
  }
  return results
}

/** GCC, Clang, and MSVC source diagnostics. */
function parseCpp(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  const gcc = /^(.+\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|h\+\+)):(\d+)(?::(\d+))?:\s*(?:fatal )?error:\s*(.+)$/i
  const msvc = /^(.+\.(?:c|cc|cpp|cxx|h|hh|hpp|hxx))\((\d+)(?:,(\d+))?\)\s*:\s*(?:fatal )?error ((?:C|LNK)\d+):\s*(.+)$/i
  for (const [order, line] of lines.entries()) {
    const native = msvc.exec(line.trim())
    const match = native ?? gcc.exec(line.trim())
    if (!match) continue
    const message = (native ? match[5] : match[4])!.trim()
    const category = /not found|no such file|cannot open include/i.test(message) ? 'dependency-import'
      : /syntax|expected|unexpected/i.test(message) ? 'syntax' : 'type'
    results.push({
      toolchain: 'cpp', category, message,
      ...(native ? { code: native[4] } : {}),
      location: { file: normalizePath(match[1]!), line: Number(match[2]), column: match[3] ? Number(match[3]) : undefined },
      excerpt: line.trim(), order, priority: priorityForCategory(category),
    })
  }
  return results
}

/** 8. Universal heuristic fallback for any language/build tool (gcc/clang/webpack/docker/etc.) */
function parseGeneric(lines: readonly string[]): ParsedError[] {
  const results: ParsedError[] = []
  // File:line(:col): error/fatal: message (works for gcc/clang/swift/esbuild/vite/etc.)
  const fileErrRe = /^((?:[a-zA-Z]:[\\/])?[^\s:]+\.[a-zA-Z0-9]{1,8}):(\d+)(?::(\d+))?:\s*(?:fatal\s+)?(?:error|failed)\b[:\s-]*(.+)$/i
  const genericErrRe = /^(?:\[ERROR\]\s*|ERROR[:\s]+|FATAL[:\s]+|SyntaxError:|TypeError:|ReferenceError:|RangeError:|Error:|npm ERR!|ERR_PNPM_\w+|Module not found:|Failed to compile)(.+)$/i

  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] ?? '').trim()
    if (!line) continue

    const fe = fileErrRe.exec(line)
    if (fe?.[1] && fe[2] && fe[4]) {
      const msg = fe[4].trim()
      const category: FailureCategory = /syntax|unexpected token/i.test(msg)
        ? 'syntax'
        : /cannot find|not found|no such file|unresolved/i.test(msg)
          ? 'dependency-import'
          : 'unknown'
      results.push({
        toolchain: 'generic',
        category,
        message: msg,
        location: { file: normalizePath(fe[1]), line: Number(fe[2]), column: fe[3] ? Number(fe[3]) : undefined },
        excerpt: lines.slice(i, Math.min(lines.length, i + 4)).join('\n').trim(),
        priority: priorityForCategory(category),
        order: i,
      })
      continue
    }

    const ge = genericErrRe.exec(line)
    if (ge) {
      const msg = line
      const category: FailureCategory = /SyntaxError/i.test(msg)
        ? 'syntax'
        : /Module not found|Cannot find|ENOENT|ERR_MODULE_NOT_FOUND/i.test(msg)
          ? 'dependency-import'
          : /ETIMEDOUT|ECONNREFUSED|killed|out of memory/i.test(msg)
            ? 'timeout-infra'
            : 'runtime-exception'

      const locMatch = /([a-zA-Z]:[\\/][^:\s)]+|[^\s:()]+\.[a-zA-Z0-9]{1,6}):(\d+)(?::(\d+))?/.exec(
        lines.slice(i, Math.min(lines.length, i + 5)).join('\n'),
      )
      const location: SourceLocation | undefined = locMatch?.[1] && locMatch[2] && isUserCodePath(locMatch[1])
        ? { file: normalizePath(locMatch[1]), line: Number(locMatch[2]), column: locMatch[3] ? Number(locMatch[3]) : undefined }
        : undefined

      results.push({
        toolchain: 'generic',
        category,
        message: msg,
        ...(location ? { location } : {}),
        excerpt: lines.slice(i, Math.min(lines.length, i + 5)).join('\n').trim(),
        priority: priorityForCategory(category),
        order: i,
      })
    }
  }
  return results
}

/** Build a stable deduplication fingerprint normalizing line numbers, hints, and volatile literals. */
function buildFingerprint(err: ParsedError): string {
  const normalizedMsg = err.message
    .replace(/\s*Did you mean\s+['"`][^'"`]+['"`]\??/gi, '')
    .toLowerCase()
    .replace(/0x[0-9a-f]+/g, '<hex>')
    .replace(/\b\d+\b/g, '<n>')
    .replace(/['"`][^'"`]{1,80}['"`]/g, '<str>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140)

  // Distinct failing tests represent distinct requirements — never collapse different failing tests across files!
  if (err.toolchain === 'vitest-jest' || err.category === 'test-assertion') {
    const scope = (err.testName ?? err.location?.file ?? '').toLowerCase().slice(0, 140)
    return `${err.toolchain}|${err.category}|${scope}|${normalizedMsg}`
  }

  return `${err.toolchain}|${err.code ?? err.category}|${normalizedMsg}`
}

export interface ParseErrorsResult {
  readonly detectedToolchain: ToolchainKind
  readonly parsedErrorCount: number
  readonly clusters: readonly ErrorCluster[]
  readonly fallbackTail: string
}

export function parseAndClusterErrors(cleanedOutput: string, maxClusters = 6): ParseErrorsResult {
  const lines = cleanedOutput.split('\n')

  const specialized: ParsedError[] = [
    ...parseTypeScript(lines),
    ...parseVitestJest(lines),
    ...parsePlaywright(lines),
    ...parseNodeTap(lines),
    ...parseEslint(lines),
    ...parsePytestPython(lines),
    ...parseGo(lines),
    ...parseRust(lines),
    ...parseJava(lines),
    ...parseCpp(lines),
  ]

  const allErrors = specialized.length > 0 ? specialized : parseGeneric(lines)

  // Determine dominant toolchain
  const toolchainCounts = new Map<ToolchainKind, number>()
  for (const err of allErrors) {
    toolchainCounts.set(err.toolchain, (toolchainCounts.get(err.toolchain) ?? 0) + 1)
  }
  let detectedToolchain: ToolchainKind = 'generic'
  let topCount = 0
  for (const [tc, count] of toolchainCounts) {
    if (count > topCount) {
      topCount = count
      detectedToolchain = tc
    }
  }

  // Group into deduplicated clusters
  const map = new Map<string, {
    fingerprint: string
    first: ParsedError
    count: number
    locations: SourceLocation[]
    locSeen: Set<string>
    testNames: string[]
    testSeen: Set<string>
  }>()

  for (const err of allErrors) {
    const fp = buildFingerprint(err)
    let entry = map.get(fp)
    if (!entry) {
      entry = {
        fingerprint: fp,
        first: err,
        count: 0,
        locations: [],
        locSeen: new Set(),
        testNames: [],
        testSeen: new Set(),
      }
      map.set(fp, entry)
    }
    entry.count += 1
    const allLocs = [
      ...(err.location ? [err.location] : []),
      ...(err.extraLocations ?? []),
    ]
    for (const loc of allLocs) {
      const locKey = `${loc.file}:${loc.line ?? 0}`
      if (!entry.locSeen.has(locKey) && entry.locations.length < 8) {
        entry.locSeen.add(locKey)
        entry.locations.push(loc)
      }
    }
    if (err.testName && !entry.testSeen.has(err.testName) && entry.testNames.length < 5) {
      entry.testSeen.add(err.testName)
      entry.testNames.push(err.testName)
    }
  }

  const clusters: ErrorCluster[] = [...map.values()]
    .sort((a, b) => {
      if (b.first.priority !== a.first.priority) return b.first.priority - a.first.priority
      return a.first.order - b.first.order
    })
    .slice(0, maxClusters)
    .map((entry) => ({
      fingerprint: entry.fingerprint,
      toolchain: entry.first.toolchain,
      category: entry.first.category,
      ...(entry.first.code ? { code: entry.first.code } : {}),
      message: entry.first.message,
      count: entry.count,
      locations: entry.locations,
      testNames: entry.testNames,
      excerpt: entry.first.excerpt.slice(0, 600),
      priority: entry.first.priority,
    }))

  // Fallback high-signal tail (used only when 0 structured errors were parsed)
  const tailLines = lines.slice(-40).join('\n').slice(-2500)

  return {
    detectedToolchain,
    parsedErrorCount: allErrors.length,
    clusters,
    fallbackTail: tailLines,
  }
}
