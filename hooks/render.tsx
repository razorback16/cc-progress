// The Pane's drawing (plan §7): airy cards, each a round-bordered Box with a
// title line. register.tsx hooks
//   on('ui.render', { component: 'Pane', requestId: PANE_ID },
//      ($, e) => renderPane($, e, extraCards, { paneColumns }))
// Every value comes through the state.ts accessors, so each read subscribes
// the pane and a later write draws it again. A render hook never writes: the
// one write here (toggleWide) runs from a Button's press.

import type {
  Elements,
  EngineInterface,
  Frozen,
  RenderElement,
  RenderInput,
} from 'claude-code'

import type {
  AgentRow,
  AgentRowStatus,
  CommandRow,
  AgentTable,
  ActivityLedger,
  CalloutWidget,
  ChecklistWidget,
  FileLedger,
  Forecast,
  Gen,
  GenState,
  KvWidget,
  MinuteBucket,
  SummaryWidget,
  TaskItem,
  TimelineWidget,
  TokenCounts,
  TokenLedger,
  TrackerState,
  UsageSnapshot,
  Widget,
  AgentsWidget,
  ProgressWidget,
} from '../types'

import {
  bar,
  clamp,
  formatDuration,
  formatPercent,
  formatTokens,
  formatUsd,
  oneLine,
  relativeTime,
  sparkline,
  truncate,
} from './format'
import {
  initialGen,
  readActivity,
  readAgents,
  readCommands,
  readFiles,
  readForecast,
  readGen,
  readNow,
  readTasks,
  readTokens,
  readTracker,
  readUsage,
  updateTracker,
} from './state'
import { STALE_CLAIM_MS } from './tracker'

/** The pane's id: `$.ui.open({ id: PANE_ID })` and the render matcher's `requestId`. */
export const PANE_ID = 'cc-progress'
export const PANE_TITLE = 'Progress'

/** The share of the terminal a wide pane asks for. */
export const WIDE_SHARE = 0.45

/**
 * The columns a wide pane asks for. The dock clamps the request to 45% of the
 * terminal, so a large number is always right, even when the draw saw no width.
 */
export const WIDE_REQUEST_COLUMNS = 10_000

/** Minutes of token buckets the sparkline draws. */
export const SPARK_MINUTES = 20

// ---------------------------------------------------------------- types

/** What a draw needs of `$`: the state reads, the element table, the clock. */
export type RenderDollar = Pick<EngineInterface, 'state' | 'ui' | 'clock'>

/** What the wide/compact toggle needs of `$`: the tracker write and `ui.open`. */
export type ToggleDollar = Pick<EngineInterface, 'state' | 'ui'>

/** The `ui.render` input of the Pane, on any surface. */
export type PaneRenderEvent = Frozen<RenderInput<'Pane'>>

/** The elements every drawing here uses; every surface's table has them. */
export type PaneElements = Pick<Elements['terminal'], 'Box' | 'Text' | 'Button'> & {
  /** The refresh mark a model-written card shows in its title line, and the line width. */
  refresh?: { mark: string; width: number }
}

/**
 * A card another module built (the Commands card): the tree alone, or the
 * tree with its height in rows for the fitting (EXTRA_CARD_ROWS when absent).
 */
export type ExtraCard = RenderElement | { tree: RenderElement; rows: number }

export type RenderOptions = {
  /** The compact pane's columns: the `paneColumns` option. */
  paneColumns: number
}

/** Rows assumed for an extra card that gives no height. */
export const EXTRA_CARD_ROWS = 5

/** Everything a draw reads, in one place: built by `renderPane`, pure below it. */
export type PaneData = {
  now: number
  tracker: TrackerState
  tokens: TokenLedger
  activity: ActivityLedger
  files: FileLedger
  agents: AgentTable
  tasks: TaskItem[]
  usage: UsageSnapshot
  forecast: Forecast
  gen: GenState
  /** The running commands (the Commands card shows them; the Team card does not repeat them). */
  commands?: CommandRow[]
}

/** The size of the room a draw has. */
export type PaneFrame = {
  /** Cells across the body. */
  columns: number
  /** Rows the body may show at once. */
  rows: number
  placement: 'dock' | 'inline'
  /** The terminal's columns, for the wide pane. */
  terminalColumns: number
}

// ---------------------------------------------------------------- pure helpers

/** Tokens a ledger counts as spent: cache reads left out, as the buckets do. */
export const tokenSum = (t: TokenCounts): number => t.input + t.output + t.cacheWrite

export type Glyph = { glyph: string; color?: string; dim: boolean }

/** The status mark of a model-written agent item. */
export const genStatusGlyph = (status: AgentsWidget['items'][number]['status']): Glyph => {
  switch (status) {
    case 'running':
      return { glyph: '●', color: 'success', dim: false }
    case 'done':
      return { glyph: '✓', dim: false }
    case 'blocked':
      return { glyph: '✗', color: 'error', dim: false }
    case 'idle':
    default:
      return { glyph: '◌', dim: true }
  }
}

/** The pie steps of the refresh mark, by the part of the cadence gone. */
export const REFRESH_PIES = ['○', '◔', '◑', '◕'] as const

/**
 * The subtle refresh mark of the model-written cards: a pie by the part of
 * the cadence gone and the time left (`◔ 42s`); `↻` while a model call runs;
 * `● due` once the next tick is due but no call has started; '' when the
 * tracker is stopped, the view is final, or no tick is planned.
 */
export const refreshMark = (
  gen: Pick<GenState, 'isFinal' | 'inFlight' | 'inFlightSince' | 'nextAt'>,
  tracker: Pick<TrackerState, 'running' | 'cadenceSeconds'>,
  now: number,
): string => {
  if (gen.isFinal || !tracker.running) return ''
  if (gen.inFlight && gen.inFlightSince !== null && now - gen.inFlightSince <= STALE_CLAIM_MS) return '↻'
  if (gen.nextAt === null) return ''
  const left = gen.nextAt - now
  if (left <= 0) return '● due'
  const cadence = Math.max(1, tracker.cadenceSeconds) * 1000
  const gone = clamp(1 - left / cadence, 0, 1)
  const pie = REFRESH_PIES[clamp(Math.floor(gone * REFRESH_PIES.length), 0, REFRESH_PIES.length - 1)]

  // Rounded as the footer's `next in`, so the two agree.
  return `${pie} ${formatDuration(left)}`
}

/** The most lines the Team card reserves; more agents fold into `+N more`. */
export const TEAM_CAP = 6

/** The model's status word for a live agent status. */
const teamStatus = (status: AgentRowStatus): AgentsWidget['items'][number]['status'] => {
  switch (status) {
    case 'running':
    case 'waiting':
      return 'running'
    case 'completed':
      return 'done'
    case 'failed':
    case 'killed':
      return 'blocked'
    default:
      return 'idle'
  }
}

/** The group of a live status in the Team card: running, then waiting, then idle, then done or failed. */
const statusRank = (status: AgentRowStatus): number =>
  status === 'running' ? 0 : status === 'waiting' || status === 'pending' ? 1 : status === 'idle' ? 2 : 3

/**
 * The agents the Team card lists, in order: running first, then waiting,
 * then idle, then done or failed; in a group "main" first, then by startedAt
 * (unknown last), then id. "main" is listed while it works (running or
 * waiting) or when it is the only agent.
 */
const agentOrder = (agents: AgentTable): AgentRow[] => {
  const all = Object.values(agents)
  const isBusy = (a: AgentRow) => a.status === 'running' || a.status === 'waiting'
  const rows = all.length <= 1 ? all : all.filter(a => a.id !== 'main' || isBusy(a))

  return rows.sort((a, b) => {
    const ra = statusRank(a.status)
    const rb = statusRank(b.status)
    if (ra !== rb) return ra - rb
    if (a.id === 'main' || b.id === 'main') return a.id === 'main' ? -1 : 1
    const sa = a.startedAt ?? Number.POSITIVE_INFINITY
    const sb = b.startedAt ?? Number.POSITIVE_INFINITY
    if (sa !== sb) return sa < sb ? -1 : 1

    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
  })
}

/** The name a live agent shows: its description; its type while only its id is known. */
const agentName = (a: AgentRow): string =>
  a.name !== '' && (a.name !== a.id || a.id === 'main') ? a.name : a.type !== '' ? a.type : 'agent'

/** A path's last two parts: `hooks/render.tsx`. */
const shortPath = (path: string): string => path.split('/').filter(p => p !== '').slice(-2).join('/')

/**
 * A live tool label (collectors' toolLabel) as the Team card says it, or ''
 * for a fact another card shows or a tool it does not know. Only file work
 * (`Edit hooks/render.tsx`), searches (`Search for "token"`), web reads
 * (`Fetch example.com`) and spawning (`Start a subagent`; the subagents are
 * rows of their own) show. Bash shows nothing: the Commands card has each
 * command, its recipe name and what. A task (TaskCreate) is the Plan card's.
 */
export const teamActivity = (label: string): string => {
  const m = /^(\S+)(?::)?(?: (.*))?$/.exec(oneLine(label))
  if (m === null) return ''
  const tool = m[1] as string
  const rest = (m[2] ?? '').trim()
  switch (tool) {
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'Read':
    case 'NotebookEdit':
      return rest === '' ? '' : `${tool === 'MultiEdit' ? 'Edit' : tool} ${shortPath(rest)}`
    case 'Grep':
    case 'Glob':
      return rest === '' ? '' : `Search for ${rest}`
    case 'WebFetch': {
      const host = /^[a-z]+:\/\/([^/\s]+)/i.exec(rest)?.[1] ?? ''
      return host === '' ? '' : `Fetch ${host}`
    }
    case 'WebSearch':
      return rest === '' ? '' : `Search the web for "${rest}"`
    case 'Agent':
    case 'Agent:':
      return 'Start a subagent'
    default:
      return ''
  }
}

/**
 * True when `text` says a fact another card shows: a running command's text
 * (or a Bash tool label), its recipe name or what (Commands card), or the
 * Session headline. Compared as match keys; a command text inside it counts.
 */
const isShownElsewhere = (text: string, commands: readonly CommandRow[], headline: string): boolean => {
  const key = matchKey(text)
  if (key === '' || /^(bash\b|\$ )/.test(key)) return true
  if (headline !== '' && key === matchKey(headline)) return true

  return commands.some(c => {
    const cmd = matchKey(c.command).slice(0, 40)
    return (
      (cmd.length >= 4 && key.includes(cmd)) ||
      (c.what !== '' && key === matchKey(c.what)) ||
      (c.name !== '' && key === matchKey(c.name))
    )
  })
}

/** One line of text as a match key: one line, trimmed, lower case, no trailing `…`. */
const matchKey = (text: string): string => oneLine(text).trim().replace(/…$/, '').trim().toLowerCase()

type ModelItem = AgentsWidget['items'][number]

/**
 * The model's item for each live agent, by agent id. Strict: an item with an
 * `id` matches only the agent with that exact id; an item without one matches
 * by name (or id) only when exactly one live agent has it (the snapshot cuts
 * names to 80 chars, so the cut name counts too). Each item matches at most
 * one agent, and each agent takes the first item that matches it. An item
 * that matches no live agent is dropped.
 */
export const matchModelItems = (items: readonly ModelItem[], agents: readonly AgentRow[]): Map<string, ModelItem> => {
  const out = new Map<string, ModelItem>()
  const keysOf = (a: AgentRow) => new Set([matchKey(a.name), matchKey(truncate(oneLine(a.name), 80)), matchKey(a.id)])
  for (const item of items) {
    const id = item.id?.trim() ?? ''
    let found: AgentRow | undefined
    if (id !== '') {
      found = agents.find(a => a.id === id)
    } else {
      const key = matchKey(item.name)
      const hits = key === '' ? [] : agents.filter(a => keysOf(a).has(key))
      found = hits.length === 1 ? hits[0] : undefined
    }
    if (found !== undefined && !out.has(found.id)) out.set(found.id, item)
  }

  return out
}

/** The Team card's rows, which of them show the model's text, and the dim text on the right of each. */
export type TeamRows = { widget: AgentsWidget; fromModel: boolean[]; asides: string[] }

const isBusyStatus = (status: AgentRowStatus): boolean => status === 'running' || status === 'waiting'

/**
 * The Team card's rows. Which agents and their status always come from the
 * live agent table (agentOrder), so the list matches what really runs. Each
 * row's task text says what the agent works on, never a fact another card
 * shows (isShownElsewhere), never the agent's name. The first that is left:
 * a) the model's text for the agent (matchModelItems), while its status
 *    agrees with the live one (a text written for a running agent is old
 *    once it is done);
 * b) the Agent call's description, when it is more than the name;
 * c) while it runs, its live activity when no other card shows it
 *    (teamActivity: file work, searches, web reads; never Bash);
 * d) its last finished job (`done: …` while it runs again; a leading
 *    "Completed." dropped; none for a done agent in a final view with a
 *    summary, whose done list has the results), or nothing.
 * The dim text on the right: while it runs, its elapsed time (main: none,
 * the Session card has it) and tokens (main: only when subagents exist);
 * when done or failed, its run time. Just "main" (idle) when no agent is
 * known yet. `commands` are the rows the Commands card shows.
 */
export const teamRows = (
  data: Pick<PaneData, 'gen' | 'agents'> & { now?: number },
  commands: readonly CommandRow[] = [],
): TeamRows => {
  const rows = agentOrder(data.agents)
  const gen = data.gen.gen
  const headline = gen?.headline ?? ''
  const written = gen?.widgets.find((w): w is AgentsWidget => w.type === 'agents')
  const matched = written === undefined ? new Map<string, ModelItem>() : matchModelItems(written.items, rows)
  const hasSubagents = Object.keys(data.agents).some(id => id !== 'main')
  const finalSummary = data.gen.isFinal && gen?.widgets.some(w => w.type === 'summary') === true
  const fromModel: boolean[] = []
  const asides: string[] = []
  const items = rows.map(a => {
    const status = teamStatus(a.status)
    const name = agentName(a)
    const usable = (text: string | undefined): text is string =>
      text !== undefined &&
      text !== '' &&
      matchKey(text) !== matchKey(name) &&
      !isShownElsewhere(text, commands, headline)
    const model = matched.get(a.id)
    const modelText = model !== undefined && model.status === status ? model.doing : undefined
    const busy = isBusyStatus(a.status)
    // The ✓ says it is done: a leading "Completed." goes. A final summary's
    // done list says the results: a done agent's last job is not said again.
    const lastJob = a.lastJob.replace(/^(completed|complete|done|finished|success(fully)?)\b[.:!,]?\s*/i, '')
    const job = lastJob === '' || (!busy && finalSummary) ? '' : busy ? `done: ${lastJob}` : lastJob
    const candidates: { text: string | undefined; isModel: boolean }[] = [
      { text: modelText, isModel: true },
      { text: a.description, isModel: false },
      { text: busy ? teamActivity(a.activity) : '', isModel: false },
      { text: job, isModel: false },
    ]
    const pick = candidates.find(c => usable(c.text))
    fromModel.push(pick?.isModel === true)
    asides.push(teamAside(a, data.now, hasSubagents))

    return { name, doing: pick?.text ?? '', status }
  })
  if (items.length === 0) {
    return { widget: { type: 'agents', items: [{ name: 'main', doing: '', status: 'idle' }] }, fromModel: [false], asides: [''] }
  }

  return { widget: { type: 'agents', items }, fromModel, asides }
}

/** A Team row's dim right side: `0:42 · 41k` while it runs, the run time when it is over. */
const teamAside = (a: AgentRow, now: number | undefined, hasSubagents: boolean): string => {
  const isMain = a.id === 'main'
  const over = a.status === 'completed' || a.status === 'failed' || a.status === 'killed'
  if (over) {
    return a.startedAt !== null && a.finishedAt !== null && a.finishedAt >= a.startedAt
      ? formatDuration(a.finishedAt - a.startedAt)
      : ''
  }
  const parts: string[] = []
  if (!isMain && now !== undefined && a.startedAt !== null) parts.push(formatDuration(Math.max(0, now - a.startedAt), 'clock'))
  const spent = tokenSum(a.tokens)
  if (spent > 0 && (!isMain || hasSubagents)) parts.push(formatTokens(spent))

  return parts.join(' · ')
}

/** The Team card's items from the live agent data alone. */
export const liveTeam = (agents: AgentTable): AgentsWidget => teamRows({ gen: initialGen, agents }).widget

/**
 * The lines the Team card reserves: one for each agent of the run (the live
 * table only grows during a run), at least one, at most TEAM_CAP. A reply
 * with fewer items pads the rest blank; one with more folds into `+N more`.
 */
export const teamLines = (agents: AgentTable): number =>
  clamp(Object.keys(agents).length, 1, TEAM_CAP)

/** The last `n` minutes of a bucket ring as counts, oldest first, gaps as 0. */
export const bucketSeries = (
  buckets: readonly MinuteBucket[],
  nowMinute: number,
  n: number,
): number[] => {
  const byMinute = new Map<number, number>()
  for (const b of buckets) byMinute.set(b.minute, (byMinute.get(b.minute) ?? 0) + b.count)
  const out: number[] = []
  for (let m = nowMinute - n + 1; m <= nowMinute; m += 1) out.push(byMinute.get(m) ?? 0)

  return out
}

/** The theme color of a meter at `percent` used: success, then warning past 60, error past 85. */
export const levelColor = (percent: number): string =>
  percent >= 85 ? 'error' : percent >= 60 ? 'warning' : 'success'

/** The theme color of a callout tone. */
export const toneColor = (tone: CalloutWidget['tone']): string => {
  switch (tone) {
    case 'win':
      return 'success'
    case 'warn':
      return 'warning'
    case 'risk':
      return 'error'
    case 'info':
    default:
      return 'suggestion'
  }
}

/** The pane's columns for the wide or compact choice. */
export const paneColumnsFor = (
  wide: boolean,
  terminalColumns: number,
  paneColumns: number,
): number => (wide ? Math.max(1, Math.floor(terminalColumns * WIDE_SHARE)) : paneColumns)

/** Text rows `text` takes at `width` cells (at least 1). */
export const textRows = (text: string, width: number): number =>
  Math.max(1, Math.ceil(Array.from(text).length / Math.max(1, width)))

/** Rows a card takes: its border (2), its title (1) and its body. */
export const cardRows = (bodyRows: number): number => 3 + bodyRows

/** The rows of one gen card, its gap included: whole, and shrunk as far as it goes. */
export type GenFit = {
  /** Rows the whole card takes. */
  rows: number
  /** Rows its smallest readable form takes (title and one item); `rows` when it cannot shrink. */
  minRows: number
}

export type LayoutInput = {
  /** Rows the body may show. */
  budget: number
  /** Rows that always draw (Session, extra cards, footer), gaps included. */
  fixedRows: number
  /** Each gen card's rows, in drawing order. */
  genRows: readonly GenFit[]
}

export type LayoutPlan = {
  /**
   * The rows given to each gen card, in drawing order: its `rows` when it is
   * whole, less when it is shrunk to fit, null when it is not drawn.
   */
  rows: (number | null)[]
}

/**
 * What fits: all the room after the fixed rows goes to the gen cards (the
 * model's view, its Team card included), in the model's order. A card that
 * fits is drawn whole. One that does not is shrunk to the room left when its
 * smallest form fits; else it is skipped and the cards after it still get
 * their turn.
 */
export const layoutBudget = (input: LayoutInput): LayoutPlan => {
  const { budget, fixedRows, genRows } = input
  let left = budget - fixedRows
  const rows = genRows.map(fit => {
    const given = fit.rows <= left ? fit.rows : fit.minRows <= left ? left : null
    if (given !== null) left -= given

    return given
  })

  return { rows }
}

/**
 * The items a shrunk list keeps: `max` in a row (one at the least), placed
 * so the `focus` item shows (one item before it as context when there is
 * room). `hidden` is how many the `+N more` line counts.
 */
export const listWindow = (
  count: number,
  max: number,
  focus: number,
): { start: number; end: number; hidden: number } => {
  const keep = Math.min(count, Math.max(1, max))
  const lead = keep > 1 ? 1 : 0
  const start = clamp(focus - lead, 0, count - keep)

  return { start, end: start + keep, hidden: count - keep }
}

/** The widgets in drawing order: a final view puts its summary first. */
export const widgetOrder = (gen: Gen, isFinal: boolean): Widget[] => {
  if (!isFinal) {
    return [...gen.widgets]
  }
  const summaries = gen.widgets.filter(w => w.type === 'summary')
  const rest = gen.widgets.filter(w => w.type !== 'summary')

  return [...summaries, ...rest]
}

/** kv keys for facts the Session or Team card already shows. */
const SESSION_FACT_KEYS =
  /^(elapsed|time|duration|run ?time|tokens?|tokens used|cost|spend|files?|files changed|changed files|tool calls?|calls|agents?|subagents?|context)$/i

/** True when two texts say the same: equal match keys, or one holds the other (10 chars or more). */
const sameFact = (a: string, b: string): boolean => {
  const ka = matchKey(a)
  const kb = matchKey(b)
  if (ka === '' || kb === '') return false

  return ka === kb || (ka.length >= 10 && kb.length >= 10 && (ka.includes(kb) || kb.includes(ka)))
}

/**
 * The gen widgets the pane draws below the Team card, each fact in one card
 * (widgetOrder, the agents widget left out, as it is the Team card's text):
 * - a kv item for a fact the Session or Team card shows (elapsed, tokens,
 *   cost, files, tool calls, agents) goes; an empty kv goes;
 * - a callout that says the headline, the phase or a checklist item again goes;
 * - a final view with a summary drops the checklist (the summary's done list
 *   says it).
 */
export const dedupeWidgets = (gen: Gen, isFinal: boolean): Widget[] => {
  const all = widgetOrder(gen, isFinal).filter(w => w.type !== 'agents')
  const steps = all.flatMap(w => (w.type === 'checklist' ? w.items.map(i => i.text) : []))
  const hasSummary = all.some(w => w.type === 'summary')
  const out: Widget[] = []
  for (const w of all) {
    if (w.type === 'kv') {
      const items = w.items.filter(i => !SESSION_FACT_KEYS.test(i.k.trim()))
      if (items.length > 0) out.push({ ...w, items })
    } else if (w.type === 'callout') {
      if (![gen.headline, gen.phase, ...steps].some(t => sameFact(t, w.text))) out.push(w)
    } else if (w.type === 'checklist' && isFinal && hasSummary) {
      continue
    } else {
      out.push(w)
    }
  }

  return out
}

/** A label padded to `width` cells, for the label column of the stat rows. */
const pad = (text: string, width: number): string =>
  text + ' '.repeat(Math.max(0, width - Array.from(text).length))

/** Every label of the Session card's stat and meter rows. */
export const SESSION_LABELS = ['progress', 'done', 'elapsed', 'context', 'limits', 'tokens', 'files'] as const

/** The label column: the longest label and at least one space after it. */
export const LABEL = Math.max(...SESSION_LABELS.map(l => l.length)) + 1

/** What the Session card says for the ETA. */
export type EtaView = {
  /** `~4m`, `overdue`, or null when there is no estimate (or the run ended). */
  text: string | null
  /** Where the estimate came from (`blend`, `tasks`, `model`); '' when none. */
  tag: string
  isOverdue: boolean
}

/**
 * The ETA as a countdown at `now`: the forecast's etaMs less the time since
 * it was computed (etaAt), else the model's etaMinutes less the time since its
 * view landed. A countdown that ran out, or a forecast marked isOverdue, says
 * `overdue` (never `~0s`). Nothing after the run ended.
 */
export const etaView = (data: Pick<PaneData, 'now' | 'tracker' | 'forecast' | 'gen'>): EtaView => {
  const { now, tracker, forecast, gen } = data
  const none: EtaView = { text: null, tag: '', isOverdue: false }
  if (gen.isFinal || tracker.stoppedAt !== null) {
    return none
  }
  const countdown = (ms: number, tag: string): EtaView =>
    ms > 0
      ? { text: `~${formatDuration(ms)}`, tag, isOverdue: false }
      : { text: 'overdue', tag, isOverdue: true }
  if (forecast.etaMs !== null) {
    const since = forecast.etaAt === null ? 0 : Math.max(0, now - forecast.etaAt)

    return countdown(forecast.etaMs - since, forecast.etaSource ?? '')
  }
  if (forecast.isOverdue) {
    return { text: 'overdue', tag: '', isOverdue: true }
  }
  const minutes = gen.gen?.etaMinutes
  if (minutes !== null && minutes !== undefined) {
    const since = gen.genAt === null ? 0 : Math.max(0, now - gen.genAt)

    return countdown(minutes * 60_000 - since, 'model')
  }

  return none
}

// ---------------------------------------------------------------- $ functions

/**
 * Draws the pane. `extraCards` (the Commands card) go after the Session card;
 * `opts.paneColumns` is the compact width the toggle returns to.
 */
export async function renderPane(
  $: RenderDollar,
  e: PaneRenderEvent,
  extraCards: readonly ExtraCard[] = [],
  opts: RenderOptions = { paneColumns: 56 },
): Promise<RenderElement> {
  const el = $.ui.resolve(e) as PaneElements
  const [nowRead, tracker, tokens, activity, files, agents, tasks, usage, forecast, gen, commands] =
    await Promise.all([
      readNow($),
      readTracker($),
      readTokens($),
      readActivity($),
      readFiles($),
      readAgents($),
      readTasks($),
      readUsage($),
      readForecast($),
      readGen($),
      readCommands($),
    ])
  const now = nowRead > 0 ? nowRead : await $.clock.now()
  const props = e.props
  const frame: PaneFrame = {
    columns: Math.max(16, props.bodyColumns),
    rows: Math.max(8, props.scroll?.bodyRows ?? (e.viewport?.rows ?? 40) - 4),
    placement: props.placement,
    terminalColumns: e.viewport?.columns ?? Math.max(opts.paneColumns, props.bodyColumns),
  }
  const data: PaneData = {
    now,
    tracker,
    tokens,
    activity,
    files,
    agents,
    tasks,
    usage,
    forecast,
    gen,
    commands,
  }
  const wideColumns = WIDE_REQUEST_COLUMNS
  const compactColumns = opts.paneColumns
  const onToggle = () => {
    void toggleWide($, wideColumns, compactColumns)
  }

  return drawPane(el, data, frame, extraCards, onToggle)
}

/**
 * Flips the wide/compact choice and opens the pane again at the new width.
 * The widths are numbers the draw captured, never the render input.
 * Resolves to the new choice (true is wide).
 */
export async function toggleWide(
  $: ToggleDollar,
  wideColumns: number,
  compactColumns: number,
): Promise<boolean> {
  const next = await updateTracker($, t => ({ ...t, wide: !t.wide }))
  await $.ui.open({
    id: PANE_ID,
    title: PANE_TITLE,
    columns: next.wide ? wideColumns : compactColumns,
  })

  return next.wide
}

/** Sets the wide/compact choice (`/progress wide|compact`) and opens the pane at that width. */
export async function setWide(
  $: ToggleDollar,
  wide: boolean,
  wideColumns: number,
  compactColumns: number,
): Promise<boolean> {
  const next = await updateTracker($, t => ({ ...t, wide }))
  await $.ui.open({
    id: PANE_ID,
    title: PANE_TITLE,
    columns: next.wide ? wideColumns : compactColumns,
  })

  return next.wide
}

// ---------------------------------------------------------------- drawing

type Card = { tree: RenderElement; rows: number }

/** The whole pane from what was read: pure, so a test draws it with any table. */
export const drawPane = (
  el: PaneElements,
  data: PaneData,
  frame: PaneFrame,
  extraCards: readonly ExtraCard[] = [],
  onToggle: () => void = () => {},
): RenderElement => {
  const { Box } = el
  const inner = Math.max(8, frame.columns - 4)
  const isIdle = !data.tracker.running && data.gen.gen === null && data.tracker.startedAt === null
  const inline = frame.placement === 'inline'
  // No gap rows: the round borders part the cards, and the rows go to the gen cards.
  const gap = 0

  if (isIdle) {
    const idle = idleCard(el, inner)
    const footer = inline ? null : footerRow(el, data, inner, onToggle)

    return (
      <Box flexDirection="column" width={frame.columns} gap={gap}>
        {idle.tree}
        {footer?.tree}
      </Box>
    )
  }

  const session = sessionCard(el, data, inner, inline)
  const extras: Card[] = extraCards.map(card =>
    isCardWithRows(card) ? card : { tree: card, rows: EXTRA_CARD_ROWS },
  )
  const footer = inline ? null : footerRow(el, data, inner, onToggle)
  // Session, Team and Commands (an extra card) are always drawn, each at a
  // fixed height for the run. The Team card shrinks only when the pane is too
  // short for it; the other gen cards take the rows left (the model's agents
  // widget is the Team card, never one more card).
  const fixedRows =
    session.rows + gap + extras.reduce((sum, c) => sum + c.rows + gap, 0) + (footer?.rows ?? 0)
  // The model-written cards show when the next view comes; the Team card only
  // while a row it shows has the model's text.
  const genEl: PaneElements = { ...el, refresh: { mark: refreshMark(data.gen, data.tracker, data.now), width: inner } }
  const team = teamCardFor({ el, genEl }, teamRows(data, data.commands), inner, teamLines(data.agents), {
    budget: frame.rows,
    fixedRows,
    gap,
  })
  const widgets = data.gen.gen === null ? [] : dedupeWidgets(data.gen.gen, data.gen.isFinal)
  const shownGen = fitGenCards(genEl, widgets, inner, data.gen.isFinal, {
    budget: frame.rows,
    fixedRows: fixedRows + team.rows + gap,
    gap,
  })
  // A final view keeps its summary (the first card) even where it overflows.
  const first = widgets[0]
  if (!inline && data.gen.isFinal && shownGen.length === 0 && first !== undefined) {
    shownGen.push({ ...widgetCard(genEl, first, inner, true), w: first })
  }
  // Each fact in one card: the Plan card's active step is the phase, and the
  // cards' timers say when the next view comes. Same rows, so redrawn here.
  const hasActiveStep = shownGen.some(c => c.w.type === 'checklist' && c.w.items.some(i => i.state === 'active'))
  const sessionShown = hasActiveStep ? sessionCard(el, data, inner, inline, { hidePhase: true }) : session
  const timerShown = shownGen.length > 0 || team.showsModel
  const footerShown = inline ? null : footerRow(el, data, inner, onToggle, timerShown)

  return (
    <Box flexDirection="column" width={frame.columns} gap={gap}>
      {sessionShown.tree}
      {extras.map(c => c.tree)}
      {team.tree}
      {shownGen.map(c => c.tree)}
      {footerShown?.tree}
    </Box>
  )
}

/**
 * The Team card at its reserved `lines`, or fewer when the pane is too short
 * (at least its title and one line, with `+N more` when agents are hidden).
 * It is always drawn, even where its smallest form overflows.
 */
const teamCardFor = (
  els: { el: PaneElements; genEl: PaneElements },
  team: TeamRows,
  inner: number,
  lines: number,
  room: { budget: number; fixedRows: number; gap: number },
): Card & { showsModel: boolean } => {
  const { budget, fixedRows, gap } = room
  const wantLines = Math.max(1, lines)
  const minLines = Math.min(wantLines, 2)
  const plan = layoutBudget({
    budget,
    fixedRows,
    genRows: [{ rows: cardRows(wantLines) + gap, minRows: cardRows(minLines) + gap }],
  })
  const given = plan.rows[0] ?? cardRows(minLines) + gap
  const shown = given - gap - 3
  // Fewer lines than items: the last line is `+N more`.
  const w = team.widget
  const maxItems = w.items.length <= shown ? w.items.length : Math.max(1, shown - 1)
  const showsModel = team.fromModel.slice(0, maxItems).some(Boolean)

  return { ...teamListCard(showsModel ? els.genEl : els.el, team, inner, maxItems, shown), showsModel }
}

/**
 * The gen cards that fit `room` (layoutBudget), in the model's order: whole,
 * shrunk to the rows they were given, or left out.
 */
const fitGenCards = (
  el: PaneElements,
  widgets: readonly Widget[],
  inner: number,
  isFinal: boolean,
  room: { budget: number; fixedRows: number; gap: number },
): (Card & { w: Widget })[] => {
  const { budget, fixedRows, gap } = room
  const whole = widgets.map(w => ({ w, card: widgetCard(el, w, inner, isFinal) }))
  const plan = layoutBudget({
    budget,
    fixedRows,
    genRows: whole.map(({ w, card: c }) => ({
      rows: c.rows + gap,
      // A list of 2 or more items shrinks to its title, one item and `+N more`.
      minRows: listItems(w) >= 2 ? cardRows(2) + gap : c.rows + gap,
    })),
  })
  const shown: (Card & { w: Widget })[] = []
  plan.rows.forEach((given, i) => {
    const held = whole[i]
    if (given === null || held === undefined) return
    // Shrunk: the body has `given - gap - 3` rows, one of them the `+N more` line.
    const c = given >= held.card.rows + gap ? held.card : widgetCard(el, held.w, inner, isFinal, given - gap - 4)
    shown.push({ ...c, w: held.w })
  })

  return shown
}

const isCardWithRows = (card: ExtraCard): card is { tree: RenderElement; rows: number } =>
  typeof card === 'object' &&
  card !== null &&
  'tree' in card &&
  'rows' in card &&
  typeof (card as { rows: unknown }).rows === 'number'

/** One airy card: a round border, a title line, the body. */
const card = (
  el: PaneElements,
  title: string,
  body: RenderElement[],
  options: { borderColor?: string; titleColor?: string; aside?: string } = {},
): RenderElement => {
  const { Box, Text } = el
  // The refresh mark goes after the aside; it drops first when the line is too narrow.
  const own = options.aside ?? ''
  const mark = el.refresh?.mark ?? ''
  const withMark = [own, mark].filter(p => p !== '').join(' · ')
  const fits = el.refresh !== undefined && textWidth(title) + 1 + textWidth(withMark) <= el.refresh.width
  const aside = mark !== '' && fits ? withMark : own

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={options.borderColor ?? 'inactive'}
      paddingX={1}
    >
      <Box flexDirection="row" justifyContent="space-between">
        <Text weight="bold" color={options.titleColor ?? 'claude'}>
          {title}
        </Text>
        {aside !== '' && <Text dimColor>{aside}</Text>}
      </Box>
      {body}
    </Box>
  )
}

const idleCard = (el: PaneElements, inner: number): Card => {
  const { Text } = el
  const lines = [
    'The tracker is idle.',
    'Start it with the start_tracker tool, or type /progress open.',
  ]
  const body = [
    <Text>{lines[0]}</Text>,
    <Text dimColor>{lines[1]}</Text>,
  ]

  return {
    tree: card(el, PANE_TITLE, body),
    rows: cardRows(lines.reduce((sum, l) => sum + textRows(l, inner), 0)),
  }
}

/** A labelled meter row: `label ▓▓▓░░░ 42% suffix`. */
const meterRow = (
  el: PaneElements,
  label: string,
  percent: number | null,
  suffix: string,
  inner: number,
  color?: string,
): RenderElement => {
  const { Text } = el
  const tail = percent === null ? '—' : formatPercent(percent)
  const tailText = suffix === '' ? ` ${tail}` : ` ${tail} ${suffix}`
  const width = clamp(inner - LABEL - Array.from(tailText).length, 4, 30)
  const p = percent ?? 0

  return (
    <Text wrap="truncate-end">
      <Text dimColor>{pad(label, LABEL)}</Text>
      <Text color={percent === null ? 'inactive' : (color ?? levelColor(p))}>{bar(p, width)}</Text>
      <Text>{` ${tail}`}</Text>
      {suffix !== '' && <Text dimColor>{` ${suffix}`}</Text>}
    </Text>
  )
}

/** A labelled stat row: `label  value`, parts already styled. */
const statRow = (el: PaneElements, label: string, parts: RenderElement[]): RenderElement => {
  const { Text } = el

  return (
    <Text wrap="truncate-end">
      <Text dimColor>{pad(label, LABEL)}</Text>
      {parts}
    </Text>
  )
}

/** One rate limit as text: `5h 12% ↺ 2h`, or `5h —` with no reading yet. */
const limitPart = (label: string, kind: string, usage: UsageSnapshot, now: number): string => {
  const row = usage.rateLimits.find(r => r.kind === kind)
  if (row === undefined) return `${label} —`
  const reset =
    row.resetsAt !== null && row.resetsAt > now ? ` ↺ ${formatDuration(row.resetsAt - now)}` : ''

  return `${label} ${formatPercent(row.percentUsed)}${reset}`
}

/** The columns a one-line text takes (one per code point). */
const textWidth = (text: string): number => Array.from(text).length

/** Elapsed ms of the run: from start to the stop, or to now. */
export const elapsedMs = (tracker: TrackerState, now: number): number =>
  tracker.startedAt === null ? 0 : Math.max(0, (tracker.stoppedAt ?? now) - tracker.startedAt)

const sessionCard = (
  el: PaneElements,
  data: PaneData,
  inner: number,
  inline: boolean,
  opts: { hidePhase?: boolean } = {},
): Card => {
  const { Text } = el
  const { tracker, gen: genState, forecast, usage, tokens, files, now } = data
  const gen = genState.gen
  const body: RenderElement[] = []
  let rows = 0

  const goal = tracker.goal !== '' ? tracker.goal : (gen?.headline ?? 'Working')
  body.push(
    <Text weight="bold" wrap="truncate-end">
      {truncate(goal, inner)}
    </Text>,
  )
  rows += 1
  // The card is tight and keeps one height: the headline is always one line
  // (blank when it says the goal again), the phase rides on the progress row.
  if (!inline) {
    const headline = gen === null ? 'Waiting for the first progress view…' : gen.headline !== goal ? gen.headline : ''
    body.push(
      <Text dimColor={gen === null} wrap="truncate-end">{headline === '' ? ' ' : truncate(headline, inner)}</Text>,
    )
    rows += 1
  }
  const percent = gen?.percent ?? forecast.taskPercent
  const meterLabel = genState.isFinal ? 'done' : 'progress'
  // The phase rides on the progress row unless another place says it: the
  // Plan card's active step, the meter's own label (`done … Done`), the headline.
  const rawPhase = gen?.phase ?? ''
  const phaseKey = rawPhase.trim().toLowerCase()
  const phase =
    opts.hidePhase === true || phaseKey === meterLabel || (gen !== null && phaseKey === gen.headline.trim().toLowerCase())
      ? ''
      : rawPhase
  body.push(meterRow(el, meterLabel, percent, phase, inner, 'claude'))
  rows += 1

  // elapsed · eta · cost
  const elapsed = formatDuration(elapsedMs(tracker, now), 'clock')
  const etaNow = etaView(data)
  const eta = etaNow.text
  const etaTag = etaNow.tag
  const cost = usage.costUsd === null ? '—' : formatUsd(usage.costUsd)
  body.push(
    statRow(el, 'elapsed', [
      <Text>{elapsed}</Text>,
      <Text dimColor>{'  eta '}</Text>,
      <Text color={etaNow.isOverdue ? 'warning' : undefined}>{eta ?? '—'}</Text>,
      ...(eta !== null && etaTag !== '' ? [<Text dimColor>{` ${etaTag}`}</Text>] : []),
      <Text dimColor>{'  cost '}</Text>,
      <Text>{cost}</Text>,
    ]),
  )
  rows += 1

  if (!inline) {
    body.push(meterRow(el, 'context', usage.contextPercent, '', inner))
    rows += 1
    // Both rate limits share one row; the 5h limit forecast rides on it.
    const isLimitSoon = forecast.limitInMs !== null && !forecast.resetsFirst
    body.push(
      statRow(el, 'limits', [
        <Text>{limitPart('5h', 'five_hour', usage, now)}</Text>,
        <Text dimColor>{'  '}</Text>,
        <Text>{limitPart('7d', 'seven_day', usage, now)}</Text>,
        ...(isLimitSoon && forecast.limitInMs !== null
          ? [<Text color="warning">{`  5h limit in ~${formatDuration(forecast.limitInMs)}`}</Text>]
          : []),
      ]),
    )
    rows += 1
  }

  // tokens · burn · sparkline
  const total = formatTokens(tokenSum(tokens.total))
  const burn = `burn ${formatTokens(forecast.burnPerMin)}/min`
  const used = LABEL + Array.from(total).length + 2 + Array.from(burn).length + 2
  const sparkWidth = inline ? 0 : clamp(inner - used, 0, SPARK_MINUTES)
  const series = bucketSeries(tokens.buckets, Math.floor(now / 60_000), SPARK_MINUTES)
  body.push(
    statRow(el, 'tokens', [
      <Text>{total}</Text>,
      <Text dimColor>{`  ${burn}`}</Text>,
      ...(sparkWidth >= 4
        ? [<Text color="claude">{`  ${sparkline(series, sparkWidth)}`}</Text>]
        : []),
    ]),
  )
  rows += 1

  if (!inline) {
    const fileCount = Object.keys(files.byPath).length
    const self = genState.selfCost
    // The files and the tracker's own cost share one row.
    body.push(
      statRow(el, 'files', [
        <Text>{`${fileCount} ${fileCount === 1 ? 'file' : 'files'}`}</Text>,
        <Text color="diffAdded">{`  +${files.added}`}</Text>,
        <Text color="diffRemoved">{` −${files.removed}`}</Text>,
        <Text dimColor>{`  tracker ${formatUsd(self.usd)} · ${self.calls} ${self.calls === 1 ? 'call' : 'calls'}`}</Text>,
      ]),
    )
    rows += 1
  }

  // The title says a view is final; the aside keeps the tool-call count (the one place it shows).
  const title = genState.isFinal ? 'Complete' : 'Session'
  const aside = tracker.running || genState.isFinal ? `${data.activity.toolCalls} tool calls` : 'stopped'

  return {
    tree: card(el, title, body, {
      titleColor: genState.isFinal ? 'success' : 'claude',
      aside,
    }),
    rows: cardRows(rows),
  }
}

// ---------------------------------------------------------------- gen widgets

/**
 * A gen card. `maxItems` shrinks a list card (Team, checklist, timeline) to
 * that many items and a `+N more` line; other cards ignore it.
 */
const widgetCard = (
  el: PaneElements,
  w: Widget,
  inner: number,
  isFinal: boolean,
  maxItems = Number.POSITIVE_INFINITY,
): Card => {
  switch (w.type) {
    case 'agents':
      return genAgentsCard(el, w, inner, maxItems)
    case 'checklist':
      return checklistCard(el, w, inner, maxItems)
    case 'progress':
      return progressCard(el, w, inner)
    case 'timeline':
      return timelineCard(el, w, inner, maxItems)
    case 'callout':
      return calloutCard(el, w, inner)
    case 'kv':
      return kvCard(el, w, inner)
    case 'summary':
      return summaryCard(el, w, inner, isFinal)
  }
}

/** Items of a list card that can shrink (one line each); 0 for any other card. */
const listItems = (w: Widget): number =>
  w.type === 'agents' || w.type === 'checklist' || w.type === 'timeline' ? w.items.length : 0

/**
 * The items a list card draws within `maxItems`, and its `+N more` line. The
 * Team card keeps its first items (the model puts the running ones first), a
 * checklist keeps its active item in view, a timeline its newest items.
 */
const fitItems = <T,>(
  el: PaneElements,
  items: readonly T[],
  maxItems: number,
  focus: number,
): { items: readonly T[]; more: RenderElement[] } => {
  if (items.length <= maxItems) return { items, more: [] }
  const { start, end, hidden } = listWindow(items.length, maxItems, focus)
  const { Text } = el

  return { items: items.slice(start, end), more: [<Text dimColor>{`+${hidden} more`}</Text>] }
}

const genAgentsCard = (
  el: PaneElements,
  w: AgentsWidget,
  inner: number,
  maxItems: number,
  minLines = 0,
): Card => {
  const { Text } = el
  const fit = fitItems(el, w.items, maxItems, 0)
  const body = fit.items.map(item => {
    const g = genStatusGlyph(item.status)

    return (
      <Text wrap="truncate-end">
        <Text color={g.color} dimColor={g.dim}>{g.glyph}</Text>
        <Text>{` ${item.name}`}</Text>
        {item.doing !== '' && <Text dimColor>{` — ${truncate(item.doing, inner)}`}</Text>}
      </Text>
    )
  })

  body.push(...fit.more)
  // A reserved card keeps its height: blank lines fill what the agents leave.
  while (body.length < minLines) body.push(<Text> </Text>)

  return { tree: card(el, 'Team', body), rows: cardRows(body.length) }
}

/**
 * The Team card: one line per agent, `● name  task text` and its dim aside on
 * the right (`0:42 · 41k`); a done or failed agent's line is dim
 * (`✓ name  task  1m`). The task text takes the room the name and aside
 * leave and is cut with `…` at the edge (dropped under 3 columns); then the
 * name is cut. Blank lines fill a reserved card to `minLines`.
 */
const teamListCard = (el: PaneElements, team: TeamRows, inner: number, maxItems: number, minLines = 0): Card => {
  const { Text } = el
  const fit = fitItems(el, team.widget.items, maxItems, 0)
  const body = fit.items.map((item, i) => {
    const g = genStatusGlyph(item.status)
    const aside = team.asides[i] ?? ''
    const over = item.status === 'done' || item.status === 'blocked'
    // glyph + space, name and task, then 2 spaces and the aside.
    const room = Math.max(1, inner - 2 - (aside === '' ? 0 : 2 + textWidth(aside)))
    let name = item.name
    let task = item.doing
    if (textWidth(name) + (task === '' ? 0 : 2 + textWidth(task)) > room) {
      const taskRoom = room - textWidth(name) - 2
      if (task !== '' && taskRoom >= 3) task = truncate(task, taskRoom)
      else {
        task = ''
        name = truncate(name, room)
      }
    }
    const used = textWidth(name) + (task === '' ? 0 : 2 + textWidth(task))
    const pad = aside === '' ? '' : ' '.repeat(Math.max(0, room - used) + 2)

    return (
      <Text wrap="truncate-end" dimColor={over}>
        <Text color={g.color} dimColor={g.dim}>{g.glyph}</Text>
        <Text>{` ${name}`}</Text>
        {task !== '' && <Text dimColor>{`  ${task}`}</Text>}
        {aside !== '' && <Text dimColor>{`${pad}${aside}`}</Text>}
      </Text>
    )
  })
  body.push(...fit.more)
  while (body.length < minLines) body.push(<Text> </Text>)

  return { tree: card(el, 'Team', body), rows: cardRows(body.length) }
}

const checklistCard = (el: PaneElements, w: ChecklistWidget, inner: number, maxItems: number): Card => {
  const { Text } = el
  const active = w.items.findIndex(i => i.state === 'active')
  const firstTodo = w.items.findIndex(i => i.state === 'todo')
  const fit = fitItems(el, w.items, maxItems, active >= 0 ? active : Math.max(0, firstTodo))
  const body = fit.items.map(item => {
    const mark = item.state === 'done' ? '✓' : item.state === 'active' ? '▶' : '○'
    const color = item.state === 'done' ? 'success' : item.state === 'active' ? 'claude' : undefined
    const mini =
      item.percent !== undefined && item.state !== 'done'
        ? ` ${bar(item.percent, 6)} ${formatPercent(item.percent)}`
        : ''
    const room = Math.max(4, inner - 2 - Array.from(mini).length)

    return (
      <Text wrap="truncate-end">
        <Text color={color} dimColor={item.state === 'todo'}>{mark}</Text>
        <Text
          dimColor={item.state !== 'active'}
          weight={item.state === 'active' ? 'bold' : undefined}
        >{` ${truncate(item.text, room)}`}</Text>
        {mini !== '' && <Text color="claude">{mini}</Text>}
      </Text>
    )
  })
  body.push(...fit.more)
  const done = w.items.filter(i => i.state === 'done').length

  return {
    tree: card(el, w.title !== '' ? w.title : 'Checklist', body, {
      aside: `${done}/${w.items.length}`,
    }),
    rows: cardRows(body.length),
  }
}

const progressCard = (el: PaneElements, w: ProgressWidget, inner: number): Card => {
  const { Text } = el
  const tail = ` ${formatPercent(w.percent)}`
  const width = Math.max(4, inner - Array.from(tail).length)

  return {
    tree: card(el, w.label !== '' ? w.label : 'Progress', [
      <Text>
        <Text color="claude">{bar(w.percent, width)}</Text>
        <Text>{tail}</Text>
      </Text>,
    ]),
    rows: cardRows(1),
  }
}

const timelineCard = (el: PaneElements, w: TimelineWidget, inner: number, maxItems: number): Card => {
  const { Text } = el
  const fit = fitItems(el, w.items, maxItems, w.items.length - 1)
  const atWidth = Math.min(8, Math.max(0, ...fit.items.map(i => Array.from(i.at).length)))
  const body = fit.items.map(item => (
    <Text wrap="truncate-end">
      <Text dimColor>{pad(truncate(item.at, atWidth), atWidth)}</Text>
      <Text>{` ${truncate(item.text, Math.max(4, inner - atWidth - 1))}`}</Text>
    </Text>
  ))
  body.push(...fit.more)

  return { tree: card(el, 'Timeline', body), rows: cardRows(body.length) }
}

const CALLOUT_TITLES: Record<CalloutWidget['tone'], string> = {
  info: 'Note',
  win: 'Win',
  warn: 'Heads up',
  risk: 'Risk',
}

const calloutCard = (el: PaneElements, w: CalloutWidget, inner: number): Card => {
  const { Text } = el
  const color = toneColor(w.tone)

  return {
    tree: card(el, CALLOUT_TITLES[w.tone], [<Text wrap="wrap">{w.text}</Text>], {
      borderColor: color,
      titleColor: color,
    }),
    rows: cardRows(textRows(w.text, inner)),
  }
}

const kvCard = (el: PaneElements, w: KvWidget, inner: number): Card => {
  const { Text } = el
  const kWidth = Math.min(Math.floor(inner / 2), Math.max(0, ...w.items.map(i => Array.from(i.k).length)))
  const body = w.items.map(item => (
    <Text wrap="truncate-end">
      <Text dimColor>{pad(truncate(item.k, kWidth), kWidth)}</Text>
      <Text>{`  ${truncate(item.v, Math.max(4, inner - kWidth - 2))}`}</Text>
    </Text>
  ))

  return { tree: card(el, 'Details', body), rows: cardRows(body.length) }
}

const summaryCard = (el: PaneElements, w: SummaryWidget, inner: number, isFinal: boolean): Card => {
  const { Text } = el
  const body: RenderElement[] = []
  let rows = 0
  // In a final view the Session headline is the verdict: the text is not said twice.
  if (w.text !== '' && !isFinal) {
    body.push(<Text wrap="wrap">{w.text}</Text>)
    rows += textRows(w.text, inner)
  }
  if (w.done.length > 0) {
    body.push(<Text dimColor>Done</Text>)
    rows += 1
    for (const item of w.done) {
      body.push(
        <Text wrap="truncate-end">
          <Text color="success">✓</Text>
          <Text>{` ${truncate(item, inner - 2)}`}</Text>
        </Text>,
      )
      rows += 1
    }
  }
  if (w.next.length > 0) {
    body.push(<Text dimColor>Next</Text>)
    rows += 1
    for (const item of w.next) {
      body.push(
        <Text wrap="truncate-end">
          <Text color="suggestion">→</Text>
          <Text>{` ${truncate(item, inner - 2)}`}</Text>
        </Text>,
      )
      rows += 1
    }
  }

  return {
    tree: card(el, 'Summary', body, {
      borderColor: isFinal ? 'success' : undefined,
      titleColor: isFinal ? 'success' : undefined,
    }),
    rows: cardRows(rows),
  }
}

// ---------------------------------------------------------------- footer

/** The footer's status words: `updated 18s ago · next in 42s · sonnet`. */
export const footerText = (data: PaneData, timerShown = false): string => {
  const { gen, tracker, now } = data
  const parts: string[] = []
  parts.push(gen.genAt === null ? 'no update yet' : `updated ${relativeTime(gen.genAt, now)}`)
  if (tracker.finalizing) {
    parts.push('summarizing…')
  } else if (gen.inFlight) {
    parts.push('updating…')
  } else if (gen.isFinal) {
    // The Session card's title says Complete.
  } else if (tracker.running && gen.nextAt !== null && !timerShown) {
    parts.push(gen.nextAt > now ? `next in ${formatDuration(gen.nextAt - now)}` : 'next due')
  } else if (!tracker.running && tracker.startedAt !== null) {
    parts.push('stopped')
  }
  parts.push(tracker.model)

  return parts.join(' · ')
}

const footerRow = (
  el: PaneElements,
  data: PaneData,
  inner: number,
  onToggle: () => void,
  timerShown = false,
): Card => {
  const { Box, Text, Button } = el
  const label = data.tracker.wide ? 'compact' : 'wide'
  const words = footerText(data, timerShown)
  const error = data.gen.lastError

  return {
    tree: (
      <Box flexDirection="column" paddingX={1}>
        {error !== null && error !== '' && (
          <Text color="error" dimColor wrap="truncate-end">
            {truncate(error, inner)}
          </Text>
        )}
        <Box flexDirection="row" justifyContent="space-between">
          <Text dimColor wrap="truncate-end">
            {truncate(words, Math.max(4, inner - label.length - 5))}
          </Text>
          <Button key="wide-toggle" label={label} hotkey="w" dimColor onPress={onToggle} />
        </Box>
      </Box>
    ),
    rows: 1 + (error !== null && error !== '' ? 1 : 0),
  }
}
