import type { EngineInterface, Register, Timer } from 'claude-code'

import type {
  CommandModel,
  ProgressOptions,
  TrackerModel,
  TrackerSource,
  TriggerMode,
} from '../types'
import { cmdEnd, cmdGone, cmdStart, pollCommands } from './cmdbars'
import { renderCommandsCard } from './cmdcard'
import { noteToolStart } from './outlook'
import { configureRecipes } from './recipes'
import {
  MAIN_AGENT,
  collectStepUsage,
  collectToolResult,
  collectToolStart,
  collectTurnComplete,
  collectTurnStart,
  newAgentRow,
  setCwd,
  shouldAutoStart,
  toolInput,
} from './collectors'
import { clamp, oneLine, truncate } from './format'
import { PANE_ID, PANE_TITLE, renderPane, setWide } from './render'
import {
  flushThrottled,
  initialTracker,
  readCommands,
  readTasks,
  readTracker,
  resetRunState,
  updateAgents,
  updateGen,
  updateTasks,
  updateTracker,
} from './state'
import { tickSecond, tickUsage } from './ticker'
import { runFinalSummary, runTrackerTick } from './tracker'

// The wiring (plan, all parts): tools, the /progress command, the prompt
// section, the collectors on tool.call / turn.*, the timers, and the pane's
// render hook. Every `$` function here outside a hook is a function
// declaration whose parameter is spelled `$` (loader rule).

// ---------------------------------------------------------------- names

const PLUGIN = 'cc-progress'
const TOOL_PREFIX = `mcp__${PLUGIN}__`
const START_TOOL = 'start_tracker'
const UPDATE_TOOL = 'update_tracker'
const STOP_TOOL = 'stop_tracker'
const COMMAND = 'progress'
const SECTION_ID = 'cc-progress:tracker'

/** `$.store` keys. */
const STORE_WIDE = 'tracker.wide'
const STORE_HINT = 'hintShown'

const MIN_CADENCE = 15
const MAX_CADENCE = 3600
const MAX_NOTES = 10
const MAX_GOAL = 120

/** The columns a wide pane asks for: more than any terminal, so the dock gives its 45% ceiling. */
export const WIDE_REQUEST_COLUMNS = 10_000

/** The tools whose results change the task list. */
const TASK_TOOLS: ReadonlySet<string> = new Set(['TaskCreate', 'TaskUpdate', 'TodoWrite'])

/** Agent statuses that mean the agent still works (auto mode does not stop then). */
const BUSY_AGENT_STATUSES: ReadonlySet<string> = new Set(['pending', 'running', 'waiting'])

// ---------------------------------------------------------------- options

const MODELS: readonly TrackerModel[] = ['haiku', 'sonnet', 'opus']
const TRIGGERS: readonly TriggerMode[] = ['tool', 'auto', 'both']
const COMMAND_MODELS: readonly CommandModel[] = [...MODELS, 'off']

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback

const numberOr = (value: unknown, fallback: number): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN

  return Number.isFinite(n) ? n : fallback
}

/** A cadence in whole seconds, at least 15. */
export const clampCadence = (value: unknown, fallback: number): number =>
  Math.round(clamp(numberOr(value, fallback), MIN_CADENCE, MAX_CADENCE))

/** The userConfig values after defaults and validation (plan §1). */
export const readOptions = (raw: Readonly<Record<string, unknown>>): ProgressOptions => ({
  model: pick(raw.model, MODELS, 'sonnet'),
  cadenceSeconds: clampCadence(raw.cadenceSeconds, 60),
  trigger: pick(raw.trigger, TRIGGERS, 'tool'),
  paneColumns: Math.round(clamp(numberOr(raw.paneColumns, 56), 24, 120)),
  maxCommandRows: Math.round(clamp(numberOr(raw.maxCommandRows, 10), 3, 20)),
  progressHint: typeof raw.progressHint === 'boolean' ? raw.progressHint : raw.progressHint !== 'false',
  commandModel: pick(raw.commandModel, COMMAND_MODELS, 'haiku'),
  recipeDailyLimit: Math.round(clamp(numberOr(raw.recipeDailyLimit, 0), 0, 1_000_000)),
})

/** A model name the tracker accepts: an alias, or a full id that names one. */
export const modelOr = (value: unknown, fallback: TrackerModel): TrackerModel => {
  if (typeof value !== 'string') return fallback
  const name = value.toLowerCase()

  return MODELS.find(m => name.includes(m)) ?? fallback
}

// ---------------------------------------------------------------- tools

const START_SPEC = {
  name: START_TOOL,
  description:
    'Start the live progress dashboard (a pane beside the chat) for a long task. ' +
    'Call it once, at the start of a multi-step task that will take more than about 3 minutes or that uses subagents. ' +
    'Give the goal in one sentence and the plan as a short list of steps. ' +
    'The pane then shows elapsed time, ETA, tokens, usage limits, cost, agents, files changed and running commands, ' +
    'and a tracker model writes a progress view at the cadence (default 60 s; a tick is skipped when nothing changed). ' +
    'If the tracker already runs, this call changes its goal, plan, cadence and model. ' +
    'Call stop_tracker when the task is complete. Do not call it for short tasks or from a subagent.',
  inputSchema: {
    type: 'object',
    properties: {
      goal: {
        type: 'string',
        description: 'The goal of the task, in one sentence (max 120 characters).',
      },
      plan: {
        type: 'array',
        items: { type: 'string' },
        description: 'The plan: the main steps, in order, each one short.',
      },
      cadenceSeconds: {
        type: 'number',
        minimum: MIN_CADENCE,
        description: 'Seconds between tracker updates (minimum 15). Leave it out to use the configured value.',
      },
      model: {
        type: 'string',
        enum: MODELS,
        description: 'The tracker model: haiku (cheapest), sonnet or opus. Leave it out to use the configured value.',
      },
    },
    required: ['goal'],
    additionalProperties: false,
  },
  isDeferred: false,
} as const

const UPDATE_SPEC = {
  name: UPDATE_TOOL,
  description:
    'Change the running progress tracker: a new goal, cadence or model, or a note for the tracker ' +
    '(for example "phase 2 started" or "the tests fail; fixing them"). ' +
    'Use it when the plan changes in a way the dashboard cannot see from the tool calls. ' +
    'It does nothing when the tracker is not running.',
  inputSchema: {
    type: 'object',
    properties: {
      goal: { type: 'string', description: 'A new goal, in one sentence.' },
      cadenceSeconds: { type: 'number', minimum: MIN_CADENCE, description: 'New seconds between updates (minimum 15).' },
      model: { type: 'string', enum: MODELS, description: 'A new tracker model.' },
      note: { type: 'string', description: 'A short note the tracker reads at its next update.' },
    },
    additionalProperties: false,
  },
  isDeferred: false,
} as const

const STOP_SPEC = {
  name: STOP_TOOL,
  description:
    'Stop the progress tracker at the end of the task. By default the tracker writes one final summary first. ' +
    'The pane stays open with the final view; the timers stop.',
  inputSchema: {
    type: 'object',
    properties: {
      summary: {
        type: 'boolean',
        description: 'Write the final summary before the stop (default true). Set false to stop at once.',
      },
    },
    additionalProperties: false,
  },
  isDeferred: false,
} as const

// ---------------------------------------------------------------- prompt section

const TRACKER_SECTION = [
  '# Progress dashboard (cc-progress)',
  `You have the tools ${TOOL_PREFIX}${START_TOOL}, ${TOOL_PREFIX}${UPDATE_TOOL} and ${TOOL_PREFIX}${STOP_TOOL}. They show the person a live progress pane.`,
  `- At the start of any multi-step task that you expect to take more than about 3 minutes, or that uses subagents, call ${START_TOOL} first. Give the goal (one sentence) and the plan (the main steps). The default cadence is 60 s.`,
  `- When the plan changes, or a phase starts or fails in a way the tool calls do not show, call ${UPDATE_TOOL} with a short note.`,
  `- When the task is complete, call ${STOP_TOOL}.`,
  '- Do not call these tools for a short task or a single question. A subagent does not call them.',
].join('\n')

const HINT_SECTION = [
  '# Keep command progress visible',
  'A pane shows a progress bar for each running Bash command, made from the command output. So:',
  '- Let the output of a long command flow. Do not pipe a long command into `| tail` or `| head`, and do not make it quiet.',
  '- Use progress flags when a tool has them, for example `rsync --info=progress2`, `pip install --progress-bar on`, `pytest -v`.',
  '- In your own loops and scripts, print a counter as `n/m` (for example `3/20`) or a percent at each step.',
].join('\n')

/** The section text for these options; '' when there is none. Stable for a load. */
export const sectionText = (options: ProgressOptions): string => {
  const parts: string[] = []
  if (options.trigger !== 'auto') parts.push(TRACKER_SECTION)
  if (options.progressHint) parts.push(HINT_SECTION)

  return parts.join('\n\n')
}

// ---------------------------------------------------------------- module state

// Timers and caches. A hot reload drops them; session.start starts the timers
// again when the tracker still runs.
let secondTimer: Timer | null = null
let usageTimer: Timer | null = null
let cadenceTimer: Timer | null = null
let cadenceMs = 0
let isSecondBusy = false
let isUsageBusy = false

let opts: ProgressOptions = readOptions({})
let lastPrompt = ''
let sawAgentCall = false
/** False after a stop, until the person's next prompt: auto mode does not restart at once. */
let isAutoArmed = true
let isAutoStarting = false
let isStopping = false
let savedWide: boolean | null = null
let isHintScheduled = false

// ---------------------------------------------------------------- timers

/** Starts the 1 s, 5 s and cadence timers (each at most once). */
function startTimers($: EngineInterface, cadenceSeconds: number): void {
  if (secondTimer === null) {
    secondTimer = $.clock.every(1000, () => {
      void runSecond($)
    })
  }
  if (usageTimer === null) {
    usageTimer = $.clock.every(5000, () => {
      void runUsage($)
    })
  }
  setCadence($, cadenceSeconds)
}

/** (Re)creates the cadence timer when the cadence changed. */
function setCadence($: EngineInterface, cadenceSeconds: number): void {
  const ms = clampCadence(cadenceSeconds, opts.cadenceSeconds) * 1000
  if (cadenceTimer !== null && ms === cadenceMs) return
  cadenceTimer?.cancel()
  cadenceMs = ms
  cadenceTimer = $.clock.every(ms, () => {
    void runTrackerTick($)
  })
}

function stopTimers(): void {
  secondTimer?.cancel()
  usageTimer?.cancel()
  cadenceTimer?.cancel()
  secondTimer = null
  usageTimer = null
  cadenceTimer = null
  cadenceMs = 0
}

async function runSecond($: EngineInterface): Promise<void> {
  if (isSecondBusy) return
  isSecondBusy = true
  try {
    await tickSecond($)
    await configureRecipes($, { dailyLimit: opts.recipeDailyLimit, now: await $.clock.now() })
    await pollCommands($, { commandModel: opts.commandModel })
  } catch {
    // Best effort: the next second tries again.
  } finally {
    isSecondBusy = false
  }
}

async function runUsage($: EngineInterface): Promise<void> {
  if (isUsageBusy) return
  isUsageBusy = true
  try {
    await tickUsage($)
    await persistWide($)
  } catch {
    // Best effort.
  } finally {
    isUsageBusy = false
  }
}

// ---------------------------------------------------------------- pane

/**
 * The columns `ui.open` asks for. Wide asks for more than any terminal: the
 * dock clamps it to 45%, so a wide pane restored before the first render
 * (terminal columns still unknown) opens wide, not compact.
 */
export const columnsFor = (wide: boolean, paneColumns: number): number =>
  wide ? WIDE_REQUEST_COLUMNS : paneColumns

/** Opens (or re-opens) the pane. Resolves '' when placed, else the reason it waits. */
async function openPane($: EngineInterface): Promise<string> {
  const tracker = await readTracker($)
  const opened = await $.ui.open({ id: PANE_ID, title: PANE_TITLE, columns: columnsFor(tracker.wide, opts.paneColumns) })
  if (!tracker.paneOpen) {
    await updateTracker($, t => ({ ...t, paneOpen: true }))
  }

  return opened.isPlaced ? '' : opened.reason
}

/** Saves the wide/compact choice in `$.store` when it changed. */
async function persistWide($: EngineInterface): Promise<void> {
  try {
    const { wide } = await readTracker($)
    await saveWide($, wide)
  } catch {
    // The store is best effort.
  }
}

/** Writes `wide` to `$.store` when it differs from the saved choice. */
async function saveWide($: EngineInterface, wide: boolean): Promise<void> {
  try {
    if (savedWide === wide) return
    await $.store.set(STORE_WIDE, wide)
    savedWide = wide
  } catch {
    // The store is best effort.
  }
}

/** Puts back the wide/compact choice of an earlier session. */
async function restoreWide($: EngineInterface): Promise<void> {
  try {
    const stored = await $.store.get(STORE_WIDE)
    if (typeof stored !== 'boolean') return
    savedWide = stored
    await updateTracker($, t => (t.wide === stored ? t : { ...t, wide: stored }))
  } catch {
    // The store is best effort.
  }
}

/** A one-time toast: the pane docks on the right only in the fullscreen layout. */
async function showFullscreenHint($: EngineInterface): Promise<void> {
  try {
    if ((await $.store.get(STORE_HINT)) === true) return
    await $.store.set(STORE_HINT, true)
    $.ui.toast(
      'cc-progress: the pane docks on the right only in the fullscreen layout. Start Claude Code with CLAUDE_CODE_NO_FLICKER=1 to get it.',
      { timeoutMs: 8000 },
    )
  } catch {
    // Best effort.
  }
}

// ---------------------------------------------------------------- prompts

/** Turn texts the engine writes itself (a background task's note, a reminder, a slash command's record). */
const MACHINE_PROMPT =
  /^<(task-notification|system-reminder|local-command-[a-z]+|command-name|command-message|command-args|bash-input|bash-stdout|bash-stderr|user-memory-input)\b/

/** False for a main-loop turn text that the engine wrote, not the person: it is no goal. */
export const isPersonPrompt = (text: string): boolean => {
  const t = text.trimStart()

  return t !== '' && !MACHINE_PROMPT.test(t)
}

// ---------------------------------------------------------------- lifecycle

type StartArgs = {
  goal?: string
  plan?: string[]
  model?: TrackerModel
  cadenceSeconds?: number
  source: TrackerSource
}

/** The text that ends a start report: where the pane is. */
const paneNote = (waits: string): string =>
  waits === ''
    ? 'The pane is open.'
    : `The pane is not shown yet (${waits}). The person can type /progress open to show it.`

/**
 * Starts the tracker (or, when it runs, changes its goal, plan, model and
 * cadence, and opens the pane again). Resolves to the text the caller reports.
 */
async function startTracker($: EngineInterface, args: StartArgs): Promise<string> {
  const before = await readTracker($)
  const now = await $.clock.now()
  const goal = args.goal === undefined ? undefined : truncate(oneLine(args.goal), MAX_GOAL)
  const cadence = args.cadenceSeconds === undefined ? undefined : clampCadence(args.cadenceSeconds, opts.cadenceSeconds)

  if (before.running) {
    const after = await updateTracker($, t => ({
      ...t,
      goal: goal ?? t.goal,
      plan: args.plan ?? t.plan,
      model: args.model ?? t.model,
      cadenceSeconds: cadence ?? t.cadenceSeconds,
    }))
    const waits = await openPane($).catch(() => '')
    startTimers($, after.cadenceSeconds)
    void runTrackerTick($, { force: true })

    return `The tracker already runs. Goal: ${after.goal}. Cadence ${after.cadenceSeconds} s, model ${after.model}. ${paneNote(waits)}`
  }

  // The collectors' pending writes land first, so the reset and the task
  // filter below see them.
  await flushThrottled()
  // A run after an earlier stop starts from zero; the first run keeps what the
  // collectors gathered before it (the pane has history at once). Each run
  // keeps the open tasks and drops the completed ones: they belong to earlier
  // work, and would make the ETA and the task percent too high.
  if (before.stoppedAt !== null) {
    await resetRunState($, { keepTasks: true })
  }
  const tasks = await updateTasks($, ts =>
    ts.some(t => t.status === 'completed') ? ts.filter(t => t.status !== 'completed') : ts,
  )
  const doneAtStart = tasks.filter(t => t.status === 'completed').length
  const after = await updateTracker($, t => ({
    ...t,
    running: true,
    goal: goal ?? (t.goal !== '' && before.stoppedAt === null ? t.goal : 'Session progress'),
    plan: args.plan ?? [],
    notes: before.stoppedAt !== null ? [] : t.notes,
    model: args.model ?? opts.model,
    cadenceSeconds: cadence ?? opts.cadenceSeconds,
    source: args.source,
    startedAt: now,
    stoppedAt: null,
    finalizing: false,
    doneAtStart,
  }))
  isAutoArmed = false
  const waits = await openPane($).catch(() => '')
  startTimers($, after.cadenceSeconds)
  await tickUsage($)
  void runTrackerTick($, { force: true })

  return `Progress tracker started. Goal: ${after.goal}. Cadence ${after.cadenceSeconds} s, model ${after.model}. ${paneNote(waits)}`
}

/**
 * Stops the tracker; with `summary`, the final summary call runs first. A
 * last usage and roster read runs before it, so the final pane is current.
 */
async function stopTracker($: EngineInterface, summary: boolean): Promise<string> {
  const before = await readTracker($)
  if (!before.running) {
    stopTimers()

    return 'The tracker is not running.'
  }
  if (isStopping) return 'The tracker is stopping now.'
  isStopping = true
  try {
    await flushThrottled()
    await tickUsage($)
    if (summary) {
      await updateTracker($, t => ({ ...t, finalizing: true }))
      await runFinalSummary($)
    }
    const now = await $.clock.now()
    await updateTracker($, t => ({ ...t, running: false, stoppedAt: now, finalizing: false }))
    stopTimers()
    await flushThrottled()
    await updateGen($, g => ({ ...g, nextAt: null }))
    sawAgentCall = false
  } finally {
    isStopping = false
  }

  return summary
    ? 'Progress tracker stopped. The final summary is in the pane.'
    : 'Progress tracker stopped.'
}

/**
 * Auto mode: start at the first Agent call, or once 3 or more open tasks
 * exist. Called after an Agent call or a task write only; the throttled task
 * write of that call lands before the count.
 */
async function maybeAutoStart($: EngineInterface): Promise<void> {
  if (opts.trigger === 'tool' || !isAutoArmed || isAutoStarting) return
  isAutoStarting = true
  try {
    await flushThrottled()
    const tasks = await readTasks($)
    const open = tasks.filter(t => t.status !== 'completed').length
    if (!shouldAutoStart(open, sawAgentCall)) return
    const tracker = await readTracker($)
    if (tracker.running) {
      isAutoArmed = false

      return
    }
    await startTracker($, { goal: lastPrompt === '' ? undefined : lastPrompt, source: 'auto' })
  } catch {
    // Auto start is best effort.
  } finally {
    isAutoStarting = false
  }
}

/** True while a subagent or a background command still works. */
async function isWorkRunning($: EngineInterface): Promise<boolean> {
  const infos = await $.agent.list().catch(() => [])
  if (infos.some(a => BUSY_AGENT_STATUSES.has(a.status))) return true
  const rows = await readCommands($)

  return rows.some(r => r.isBackground)
}

/**
 * At a main-loop turn's end: an auto-started run stops (with its summary)
 * once no subagent and no background command works. Never throws.
 */
async function maybeAutoStop($: EngineInterface): Promise<void> {
  try {
    if (isStopping) return
    const tracker = await readTracker($)
    if (!tracker.running || tracker.source !== 'auto' || tracker.finalizing) return
    if (await isWorkRunning($)) return
    await stopTracker($, true)
  } catch {
    // Auto stop is best effort.
  }
}

/** The main loop's row follows its turns: running at a turn's start, idle at its end. */
async function setMainStatus($: EngineInterface, status: 'running' | 'idle'): Promise<void> {
  try {
    const now = await $.clock.now()
    await updateAgents($, table => {
      const held = table[MAIN_AGENT]
      if (held !== undefined && held.status === status) return table
      const row = held ?? { ...newAgentRow(MAIN_AGENT, now), listed: true }

      return {
        ...table,
        [MAIN_AGENT]: {
          ...row,
          status,
          startedAt: status === 'running' ? (row.startedAt ?? now) : row.startedAt,
        },
      }
    })
  } catch {
    // Best effort.
  }
}

/**
 * A /clear: the conversation ends with no session.start after it. The run
 * ends, every value goes back to its initial, and auto mode is armed again.
 */
async function resetOnClear($: EngineInterface): Promise<void> {
  stopTimers()
  lastPrompt = ''
  sawAgentCall = false
  isAutoArmed = true
  await flushThrottled()
  await updateTracker($, t => ({ ...initialTracker, wide: t.wide, paneOpen: t.paneOpen }))
  await resetRunState($)
}

/** Starts the timers when the tracker runs and they do not (a lost reload, a missed start). */
async function ensureTimers($: EngineInterface): Promise<void> {
  if (secondTimer !== null) return
  const tracker = await readTracker($)
  if (tracker.running) startTimers($, tracker.cadenceSeconds)
}

// ---------------------------------------------------------------- tool args

type Rec = Record<string, unknown>

const strArg = (input: Rec, key: string): string | undefined => {
  const v = input[key]

  return typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined
}

const planArg = (input: Rec): string[] | undefined => {
  const v = input.plan
  if (!Array.isArray(v)) return undefined

  return v
    .filter((s): s is string => typeof s === 'string' && s.trim() !== '')
    .map(s => truncate(oneLine(s), MAX_GOAL))
    .slice(0, 30)
}

const cadenceArg = (input: Rec): number | undefined =>
  typeof input.cadenceSeconds === 'number' && Number.isFinite(input.cadenceSeconds)
    ? input.cadenceSeconds
    : undefined

const modelArg = (input: Rec): TrackerModel | undefined =>
  typeof input.model === 'string' ? modelOr(input.model, opts.model) : undefined

// ---------------------------------------------------------------- register

export const register: Register = (on, options) => {
  opts = readOptions(options)
  const section = sectionText(opts)

  on('session.start', async ($, e, next) => {
    await Promise.all([
      $.tool.register(START_SPEC),
      $.tool.register(UPDATE_SPEC),
      $.tool.register(STOP_SPEC),
      $.command.register({
        name: COMMAND,
        description: 'Progress dashboard: start a run, open the pane, stop, refresh, or set the pane wide or compact',
        argumentHint: '[start|open|stop|refresh|wide|compact]',
        // Runs mid-turn: the dashboard is most useful while a long turn runs.
        immediate: true,
      }),
    ])
    try {
      setCwd(await $.session.cwd())
    } catch {
      // Paths then stay as given.
    }
    await restoreWide($)
    // A hot reload (or a lost worker) keeps $.state but drops the continuation
    // of a model call that was running: its claim and the finalizing flag would
    // block every later tick. Clear them.
    await updateGen($, g =>
      g.inFlight || g.inFlightSince !== null ? { ...g, inFlight: false, inFlightSince: null } : g,
    )
    const tracker = await updateTracker($, t => (t.finalizing ? { ...t, finalizing: false } : t))
    // The reload also drops the timers: start them again.
    if (tracker.running) {
      startTimers($, tracker.cadenceSeconds)
    }

    return next(e)
  })

  on('session.end', async ($, e, next) => {
    stopTimers()
    // A /clear has no session.start after it: end the run here.
    if (e.reason === 'clear') {
      try {
        await resetOnClear($)
      } catch {
        // Best effort: the next start resets what is left.
      }
    }

    return next(e)
  })

  // ---- the model's tools

  on('tool.call', { tool: 'mcp__cc-progress__start_tracker' }, async ($, e) => {
    if (e.agentId !== undefined) {
      return {
        result:
          'The progress tracker is for the main loop only, so it was not started. Go on with your task: the pane already shows your work.',
      }
    }
    const input = toolInput(e)
    const goal = strArg(input, 'goal')
    const text = await startTracker($, {
      goal: goal ?? (lastPrompt === '' ? undefined : lastPrompt),
      plan: planArg(input),
      model: modelArg(input),
      cadenceSeconds: cadenceArg(input),
      source: 'tool',
    })

    return { result: text }
  }).catch(() => ({ deny: 'cc-progress: start_tracker failed. Go on with the task without the tracker.' }))

  on('tool.call', { tool: 'mcp__cc-progress__update_tracker' }, async ($, e) => {
    const input = toolInput(e)
    const tracker = await readTracker($)
    if (!tracker.running) {
      return { result: 'The tracker is not running. Call start_tracker first.' }
    }
    const goal = strArg(input, 'goal')
    const note = strArg(input, 'note')
    const model = modelArg(input)
    const cadence = cadenceArg(input)
    const after = await updateTracker($, t => ({
      ...t,
      goal: goal === undefined ? t.goal : truncate(oneLine(goal), MAX_GOAL),
      model: model ?? t.model,
      cadenceSeconds: cadence === undefined ? t.cadenceSeconds : clampCadence(cadence, t.cadenceSeconds),
      notes: note === undefined ? t.notes : [...t.notes, truncate(oneLine(note), 200)].slice(-MAX_NOTES),
    }))
    setCadence($, after.cadenceSeconds)

    return {
      result: `Tracker updated. Goal: ${after.goal}. Cadence ${after.cadenceSeconds} s, model ${after.model}.${note === undefined ? '' : ' Note added.'}`,
    }
  }).catch(() => ({ deny: 'cc-progress: update_tracker failed. Go on with the task.' }))

  on('tool.call', { tool: 'mcp__cc-progress__stop_tracker' }, async ($, e) => {
    const input = toolInput(e)
    const text = await stopTracker($, input.summary !== false)

    return { result: text }
  }).catch(() => {
    stopTimers()

    return { deny: 'cc-progress: stop_tracker failed; the timers are stopped.' }
  })

  // ---- collectors and command bars, on every other tool call

  on('tool.call', async ($, e, next) => {
    if (e.tool.startsWith(TOOL_PREFIX)) return next(e)
    try {
      await collectToolStart($, e)
      await noteToolStart($, e as Parameters<typeof noteToolStart>[1])
      // The store namespace and the daily cap are set before the first recipe read.
      if (e.tool === 'Bash') await configureRecipes($, { dailyLimit: opts.recipeDailyLimit, now: await $.clock.now() })
      await cmdStart($, e, { commandModel: opts.commandModel })
      if (e.tool === 'Agent') {
        sawAgentCall = true
        void maybeAutoStart($)
      }
    } catch {
      // A collector never breaks a call.
    }
    let r: Awaited<ReturnType<typeof next>>
    try {
      r = await next(e)
    } catch (err) {
      // The run threw (an abort): its command row must not stay as running.
      await cmdGone($, e)
      throw err
    }
    try {
      const { agentCall } = await collectToolResult($, e, r)
      await cmdEnd($, e, r)
      if (agentCall) sawAgentCall = true
      // Only an Agent call or a task write can start auto mode: any other call
      // would restart it at once on stale open tasks.
      if (agentCall || TASK_TOOLS.has(e.tool)) void maybeAutoStart($)
    } catch {
      // As above.
    }

    return r
  }).catch(($, e, next) => next(e))

  // ---- turns

  on('turn.start', async ($, e, next) => {
    try {
      const prompt = await collectTurnStart($, e)
      if (e.agentId === undefined) {
        void setMainStatus($, 'running')
        await ensureTimers($)
        // Only the person's prompt is a goal; a background task's note or a
        // reminder the engine writes is not, and does not re-arm auto mode.
        if (prompt !== undefined && isPersonPrompt(prompt)) {
          lastPrompt = truncate(oneLine(prompt), MAX_GOAL)
          // A new prompt from the person re-arms auto mode after a stop.
          isAutoArmed = true
          sawAgentCall = false
        }
      }
    } catch {
      // A collector never breaks a turn.
    }

    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    void collectStepUsage($, e.agentId, result?.usage ?? null)

    return result
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    await collectTurnComplete($, e, r)
    if (e.agentId === undefined) {
      await setMainStatus($, 'idle')
      // An auto run ends with the main loop's answer once nothing else works;
      // the summary call runs after the turn, not inside it.
      if (e.reason === 'answer') void maybeAutoStop($)
    }

    return r
  })

  // ---- the system prompt

  if (section !== '') {
    on('prompt.compose', async ($, e, next) => {
      const r = await next(e)

      return { sections: [...r.sections, { id: SECTION_ID, text: section, scope: 'session' as const }] }
    })
  }

  // ---- /progress

  on('command.run', { command: 'progress' }, async ($, e) => {
    const verb = e.args.trim().split(/\s+/)[0]?.toLowerCase() || 'open'
    switch (verb) {
      case 'start': {
        if (!e.presentation.isFullscreen) void showFullscreenHint($)
        const text = await startTracker($, {
          goal: lastPrompt === '' ? undefined : lastPrompt,
          source: 'command',
        })

        return { text }
      }
      case 'open': {
        const tracker = await readTracker($)
        if (!e.presentation.isFullscreen) void showFullscreenHint($)
        // The first open of a session starts the tracker (stats and views);
        // after a stop it only shows the pane with the final view (`start`
        // starts a new run).
        if (!tracker.running && tracker.startedAt === null) {
          const started = await startTracker($, {
            goal: lastPrompt === '' ? undefined : lastPrompt,
            source: 'command',
          })

          return { text: started }
        }
        const waits = await openPane($)
        if (waits !== '') return { text: `The progress pane waits: ${waits}` }

        return {
          text: tracker.running
            ? 'Progress pane opened.'
            : 'Progress pane opened. The tracker is stopped; type /progress start to start a new run.',
        }
      }
      case 'stop':
        return { text: await stopTracker($, true) }
      case 'refresh': {
        // A refresh is a paid model call: only for a running tracker.
        const tracker = await readTracker($)
        if (!tracker.running) {
          return { text: 'The tracker is not running, so there is nothing to refresh. Type /progress start to start a new run.' }
        }
        const outcome = await runTrackerTick($, { force: true })

        return { text: outcome === 'ok' ? 'Progress view refreshed.' : `Refresh: ${outcome}.` }
      }
      case 'wide':
      case 'compact': {
        const wide = verb === 'wide'
        const compact = opts.paneColumns
        await setWide($, wide, columnsFor(true, compact), compact)
        await persistWide($)

        return { text: wide ? 'Progress pane set wide (45%).' : `Progress pane set compact (${compact} columns).` }
      }
      default:
        return { text: 'Usage: /progress [start|open|stop|refresh|wide|compact]' }
    }
  }).catch(() => ({ text: 'cc-progress: /progress failed.' }))

  // The pane's own wide/compact Button flips the choice: save the new one at
  // once (no wait for the pane's write to land).
  on('ui.press', { requestId: 'cc-progress', element: 'wide-toggle' }, async ($, e, next) => {
    const before = await readTracker($).catch(() => null)
    const r = await next(e)
    if (before !== null) void saveWide($, !before.wide)

    return r
  })

  // ---- the pane

  on('ui.render', { component: 'Pane', requestId: 'cc-progress' }, async ($, e) => {
    if (e.viewport?.isFullscreen === false && !isHintScheduled) {
      isHintScheduled = true
      $.clock.after(0, () => {
        void showFullscreenHint($)
      })
    }
    const now = await $.clock.now()
    const card = await renderCommandsCard($, e, {
      maxRows: opts.maxCommandRows,
      columns: e.props.bodyColumns,
      now,
    })

    // The card is always drawn: 3 command lines, and the rows the other cards leave.
    return renderPane($, e, [card], { paneColumns: opts.paneColumns })
  })
}
