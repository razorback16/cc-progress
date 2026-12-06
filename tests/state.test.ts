import { expect, test } from 'claude-code/testing'

import {
  flushThrottled,
  initialActivity,
  initialForecast,
  initialGen,
  initialTracker,
  readActivity,
  readCommands,
  readTasks,
  readTracker,
  resetRunState,
  resetThrottle,
  throttleActivity,
  updateActivity,
  updateCommands,
  updateTasks,
} from '../hooks/state'
import type { CommandRow } from '../types'
import type { ThrottleDollar } from '../hooks/state'

// The test's own `$` has no `state` noun (only the plugin's hooks do), so the
// state helpers are exercised on an in-memory stand-in for `$.state` and
// `$.clock` that keeps values as the engine does: `{ value, version }`, with
// `ifVersion` honoured.
const fakeDollar = (opts: { gate?: () => Promise<void> } = {}) => {
  const cells = new Map<string, { value: unknown; version: number }>()
  const timers: (() => void)[] = []
  let sets = 0
  const keyOf = (ref: { plugin: string; key: string; id?: string }) =>
    `${ref.plugin}/${ref.key}/${ref.id ?? ''}`
  const $ = {
    state: {
      get: async (ref: { plugin: string; key: string; id?: string }) =>
        cells.get(keyOf(ref)) ?? { value: undefined, version: 0 },
      set: async (
        ref: { plugin: string; key: string; id?: string },
        value: unknown,
        options?: { ifVersion?: number },
      ) => {
        if (opts.gate !== undefined) await opts.gate()
        const held = cells.get(keyOf(ref)) ?? { value: undefined, version: 0 }
        if (options?.ifVersion !== undefined && options.ifVersion !== held.version) {
          return { isSet: false, version: held.version }
        }
        sets += 1
        const next = { value, version: held.version + 1 }
        cells.set(keyOf(ref), next)

        return { isSet: true, version: next.version }
      },
    },
    clock: {
      after: (_ms: number, fn: () => void) => {
        timers.push(fn)

        return { cancel: () => {} }
      },
    },
  }

  return {
    $: $ as unknown as ThrottleDollar,
    fireTimers: () => timers.splice(0).forEach(fn => fn()),
    timerCount: () => timers.length,
    setCount: () => sets,
  }
}

test('atoms read their initial while nothing is written', async () => {
  const { $ } = fakeDollar()
  expect(await readTracker($)).toEqual(initialTracker)
  expect(await readActivity($)).toEqual(initialActivity)
})

test('throttledUpdate composes the changes of one window into one write, losing none', async () => {
  resetThrottle()
  const fake = fakeDollar()
  const bump = (a: typeof initialActivity) => ({ ...a, toolCalls: a.toolCalls + 1 })

  // The first call after a quiet window writes at once.
  expect(await throttleActivity(fake.$, bump)).toBe(true)
  expect((await readActivity(fake.$)).toolCalls).toBe(1)
  expect(fake.setCount()).toBe(1)

  // Calls inside the window wait for one trailing timer.
  const waits = [1, 2, 3].map(() => throttleActivity(fake.$, bump))
  expect(fake.timerCount()).toBe(1)
  expect((await readActivity(fake.$)).toolCalls).toBe(1)

  fake.fireTimers()
  expect(await Promise.all(waits)).toEqual([true, true, true])
  expect((await readActivity(fake.$)).toolCalls).toBe(4)
  expect(fake.setCount()).toBe(2)
})

test('flushThrottled writes pending changes at once', async () => {
  resetThrottle()
  const fake = fakeDollar()
  const bump = (a: typeof initialActivity) => ({ ...a, errors: a.errors + 1 })

  await throttleActivity(fake.$, bump)
  const pending = throttleActivity(fake.$, bump)
  await flushThrottled()
  expect(await pending).toBe(true)
  expect((await readActivity(fake.$)).errors).toBe(2)

  // The timer that fires later finds nothing to write.
  fake.fireTimers()
  expect(fake.setCount()).toBe(2)
})

test('update and resetRunState', async () => {
  const fake = fakeDollar()
  await updateActivity(fake.$, a => ({ ...a, toolCalls: 9 }))
  expect((await readActivity(fake.$)).toolCalls).toBe(9)
  await resetRunState(fake.$)
  expect(await readActivity(fake.$)).toEqual(initialActivity)
})

const ROW: CommandRow = {
  toolUseId: 'tu1',
  agentId: 'main',
  command: 'npm test',
  label: 'npm test',
  name: 'npm',
  what: 'Run the tests',
  startedAt: 1,
  isBackground: true,
  taskId: null,
  outputFile: null,
  lastSize: 0,
  lastOutputAt: null,
  lastLine: '',
  percent: null,
  estimateMs: null,
  source: 'animated',
}

test('resetRunState keeps live command rows; keepTasks keeps the task list', async () => {
  const fake = fakeDollar()
  await updateCommands(fake.$, () => [ROW])
  await updateTasks(fake.$, () => [{ id: '1', subject: 'a', status: 'pending' }])

  await resetRunState(fake.$, { keepTasks: true })
  expect(await readCommands(fake.$)).toEqual([ROW])
  expect(await readTasks(fake.$)).toHaveLength(1)

  await resetRunState(fake.$)
  expect(await readCommands(fake.$)).toEqual([ROW])
  expect(await readTasks(fake.$)).toEqual([])
})

test('flushThrottled waits for a write that already runs', async () => {
  resetThrottle()
  let open: () => void = () => {}
  let isGated = true
  const fake = fakeDollar({
    gate: () => (isGated ? new Promise<void>(resolve => { open = resolve }) : Promise.resolve()),
  })
  const bump = (a: typeof initialActivity) => ({ ...a, toolCalls: a.toolCalls + 1 })

  // The first call writes at once: its write now waits at the gate.
  void throttleActivity(fake.$, bump)
  let isFlushed = false
  const flushed = flushThrottled().then(() => {
    isFlushed = true
  })
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
  expect(isFlushed).toBe(false)

  isGated = false
  open()
  await flushed
  expect((await readActivity(fake.$)).toolCalls).toBe(1)
})

test('the new fields read their initial values', () => {
  expect(initialTracker.doneAtStart).toBe(0)
  expect(initialGen.inFlightSince).toBeNull()
  expect(initialGen.failHash).toBeNull()
  expect(initialGen.failCount).toBe(0)
  expect(initialForecast.etaAt).toBeNull()
  expect(initialForecast.isOverdue).toBe(false)
})
