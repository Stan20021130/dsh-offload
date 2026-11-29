export type ToolchainKind =
  | 'typescript'
  | 'vitest-jest'
  | 'playwright'
  | 'node-test'
  | 'eslint'
  | 'pytest'
  | 'go'
  | 'rust'
  | 'java'
  | 'cpp'
  | 'generic'

export type FailureCategory =
  | 'syntax'
  | 'type'
  | 'lint'
  | 'test-assertion'
  | 'runtime-exception'
  | 'dependency-import'
  | 'build-config'
  | 'timeout-infra'
  | 'unknown'

export interface SourceLocation {
  readonly file: string
  readonly line?: number
  readonly column?: number
}

export interface ParsedError {
  readonly toolchain: ToolchainKind
  readonly category: FailureCategory
  readonly code?: string
  readonly message: string
  readonly location?: SourceLocation
  readonly extraLocations?: readonly SourceLocation[]
  readonly testName?: string
  readonly excerpt: string
  readonly priority: number
  readonly order: number
}

export interface ErrorCluster {
  readonly fingerprint: string
  readonly toolchain: ToolchainKind
  readonly category: FailureCategory
  readonly code?: string
  readonly message: string
  readonly count: number
  readonly locations: readonly SourceLocation[]
  readonly testNames: readonly string[]
  readonly excerpt: string
  readonly priority: number
}
