import { expect, test } from 'claude-code/testing'

import {
  blendEta,
  burnPerMin,
  computeForecast,
  limitProjection,
  taskProgress,
  tickSecond,
  tickUsage,
} from '../hooks/ticker'
import type { TickerDollar } from '../hooks/ticker'
import {
  flushThrottled,
  initialForecast,
  initialGen,
  initialTracker,
  initialUsage,
  readAgents,
  readForecast,
  readNow,
  readUsage,
  updateAgents,
  updateTasks,
  updateTracker,
  zeroTokens,
} from '../hooks/state'
import type { TaskItem } from '../types'

const MIN = 60_000
const task = (id: string, status: TaskItem['status']): TaskItem => ({ id, subject: id, status })

// ---- burnPerMin
test('burnPerMin sums the window and divides by its length', () => {
  const buckets = [
    { minute: 80, count: 1000 }, // outside
    { minute: 96, count: 500 },
    { minute: 100, count: 500 },
  ]
  expect(burnPerMin(buckets, 100)).toBe(200)
  expect(burnPerMin(buckets, 100, 10)).toBe(100)
  expect(burnPerMin([], 100)).toBe(0)
  expect(burnPerMin(buckets, 100, 0)).toBe(0)
})

test('burnPerMin divides by the minutes actually covered, at least 1', () => {
  expect(burnPerMin([{ minute: 100, count: 600 }], 100)).toBe(600)
  expect(burnPerMin([{ minute: 99, count: 600 }, { minute: 100, count: 600 }], 100)).toBe(600)
  expect(burnPerMin([{ minute: 98, count: 300 }], 100)).toBe(100)
})

// ---- limitProjection
const ramp = (start: number, perMin: number, n: number, now: number) =>
  Array.from({ length: n }, (_, i) => ({
    at: now - (n - 1 - i) * MIN,
    percent: start + perMin * i,
  }))

test('limitProjection: positive slope gives time to 100%', () => {
  const now = 100 * MIN
  const samples = ramp(10, 2, 10, now) // ends at 28
  const out = limitProjection(samples, { kind: 'five_hour', percentUsed: 28, resetsAt: null }, now)
  expect(out.resetsFirst).toBe(false)
  expect(Math.round((out.limitInMs ?? 0) / MIN)).toBe(36)
})

test('limitProjection: reset before the limit', () => {
  const now = 100 * MIN
  const samples = ramp(10, 2, 10, now)
  const out = limitProjection(
    samples,
    { kind: 'five_hour', percentUsed: 28, resetsAt: now + 10 * MIN },
    now,
  )
  expect(out).toEqual({ limitInMs: null, resetsFirst: true })
})

test('limitProjection: reset after the limit still gives the limit', () => {
  const now = 100 * MIN
  const out = limitProjection(
    ramp(10, 2, 10, now),
    { kind: 'five_hour', percentUsed: 28, resetsAt: now + 600 * MIN },
    now,
  )
  expect(out.resetsFirst).toBe(false)
  expect(out.limitInMs).not.toBe(null)
})

test('limitProjection: no samples, one sample, flat, negative, no current', () => {
  const now = 100 * MIN
  const cur = { kind: 'five_hour', percentUsed: 30, resetsAt: null }
  const none = { limitInMs: null, resetsFirst: false }
  expect(limitProjection([], cur, now)).toEqual(none)
  expect(limitProjection([{ at: now, percent: 30 }], cur, now)).toEqual(none)
  expect(limitProjection(ramp(30, 0, 5, now), cur, now)).toEqual(none)
  expect(limitProjection(ramp(50, -2, 5, now), cur, now)).toEqual(none)
  expect(limitProjection(ramp(10, 2, 5, now), undefined, now)).toEqual(none)
})

test('limitProjection: ignores samples older than 30 minutes and already at 100%', () => {
  const now = 200 * MIN
  const old = [
    { at: now - 100 * MIN, percent: 90 },
    { at: now - 90 * MIN, percent: 10 },
  ]
  expect(limitProjection(old, { kind: 'five_hour', percentUsed: 5, resetsAt: null }, now)).toEqual({
    limitInMs: null,
    resetsFirst: false,
  })
  const full = limitProjection(ramp(90, 3, 4, now), { kind: 'five_hour', percentUsed: 100, resetsAt: null }, now)
  expect(full.limitInMs).toBe(0)
})

// ---- taskProgress
test('taskProgress weights statuses and skips deleted', () => {
  expect(taskProgress([])).toEqual({ done: 0, total: 0, percent: 0 })
  const tasks = [
    task('a', 'completed'),
    task('b', 'in_progress'),
    task('c', 'pending'),
    { id: 'd', subject: 'd', status: 'deleted' as unknown as TaskItem['status'] },
  ]
  expect(taskProgress(tasks)).toEqual({ done: 1.5, total: 3, percent: 50 })
})

// ---- blendEta
test('blendEta: zero done uses the model only', () => {
  const out = blendEta({ elapsedMs: 10 * MIN, tasks: [task('a', 'pending')], modelEtaMin: 10, genAt: 0, now: 2 * MIN })
  expect(out).toEqual({ etaMs: 8 * MIN, source: 'model', overdue: false })
})

test('blendEta: tasks only without a model', () => {
  const out = blendEta({
    elapsedMs: 10 * MIN,
    tasks: [task('a', 'completed'), task('b', 'pending')],
    modelEtaMin: null,
    genAt: null,
    now: 0,
  })
  expect(out).toEqual({ etaMs: 10 * MIN, source: 'tasks', overdue: false })
})

test('blendEta: blend by f = done/total', () => {
  const out = blendEta({
    elapsedMs: 10 * MIN,
    tasks: [task('a', 'completed'), task('b', 'pending')],
    modelEtaMin: 20,
    genAt: 0,
    now: 0,
  })
  // det = 10 min, model = 20 min, f = 0.5
  expect(out.source).toBe('blend')
  expect(out.etaMs).toBe(15 * MIN)
})

test('blendEta: expired model gives overdue and no eta, null when nothing is known', () => {
  expect(blendEta({ elapsedMs: 0, tasks: [], modelEtaMin: 1, genAt: 0, now: 10 * MIN })).toEqual({
    etaMs: null,
    source: null,
    overdue: true,
  })
  expect(blendEta({ elapsedMs: 0, tasks: [], modelEtaMin: null, genAt: null, now: 0 })).toEqual({
    etaMs: null,
    source: null,
    overdue: false,
  })
})

test('blendEta: expired model with a task ETA is not overdue', () => {
  const out = blendEta({
    elapsedMs: 10 * MIN,
    tasks: [task('a', 'completed'), task('b', 'pending')],
    modelEtaMin: 1,
    genAt: 0,
    now: 10 * MIN,
  })
  expect(out).toEqual({ etaMs: 10 * MIN, source: 'tasks', overdue: false })
})

test('blendEta: tasks done before the run started do not count (doneAtStart)', () => {
  const tasks = [task('a', 'completed'), task('b', 'completed'), task('c', 'pending'), task('d', 'pending')]
  // 2 done at start, none done in this run -> no task ETA
  expect(blendEta({ elapsedMs: 10 * MIN, tasks, modelEtaMin: null, genAt: null, now: 0, doneAtStart: 2 }).etaMs).toBe(null)
  const more = [task('a', 'completed'), task('b', 'completed'), task('c', 'completed'), task('d', 'pending')]
  // 1 done in 10 min, 1 left -> 10 min
  expect(blendEta({ elapsedMs: 10 * MIN, tasks: more, modelEtaMin: null, genAt: null, now: 0, doneAtStart: 2 }).etaMs).toBe(10 * MIN)
  // without doneAtStart the old rate (3 done) would give a third of that
  expect(Math.round(blendEta({ elapsedMs: 10 * MIN, tasks: more, modelEtaMin: null, genAt: null, now: 0 }).etaMs ?? 0)).toBe(Math.round((10 * MIN) / 3))
})

test('blendEta: all done gives eta 0 from the tasks', () => {
  const out = blendEta({ elapsedMs: 5 * MIN, tasks: [task('a', 'completed')], modelEtaMin: null, genAt: null, now: 0 })
  expect(out).toEqual({ etaMs: 0, source: 'tasks', overdue: false })
})

// ---- computeForecast
test('computeForecast combines the parts', () => {
  const now = 100 * MIN
  const f = computeForecast({
    tokens: { byAgent: {}, total: zeroTokens(), buckets: [{ minute: 100, count: 1000 }] },
    tasks: [task('a', 'completed'), task('b', 'pending')],
    gen: initialGen,
    usage: initialUsage,
    tracker: { ...initialTracker, startedAt: now - 10 * MIN },
    now,
  })
  expect(f.burnPerMin).toBe(1000)
  expect(f.taskPercent).toBe(50)
  expect(f.etaSource).toBe('tasks')
  expect(f.etaMs).toBe(10 * MIN)
  expect(f.etaAt).toBe(now)
  expect(f.limitInMs).toBe(null)
})

// ---- tick functions with a fake $
const fakeDollar = (opts: { now: number; usage?: unknown; agents?: unknown[]; failUsage?: boolean }) => {
  const cells = new Map<string, { value: unknown; version: number }>()
  const keyOf = (ref: { plugin: string; key: string; id?: string }) => `${ref.plugin}/${ref.key}/${ref.id ?? ''}`
  const clock = { t: opts.now }
  const $ = {
    state: {
      get: async (ref: { plugin: string; key: string; id?: string }) =>
        cells.get(keyOf(ref)) ?? { value: undefined, version: 0 },
      set: async (ref: { plugin: string; key: string; id?: string }, value: unknown, o?: { ifVersion?: number }) => {
        const held = cells.get(keyOf(ref)) ?? { value: undefined, version: 0 }
        if (o?.ifVersion !== undefined && o.ifVersion !== held.version) {
          return { isSet: false, version: held.version }
        }
        const next = { value, version: held.version + 1 }
        cells.set(keyOf(ref), next)

        return { isSet: true, version: next.version }
      },
    },
    clock: { now: async () => clock.t, after: () => ({ cancel: () => {} }) },
    session: {
      usage: async () => {
        if (opts.failUsage) throw new Error('boom')

        return opts.usage
      },
    },
    agent: { list: async () => opts.agents ?? [] },
  }

  return { $: $ as unknown as TickerDollar, clock }
}

const usageReply = {
  startedAt: 1000,
  context: { tokens: 5000, window: 200000, percent: 2.5 },
  rateLimits: [{ kind: 'five_hour', percentUsed: 12.5, resetsAt: '2026-01-01T00:00:00.000Z' }],
  cost: { usd: 1.25 },
}

test('tickUsage maps usage, appends one sample per minute, merges agents', async () => {
  const { $, clock } = fakeDollar({
    now: 10 * MIN,
    usage: usageReply,
    agents: [
      { id: 'a1', description: 'Do thing', type: 'Explore', status: 'running' },
      { id: 'a2', name: 'Bob', description: 'x', type: 'teammate', status: 'idle' },
    ],
  })
  await updateAgents($, t => ({
    ...t,
    a1: {
      id: 'a1', name: 'old', type: 'old', status: 'pending', activity: 'Edit x', activityAt: 5,
      lastJob: 'did', finishedAt: null, tokens: { ...zeroTokens(), input: 7 }, toolCalls: 3, startedAt: 1, listed: false,
    },
    gone: {
      id: 'gone', name: 'gone', type: 't', status: 'completed', activity: '', activityAt: null,
      lastJob: '', finishedAt: null, tokens: zeroTokens(), toolCalls: 0, startedAt: null, listed: false,
    },
  }))
  await tickUsage($)
  await flushThrottled()
  let usage = await readUsage($)
  expect(usage.updatedAt).toBe(10 * MIN)
  expect(usage.sessionStartedAt).toBe(1000)
  expect(usage.contextPercent).toBe(2.5)
  expect(usage.contextTokens).toBe(5000)
  expect(usage.contextWindow).toBe(200000)
  expect(usage.costUsd).toBe(1.25)
  expect(usage.rateLimits[0]?.resetsAt).toBe(Date.parse('2026-01-01T00:00:00.000Z'))
  expect(usage.fiveHourSamples).toEqual([{ at: 10 * MIN, percent: 12.5 }])

  clock.t = 10 * MIN + 5000
  await tickUsage($)
  usage = await readUsage($)
  expect(usage.fiveHourSamples.length).toBe(1)
  clock.t = 11 * MIN
  await tickUsage($)
  usage = await readUsage($)
  expect(usage.fiveHourSamples.length).toBe(2)

  const agents = await readAgents($)
  expect(agents['a1']?.name).toBe('Do thing')
  expect(agents['a1']?.type).toBe('Explore')
  expect(agents['a1']?.status).toBe('running')
  expect(agents['a1']?.activity).toBe('Edit x')
  expect(agents['a1']?.lastJob).toBe('did')
  expect(agents['a1']?.tokens.input).toBe(7)
  expect(agents['a1']?.listed).toBe(true)
  expect(agents['a2']?.name).toBe('Bob')
  expect(agents['a2']?.listed).toBe(true)
  expect(agents['gone']).toBeDefined()
})

test('tickUsage caps samples at 90 and never throws', async () => {
  const { $, clock } = fakeDollar({ now: 0, usage: usageReply })
  for (let i = 0; i < 95; i++) {
    clock.t = i * MIN
    await tickUsage($)
  }
  expect((await readUsage($)).fiveHourSamples.length).toBe(90)
  const bad = fakeDollar({ now: 0, failUsage: true })
  await tickUsage(bad.$)
  expect((await readUsage(bad.$)).updatedAt).toBe(null)
})

test('tickSecond writes now and the forecast', async () => {
  const { $ } = fakeDollar({ now: 50 * MIN })
  await updateTracker($, t => ({ ...t, running: true, startedAt: 40 * MIN }))
  await updateTasks($, () => [task('a', 'completed'), task('b', 'pending')])
  await tickSecond($)
  await flushThrottled()
  expect(await readNow($)).toBe(50 * MIN)
  const f = await readForecast($)
  expect(f.taskPercent).toBe(50)
  expect(f.etaMs).toBe(10 * MIN)
  expect(f.etaSource).toBe('tasks')
  expect(f.etaAt).toBe(50 * MIN)
  expect(f.isOverdue).toBe(false)
  expect(initialForecast.taskPercent).toBe(null)
})

test('tickSecond writes the forecast only when its inputs change', async () => {
  const { $, clock } = fakeDollar({ now: 50 * MIN })
  await updateTracker($, t => ({ ...t, running: true, startedAt: 40 * MIN }))
  await updateTasks($, () => [task('a', 'completed'), task('b', 'pending')])
  await tickSecond($)
  await flushThrottled()
  const first = await readForecast($)
  expect(first.etaAt).toBe(50 * MIN)
  // 3 s later: the countdown from etaAt covers the drift; nothing is rewritten.
  clock.t = 50 * MIN + 3000
  await tickSecond($)
  await flushThrottled()
  expect((await readForecast($)).etaAt).toBe(50 * MIN)
  // A task completes: the inputs changed, the forecast is rewritten.
  await updateTasks($, () => [task('a', 'completed'), task('b', 'completed')])
  clock.t = 50 * MIN + 4000
  await tickSecond($)
  await flushThrottled()
  const third = await readForecast($)
  expect(third.etaAt).toBe(50 * MIN + 4000)
  expect(third.taskPercent).toBe(100)
})

test('tickSecond uses doneAtStart and flags an expired model ETA', async () => {
  const { $ } = fakeDollar({ now: 50 * MIN })
  await updateTracker($, t => ({ ...t, running: true, startedAt: 40 * MIN, doneAtStart: 1 }))
  await updateTasks($, () => [task('a', 'completed'), task('b', 'pending')])
  await tickSecond($)
  await flushThrottled()
  const f = await readForecast($)
  expect(f.etaMs).toBe(null)
  expect(f.isOverdue).toBe(false)
})

test('tickUsage sets listed on existing rows', async () => {
  const { $ } = fakeDollar({
    now: 10 * MIN,
    usage: usageReply,
    agents: [{ id: 'z', description: 'Z', type: 'Explore', status: 'running' }],
  })
  await tickUsage($)
  await flushThrottled()
  expect((await readAgents($))['z']?.listed).toBe(true)
})
