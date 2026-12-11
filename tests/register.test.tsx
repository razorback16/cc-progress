import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

import {
  WIDE_REQUEST_COLUMNS,
  clampCadence,
  columnsFor,
  isPersonPrompt,
  modelOr,
  readOptions,
  sectionText,
} from '../hooks/register'
import type { AgentTable, GenState, TaskItem, TrackerState } from '../types'

const NOW = 1_800_000_000_000

const GOOD_REPLY = JSON.stringify({
  headline: 'Half done',
  phase: 'Build',
  percent: 50,
  etaMinutes: 4,
  confidence: { level: 'medium', reason: 'halfway' },
  decisions: [],
  widgets: [{ type: 'callout', tone: 'info', text: 'ok' }],
})

const FINAL_REPLY = JSON.stringify({
  headline: 'All done',
  phase: 'Done',
  percent: 100,
  etaMinutes: null,
  confidence: { level: 'high', reason: 'all checks pass' },
  decisions: [],
  widgets: [{ type: 'summary', done: ['x'], next: [], text: 'Shipped' }],
})

/** The world beneath the plugin: what each test needs answered. */
const world = (
  on: On,
  opts: { isPlaced?: boolean; store?: Record<string, unknown>; hangModel?: boolean } = {},
) => {
  const clock = mock.clock(on, { now: NOW })
  mock.store(on, opts.store)
  const tools: { name: string; isDeferred?: unknown }[] = []
  const commands: string[] = []
  const immediate: unknown[] = []
  const gen: GenState[] = []
  const agents: AgentTable[] = []
  const tasks: TaskItem[][] = []
  const opens: { id: string; columns?: number }[] = []
  const prompts: { prompt: string; effort?: string; model: string }[] = []
  const tracker: TrackerState[] = []

  on('tool.register', (_, e) => {
    tools.push({ name: e.name, isDeferred: e.isDeferred })

    return { value: { tool: `mcp__cc-progress__${e.name}` } }
  })
  on('command.register', (_, e) => {
    commands.push(e.name)
    immediate.push(e.immediate)

    return { value: { command: e.name } }
  })
  on('ui.open', (_, e) => {
    opens.push({ id: e.id, columns: e.columns })

    return {
      value: opts.isPlaced === false ? { isPlaced: false, reason: 'the terminal is 100 columns, under 144' } : { isPlaced: true },
    }
  })
  on('model.complete', (_, e) => {
    prompts.push({ prompt: e.prompt, effort: e.effort, model: e.model })
    if (opts.hangModel === true) return new Promise(() => {})
    const isFinal = e.prompt.startsWith('MODE: final')

    return {
      value: {
        isAnswered: true,
        text: isFinal ? FINAL_REPLY : GOOD_REPLY,
        usage: {
          input_tokens: 100,
          output_tokens: 50,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.end', (_, e) => ({ sessionId: e.sessionId }))
  on('turn.start', (_, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_, e) => ({ text: e.answer }))
  on('state.set', ($, e, next) => {
    if (e.plugin === 'cc-progress' && e.key === 'tracker') {
      tracker.push((e.value as unknown as { value: TrackerState }).value)
    }
    if (e.plugin === 'cc-progress' && e.key === 'gen') {
      gen.push((e.value as unknown as { value: GenState }).value)
    }
    if (e.plugin === 'cc-progress' && e.key === 'agents') {
      agents.push((e.value as unknown as { value: AgentTable }).value)
    }
    if (e.plugin === 'cc-progress' && e.key === 'tasks') {
      tasks.push((e.value as unknown as { value: TaskItem[] }).value)
    }

    return next(e)
  })

  return { clock, tools, commands, immediate, opens, prompts, tracker, gen, agents, tasks }
}

const START = { cwd: '/', surface: 'terminal', isInteractive: true } as const

const run = (args: string) => ({
  command: 'progress',
  args,
  origin: { kind: 'composer' } as const,
  presentation: { isFullscreen: true, columns: 200 },
})

test('pure helpers: options, cadence, model, section', () => {
  const o = readOptions({ cadenceSeconds: 5, paneColumns: 500, maxCommandRows: 0, model: 'gpt', trigger: 'x' })
  expect(o.cadenceSeconds).toBe(15)
  expect(o.paneColumns).toBe(120)
  // The Commands card always has 3 lines; it grows to 10 by default, 20 at most.
  expect(o.maxCommandRows).toBe(3)
  expect(readOptions({}).maxCommandRows).toBe(10)
  expect(readOptions({ maxCommandRows: 99 }).maxCommandRows).toBe(20)
  expect(o.model).toBe('sonnet')
  expect(o.trigger).toBe('tool')
  expect(o.progressHint).toBe(true)
  expect(o.commandModel).toBe('haiku')
  expect(readOptions({ commandModel: 'off' }).commandModel).toBe('off')
  expect(readOptions({ commandModel: 'opus' }).commandModel).toBe('opus')
  expect(readOptions({ commandModel: 'gpt' }).commandModel).toBe('haiku')
  // 0 = the daily recipe calls by plan; a number above 0 is used instead.
  expect(readOptions({}).recipeDailyLimit).toBe(0)
  expect(readOptions({ recipeDailyLimit: '500' }).recipeDailyLimit).toBe(500)
  expect(readOptions({ recipeDailyLimit: -3 }).recipeDailyLimit).toBe(0)
  expect(clampCadence(90.4, 60)).toBe(90)
  expect(clampCadence('nope', 60)).toBe(60)
  expect(modelOr('claude-opus-4-1', 'sonnet')).toBe('opus')
  expect(modelOr(3, 'haiku')).toBe('haiku')
  expect(sectionText(o)).toContain('start_tracker')
  expect(sectionText(o)).toContain('n/m')
  expect(sectionText({ ...o, trigger: 'auto', progressHint: false })).toBe('')
  expect(sectionText({ ...o, trigger: 'auto' })).not.toContain('start_tracker')
})

test('session start registers the three tools in front, and /progress', async ($, on) => {
  const w = world(on)
  await $.session.start(START)

  expect(w.tools.map(t => t.name).sort()).toEqual(['start_tracker', 'stop_tracker', 'update_tracker'])
  for (const t of w.tools) expect(t.isDeferred).toBe(false)
  expect(w.commands).toEqual(['progress'])
  // /progress runs mid-turn.
  expect(w.immediate).toEqual([true])
})

test('start_tracker starts and opens the pane; stop_tracker runs the final summary', async ($, on) => {
  const w = world(on)
  await $.session.start(START)

  const started = await $.tool.call({
    tool: 'mcp__cc-progress__start_tracker',
    goal: 'Ship the feature',
    plan: ['build', 'test'],
  })
  expect(String(started.result)).toContain('Progress tracker started')
  expect(String(started.result)).toContain('The pane is open')
  expect(w.opens[0]?.id).toBe('cc-progress')
  expect(w.opens[0]?.columns).toBe(56)

  const running = w.tracker.find(t => t.running)
  expect(running?.goal).toBe('Ship the feature')
  expect(running?.plan).toEqual(['build', 'test'])
  expect(running?.source).toBe('tool')
  expect(running?.model).toBe('sonnet')
  expect(running?.cadenceSeconds).toBe(60)
  expect(running?.startedAt).toBe(NOW)

  await w.clock.settle()
  expect(w.prompts.length).toBeGreaterThanOrEqual(1)
  expect(w.prompts[0]?.prompt).toStartWith('MODE: tick')
  expect(w.prompts[0]?.effort).toBe('low')

  const stopped = await $.tool.call({ tool: 'mcp__cc-progress__stop_tracker' })
  expect(String(stopped.result)).toContain('stopped')
  expect(w.prompts.at(-1)?.prompt).toStartWith('MODE: final')
  expect(w.tracker.some(t => t.finalizing)).toBe(true)
  const last = w.tracker.at(-1)
  expect(last?.running).toBe(false)
  expect(last?.finalizing).toBe(false)
  expect(last?.stoppedAt).not.toBeNull()
})

test('start_tracker reports a pane that waits, and update_tracker adds a note', async ($, on) => {
  const w = world(on, { isPlaced: false })
  await $.session.start(START)

  const started = await $.tool.call({
    tool: 'mcp__cc-progress__start_tracker',
    goal: 'Long job',
    model: 'haiku',
    cadenceSeconds: 5,
  })
  expect(String(started.result)).toContain('/progress open')
  expect(w.tracker.find(t => t.running)?.cadenceSeconds).toBe(15)
  expect(w.tracker.find(t => t.running)?.model).toBe('haiku')

  const updated = await $.tool.call({
    tool: 'mcp__cc-progress__update_tracker',
    note: 'phase 2 started',
    cadenceSeconds: 120,
  })
  expect(String(updated.result)).toContain('Note added')
  const last = w.tracker.at(-1)
  expect(last?.notes).toEqual(['phase 2 started'])
  expect(last?.cadenceSeconds).toBe(120)

  await $.tool.call({ tool: 'mcp__cc-progress__stop_tracker', summary: false })
  expect(w.prompts.some(p => p.prompt.startsWith('MODE: final'))).toBe(false)
  expect(w.tracker.at(-1)?.running).toBe(false)
})

test('/progress answers each subcommand', async ($, on) => {
  const w = world(on)
  await $.session.start(START)

  const wide = await $.command.run(run('wide'))
  expect(wide.text).toContain('wide')
  expect(w.tracker.at(-1)?.wide).toBe(true)

  const compact = await $.command.run(run('compact'))
  expect(compact.text).toContain('compact')
  expect(w.tracker.at(-1)?.wide).toBe(false)

  const stop = await $.command.run(run('stop'))
  expect(stop.text).toBe('The tracker is not running.')

  const open = await $.command.run(run('open'))
  expect(open.text).toContain('pane')
  expect(w.tracker.find(t => t.running)?.source).toBe('command')

  const bad = await $.command.run(run('dance'))
  expect(bad.text).toContain('Usage')

  await $.command.run(run('stop'))
  expect(w.tracker.at(-1)?.running).toBe(false)
})

test('prompt.compose appends one session section', async ($, on) => {
  world(on)
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'You are Claude.', scope: 'shared' }] }))
  await $.session.start(START)

  const r = await $.prompt.compose({
    model: 'claude-opus-4-1',
    promptModel: 'claude-opus-4-1',
    surfaces: ['terminal'],
    tools: [],
    outputStyle: null,
    traits: [],
  })
  expect(r.sections).toHaveLength(2)
  expect(r.sections[1]?.id).toBe('cc-progress:tracker')
  expect(r.sections[1]?.scope).toBe('session')
  expect(r.sections[1]?.text).toContain('start_tracker')
})

test('auto trigger starts the tracker at the first Agent call', { options: { trigger: 'auto' } }, async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  await $.session.start(START)

  await $.tool.call({ tool: 'Agent', description: 'Build it', prompt: 'build', subagent_type: 'general-purpose' })
  await w.clock.settle()
  const running = w.tracker.find(t => t.running)
  expect(running?.source).toBe('auto')

  await $.tool.call({ tool: 'mcp__cc-progress__stop_tracker', summary: false })
  expect(w.tracker.at(-1)?.running).toBe(false)
})

test('the pane draws through the plugin hook, and the main screen gets one hint', async ($, on) => {
  const w = world(on)
  const toasts: string[] = []
  on('ui.toast', (_, e) => {
    toasts.push(e.text)

    return { value: undefined }
  })
  await $.session.start(START)

  const props = {
    title: 'Progress',
    isFocused: false,
    bodyColumns: 52,
    placement: 'inline',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  } as const
  const ui = await $.ui.mount({
    plugin: 'cc-progress',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'cc-progress',
    props,
    viewport: { columns: 100, rows: 40, isFullscreen: false },
  })
  expect((await ui.find({ type: 'Text', text: /tracker is idle/ }))?.text).toBe('The tracker is idle.')
  await w.clock.settle()
  expect(toasts).toHaveLength(1)
  expect(toasts[0]).toContain('fullscreen')
  await ui.unmount()
})

const turnDone = (agentId?: string) => ({
  answer: 'done',
  durationMs: 10,
  isAborted: false,
  turnId: 't1',
  reason: 'answer' as const,
  ...(agentId === undefined ? {} : { agentId }),
})

test('pure helpers: wide columns and person prompts', () => {
  expect(columnsFor(true, 56)).toBe(WIDE_REQUEST_COLUMNS)
  expect(columnsFor(false, 56)).toBe(56)
  expect(isPersonPrompt('Fix the login bug')).toBe(true)
  expect(isPersonPrompt('<task-notification><task-id>x</task-id></task-notification>')).toBe(false)
  expect(isPersonPrompt('  <system-reminder>hi</system-reminder>')).toBe(false)
  expect(isPersonPrompt('')).toBe(false)
})

test('a restored wide choice opens wide before the first render', async ($, on) => {
  const w = world(on, { store: { 'tracker.wide': true } })
  await $.session.start(START)
  await $.tool.call({ tool: 'mcp__cc-progress__start_tracker', goal: 'Wide job' })
  expect(w.opens[0]?.columns).toBe(WIDE_REQUEST_COLUMNS)
  await $.tool.call({ tool: 'mcp__cc-progress__stop_tracker', summary: false })
})

test('session start clears a model call claim a reload left standing', async ($, on) => {
  const w = world(on, { hangModel: true })
  await $.session.start(START)
  await $.tool.call({ tool: 'mcp__cc-progress__start_tracker', goal: 'Job' })
  await w.clock.settle()
  expect(w.gen.some(g => g.inFlight)).toBe(true)

  // A hot reload: the continuation of the call never runs.
  await $.session.start(START)
  const last = w.gen.at(-1)
  expect(last?.inFlight).toBe(false)
  expect(last?.inFlightSince).toBeNull()
  expect(w.tracker.at(-1)?.finalizing).toBe(false)
})

test('a /clear ends the run and resets the values', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.tool.call({ tool: 'mcp__cc-progress__start_tracker', goal: 'Job' })
  expect(w.tracker.at(-1)?.running).toBe(true)
  await w.clock.settle()

  await $.session.end({ reason: 'clear', sessionId: 's1', resume: { id: 's1' } })
  const last = w.tracker.at(-1)
  expect(last?.running).toBe(false)
  expect(last?.startedAt).toBeNull()
  expect(last?.goal).toBe('')
  expect(w.gen.at(-1)?.gen).toBeNull()
})

test('start_tracker from a subagent is refused politely', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  const r = await $.tool.call({ tool: 'mcp__cc-progress__start_tracker', goal: 'Sub job', agentId: 'agent-1' })
  expect(String(r.result)).toContain('main loop only')
  expect(w.tracker.some(t => t.running)).toBe(false)
  expect(w.opens).toHaveLength(0)
})

test('start_tracker on a running tracker opens the pane again', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.tool.call({ tool: 'mcp__cc-progress__start_tracker', goal: 'Job' })
  const again = await $.tool.call({ tool: 'mcp__cc-progress__start_tracker', goal: 'Job 2' })
  expect(String(again.result)).toContain('already runs')
  expect(String(again.result)).toContain('The pane is open')
  expect(w.opens).toHaveLength(2)
  await $.tool.call({ tool: 'mcp__cc-progress__stop_tracker', summary: false })
})

test('/progress start starts a new run after a stop; refresh refuses when idle', async ($, on) => {
  const w = world(on)
  await $.session.start(START)

  const idle = await $.command.run(run('refresh'))
  expect(idle.text).toContain('not running')
  expect(w.prompts).toHaveLength(0)

  const first = await $.command.run(run('start'))
  expect(first.text).toContain('Progress tracker started')
  await $.command.run(run('stop'))
  expect(w.tracker.at(-1)?.running).toBe(false)

  // After a stop, open only shows the pane; start starts a new run.
  const open = await $.command.run(run('open'))
  expect(open.text).toContain('/progress start')
  expect(w.tracker.at(-1)?.running).toBe(false)

  const second = await $.command.run(run('start'))
  expect(second.text).toContain('Progress tracker started')
  const last = w.tracker.at(-1)
  expect(last?.running).toBe(true)
  expect(last?.source).toBe('command')
  expect(last?.stoppedAt).toBeNull()

  const refreshed = await $.command.run(run('refresh'))
  expect(refreshed.text).not.toContain('not running')
  await $.command.run(run('stop'))
})

test('the main row is running during a main turn and idle after it', async ($, on) => {
  const w = world(on)
  await $.session.start(START)
  await $.turn.start({ text: 'Do the thing', turnId: 't1' })
  await w.clock.settle()
  expect(w.agents.at(-1)?.main?.status).toBe('running')

  await $.turn.complete(turnDone())
  expect(w.agents.at(-1)?.main?.status).toBe('idle')
})

test('a stop reads usage and the roster once more before the timers stop', async ($, on) => {
  const w = world(on)
  let lists = 0
  on('agent.list', () => {
    lists += 1

    return { value: [] }
  })
  await $.session.start(START)
  await $.tool.call({ tool: 'mcp__cc-progress__start_tracker', goal: 'Job' })
  const before = lists
  await $.tool.call({ tool: 'mcp__cc-progress__stop_tracker', summary: false })
  expect(lists).toBeGreaterThan(before)
  expect(w.tracker.at(-1)?.running).toBe(false)
})

test(
  'auto trigger: 3 open tasks start a run (counted after the write lands), completed tasks are dropped, and the main answer stops it',
  { options: { trigger: 'auto' } },
  async ($, on) => {
    const w = world(on)
    on('tool.call', () => ({ result: {} }))
    on('agent.list', () => ({ value: [] }))
    await $.session.start(START)
    await $.turn.start({ text: 'Build the app', turnId: 't1' })

    await $.tool.call({
      tool: 'TodoWrite',
      todos: [
        { content: 'a', status: 'completed', activeForm: 'A' },
        { content: 'b', status: 'pending', activeForm: 'B' },
        { content: 'c', status: 'pending', activeForm: 'C' },
        { content: 'd', status: 'in_progress', activeForm: 'D' },
      ],
    })
    await w.clock.settle()
    const running = w.tracker.find(t => t.running)
    expect(running?.source).toBe('auto')
    expect(running?.goal).toBe('Build the app')
    expect(running?.doneAtStart).toBe(0)
    expect(w.tasks.at(-1)?.map(t => t.status)).toEqual(['pending', 'pending', 'in_progress'])

    // A subagent's turn end does not stop it; the main loop's answer does.
    await $.turn.complete(turnDone('agent-1'))
    expect(w.tracker.at(-1)?.running).toBe(true)
    await $.turn.complete(turnDone())
    await w.clock.settle()
    const last = w.tracker.at(-1)
    expect(last?.running).toBe(false)
    expect(w.prompts.at(-1)?.prompt).toStartWith('MODE: final')
  },
)

test('auto trigger: a running subagent keeps an auto run going', { options: { trigger: 'auto' } }, async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  on('agent.list', () => ({
    value: [{ id: 'agent-1', description: 'Build', type: 'general-purpose', status: 'running' }],
  }))
  await $.session.start(START)
  await $.tool.call({ tool: 'Agent', description: 'Build it', prompt: 'build', subagent_type: 'general-purpose' })
  await w.clock.settle()
  expect(w.tracker.find(t => t.running)?.source).toBe('auto')

  await $.turn.complete(turnDone())
  await w.clock.settle()
  expect(w.tracker.at(-1)?.running).toBe(true)
  await $.tool.call({ tool: 'mcp__cc-progress__stop_tracker', summary: false })
})

test('a background task note neither sets the goal nor re-arms auto mode', { options: { trigger: 'auto' } }, async ($, on) => {
  const w = world(on)
  on('tool.call', () => ({ result: {} }))
  on('agent.list', () => ({ value: [] }))
  await $.session.start(START)
  await $.turn.start({ text: 'Real goal', turnId: 't1' })
  await $.turn.start({ text: '<task-notification>done</task-notification>', turnId: 't2' })
  await $.tool.call({ tool: 'Agent', description: 'Build it', prompt: 'build', subagent_type: 'general-purpose' })
  await w.clock.settle()
  expect(w.tracker.find(t => t.running)?.goal).toBe('Real goal')
  await $.tool.call({ tool: 'mcp__cc-progress__stop_tracker', summary: false })
})
