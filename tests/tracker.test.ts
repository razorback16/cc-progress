import { expect, test } from 'claude-code/testing'
import type { ModelCompleteRequest, ModelCompleteResult, ModelUsage } from 'claude-code'

import { initialActivity, initialFiles, initialForecast, initialGen, initialTracker, initialTokens, initialUsage, readGen, updateActivity, updateCommands, updateGen, updateTasks, updateTracker } from '../hooks/state'
import {
  buildSnapshot,
  composeSnapshot,
  costUsd,
  effortFor,
  hashSnapshot,
  isLiveClaim,
  MAX_FAILED_ATTEMPTS,
  MAX_SNAPSHOT_CHARS,
  quickKey,
  resetQuickKey,
  runFinalSummary,
  runTrackerTick,
  FINAL_INSTRUCTION,
  notePhase,
  SCHEMA_PROMPT,
  STALE_CLAIM_MS,
  TICK_MAX_TOKENS,
} from '../hooks/tracker'
import type { QuickKeyInput, SnapshotInput, TrackerDollar } from '../hooks/tracker'
import type { CommandRow, Gen } from '../types'

const usage = (input: number, output: number, read = 0, write = 0): ModelUsage => ({
  input_tokens: input,
  output_tokens: output,
  cache_read_input_tokens: read,
  cache_creation_input_tokens: write,
})

const GOOD_GEN: Gen = {
  headline: 'Agent auth runs the tests',
  phase: 'Testing',
  percent: 60,
  etaMinutes: 5,
  confidence: { level: 'medium', reason: 'tests pass, slow pace' },
  decisions: [],
  widgets: [{ type: 'callout', tone: 'win', text: 'All lint passes' }],
}

// The test's own `$` has no `state` noun, so the tracker runs on an in-memory
// stand-in for `$.state`, `$.clock`, `$.model` and `$.session`.
const fakeDollar = (reply: () => Promise<ModelCompleteResult>) => {
  resetQuickKey()
  const reads = { messages: 0 }
  const cells = new Map<string, { value: unknown; version: number }>()
  const requests: ModelCompleteRequest[] = []
  let now = 1_000_000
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
        const held = cells.get(keyOf(ref)) ?? { value: undefined, version: 0 }
        if (options?.ifVersion !== undefined && options.ifVersion !== held.version) {
          return { isSet: false, version: held.version }
        }
        const next = { value, version: held.version + 1 }
        cells.set(keyOf(ref), next)

        return { isSet: true, version: next.version }
      },
    },
    clock: {
      now: async () => now,
      after: () => ({ cancel: () => {} }),
    },
    model: {
      complete: async (request: ModelCompleteRequest) => {
        requests.push(request)

        return reply()
      },
    },
    session: {
      messages: async () => {
        reads.messages += 1

        return [
        { role: 'user', text: 'do it', toolUses: [] },
        { role: 'assistant', text: 'First I read the code.', toolUses: [] },
        { role: 'assistant', text: '', toolUses: [] },
        { role: 'assistant', text: 'x'.repeat(2000), toolUses: [] },
        ]
      },
    },
  }

  return {
    $: $ as unknown as TrackerDollar,
    requests,
    reads,
    now: () => now,
    advance: (ms: number) => {
      now += ms
    },
  }
}

const answered = (text: string, u = usage(1000, 200)): Promise<ModelCompleteResult> =>
  Promise.resolve({ isAnswered: true, text, usage: u })

const baseInput = (): SnapshotInput => ({
  now: 2_000_000,
  tracker: { ...initialTracker, running: true, goal: 'Ship auth', startedAt: 1_000_000 },
  tasks: [
    { id: '1', subject: 'Write login', status: 'completed' },
    { id: '2', subject: 'Write tests', status: 'in_progress' },
  ],
  agents: {},
  activity: initialActivity,
  files: { byPath: {}, added: 0, removed: 0 },
  tokens: initialTokens,
  usage: initialUsage,
  forecast: initialForecast,
  gen: initialGen,
  messages: ['done reading'],
})

test('hashSnapshot is stable over clock fields and changes with tasks', () => {
  const a = composeSnapshot(baseInput())
  const later = composeSnapshot({ ...baseInput(), now: 2_900_000, usage: { ...initialUsage, costUsd: 3.2 } })
  expect(later.text).not.toBe(a.text)
  expect(hashSnapshot(later.stableKey)).toBe(hashSnapshot(a.stableKey))

  const moved = composeSnapshot({
    ...baseInput(),
    tasks: [
      { id: '1', subject: 'Write login', status: 'completed' },
      { id: '2', subject: 'Write tests', status: 'completed' },
    ],
  })
  expect(hashSnapshot(moved.stableKey)).not.toBe(hashSnapshot(a.stableKey))
  expect(hashSnapshot('abc')).toBe(hashSnapshot('abc'))
  expect(hashSnapshot('abc')).toMatch(/^[0-9a-f]{8}-[0-9a-z]+$/)
})

test('the snapshot names running commands by their recipe, in the text only', () => {
  const cmd = {
    toolUseId: 't1',
    agentId: 'main',
    command: 'pytest -q tests/auth',
    label: 'pytest -q tests/auth',
    name: 'pytest',
    what: 'Run auth unit tests',
    startedAt: 1_940_000,
    isBackground: false,
    taskId: null,
    outputFile: null,
    lastSize: 0,
    lastOutputAt: null,
    lastLine: '',
    percent: 42,
    estimateMs: null,
    source: 'recipe',
    detail: '51/120',
  } satisfies CommandRow
  const a = composeSnapshot(baseInput())
  const b = composeSnapshot({ ...baseInput(), commands: [cmd] })
  expect(b.text).toContain('COMMANDS RUNNING (1):\n - pytest — Run auth unit tests [main] 42% 51/120 (1m)')
  expect(b.text).not.toContain('pytest -q tests/auth')
  expect(hashSnapshot(b.stableKey)).toBe(hashSnapshot(a.stableKey))
})

test('composeSnapshot caps the text', () => {
  const big = composeSnapshot({ ...baseInput(), tracker: { ...baseInput().tracker, plan: Array.from({ length: 30 }, () => 'p'.repeat(5000)) }, messages: ['m'.repeat(9000)] })
  expect(big.text.length).toBeLessThanOrEqual(MAX_SNAPSHOT_CHARS)
})

test('costUsd uses the price table', () => {
  expect(costUsd('haiku', usage(1_000_000, 1_000_000))).toBe(6)
  expect(costUsd('sonnet', usage(1_000_000, 0))).toBe(3)
  expect(costUsd('claude-opus-4-7', usage(0, 1_000_000))).toBe(25)
  // cache write 1.25x input, cache read 0.1x input
  expect(Math.round(costUsd('sonnet', usage(0, 0, 1_000_000, 1_000_000)) * 1000)).toBe(4050)
  expect(costUsd('mystery-model', usage(1_000_000, 0))).toBe(3)
  expect(SCHEMA_PROMPT).toContain('"summary"')
})

test('the schema prompt has no agents widget: Claude Code shows the subagents', () => {
  expect(SCHEMA_PROMPT).not.toMatch(/"type": "agents"/)
  expect(SCHEMA_PROMPT).toContain('Never add a widget that lists the agents or subagents.')
  expect(SCHEMA_PROMPT).toContain('Claude Code itself shows the subagents and their work.')
})

test('the schema prompt asks for confidence and decisions', () => {
  expect(SCHEMA_PROMPT).toContain('"confidence": { "level": "high" | "medium" | "low", "reason": string }')
  expect(SCHEMA_PROMPT).toContain('"decisions": string[],         // at most 3, each 8 words or fewer')
  expect(SCHEMA_PROMPT).toMatch(/decisions: choices the agent made WITHOUT asking the person/)
  expect(SCHEMA_PROMPT).toMatch(/confidence: from the evidence in the snapshot, is the run on track/)
})

test('notePhase: a new name adds a mark; the same name, Done and Stopped do not; at most 12', () => {
  let log = notePhase([], 'Exploring', 10)
  log = notePhase(log, ' exploring ', 20)
  log = notePhase(log, 'Build', 30)
  log = notePhase(log, 'Done', 40)
  log = notePhase(log, '', 50)
  expect(log).toEqual([
    { name: 'Exploring', at: 10 },
    { name: 'Build', at: 30 },
  ])
  let long = log
  for (let i = 0; i < 20; i++) long = notePhase(long, `p${i}`, 100 + i)
  expect(long).toHaveLength(12)
  expect(long.at(-1)).toEqual({ name: 'p19', at: 119 })
})

test('buildSnapshot reads state and the last assistant messages', async () => {
  const fake = fakeDollar(() => answered('{}'))
  await updateTracker(fake.$, t => ({ ...t, goal: 'Ship auth', startedAt: 999_000 }))
  const snap = await buildSnapshot(fake.$)
  expect(snap.text).toContain('GOAL: Ship auth')
  expect(snap.text).toContain('First I read the code.')
  expect(snap.text).toContain('ELAPSED: 1s')
  // the 2000-char message is cut to 600
  expect(snap.text).not.toContain('x'.repeat(601))
})

test('runTrackerTick writes a good fenced reply and counts self-cost', async () => {
  const fake = fakeDollar(() => answered('```json\n' + JSON.stringify(GOOD_GEN) + '\n```', usage(1_000_000, 0)))
  await updateTracker(fake.$, t => ({ ...t, model: 'haiku', cadenceSeconds: 30, startedAt: 1_000_000 }))
  expect(await runTrackerTick(fake.$)).toBe('ok')

  const g = await readGen(fake.$)
  expect(g.gen).toEqual(GOOD_GEN)
  expect(g.genAt).toBe(1_000_000)
  expect(g.lastError).toBeNull()
  expect(g.inFlight).toBe(false)
  expect(g.lastHash).not.toBeNull()
  expect(g.nextAt).toBe(1_030_000)
  expect(g.selfCost.calls).toBe(1)
  expect(g.selfCost.tokens.input).toBe(1_000_000)
  expect(g.selfCost.usd).toBe(1)

  const req = fake.requests[0]
  expect(req?.model).toBe('haiku')
  expect(req?.maxTokens).toBe(3500)
  expect(TICK_MAX_TOKENS).toBe(3500)
  expect(req?.timeoutMs).toBe(45000)
  expect(req?.system).toEqual([{ text: SCHEMA_PROMPT, cache: true }])
  expect(String(req?.prompt)).toStartWith('MODE: tick')
})

test('runTrackerTick skips an unchanged snapshot, unless forced', async () => {
  const fake = fakeDollar(() => answered(JSON.stringify(GOOD_GEN)))
  expect(await runTrackerTick(fake.$)).toBe('ok')
  fake.advance(60_000) // only the clock moved
  expect(await runTrackerTick(fake.$)).toBe('skipped')
  expect(fake.requests).toHaveLength(1)
  expect((await readGen(fake.$)).nextAt).toBe(1_060_000 + 60_000)

  expect(await runTrackerTick(fake.$, { force: true })).toBe('ok')
  expect(fake.requests).toHaveLength(2)

  await updateTasks(fake.$, () => [{ id: '1', subject: 'New', status: 'pending' }])
  expect(await runTrackerTick(fake.$)).toBe('ok')
  expect(fake.requests).toHaveLength(3)
  expect((await readGen(fake.$)).selfCost.calls).toBe(3)
})

test('runTrackerTick skips while a live call is in flight', async () => {
  const fake = fakeDollar(() => answered(JSON.stringify(GOOD_GEN)))
  await updateGen(fake.$, g => ({ ...g, inFlight: true, inFlightSince: fake.now() - 5_000 }))
  expect(await runTrackerTick(fake.$, { force: true })).toBe('skipped')
  expect(fake.requests).toHaveLength(0)
  const g = await readGen(fake.$)
  expect(g.inFlight).toBe(true)
  expect(g.inFlightSince).toBe(fake.now() - 5_000)
})

test('a claim sets inFlightSince and the end of the call clears it', async () => {
  let seen: { inFlight: boolean; since: number | null } | null = null
  const fake = fakeDollar(async () => {
    const g = await readGen(fake.$)
    seen = { inFlight: g.inFlight, since: g.inFlightSince }

    return { isAnswered: true, text: JSON.stringify(GOOD_GEN), usage: usage(1, 1) }
  })
  expect(await runTrackerTick(fake.$)).toBe('ok')
  expect(seen).toEqual({ inFlight: true, since: 1_000_000 })
  const g = await readGen(fake.$)
  expect(g.inFlight).toBe(false)
  expect(g.inFlightSince).toBeNull()
})

test('a stale claim (older than TICK_TIMEOUT_MS + 10 s) is taken over', async () => {
  expect(STALE_CLAIM_MS).toBe(55_000)
  const fake = fakeDollar(() => answered(JSON.stringify(GOOD_GEN)))
  // Just inside the limit: still live.
  await updateGen(fake.$, g => ({ ...g, inFlight: true, inFlightSince: fake.now() - STALE_CLAIM_MS }))
  expect(await runTrackerTick(fake.$)).toBe('skipped')
  expect(fake.requests).toHaveLength(0)
  // Past the limit: stale, so the tick runs and clears the claim.
  fake.advance(1)
  expect(await runTrackerTick(fake.$)).toBe('ok')
  expect(fake.requests).toHaveLength(1)
  const g = await readGen(fake.$)
  expect(g.inFlight).toBe(false)
  expect(g.inFlightSince).toBeNull()
  expect(g.gen).toEqual(GOOD_GEN)
})

test('a claim with no inFlightSince (left by an older run) counts as stale', async () => {
  const fake = fakeDollar(() => answered(JSON.stringify(GOOD_GEN)))
  await updateGen(fake.$, g => ({ ...g, inFlight: true, inFlightSince: null }))
  expect(isLiveClaim(await readGen(fake.$), fake.now())).toBe(false)
  expect(await runTrackerTick(fake.$)).toBe('ok')
  expect((await readGen(fake.$)).inFlight).toBe(false)
})

test('an old call that ends after a takeover leaves the newer claim alone', async () => {
  const fake = fakeDollar(async () => {
    // A newer tick took the claim over while this call ran.
    await updateGen(fake.$, g => ({ ...g, inFlight: true, inFlightSince: 1_070_000 }))

    return { isAnswered: true, text: JSON.stringify(GOOD_GEN), usage: usage(1, 1) }
  })
  expect(await runTrackerTick(fake.$)).toBe('skipped')
  const g = await readGen(fake.$)
  expect(g.inFlight).toBe(true)
  expect(g.inFlightSince).toBe(1_070_000)
  // The old call's result is dropped; its cost still counts.
  expect(g.gen).not.toEqual(GOOD_GEN)
  expect(g.selfCost.calls).toBeGreaterThan(0)
})

test('a call in flight when gen is reset does not write its result', async () => {
  const fake = fakeDollar(async () => {
    // /clear: gen is reset while the call runs.
    await updateGen(fake.$, () => initialGen)

    return { isAnswered: true, text: JSON.stringify(GOOD_GEN), usage: usage(1, 1) }
  })
  await runTrackerTick(fake.$)
  const g = await readGen(fake.$)
  expect(g.gen).toBeNull()
  expect(g.lastHash).toBeNull()
  expect(g.inFlight).toBe(false)
})

test('a failing hash is tried at most 3 times (2 retries), then waits for a change', async () => {
  expect(MAX_FAILED_ATTEMPTS).toBe(3)
  let text = 'not json at all'
  const fake = fakeDollar(() => answered(text))
  for (let i = 1; i <= 3; i += 1) {
    expect(await runTrackerTick(fake.$)).toBe('error')
    const g = await readGen(fake.$)
    expect(g.failCount).toBe(i)
    expect(g.failHash).not.toBeNull()
    expect(g.lastHash).toBeNull()
  }
  expect(fake.requests).toHaveLength(3)
  // A 4th tick on the same state makes no call (and reads no messages).
  const reads = fake.reads.messages
  expect(await runTrackerTick(fake.$)).toBe('skipped')
  expect(fake.requests).toHaveLength(3)
  expect(fake.reads.messages).toBe(reads)

  // `force` (/progress refresh) still runs it.
  expect(await runTrackerTick(fake.$, { force: true })).toBe('error')
  expect(fake.requests).toHaveLength(4)
  expect((await readGen(fake.$)).failCount).toBe(4)

  // A change gives a new hash: tried again, and a good reply resets the count.
  text = JSON.stringify(GOOD_GEN)
  await updateTasks(fake.$, () => [{ id: '9', subject: 'New work', status: 'pending' }])
  expect(await runTrackerTick(fake.$)).toBe('ok')
  expect(fake.requests).toHaveLength(5)
  const g = await readGen(fake.$)
  expect(g.failHash).toBeNull()
  expect(g.failCount).toBe(0)
  expect(g.lastError).toBeNull()
})

test('a new failing hash starts its own count', async () => {
  const fake = fakeDollar(() => answered('nope'))
  expect(await runTrackerTick(fake.$)).toBe('error')
  expect(await runTrackerTick(fake.$)).toBe('error')
  const first = await readGen(fake.$)
  expect(first.failCount).toBe(2)
  await updateTasks(fake.$, () => [{ id: '1', subject: 'Other', status: 'in_progress' }])
  expect(await runTrackerTick(fake.$)).toBe('error')
  const g = await readGen(fake.$)
  expect(g.failCount).toBe(1)
  expect(g.failHash).not.toBe(first.failHash)
})

const quickBase = (): QuickKeyInput => ({
  tracker: { ...initialTracker, goal: 'Ship', notes: ['a'] },
  tasks: [{ id: '1', subject: 'x', status: 'pending' }],
  agents: {},
  activity: initialActivity,
  files: initialFiles,
  commands: [],
})

test('quickKey changes with tool calls, tasks, agents, notes, files and commands', () => {
  const base = quickKey(quickBase())
  expect(quickKey(quickBase())).toBe(base)
  const variants: QuickKeyInput[] = [
    { ...quickBase(), activity: { ...initialActivity, toolCalls: 1 } },
    { ...quickBase(), tasks: [{ id: '1', subject: 'x', status: 'completed' }] },
    { ...quickBase(), tasks: [] },
    {
      ...quickBase(),
      agents: {
        main: {
          id: 'main', name: 'main', type: 'main', status: 'idle', activity: '', activityAt: null, lastJob: '',
          finishedAt: null, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, toolCalls: 0, startedAt: null, listed: true,
        },
      },
    },
    { ...quickBase(), tracker: { ...quickBase().tracker, notes: ['a', 'b'] } },
    { ...quickBase(), files: { byPath: { 'a.ts': { added: 1, removed: 0, edits: 1 } }, added: 1, removed: 0 } },
    { ...quickBase(), commands: [{ toolUseId: 't' } as CommandRow] },
  ]
  for (const v of variants) expect(quickKey(v)).not.toBe(base)
  // Clock-only fields do not change it.
  expect(quickKey({ ...quickBase(), tracker: { ...quickBase().tracker, startedAt: 5 } })).toBe(base)
})

test('an unchanged quick key skips before buildSnapshot reads the messages', async () => {
  const fake = fakeDollar(() => answered(JSON.stringify(GOOD_GEN)))
  expect(await runTrackerTick(fake.$)).toBe('ok')
  expect(fake.reads.messages).toBe(1)
  fake.advance(60_000)
  expect(await runTrackerTick(fake.$)).toBe('skipped')
  expect(fake.reads.messages).toBe(1)
  expect((await readGen(fake.$)).nextAt).toBe(1_060_000 + 60_000)

  // A command row changes the quick key but not the stable hash: the snapshot
  // is built (messages read), then the hash check skips the call.
  await updateCommands(fake.$, () => [{ toolUseId: 't1' } as CommandRow])
  expect(await runTrackerTick(fake.$)).toBe('skipped')
  expect(fake.reads.messages).toBe(2)
  expect(fake.requests).toHaveLength(1)
  // And now that key is known, the next tick is cheap again.
  expect(await runTrackerTick(fake.$)).toBe('skipped')
  expect(fake.reads.messages).toBe(2)

  // New tool calls: built and sent.
  await updateActivity(fake.$, a => ({ ...a, toolCalls: 3, recent: [{ at: 1, agentId: 'main', tool: 'Read', target: 'a.ts', isError: false }] }))
  expect(await runTrackerTick(fake.$)).toBe('ok')
  expect(fake.reads.messages).toBe(3)
  expect(fake.requests).toHaveLength(2)

  // `force` never takes the cheap path.
  expect(await runTrackerTick(fake.$, { force: true })).toBe('ok')
  expect(fake.reads.messages).toBe(4)
})

test('a new run (gen reset) is never skipped by an old quick key', async () => {
  const fake = fakeDollar(() => answered(JSON.stringify(GOOD_GEN)))
  expect(await runTrackerTick(fake.$)).toBe('ok')
  await updateGen(fake.$, () => initialGen)
  expect(await runTrackerTick(fake.$)).toBe('ok')
  expect(fake.requests).toHaveLength(2)
})

test('the snapshot ETA counts down from etaAt and says overdue when it ran out', () => {
  const input = baseInput()
  const live = composeSnapshot({
    ...input,
    forecast: { ...initialForecast, etaMs: 600_000, etaAt: input.now - 120_000, etaSource: 'tasks' },
  })
  expect(live.text).toContain('ETA ~8m (tasks)')
  const out = composeSnapshot({
    ...input,
    forecast: { ...initialForecast, etaMs: 60_000, etaAt: input.now - 120_000, etaSource: 'model' },
  })
  expect(out.text).toContain('ETA overdue (model)')
  const flagged = composeSnapshot({ ...input, forecast: { ...initialForecast, isOverdue: true } })
  expect(flagged.text).toContain('ETA overdue')
})

test('a garbage reply keeps the last good gen and sets lastError', async () => {
  let text = JSON.stringify(GOOD_GEN)
  const fake = fakeDollar(() => answered(text))
  expect(await runTrackerTick(fake.$)).toBe('ok')
  const firstHash = (await readGen(fake.$)).lastHash

  text = 'I cannot do that, sorry.'
  expect(await runTrackerTick(fake.$, { force: true })).toBe('error')
  const g = await readGen(fake.$)
  expect(g.gen).toEqual(GOOD_GEN)
  expect(g.lastError).toBe('tracker: bad reply')
  expect(g.lastHash).toBe(firstHash)
  expect(g.inFlight).toBe(false)
  expect(g.selfCost.calls).toBe(2)
})

test('an api error, an abort and a rejection set lastError and never throw', async () => {
  let mode = 0
  const fake = fakeDollar(() => {
    if (mode === 0) {
      return Promise.resolve({ isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: usage(0, 0) } as ModelCompleteResult)
    }
    if (mode === 1) {
      return Promise.resolve({ isAnswered: false, reason: 'aborted', usage: usage(0, 0) } as ModelCompleteResult)
    }

    return Promise.reject(new Error('blocked model'))
  })
  expect(await runTrackerTick(fake.$)).toBe('error')
  expect((await readGen(fake.$)).lastError).toBe('tracker: api error 529 overloaded')
  mode = 1
  expect(await runTrackerTick(fake.$)).toBe('error')
  expect((await readGen(fake.$)).lastError).toBe('tracker: aborted')
  mode = 2
  expect(await runTrackerTick(fake.$)).toBe('error')
  const g = await readGen(fake.$)
  expect(g.lastError).toBe('tracker: blocked model')
  expect(g.inFlight).toBe(false)
  expect(g.gen).toBeNull()
  expect(g.selfCost.calls).toBe(3)
})

test('runFinalSummary forces a final call and sets isFinal', async () => {
  const final: Gen = {
    ...GOOD_GEN,
    phase: 'Done',
    percent: 100,
    etaMinutes: null,
    widgets: [{ type: 'summary', done: ['login'], next: ['docs'], text: 'Shipped' }],
  }
  const fake = fakeDollar(() => answered(JSON.stringify(final)))
  expect(await runTrackerTick(fake.$)).toBe('ok')
  await updateGen(fake.$, g => ({ ...g, inFlight: true, inFlightSince: 1_000_000 })) // a tick still running
  await runFinalSummary(fake.$)
  const g = await readGen(fake.$)
  expect(g.isFinal).toBe(true)
  expect(g.gen).toEqual(final)
  expect(g.inFlight).toBe(false)
  expect(String(fake.requests.at(-1)?.prompt)).toStartWith('MODE: final')
})

test('effortFor: low for haiku, sonnet and opus, none for other models', () => {
  expect(effortFor('sonnet')).toBe('low')
  expect(effortFor('opus')).toBe('low')
  expect(effortFor('claude-sonnet-4-5')).toBe('low')
  expect(effortFor('claude-opus-4-1-20250805')).toBe('low')
  expect(effortFor('Claude-Opus-5')).toBe('low')
  expect(effortFor('haiku')).toBe('low')
  expect(effortFor('claude-haiku-4-5')).toBe('low')
  expect(effortFor('something-else')).toBeUndefined()
})

test('every tracker call sends effort low for haiku, sonnet and opus', async () => {
  for (const model of ['haiku', 'sonnet', 'opus', 'claude-opus-4-1'] as const) {
    const fake = fakeDollar(() => answered(JSON.stringify(GOOD_GEN)))
    await updateTracker(fake.$, t => ({ ...t, model: model as 'sonnet' }))
    expect(await runTrackerTick(fake.$, { force: true })).toBe('ok')
    await runFinalSummary(fake.$)
    expect(fake.requests).toHaveLength(2)
    for (const req of fake.requests) expect(req.effort).toBe('low')
  }
})

test('SCHEMA_PROMPT: each fact in one place; gen cards never repeat the Outlook facts or commands', () => {
  expect(SCHEMA_PROMPT).toContain('EACH FACT IN ONE PLACE')
  expect(SCHEMA_PROMPT).toMatch(/the overall percent, the ETA, the phases with their times, your confidence and decisions, repeated failures, loops and risky actions/)
  expect(SCHEMA_PROMPT).toContain('Never put a shell command')
  expect(SCHEMA_PROMPT).toContain('the Commands card already shows each command')
  expect(SCHEMA_PROMPT).toMatch(/headline: the ONE line that says the current activity/)
  expect(SCHEMA_PROMPT).toMatch(/callout: only a risk, win or fact that is NOT already in the headline, the phase, the plan, the checklist, your confidence or decisions, or the Outlook alerts/)
  expect(SCHEMA_PROMPT).toMatch(/checklist: the steps only\. Do not add an overall percent/)
  expect(SCHEMA_PROMPT).toMatch(/"progress" only for a sub-goal with a measurable fraction \(not the overall percent\)/)
  expect(SCHEMA_PROMPT).toContain('Do NOT add a "kv" of totals')
  expect(SCHEMA_PROMPT).not.toMatch(/"kv" widget with the totals/)
  expect(FINAL_INSTRUCTION).not.toMatch(/with the totals/)
})
