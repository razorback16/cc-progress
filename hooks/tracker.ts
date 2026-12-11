import type { EngineInterface, ModelEffort, ModelUsage, SessionMessage } from 'claude-code'

import type {
  ActivityLedger,
  AgentTable,
  CommandRow,
  FileLedger,
  Forecast,
  GenState,
  PhaseMark,
  SelfCost,
  TaskItem,
  TokenLedger,
  TrackerModel,
  TrackerState,
  UsageSnapshot,
} from '../types'
import { formatDuration, formatTokens, formatUsd, oneLine, relativeTime, truncate } from './format'
import {
  readActivity,
  readAgents,
  readCommands,
  readFiles,
  readForecast,
  readGen,
  readTasks,
  readTokens,
  readTracker,
  readUsage,
  updateGen,
} from './state'
import { parseGenReply } from './widgets'

// The tracker tick (plan §5): a session snapshot goes to one `$.model.complete`
// call, and the reply (typed widget JSON, plan §6) lands in the `gen` value.
// register.tsx calls `runTrackerTick` from the cadence timer (and on
// /progress refresh with `force`), and `runFinalSummary` from stop_tracker.
// Every `$` function here is a function declaration whose parameter is spelled
// `$` (loader rule) and none of them throws.

/** What the tracker needs of `$`. */
export type TrackerDollar = Pick<EngineInterface, 'state' | 'clock' | 'model' | 'session'>

/** A snapshot: `text` goes to the model; `stableKey` is hashed (no clock fields). */
export type Snapshot = { text: string; stableKey: string }

export type TickOutcome = 'skipped' | 'ok' | 'error'

export const MAX_SNAPSHOT_CHARS = 24_000
const MAX_MESSAGE_CHARS = 600
const MAX_MESSAGES = 3
const MAX_TOOL_CALLS = 40
const MAX_FILES = 15
const MAX_AGENTS = 20
const MAX_TASKS = 40
const MAX_PLAN = 30
const MAX_NOTES = 20
const MAX_COMMANDS = 8
const MAX_LINE = 200

/**
 * The thinking effort a tracker or recipe call asks for: `low` for haiku,
 * sonnet and opus (an alias or any full id that names them). Haiku thinks at
 * `medium` by default, and `low` is the least the request can ask for. Any
 * other model: none (its own default; leave the request's `effort` key out).
 */
export function effortFor(model: string): ModelEffort | undefined {
  const name = model.toLowerCase()
  if (name.includes('haiku') || name.includes('sonnet') || name.includes('opus')) return 'low'

  return undefined
}

export const TICK_MAX_TOKENS = 3500
export const TICK_TIMEOUT_MS = 45_000

/**
 * A claim older than this is stale (its worker was lost, or a reload dropped
 * the continuation that clears `inFlight`), so a new tick may take it over.
 */
export const STALE_CLAIM_MS = TICK_TIMEOUT_MS + 10_000

/** Calls in a row that may fail for one stable hash (the first try and 2 retries). */
export const MAX_FAILED_ATTEMPTS = 3

// ---------------------------------------------------------------- prompt

export const SCHEMA_PROMPT = `You are the progress analyst for a Claude Code session. A coding agent (the "main" loop, often with subagents) works on a goal. Each call gives you a SNAPSHOT of the session: goal, plan, notes, the task list, agents, recent tool calls, files changed, usage, the forecast, your PREVIOUS OUTPUT, and the last assistant messages. You write the progress view that a dashboard pane draws.

OUTPUT: exactly ONE JSON object, nothing else. No prose, no markdown, no comments before or after it. The object has this schema (TypeScript notation):

{
  "headline": string,            // what is happening NOW, one short sentence
  "phase": string,               // short phase name, e.g. "Exploring", "Implementing", "Testing", "Reviewing", "Done"
  "percent": number,             // 0..100, honest overall completion of the GOAL
  "etaMinutes": number | null,   // minutes until the goal is done; null when you cannot tell
  "confidence": { "level": "high" | "medium" | "low", "reason": string },   // is the run on track? reason: 8 words or fewer
  "decisions": string[],         // at most 3, each 8 words or fewer; [] when none
  "widgets": Widget[]            // at most 8, drawn in your order
}

type Widget =
  | { "type": "checklist", "title": string, "items": { "text": string, "state": "done" | "active" | "todo", "percent"?: number }[] }
  | { "type": "progress",  "label": string, "percent": number }
  | { "type": "timeline",  "items": { "at": string, "text": string }[] }
  | { "type": "callout",   "tone": "info" | "win" | "warn" | "risk", "text": string }
  | { "type": "kv",        "items": { "k": string, "v": string }[] }
  | { "type": "summary",   "done": string[], "next": string[], "text": string }

LIMITS: at most 8 widgets; at most 8 items in any list; every string at most 120 characters and one line. Longer content is cut, unknown widget types are dropped, and enum values outside the lists above fall back to defaults, so use the exact spellings.

GUIDANCE:
- EACH FACT IN ONE PLACE: the pane already shows the goal, the headline, elapsed time, cost, context, tokens, files changed and the tool-call count (Session card); the overall percent, the ETA, the phases with their times, your confidence and decisions, repeated failures, loops and risky actions such as rm -r or git push (Outlook card); and every running and finished shell command with its progress and time (Commands card). Claude Code itself shows the subagents and their work. Never repeat these in a widget, and never say the same thing in two widgets.
- headline: the ONE line that says the current activity, in plain words ("Agent 'auth' runs the test suite after fixing 2 failures"), not a restatement of the goal. No widget repeats it.
- phase: 1 to 3 words. Keep the same name while the work stays in that phase: the pane times each phase from when you first name it.
- percent: be honest. Base it on the task list and the plan when present, else on the evidence in the tool calls and messages. Do not jump back and forth; move it down only when new work is clearly found.
- etaMinutes: estimate from the elapsed time and the work left.
- confidence: from the evidence in the snapshot, is the run on track to reach the goal? "high": the work moves steadily and checks pass; "medium": some doubt (slow progress, an open question, a first failure); "low": stuck, repeated failures, or the goal looks out of reach. "reason": the main evidence in 8 words or fewer ("tests pass, steady pace", "same test fails three times").
- decisions: choices the agent made WITHOUT asking the person that the person may want to change ("chose SQLite over Postgres", "skipped the flaky e2e test"). Not facts, not progress, nothing another card shows. [] when there are none. Keep earlier decisions while they still hold.
- Prefer this set: one "checklist" of the main steps (from the task list or plan), and one "callout" for the most important risk ("risk"/"warn") or win ("win").
- checklist: the steps only. Do not add an overall percent to it: the Outlook card shows the percent and the time of each phase.
- callout: only a risk, win or fact that is NOT already in the headline, the phase, the plan, the checklist, your confidence or decisions, or the Outlook alerts. When you have nothing new, leave the callout out.
- Never add a widget that lists the agents or subagents.
- Use "timeline" for accomplished milestones, newest last, with relative times in "at" ("12m ago", "just now").
- Use "progress" only for a sub-goal with a measurable fraction (not the overall percent), "kv" for a few key facts that no card shows.
- Never put a shell command, a command's output or a recipe name in a widget: the Commands card already shows each command.
- Continuity: keep the structure and wording of your PREVIOUS OUTPUT stable where nothing changed, so the pane does not flicker. Change only what the new evidence changes.
- Never invent work that the snapshot does not show.

MODES: the first line of the user message is "MODE: tick" or "MODE: final".
- tick: the normal progress view, as above.
- final: the work has stopped. Set "phase" to "Done" (or "Stopped" when the goal is clearly not reached), "percent" to the honest final completion, "etaMinutes" to null. The "headline" is the one-line verdict. The widgets MUST start with one "summary" widget ("done": what was achieved, "next": open follow-ups, "text": "" because the headline is the verdict). Do NOT add a "kv" of totals: the Session card shows elapsed, tokens, cost, files and tool calls. A "callout" for a remaining risk is optional.

Reply with the JSON object only.`

/** The most phases the log keeps. */
export const MAX_PHASES = 12

/**
 * The phase log with `phase` added when it is new: a name that differs from
 * the last one (case and spaces aside). `Done` and `Stopped` end the run and
 * are not phases. Oldest first, at most 12.
 */
export const notePhase = (log: readonly PhaseMark[], phase: string, at: number): PhaseMark[] => {
  const name = oneLine(phase).trim()
  const key = name.toLowerCase()
  const last = log.at(-1)
  if (name === '' || key === 'done' || key === 'stopped' || last?.name.toLowerCase() === key) {
    return [...log]
  }

  return [...log, { name, at }].slice(-MAX_PHASES)
}

/** The line that opens a final-summary request (see SCHEMA_PROMPT's MODES). */
export const FINAL_INSTRUCTION =
  'MODE: final\nThe work has stopped. Write the final summary view: the verdict in "headline", then a "summary" widget first (done[], next[], text ""). No "kv" of totals: the Session card shows them.'

/** The line that opens a normal tick request. */
export const TICK_INSTRUCTION = 'MODE: tick'

// ---------------------------------------------------------------- prices

/** US dollars per million tokens. Cache writes cost 1.25x input, cache reads 0.1x input. */
export type ModelPrice = { input: number; output: number }

export const PRICES: Readonly<Record<TrackerModel, ModelPrice>> = {
  haiku: { input: 1, output: 5 },
  sonnet: { input: 3, output: 15 },
  opus: { input: 5, output: 25 },
}

/** The price of a model alias or full id (`claude-haiku-4-5`, ...); unknown → sonnet. */
export const priceOf = (model: string): ModelPrice => {
  const id = model.toLowerCase()
  if (id.includes('haiku')) {
    return PRICES.haiku
  }
  if (id.includes('opus')) {
    return PRICES.opus
  }

  return PRICES.sonnet
}

const count = (n: unknown): number =>
  typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0

/** What one call's usage cost in US dollars. */
export function costUsd(model: string, usage: ModelUsage): number {
  const price = priceOf(model)
  const perToken = (perMillion: number) => perMillion / 1_000_000

  return (
    count(usage.input_tokens) * perToken(price.input) +
    count(usage.output_tokens) * perToken(price.output) +
    count(usage.cache_creation_input_tokens) * perToken(price.input * 1.25) +
    count(usage.cache_read_input_tokens) * perToken(price.input * 0.1)
  )
}

/** `cost` with one more call of `usage` on `model` added. */
export const addSelfCost = (cost: SelfCost, model: string, usage: ModelUsage | null): SelfCost => ({
  calls: cost.calls + 1,
  tokens: {
    input: cost.tokens.input + count(usage?.input_tokens),
    output: cost.tokens.output + count(usage?.output_tokens),
    cacheRead: cost.tokens.cacheRead + count(usage?.cache_read_input_tokens),
    cacheWrite: cost.tokens.cacheWrite + count(usage?.cache_creation_input_tokens),
  },
  usd: cost.usd + (usage === null ? 0 : costUsd(model, usage)),
})

// ---------------------------------------------------------------- hash

/**
 * A fast, pure hash of a snapshot's stable key (FNV-1a, 32 bit, plus the
 * length): 8 hex digits, a dash, the length in base 36.
 */
export function hashSnapshot(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i += 1) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }

  return `${(h >>> 0).toString(16).padStart(8, '0')}-${s.length.toString(36)}`
}

// ---------------------------------------------------------------- snapshot

/** Everything the snapshot is built from; the pure part of buildSnapshot. */
export type SnapshotInput = {
  now: number
  tracker: TrackerState
  tasks: TaskItem[]
  agents: AgentTable
  activity: ActivityLedger
  files: FileLedger
  tokens: TokenLedger
  usage: UsageSnapshot
  forecast: Forecast
  gen: GenState
  /** The last main assistant texts, oldest first. */
  messages: string[]
  /** The running Bash commands (their recipe name and what), when known. */
  commands?: CommandRow[]
}

const line = (text: string, n = MAX_LINE): string => truncate(oneLine(text), n)

const taskMark = (status: TaskItem['status']): string =>
  status === 'completed' ? '[x]' : status === 'in_progress' ? '[>]' : '[ ]'

const sumTokens = (t: { input: number; output: number; cacheRead: number; cacheWrite: number }) =>
  t.input + t.output + t.cacheRead + t.cacheWrite

/**
 * The snapshot of `input`, pure. `text` holds every section (clock fields
 * too) and is capped at MAX_SNAPSHOT_CHARS; `stableKey` holds only what marks
 * real progress: goal, plan, notes, tasks, agents (no tokens), tool calls (no
 * times), files and messages. Elapsed time, usage, cost, forecast and the
 * previous output are left out of it, so a tick with no new work is skipped.
 */
export const composeSnapshot = (input: SnapshotInput): Snapshot => {
  const { now, tracker, tasks, agents, activity, files, tokens, usage, forecast, gen } = input
  const text: string[] = []
  const stable: string[] = []
  const both = (s: string) => {
    text.push(s)
    stable.push(s)
  }

  both(`GOAL: ${line(tracker.goal || '(not given)', 600)}`)
  if (tracker.startedAt !== null) {
    text.push(`ELAPSED: ${formatDuration(now - tracker.startedAt)} (tracker model ${tracker.model}, cadence ${tracker.cadenceSeconds}s)`)
  }

  if (tracker.plan.length > 0) {
    both('PLAN:')
    tracker.plan.slice(0, MAX_PLAN).forEach((step, i) => both(` ${i + 1}. ${line(step)}`))
  }
  if (tracker.notes.length > 0) {
    both('NOTES (newest last):')
    tracker.notes.slice(-MAX_NOTES).forEach(note => both(` - ${line(note)}`))
  }

  if (tasks.length > 0) {
    const done = tasks.filter(t => t.status === 'completed').length
    const active = tasks.filter(t => t.status === 'in_progress').length
    both(`TASKS (${done}/${tasks.length} done, ${active} active):`)
    tasks.slice(0, MAX_TASKS).forEach(t => both(` ${taskMark(t.status)} ${line(t.subject)}`))
    if (tasks.length > MAX_TASKS) {
      both(` +${tasks.length - MAX_TASKS} more`)
    }
  } else {
    both('TASKS: none')
  }

  const rows = Object.values(agents)
  if (rows.length > 0) {
    text.push(`AGENTS (${rows.length}):`)
    stable.push('AGENTS:')
    rows.slice(0, MAX_AGENTS).forEach(a => {
      const core = ` - ${line(a.name, 80)} (id ${a.id}) [${a.type}] ${a.status}` +
        (a.description ? ` | task: ${line(a.description, 80)}` : '') +
        (a.activity ? ` | doing: ${line(a.activity, 120)}` : '') +
        (a.lastJob ? ` | last job: ${line(a.lastJob, 160)}` : '')
      stable.push(core)
      const since = a.activityAt !== null ? ` (${relativeTime(a.activityAt, now)})` : ''
      text.push(`${core}${since} | tokens ${formatTokens(sumTokens(a.tokens))} | tool calls ${a.toolCalls}`)
    })
    if (rows.length > MAX_AGENTS) {
      both(` +${rows.length - MAX_AGENTS} more`)
    }
  }

  // Running commands by their recipe's name and what (not the raw text). Text
  // only: a command that starts or ends alone does not need a new view.
  const running = (input.commands ?? []).filter(c => typeof c.name === 'string' && c.name !== '')
  if (running.length > 0) {
    text.push(`COMMANDS RUNNING (${running.length}):`)
    running.slice(0, MAX_COMMANDS).forEach(c => {
      const who = agents[c.agentId]?.name ?? c.agentId
      const what = c.what !== '' ? ` — ${line(c.what, 60)}` : ''
      const progress = c.percent !== null ? ` ${Math.round(c.percent)}%` : ''
      const detail = (c.detail ?? '') !== '' ? ` ${line(c.detail ?? '', 30)}` : ''
      text.push(` - ${line(c.name, 30)}${what} [${line(who, 40)}]${progress}${detail} (${formatDuration(now - c.startedAt)})`)
    })
    if (running.length > MAX_COMMANDS) text.push(` +${running.length - MAX_COMMANDS} more`)
  }

  const recent = activity.recent.slice(-MAX_TOOL_CALLS)
  text.push(`TOOL CALLS: ${activity.toolCalls} total, ${activity.errors} errors. Last ${recent.length}, oldest first:`)
  stable.push(`TOOL CALLS: ${activity.toolCalls} ${activity.errors}`)
  recent.forEach(c => {
    const core = `${c.agentId} ${c.tool}${c.target ? ` ${line(c.target, 100)}` : ''}${c.isError ? ' !error' : ''}`
    stable.push(` - ${core}`)
    text.push(` - ${relativeTime(c.at, now)} ${core}`)
  })

  const paths = Object.entries(files.byPath)
  if (paths.length > 0) {
    both(`FILES CHANGED (${paths.length} files, +${files.added} -${files.removed}):`)
    paths
      .sort((a, b) => b[1].added + b[1].removed - (a[1].added + a[1].removed))
      .slice(0, MAX_FILES)
      .forEach(([path, f]) => both(` - ${line(path, 120)} +${f.added} -${f.removed} (${f.edits} edits)`))
    if (paths.length > MAX_FILES) {
      both(` +${paths.length - MAX_FILES} more files`)
    }
  }

  const usageParts = [
    `tokens ${formatTokens(sumTokens(tokens.total))} (in ${formatTokens(tokens.total.input)}, out ${formatTokens(tokens.total.output)}, cache read ${formatTokens(tokens.total.cacheRead)}, cache write ${formatTokens(tokens.total.cacheWrite)})`,
  ]
  if (usage.costUsd !== null) {
    usageParts.push(`session cost ${formatUsd(usage.costUsd)}`)
  }
  if (usage.contextPercent !== null) {
    usageParts.push(`context ${Math.round(usage.contextPercent)}%`)
  }
  usage.rateLimits.forEach(r => {
    usageParts.push(`${r.kind} ${Math.round(r.percentUsed)}% used${r.resetsAt !== null ? `, resets ${relativeTime(r.resetsAt, now)}` : ''}`)
  })
  text.push(`USAGE: ${usageParts.join('; ')}`)

  const forecastParts = [`burn ${formatTokens(forecast.burnPerMin)}/min`]
  if (forecast.taskPercent !== null) {
    forecastParts.push(`task-weighted completion ${Math.round(forecast.taskPercent)}%`)
  }
  if (forecast.etaMs !== null) {
    const left = forecast.etaAt === null ? forecast.etaMs : forecast.etaMs - (now - forecast.etaAt)
    forecastParts.push(
      left > 0
        ? `ETA ~${formatDuration(left)} (${forecast.etaSource ?? 'unknown'})`
        : `ETA overdue (${forecast.etaSource ?? 'unknown'})`,
    )
  } else if (forecast.isOverdue) {
    forecastParts.push('ETA overdue (the last estimate ran out)')
  }
  if (forecast.limitInMs !== null) {
    forecastParts.push(`5h limit in ~${formatDuration(forecast.limitInMs)}`)
  } else if (forecast.resetsFirst) {
    forecastParts.push('5h window resets before the limit')
  }
  text.push(`FORECAST: ${forecastParts.join('; ')}`)

  if (gen.gen !== null) {
    const g = gen.gen
    const age = gen.genAt !== null ? `, ${relativeTime(gen.genAt, now)}` : ''
    text.push(`PREVIOUS OUTPUT${age}: headline "${line(g.headline)}" | phase ${line(g.phase, 40)} | ${Math.round(g.percent)}% | eta ${g.etaMinutes === null ? 'null' : `${Math.round(g.etaMinutes)}m`} | confidence ${g.confidence === null ? 'none' : `${g.confidence.level} (${line(g.confidence.reason, 60)})`} | decisions ${g.decisions.length === 0 ? 'none' : g.decisions.map(d => `"${line(d, 60)}"`).join(', ')} | widgets ${g.widgets.map(w => w.type).join(', ') || 'none'}`)
  } else {
    text.push('PREVIOUS OUTPUT: none (first tick)')
  }

  if (input.messages.length > 0) {
    both('LAST MAIN ASSISTANT MESSAGES (oldest first):')
    input.messages.forEach((m, i) => both(` [${i + 1}] ${line(m, MAX_MESSAGE_CHARS)}`))
  }

  const joined = text.join('\n')

  return {
    text: joined.length > MAX_SNAPSHOT_CHARS ? `${joined.slice(0, MAX_SNAPSHOT_CHARS - 12)}\n[truncated]` : joined,
    stableKey: stable.join('\n'),
  }
}

/** The last MAX_MESSAGES main assistant texts, oldest first; [] when unreadable. */
async function lastAssistantTexts($: Pick<EngineInterface, 'session'>): Promise<string[]> {
  try {
    const all: SessionMessage[] = await $.session.messages()

    return all
      .filter(m => m.role === 'assistant' && m.text.trim() !== '')
      .slice(-MAX_MESSAGES)
      .map(m => m.text)
  } catch {
    return []
  }
}

/**
 * The snapshot the tracker sends: `{ text, stableKey }` (see composeSnapshot).
 * Hash `stableKey` with hashSnapshot to decide whether a tick is needed.
 */
export async function buildSnapshot($: TrackerDollar): Promise<Snapshot> {
  const [now, tracker, tasks, agents, activity, files, tokens, usage, forecast, gen, messages, commands] =
    await Promise.all([
      $.clock.now(),
      readTracker($),
      readTasks($),
      readAgents($),
      readActivity($),
      readFiles($),
      readTokens($),
      readUsage($),
      readForecast($),
      readGen($),
      lastAssistantTexts($),
      readCommands($),
    ])

  return composeSnapshot({ now, tracker, tasks, agents, activity, files, tokens, usage, forecast, gen, messages, commands })
}

// ---------------------------------------------------------------- quick key

/** What the quick change check is built from: cheap state reads only, no messages. */
export type QuickKeyInput = {
  tracker: TrackerState
  tasks: TaskItem[]
  agents: AgentTable
  activity: ActivityLedger
  files: FileLedger
  commands: CommandRow[]
}

/**
 * A cheap key of the state that marks new work: tool calls, the tasks and
 * their statuses, the agents' statuses, the notes, the files and the commands.
 * When it equals the key of the last snapshot that was sent (or skipped), a
 * tick is skipped before buildSnapshot reads the session messages.
 */
export const quickKey = (input: QuickKeyInput): string => {
  const { tracker, tasks, agents, activity, files, commands } = input
  const agentPart = Object.values(agents)
    .map(a => `${a.id}:${a.status}`)
    .sort()
    .join(',')

  return [
    `g${tracker.goal.length}`,
    `p${tracker.plan.length}`,
    `n${tracker.notes.length}:${tracker.notes.at(-1) ?? ''}`,
    `t${tasks.length}:${tasks.map(t => t.status[0]).join('')}`,
    `a${agentPart}`,
    `c${activity.toolCalls}/${activity.errors}`,
    `f${Object.keys(files.byPath).length}`,
    `b${commands.length}`,
  ].join('|')
}

async function readQuickKey($: Pick<EngineInterface, 'state'>): Promise<string> {
  const [tracker, tasks, agents, activity, files, commands] = await Promise.all([
    readTracker($),
    readTasks($),
    readAgents($),
    readActivity($),
    readFiles($),
    readCommands($),
  ])

  return quickKey({ tracker, tasks, agents, activity, files, commands })
}

// The quick key of the last snapshot that was hashed, with that hash. Module
// state: a reload starts empty, so its first tick builds a snapshot.
let lastQuick: { key: string; hash: string } | null = null

/** Forgets the last quick key (a test's fresh start). */
export const resetQuickKey = (): void => {
  lastQuick = null
}

/** True when `hash` needs no call: it is the last good one, or it failed MAX_FAILED_ATTEMPTS times. */
const isSettled = (g: GenState, hash: string): boolean =>
  g.lastHash === hash || (g.failHash === hash && g.failCount >= MAX_FAILED_ATTEMPTS)

/** True when a claim is held and still young enough to be live. */
export const isLiveClaim = (g: GenState, now: number): boolean =>
  g.inFlight && g.inFlightSince !== null && now - g.inFlightSince <= STALE_CLAIM_MS

// ---------------------------------------------------------------- tick

const errorText = (error: unknown): string => {
  const message = error instanceof Error ? error.message : String(error)

  return `tracker: ${truncate(oneLine(message), 80)}`
}

/**
 * One tracker tick. Skipped (no model call) while a live call is in flight,
 * when the quick key and the snapshot's stable hash equal the last ones, or
 * when this hash already failed MAX_FAILED_ATTEMPTS times (`force` skips only
 * the hash checks). A claim older than STALE_CLAIM_MS is taken over. On a good
 * reply the new view lands in `gen`; on a bad one the last good view stays and
 * `lastError` says why. Self-cost always grows by the call's usage, this
 * call's claim is always cleared, a result whose claim was reset or taken over is dropped (its cost still counts), and `nextAt` = now + cadence. Never throws.
 */
export async function runTrackerTick($: TrackerDollar, opts?: { force?: boolean }): Promise<TickOutcome> {
  return runCall($, { force: opts?.force === true, isFinal: false })
}

/**
 * The final summary: the same call in final mode, forced (no hash check, and
 * it runs even while a tick is in flight). Sets `isFinal` on success. Never
 * throws.
 */
export async function runFinalSummary($: TrackerDollar): Promise<void> {
  await runCall($, { force: true, isFinal: true })
}

async function runCall($: TrackerDollar, mode: { force: boolean; isFinal: boolean }): Promise<TickOutcome> {
  let isClaimed = false
  let claimAt = 0
  let model: string = 'sonnet'
  let cadenceMs = 60_000
  // Clears this call's own claim only: a newer call that took over a stale
  // claim (or the final summary) keeps its own.
  const release = (g: GenState): GenState =>
    g.inFlightSince === claimAt ? { ...g, inFlight: false, inFlightSince: null } : g
  try {
    const tracker = await readTracker($)
    model = tracker.model
    cadenceMs = Math.max(1, tracker.cadenceSeconds) * 1000

    // The cheap change check: nothing new since the last hashed snapshot.
    const quick = await readQuickKey($)
    if (!mode.force && lastQuick !== null && lastQuick.key === quick) {
      const held = lastQuick
      const g = await readGen($)
      if (isSettled(g, held.hash)) {
        const at = await $.clock.now()
        await updateGen($, x => ({ ...x, nextAt: at + cadenceMs }))

        return 'skipped'
      }
    }

    const snapshot = await buildSnapshot($)
    const hash = hashSnapshot(snapshot.stableKey)
    const startedAt = await $.clock.now()
    lastQuick = { key: quick, hash }

    // Claim the call inside the write, so two ticks cannot both start one.
    await updateGen($, g => {
      const isBusy = isLiveClaim(g, startedAt) && !mode.isFinal
      const isSame = !mode.force && isSettled(g, hash)
      if (isBusy || isSame) {
        isClaimed = false

        return { ...g, nextAt: startedAt + cadenceMs }
      }
      isClaimed = true
      claimAt = startedAt

      return { ...g, inFlight: true, inFlightSince: startedAt }
    })
    if (!isClaimed) {
      return 'skipped'
    }

    const prompt = `${mode.isFinal ? FINAL_INSTRUCTION : TICK_INSTRUCTION}\n\n${snapshot.text}`
    let usage: ModelUsage | null = null
    let error: string | null = null
    let reply: ReturnType<typeof parseGenReply> = null
    try {
      const effort = effortFor(model)
      const result = await $.model.complete({
        model,
        system: [{ text: SCHEMA_PROMPT, cache: true }],
        prompt,
        maxTokens: TICK_MAX_TOKENS,
        timeoutMs: TICK_TIMEOUT_MS,
        // A model with no known effort runs at its own default: the key is left out, never undefined.
        ...(effort === undefined ? {} : { effort }),
      })
      usage = result.usage
      if (result.isAnswered) {
        reply = parseGenReply(result.text)
        // An object with nothing to show (`{}`) is no view either.
        if (reply !== null && reply.headline === '' && reply.widgets.length === 0) {
          reply = null
        }
        if (reply === null) {
          error = 'tracker: bad reply'
        }
      } else if (result.reason === 'api-error') {
        error = `tracker: api error ${result.status ?? ''} ${result.error}`.replace(/\s+/g, ' ')
      } else {
        error = `tracker: ${result.reason}`
      }
    } catch (thrown) {
      error = errorText(thrown)
    }

    const doneAt = await $.clock.now()
    const good = reply
    let isOwner = true
    await updateGen($, g => {
      // The claim was reset (`/clear`, a new run) or taken over while the call
      // ran: the result belongs to an old run, so it is dropped. The cost was
      // paid, so it still counts; the newer claim and `nextAt` stay as they are.
      if (g.inFlightSince !== claimAt) {
        isOwner = false

        return { ...g, selfCost: addSelfCost(g.selfCost, model, usage) }
      }
      const next: GenState = {
        ...release(g),
        nextAt: doneAt + cadenceMs,
        selfCost: addSelfCost(g.selfCost, model, usage),
      }
      if (good === null) {
        const failCount = g.failHash === hash ? g.failCount + 1 : 1

        return { ...next, lastError: error ?? 'tracker: bad reply', failHash: hash, failCount }
      }
      // A tick that ends after the final summary must not replace it.
      if (g.isFinal && !mode.isFinal) {
        return next
      }

      return {
        ...next,
        gen: good,
        genAt: doneAt,
        phaseLog: notePhase(g.phaseLog, good.phase, doneAt),
        lastHash: hash,
        lastError: null,
        failHash: null,
        failCount: 0,
        isFinal: mode.isFinal ? true : g.isFinal,
      }
    })
    isClaimed = false
    if (!isOwner) {
      return 'skipped'
    }

    return good === null ? 'error' : 'ok'
  } catch (thrown) {
    try {
      const at = await $.clock.now().catch(() => 0)
      await updateGen($, g => ({
        ...(isClaimed ? release(g) : g),
        lastError: errorText(thrown),
        nextAt: at + cadenceMs,
      }))
      isClaimed = false
    } catch {
      // Nothing more to do: the state itself is unreachable.
    }

    return 'error'
  } finally {
    if (isClaimed) {
      try {
        await updateGen($, release)
      } catch {
        // State unreachable; the next session start resets it.
      }
    }
  }
}
