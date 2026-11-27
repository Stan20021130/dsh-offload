/** Terminal sentinel marking the end of a StateGraph run. */
export const END = '__end__' as const
export type EndSymbol = typeof END

/** Per-node execution context injected by the micro-graph kernel. */
export interface NodeContext {
  /** Fused cancellation signal (caller abort + graph timeout). */
  readonly signal: AbortSignal
  /** 1-based step counter in the current graph execution. */
  readonly step: number
  /** Attach lightweight structured telemetry to this node's trace entry. */
  record(meta: Record<string, unknown>): void
}

/** A single graph node producing a partial state patch (or void). */
export type NodeFn<S extends Record<string, unknown>> = (
  state: Readonly<S>,
  ctx: NodeContext,
) => Partial<S> | void | Promise<Partial<S> | void>

/** Custom reducer combining an existing state key with a node's returned patch. */
export type StateReducer<V> = (current: V, incoming: V) => V

/** Map of optional per-key reducers (keys without a reducer use last-write-wins). */
export type StateReducers<S extends Record<string, unknown>> = {
  [K in keyof S]?: StateReducer<S[K]>
}

/** Parallel fan-out descriptor returned by a conditional router (Send / Map-Reduce). */
export interface FanOutRoute<S extends Record<string, unknown>> {
  readonly kind: 'fanout'
  /** Independent branches to execute in parallel with bounded concurrency. */
  readonly branches: readonly {
    readonly node: string
    readonly patch?: Partial<S>
  }[]
  /** Next node (or END) after all branches finish and merge. */
  readonly then: string | EndSymbol
  /** Merge branch patches back into the parent state. */
  readonly merge: (base: Readonly<S>, branchOutputs: readonly Partial<S>[]) => Partial<S>
  /** Maximum concurrent branch executions (default: 4). */
  readonly concurrency?: number
}

/** Decision returned by a conditional edge router. */
export type RouteTarget<S extends Record<string, unknown>> =
  | string
  | EndSymbol
  | FanOutRoute<S>

/** Dynamic routing function evaluated after a node completes. */
export type ConditionalRouter<S extends Record<string, unknown>> = (
  state: Readonly<S>,
) => RouteTarget<S> | Promise<RouteTarget<S>>

/** Trace entry captured for every executed node or fan-out batch. */
export interface NodeTrace {
  readonly node: string
  readonly step: number
  readonly durationMs: number
  readonly status: 'ok' | 'error' | 'aborted'
  readonly meta?: Record<string, unknown>
}

/** Execution guards and cancellation controls for a compiled graph run. */
export interface GraphRunOptions {
  /** Hard upper bound on node transitions to prevent infinite cycles (default: 20). */
  readonly maxSteps?: number
  /** Overall deadline in milliseconds. */
  readonly timeoutMs?: number
  /** Caller cancellation signal. */
  readonly signal?: AbortSignal
}

/** Final output of a completed graph execution. */
export interface GraphRunResult<S extends Record<string, unknown>> {
  readonly state: S
  readonly steps: number
  readonly totalDurationMs: number
  readonly trace: readonly NodeTrace[]
}

/** Error codes thrown by the micro-graph kernel. */
export type GraphErrorCode =
  | 'INVALID_GRAPH'
  | 'UNKNOWN_NODE'
  | 'MAX_STEPS_EXCEEDED'
  | 'ABORTED'
  | 'TIMEOUT'
  | 'NODE_FAILED'

/** Typed error produced by StateGraph compilation or execution. */
export class GraphError extends Error {
  readonly code: GraphErrorCode
  readonly node?: string

  constructor(code: GraphErrorCode, message: string, options?: { node?: string; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'GraphError'
    this.code = code
    if (options?.node !== undefined) this.node = options.node
  }
}
