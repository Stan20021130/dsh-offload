/**
 * Node 1: Deterministic log cleaning & noise stripping (0 Token).
 * Strips ANSI escape sequences, spinner/progress carriage-return frames,
 * dependency download spam, and passing-test chatter while preserving errors.
 */

// Matches ANSI CSI, OSC, and simple 2-byte escape sequences.
// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g

const NOISE_LINE_PATTERNS: readonly RegExp[] = [
  // Package manager download / progress chatter
  /^\s*(?:Progress:|Packages:\s*\+\d+|Downloading\s+|Fetching\s+|Resolving\s+|Unpacking\s+|Compiling\s+\S+\s+v\d)/i,
  /^\s*[+|#=-]{12,}\s*$/,
  /^\s*\d+%?\s*\[[=>#.\s-]{8,}\]/,
  // Passing test lines (only dropped when output is long / contains failure markers)
  /^\s*(?:✓|✔|PASS)\s+\S/,
  /^\s*ok\s+\S+\s+[\d.]+s\b/,
  /^\s*test\s+\S+\s+\.\.\.\s+ok\s*$/,
  /^\s*PASSED\s+\S/,
  // Maven/Gradle info download lines
  /^\[INFO\]\s+(?:Downloading from|Downloaded from|Scanning for projects|Building |--- )/,
  // Webpack / Vite / Rollup build progress lines
  /^\s*(?:transforming|rendering chunks|computing gzip size|\d+ modules transformed)\b/i,
]

const FAILURE_SIGNAL_RE = /\b(?:error|fail(?:ed|ure)?|exception|fatal|panic(?:ked)?|traceback|assertion|err!|ts\d{4}|e\d{4})\b/i

/** Resolve terminal `\r` overwrites so spinner frames don't leave hundreds of fragments. */
function collapseCarriageReturns(line: string): string {
  if (!line.includes('\r')) return line
  const segments = line.split('\r')
  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]
    if (seg !== undefined && seg.trim().length > 0) return seg
  }
  return ''
}

export interface CleanLogResult {
  readonly cleaned: string
  readonly rawChars: number
  readonly rawLines: number
  readonly cleanedChars: number
  readonly droppedNoiseLines: number
}

export function cleanBuildLog(raw: string): CleanLogResult {
  const rawChars = raw.length
  const normalized = raw.replace(/\r\n/g, '\n')
  const rawLinesList = normalized.split('\n')
  const rawLines = rawLinesList.length

  const strippedLines = rawLinesList.map((line) =>
    collapseCarriageReturns(line.replace(ANSI_RE, '')).replace(/\s+$/, ''),
  )

  const hasFailureSignal = strippedLines.some((l) => FAILURE_SIGNAL_RE.test(l))
  const hasExplicitTestFailures = strippedLines.some((l) =>
    /^\s*(?:FAIL\s+|FAILED\s+|⎯+\s*Failed Tests\b|●\s+)/.test(l),
  )
  const out: string[] = []
  let droppedNoiseLines = 0
  let consecutiveBlanks = 0
  let skippingVitestStdioBlock = false

  for (const line of strippedLines) {
    // Vitest prints passing-test expected stderr/stdout blocks as `stderr | file > test`
    // followed by indented/stack lines until a blank line or section divider.
    if (hasExplicitTestFailures && /^(?:stderr|stdout)\s+\|\s+\S/.test(line)) {
      skippingVitestStdioBlock = true
      droppedNoiseLines += 1
      continue
    }
    if (skippingVitestStdioBlock) {
      if (line.length === 0 || /^\s*(?:⎯+|FAIL\s+|Test Files\s+)/.test(line)) {
        skippingVitestStdioBlock = false
      } else {
        droppedNoiseLines += 1
        continue
      }
    }

    if (line.length === 0) {
      consecutiveBlanks += 1
      if (consecutiveBlanks <= 1) out.push('')
      continue
    }
    consecutiveBlanks = 0

    if (hasFailureSignal && NOISE_LINE_PATTERNS.some((re) => re.test(line))) {
      droppedNoiseLines += 1
      continue
    }

    out.push(line)
  }

  const cleaned = out.join('\n').trim()
  return {
    cleaned,
    rawChars,
    rawLines,
    cleanedChars: cleaned.length,
    droppedNoiseLines,
  }
}
