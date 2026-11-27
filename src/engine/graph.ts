import {
  END,
  GraphError,
  type ConditionalRouter,
  type EndSymbol,
  type FanOutRoute,
  type GraphRunOptions,
  type GraphRunResult,
  type NodeContext,
  type NodeFn,
  type NodeTrace,
  type RouteTarget,
  type StateReducers,
} from './types.js'

type EdgeDefinition<S extends Record<string, unknown>> =
  | { readonly kind: 'static'; readonly to: string | EndSymbol }
  | { readonly kind: 'conditional'; readonly router: ConditionalRouter<S> }

/**
 * Execute an array of async tasks with bounded concurrency and cooperative abort.
 */
export async function runParallel<T, R>(
  items: readonly T[],
  worker: (item: T, index: number) => Promise<R>,
  options: { readonly concurrency?: number; readonly signal?: AbortSignal } = {},
): Promise<R[]> {
  if (items.length === 0) return []
  const concurrency = Math.max(1, Math.min(items.length, options.concurrency ?? 4))
  const results = new Array<R>(items.length)
  let nextIndex = 0

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      if (options.signal?.aborted) {
        throw new GraphError('ABORTED', 'parallel execution aborted', { cause: options.signal.reason })
      }
      const index = nextIndex++
      const item = items[index] as T
      results[index] = await worker(item, index)
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => runWorker()))
  return results
}

function mergeState<S extends Record<string, unknown>>(
  base: S,
  patch: Partial<S> | void,
  reducers: StateReducers<S>,
): S {
  if (!patch) return base
  const next = { ...base }
  for (const key of Object.keys(patch) as (keyof S)[]) {
    const incoming = patch[key]
    if (incoming === undefined) continue
    const reducer = reducers[key]
    next[key] = reducer ? reducer(base[key], incoming as S[typeof key]) : (incoming as S[typeof key])
  }
  return next
}

function createDeadlineSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): { signal: AbortSignal; isTimedOut: () => boolean; dispose: () => void } {
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason)
  }

  if (callerSignal?.aborted) {
    controller.abort(callerSignal.reason)
  } else if (callerSignal) {
    callerSignal.addEventListener('abort', onCallerAbort, { once: true })
  }

  if (timeoutMs !== undefined && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort(new GraphError('TIMEOUT', `graph execution exceeded ${timeoutMs}ms`))
    }, timeoutMs)
    if (typeof timer === 'object' && 'unref' in timer) {
      timer.unref()
    }
  }

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    dispose: () => {
      if (timer !== undefined) clearTimeout(timer)
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort)
    },
  }
}

function isFanOut<S extends Record<string, unknown>>(route: RouteTarget<S>): route is FanOutRoute<S> {
  return typeof route === 'object' && route !== null && route.kind === 'fanout'
}

/** Immutable compiled state graph ready for repeated concurrent executions. */
export class CompiledGraph<S extends Record<string, unknown>> {
  constructor(
    private readonly entry: string,
    private readonly nodes: ReadonlyMap<string, NodeFn<S>>,
    private readonly edges: ReadonlyMap<string, EdgeDefinition<S>>,
    private readonly reducers: StateReducers<S>,
  ) {}

  async run(initialState: S, options: GraphRunOptions = {}): Promise<GraphRunResult<S>> {
    const maxSteps = Math.max(1, options.maxSteps ?? 20)
    const startedAt = performance.now()
    const trace: NodeTrace[] = []
    const deadline = createDeadlineSignal(options.signal, options.timeoutMs)

    const assertActive = (nodeName: string): void => {
      if (!deadline.signal.aborted) return
      if (deadline.isTimedOut()) {
        throw new GraphError('TIMEOUT', `graph timed out before/during node "${nodeName}"`, { node: nodeName })
      }
      throw new GraphError('ABORTED', `graph aborted before/during node "${nodeName}"`, {
        node: nodeName,
        cause: deadline.signal.reason,
      })
    }

    const invokeNode = async (nodeName: string, currentState: S, step: number): Promise<Partial<S>> => {
      const fn = this.nodes.get(nodeName)
      if (!fn) {
        throw new GraphError('UNKNOWN_NODE', `graph references unknown node "${nodeName}"`, { node: nodeName })
      }
      assertActive(nodeName)

      const nodeStart = performance.now()
      let meta: Record<string, unknown> | undefined
      const ctx: NodeContext = {
        signal: deadline.signal,
        step,
        record(fields) {
          meta = meta ? { ...meta, ...fields } : { ...fields }
        },
      }

      try {
        const patch = await fn(Object.freeze({ ...currentState }), ctx)
        assertActive(nodeName)
        trace.push({
          node: nodeName,
          step,
          durationMs: Math.round((performance.now() - nodeStart) * 100) / 100,
          status: 'ok',
          ...(meta ? { meta } : {}),
        })
        return patch ?? {}
      } catch (error: unknown) {
        const isAbortOrTimeout = error instanceof GraphError && (error.code === 'ABORTED' || error.code === 'TIMEOUT')
        trace.push({
          node: nodeName,
          step,
          durationMs: Math.round((performance.now() - nodeStart) * 100) / 100,
          status: isAbortOrTimeout || deadline.signal.aborted ? 'aborted' : 'error',
          ...(meta ? { meta } : {}),
        })
        if (error instanceof GraphError) throw error
        if (deadline.isTimedOut()) {
          throw new GraphError('TIMEOUT', `node "${nodeName}" timed out`, { node: nodeName, cause: error })
        }
        if (deadline.signal.aborted) {
          throw new GraphError('ABORTED', `node "${nodeName}" aborted`, { node: nodeName, cause: error })
        }
        throw new GraphError(
          'NODE_FAILED',
          `node "${nodeName}" failed: ${error instanceof Error ? error.message : String(error)}`,
          { node: nodeName, cause: error },
        )
      }
    }

    try {
      let state: S = { ...initialState }
      let current: string | EndSymbol = this.entry
      let steps = 0

      while (current !== END) {
        steps += 1
        if (steps > maxSteps) {
          throw new GraphError(
            'MAX_STEPS_EXCEEDED',
            `graph exceeded maxSteps (${maxSteps}) at node "${current}"`,
            { node: current },
          )
        }

        const patch = await invokeNode(current, state, steps)
        state = mergeState(state, patch, this.reducers)

        const edge = this.edges.get(current)
        if (!edge) {
          current = END
          break
        }

        if (edge.kind === 'static') {
          current = edge.to
          continue
        }

        const route = await edge.router(Object.freeze({ ...state }))
        if (!isFanOut(route)) {
          current = route
          continue
        }

        // Parallel fan-out (Send / Map-Reduce)
        if (route.branches.length > 0) {
          const branchOutputs = await runParallel(
            route.branches,
            async (branch) => {
              const branchState = mergeState(state, branch.patch, this.reducers)
              return invokeNode(branch.node, branchState, steps)
            },
            { concurrency: route.concurrency ?? 4, signal: deadline.signal },
          )
          const mergedPatch = route.merge(Object.freeze({ ...state }), branchOutputs)
          state = mergeState(state, mergedPatch, this.reducers)
        }
        current = route.then
      }

      return {
        state,
        steps,
        totalDurationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        trace,
      }
    } finally {
      deadline.dispose()
    }
  }
}

/**
 * Zero-dependency TypeScript StateGraph builder inspired by LangGraph & PocketFlow.
 * Supports typed state, reducers, conditional routing, cycles, parallel fan-out,
 * cooperative cancellation, deadlines, and per-node execution tracing.
 */
export class StateGraph<S extends Record<string, unknown>> {
  private readonly nodes = new Map<string, NodeFn<S>>()
  private readonly edges = new Map<string, EdgeDefinition<S>>()
  private readonly reducers: StateReducers<S>
  private entry?: string

  constructor(options: { readonly reducers?: StateReducers<S> } = {}) {
    this.reducers = options.reducers ?? {}
  }

  addNode(name: string, fn: NodeFn<S>): this {
    if (!name || name === END) {
      throw new GraphError('INVALID_GRAPH', `invalid node name: "${name}"`)
    }
    if (this.nodes.has(name)) {
      throw new GraphError('INVALID_GRAPH', `duplicate node name: "${name}"`)
    }
    this.nodes.set(name, fn)
    return this
  }

  setEntryPoint(name: string): this {
    this.entry = name
    return this
  }

  addEdge(from: string, to: string | EndSymbol): this {
    this.edges.set(from, { kind: 'static', to })
    return this
  }

  addConditionalEdge(from: string, router: ConditionalRouter<S>): this {
    this.edges.set(from, { kind: 'conditional', router })
    return this
  }

  compile(): CompiledGraph<S> {
    if (!this.entry || !this.nodes.has(this.entry)) {
      throw new GraphError('INVALID_GRAPH', `entry point "${this.entry ?? '<unset>'}" is not a registered node`)
    }
    for (const [from, edge] of this.edges) {
      if (!this.nodes.has(from)) {
        throw new GraphError('INVALID_GRAPH', `edge source "${from}" is not a registered node`)
      }
      if (edge.kind === 'static' && edge.to !== END && !this.nodes.has(edge.to)) {
        throw new GraphError('INVALID_GRAPH', `edge target "${edge.to}" is not a registered node`)
      }
    }
    return new CompiledGraph(
      this.entry,
      new Map(this.nodes),
      new Map(this.edges),
      { ...this.reducers },
    )
  }
}
