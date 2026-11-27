import { describe, expect, it } from 'vitest'
import { END, GraphError, StateGraph, runParallel } from '../src/engine/index.js'

describe('StateGraph micro-kernel', () => {
  it('executes linear & conditional nodes with reducers and per-node trace', async () => {
    interface S extends Record<string, unknown> {
      count: number
      log: string[]
      done: boolean
    }

    const graph = new StateGraph<S>({
      reducers: {
        log: (prev, next) => [...prev, ...next],
      },
    })
      .addNode('inc', (s, ctx) => {
        ctx.record({ before: s.count })
        return { count: s.count + 1, log: [`step-${s.count + 1}`] }
      })
      .addNode('finish', () => ({ done: true, log: ['done'] }))
      .setEntryPoint('inc')
      .addConditionalEdge('inc', (s) => (s.count >= 3 ? 'finish' : 'inc'))
      .addEdge('finish', END)
      .compile()

    const result = await graph.run({ count: 0, log: [], done: false })
    expect(result.state).toEqual({
      count: 3,
      log: ['step-1', 'step-2', 'step-3', 'done'],
      done: true,
    })
    expect(result.steps).toBe(4)
    expect(result.trace.map((t) => t.node)).toEqual(['inc', 'inc', 'inc', 'finish'])
    expect(result.trace[0]?.meta).toEqual({ before: 0 })
  })

  it('supports parallel fan-out (Send / Map-Reduce) with bounded concurrency', async () => {
    interface S extends Record<string, unknown> {
      items: number[]
      currentItem?: number
      squared?: number
      results: number[]
    }

    let active = 0
    let maxActive = 0

    const graph = new StateGraph<S>()
      .addNode('prepare', () => ({}))
      .addNode('square', async (s) => {
        active += 1
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 15))
        active -= 1
        return { squared: (s.currentItem ?? 0) ** 2 }
      })
      .addNode('summarize', (s) => ({ results: [...s.results].sort((a, b) => a - b) }))
      .setEntryPoint('prepare')
      .addConditionalEdge('prepare', (s) => ({
        kind: 'fanout',
        concurrency: 2,
        branches: s.items.map((n) => ({ node: 'square', patch: { currentItem: n } })),
        merge: (_base, outputs) => ({
          results: outputs.map((o) => o.squared ?? 0),
        }),
        then: 'summarize',
      }))
      .addEdge('summarize', END)
      .compile()

    const res = await graph.run({ items: [4, 2, 5, 1, 3], results: [] })
    expect(res.state.results).toEqual([1, 4, 9, 16, 25])
    expect(maxActive).toBeLessThanOrEqual(2)
  })

  it('enforces maxSteps guard on infinite cycles', async () => {
    interface S extends Record<string, unknown> {
      n: number
    }
    const graph = new StateGraph<S>()
      .addNode('loop', (s) => ({ n: s.n + 1 }))
      .setEntryPoint('loop')
      .addEdge('loop', 'loop')
      .compile()

    await expect(graph.run({ n: 0 }, { maxSteps: 5 })).rejects.toMatchObject({
      name: 'GraphError',
      code: 'MAX_STEPS_EXCEEDED',
    })
  })

  it('enforces timeoutMs and AbortSignal cleanly', async () => {
    interface S extends Record<string, unknown> {
      ok: boolean
    }
    const slowGraph = new StateGraph<S>()
      .addNode('slow', async (_s, ctx) => {
        await new Promise<void>((resolve, reject) => {
          const t = setTimeout(resolve, 500)
          ctx.signal.addEventListener('abort', () => {
            clearTimeout(t)
            reject(ctx.signal.reason ?? new Error('aborted'))
          }, { once: true })
        })
        return { ok: true }
      })
      .setEntryPoint('slow')
      .compile()

    await expect(slowGraph.run({ ok: false }, { timeoutMs: 30 })).rejects.toMatchObject({
      code: 'TIMEOUT',
    })

    const ac = new AbortController()
    ac.abort(new Error('caller cancelled'))
    await expect(slowGraph.run({ ok: false }, { signal: ac.signal })).rejects.toBeInstanceOf(GraphError)
  })

  it('runParallel preserves input order', async () => {
    const out = await runParallel(
      [30, 5, 15, 1],
      async (ms, idx) => {
        await new Promise((r) => setTimeout(r, ms))
        return `${idx}:${ms}`
      },
      { concurrency: 2 },
    )
    expect(out).toEqual(['0:30', '1:5', '2:15', '3:1'])
  })
})
