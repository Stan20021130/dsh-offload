export type ReproValue = null | boolean | number | string | readonly ReproValue[] | { readonly [key: string]: ReproValue }

type ScenarioStep = { readonly read: string; readonly expected: ReproValue }
  | ({ readonly call: string; readonly args: readonly ReproValue[] } & (
    { readonly expected?: ReproValue; readonly throws?: never } | { readonly throws: string; readonly expected?: never }
  ))

export type ReproPlan = {
  readonly kind: 'calls'
  readonly exportName: string
  readonly cases: readonly { readonly args: readonly ReproValue[]; readonly expected: ReproValue }[]
} | {
  readonly kind: 'scenario'
  readonly exportName: string
  readonly initialize: 'construct' | 'call'
  readonly args: readonly ReproValue[]
  readonly steps: readonly ScenarioStep[]
} | {
  readonly kind: 'deferred'
  readonly exportName: string
  readonly method: string
  readonly property: string
  readonly steps: readonly (
    { readonly start: string }
    | { readonly resolve: string; readonly value: ReproValue; readonly expected?: ReproValue }
  )[]
}

export const REPRO_PLAN_PROMPT = [
  'Design one minimal functional regression case for the caller-selected local JavaScript or TypeScript module.',
  'Use the caller’s exact inputs, expected outcomes and ordering constraints. Return a JSON object only.',
  'For calls to an exported function (sync or async), use:',
  '{"kind":"calls","exportName":"calculate","cases":[{"args":[3,4],"expected":12}]}',
  'For an exported factory that takes a loader and returns an object, use:',
  '{"kind":"deferred","exportName":"createSearchView","method":"select","property":"rows","steps":[{"start":"old"},{"start":"new"},{"resolve":"new","value":["new"],"expected":["new"]},{"resolve":"old","value":["old"],"expected":["new"]}]}',
  'A start step invokes the named method with a string key. A resolve step settles the loader for that key, awaits that invocation, and can assert the named property.',
  'Use unique keys, resolve every start, and add at least one expected value. All arguments, loader values, and expected values must be JSON data.',
  'For a class or factory with sequential method calls and state, use:',
  '{"kind":"scenario","exportName":"Cart","initialize":"construct","args":[],"steps":[{"call":"add","args":[3]},{"read":"total","expected":3},{"call":"add","args":[-1],"throws":"Quantity"}]}',
  'Use initialize:"call" for a factory. Each call awaits the result and may assert expected or a thrown error message substring. Use exportName:"default" for a default export.',
  'If the specified behavior cannot be expressed by any shape, return {"unsupported":"short reason"}.',
].join('\n')

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function member(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z_$][\w$]*$/.test(value)
    && !['constructor', 'prototype', '__proto__'].includes(value)
}

export function parseReproPlan(response: string): ReproPlan {
  const text = response.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  if (text.length > 8_000) throw new Error('The reproduction plan exceeded 8,000 characters.')
  const plan: unknown = JSON.parse(text, (_key, value: unknown) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Use finite JSON numbers in the reproduction.')
    return value
  })
  if (!object(plan)) throw new Error('Expected a reproduction plan object.')
  if (typeof plan['unsupported'] === 'string') throw new Error(plan['unsupported'].slice(0, 250))

  const exportName = plan['exportName']
  if (!member(exportName)) throw new Error('The reproduction plan needs a valid exportName.')
  if (plan['kind'] === 'calls') {
    const cases = plan['cases']
    if (!Array.isArray(cases) || cases.length < 1 || cases.length > 12
      || !cases.every((item) => object(item) && Array.isArray(item['args']) && Object.hasOwn(item, 'expected'))) {
      throw new Error('A calls plan needs 1–12 cases with args and expected values.')
    }
    return {
      kind: 'calls',
      exportName,
      cases: cases.map((item) => ({ args: item.args as ReproValue[], expected: item.expected as ReproValue })),
    }
  }

  if (plan['kind'] === 'scenario') {
    const { initialize, args, steps: rawSteps } = plan
    if ((initialize !== 'call' && initialize !== 'construct') || !Array.isArray(args)
      || !Array.isArray(rawSteps) || rawSteps.length < 1 || rawSteps.length > 32) {
      throw new Error('A scenario needs constructor or factory args and 1–32 steps.')
    }
    const steps: ScenarioStep[] = []
    for (const step of rawSteps) {
      if (object(step) && member(step.read) && !Object.hasOwn(step, 'call') && Object.hasOwn(step, 'expected')) {
        steps.push({ read: step.read, expected: step.expected as ReproValue })
      } else if (object(step) && !Object.hasOwn(step, 'read') && member(step.call) && Array.isArray(step.args)) {
        if (Object.hasOwn(step, 'throws')) {
          if (typeof step.throws !== 'string' || !step.throws.trim() || Object.hasOwn(step, 'expected')) throw new Error('A throwing step needs a non-empty error message and no expected return.')
          steps.push({ call: step.call, args: step.args, throws: step.throws })
        } else {
          steps.push({ call: step.call, args: step.args, ...(Object.hasOwn(step, 'expected') ? { expected: step.expected as ReproValue } : {}) })
        }
      } else throw new Error('A scenario step must call a named method or read a named property.')
    }
    if (!steps.some((step) => Object.hasOwn(step, 'expected') || Object.hasOwn(step, 'throws'))) throw new Error('A scenario needs at least one assertion.')
    return { kind: 'scenario', exportName, initialize, args, steps }
  }

  const method = plan['method']
  const property = plan['property']
  const rawSteps = plan['steps']
  if (plan['kind'] !== 'deferred' || !member(method) || !member(property)
    || !Array.isArray(rawSteps) || rawSteps.length < 2 || rawSteps.length > 32) {
    throw new Error('A deferred plan needs a method, a property and 2–32 steps.')
  }
  const started = new Set<string>()
  const pending = new Set<string>()
  let assertions = 0
  const steps: Array<Extract<ReproPlan, { kind: 'deferred' }>['steps'][number]> = []
  for (const step of rawSteps) {
    if (object(step) && typeof step['start'] === 'string' && !Object.hasOwn(step, 'resolve') && !started.has(step['start'])) {
      started.add(step['start'])
      pending.add(step['start'])
      steps.push({ start: step['start'] })
    } else if (object(step) && !Object.hasOwn(step, 'start') && typeof step['resolve'] === 'string'
      && Object.hasOwn(step, 'value') && pending.delete(step['resolve'])) {
      const expected = Object.hasOwn(step, 'expected') ? { expected: step['expected'] as ReproValue } : {}
      if (Object.hasOwn(expected, 'expected')) assertions++
      steps.push({ resolve: step['resolve'], value: step['value'] as ReproValue, ...expected })
    } else {
      throw new Error('Start each loader key once and resolve it after its start.')
    }
  }
  if (pending.size || !assertions) throw new Error('Resolve every loader key and provide at least one property assertion.')
  return { kind: 'deferred', exportName, method, property, steps }
}
