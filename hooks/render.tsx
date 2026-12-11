// The Pane's drawing (plan §7): airy cards, each a round-bordered Box with a
// title line, top down: Session, Outlook, Commands, the model's cards, the
// footer. register.tsx hooks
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
  WatchState,
  Widget,
  ProgressWidget,
  ConfidenceLevel,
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
  initialWatch,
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
  readWatch,
  updateTracker,
} from './state'
import { attentionLines, barRuns, phaseLabels, phaseSpans } from './outlook'
import type { Attention, BarTone } from './outlook'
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
export type ExtraCard = RenderElement | { tree: RenderElement; rows: number } | ElasticCard

/**
 * A card the pane sizes (the Commands card): at least `minRows`, at most
 * `maxRows`; it gets the rows the other cards leave, and `build(rows)`
 * draws it at that height.
 */
export type ElasticCard = { minRows: number; maxRows: number; build: (rows: number) => { tree: RenderElement; rows: number } }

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
  /** The running commands (the Outlook card's stall check reads their output times). */
  commands?: CommandRow[]
  /** What the Outlook card's alerts read. */
  watch?: WatchState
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

/** One line of text as a match key: one line, trimmed, lower case, no trailing `…`. */
const matchKey = (text: string): string => oneLine(text).trim().replace(/…$/, '').trim().toLowerCase()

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
 * model's view), in the model's order. A card that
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

/** kv keys for facts the Session or Outlook card already shows (or Claude Code itself: the agents). */
const SESSION_FACT_KEYS =
  /^(elapsed|time|duration|run ?time|tokens?|tokens used|cost|spend|files?|files changed|changed files|tool calls?|calls|agents?|subagents?|context|progress|percent|complete|completion|eta|time left|remaining|confidence|phase|decisions?)$/i

/** True when two texts say the same: equal match keys, or one holds the other (10 chars or more). */
const sameFact = (a: string, b: string): boolean => {
  const ka = matchKey(a)
  const kb = matchKey(b)
  if (ka === '' || kb === '') return false

  return ka === kb || (ka.length >= 10 && kb.length >= 10 && (ka.includes(kb) || kb.includes(ka)))
}

/**
 * The gen widgets the pane draws below the Commands card, each fact in one
 * card (widgetOrder):
 * - a kv item for a fact the Session or Outlook card shows (elapsed, tokens,
 *   cost, files, tool calls, agents, percent, ETA, confidence) goes; an
 *   empty kv goes;
 * - a progress widget that says the overall percent (within 1) goes: the
 *   Outlook bar shows it;
 * - a callout that says the headline, the phase, a checklist item or a
 *   decision again goes;
 * - a final view with a summary drops the checklist (the summary's done list
 *   says it).
 */
export const dedupeWidgets = (gen: Gen, isFinal: boolean): Widget[] => {
  const all = widgetOrder(gen, isFinal)
  const steps = all.flatMap(w => (w.type === 'checklist' ? w.items.map(i => i.text) : []))
  const hasSummary = all.some(w => w.type === 'summary')
  const out: Widget[] = []
  for (const w of all) {
    if (w.type === 'kv') {
      const items = w.items.filter(i => !SESSION_FACT_KEYS.test(i.k.trim()))
      if (items.length > 0) out.push({ ...w, items })
    } else if (w.type === 'progress') {
      if (Math.abs(w.percent - gen.percent) > 1) out.push(w)
    } else if (w.type === 'callout') {
      if (![gen.headline, gen.phase, ...steps, ...gen.decisions].some(t => sameFact(t, w.text))) out.push(w)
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
export const SESSION_LABELS = ['elapsed', 'context', 'limits', 'tokens', 'files'] as const

/** The label column: the longest label and at least one space after it. */
export const LABEL = Math.max(...SESSION_LABELS.map(l => l.length)) + 1

/** What the Outlook card says for the ETA. */
export type EtaView = {
  /** `~4m`, `overdue`, or null when there is no estimate (or the run ended). */
  text: string | null
  /** Where the estimate came from (`blend`, `tasks`, `model`); '' when none. */
  tag: string
  isOverdue: boolean
  /** The time left in ms (0 when overdue); null when there is no estimate. */
  leftMs: number | null
}

/**
 * The ETA as a countdown at `now`: the forecast's etaMs less the time since
 * it was computed (etaAt), else the model's etaMinutes less the time since its
 * view landed. A countdown that ran out, or a forecast marked isOverdue, says
 * `overdue` (never `~0s`). Nothing after the run ended.
 */
export const etaView = (data: Pick<PaneData, 'now' | 'tracker' | 'forecast' | 'gen'>): EtaView => {
  const { now, tracker, forecast, gen } = data
  const none: EtaView = { text: null, tag: '', isOverdue: false, leftMs: null }
  if (gen.isFinal || tracker.stoppedAt !== null) {
    return none
  }
  const countdown = (ms: number, tag: string): EtaView =>
    ms > 0
      ? { text: `~${formatDuration(ms)}`, tag, isOverdue: false, leftMs: ms }
      : { text: 'overdue', tag, isOverdue: true, leftMs: 0 }
  if (forecast.etaMs !== null) {
    const since = forecast.etaAt === null ? 0 : Math.max(0, now - forecast.etaAt)

    return countdown(forecast.etaMs - since, forecast.etaSource ?? '')
  }
  if (forecast.isOverdue) {
    return { text: 'overdue', tag: '', isOverdue: true, leftMs: 0 }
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
 * Draws the pane. `extraCards` (the Commands card) go after the Session and
 * Outlook cards;
 * `opts.paneColumns` is the compact width the toggle returns to.
 */
export async function renderPane(
  $: RenderDollar,
  e: PaneRenderEvent,
  extraCards: readonly ExtraCard[] = [],
  opts: RenderOptions = { paneColumns: 56 },
): Promise<RenderElement> {
  const el = $.ui.resolve(e) as PaneElements
  const [nowRead, tracker, tokens, activity, files, agents, tasks, usage, forecast, gen, commands, watch] =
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
      readWatch($),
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
    watch,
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
  const outlook = outlookCard(el, data, inner)
  const footer = inline ? null : footerRow(el, data, inner, onToggle)
  const fixed: Card[] = []
  const elastic: ElasticCard[] = []
  for (const extra of extraCards) {
    if (isElastic(extra)) elastic.push(extra)
    else fixed.push(isCardWithRows(extra) ? extra : { tree: extra, rows: EXTRA_CARD_ROWS })
  }
  // Every other card comes first: Session, Outlook and the fixed extra cards
  // always draw; the gen cards take the rows left after the elastic cards'
  // smallest form (the Commands card's 3 lines); the elastic cards then grow
  // into what the gen cards leave. Every height follows from the other cards,
  // so it moves only when they do, never from tick to tick.
  const fixedRows =
    session.rows + outlook.rows + fixed.reduce((sum, c) => sum + c.rows + gap, 0) + (footer?.rows ?? 0)
  const elasticMin = elastic.reduce((sum, c) => sum + c.minRows + gap, 0)
  // The model-written cards show when the next view comes.
  const genEl: PaneElements = { ...el, refresh: { mark: refreshMark(data.gen, data.tracker, data.now), width: inner } }
  const widgets = data.gen.gen === null ? [] : dedupeWidgets(data.gen.gen, data.gen.isFinal)
  const shownGen = fitGenCards(genEl, widgets, inner, data.gen.isFinal, {
    budget: frame.rows,
    fixedRows: fixedRows + elasticMin,
    gap,
  })
  // A final view keeps its summary (the first card) even where it overflows.
  const first = widgets[0]
  if (!inline && data.gen.isFinal && shownGen.length === 0 && first !== undefined) {
    shownGen.push({ ...widgetCard(genEl, first, inner, true), w: first })
  }
  const free = frame.rows - fixedRows - elasticMin - shownGen.reduce((sum, c) => sum + c.rows + gap, 0)
  const sizes = elasticRows(elastic, free)
  const grown = elastic.map((c, i) => c.build(sizes[i] ?? c.minRows))
  const footerShown = inline ? null : footerRow(el, data, inner, onToggle, shownGen.length > 0)

  return (
    <Box flexDirection="column" width={frame.columns} gap={gap}>
      {session.tree}
      {outlook.tree}
      {fixed.map(c => c.tree)}
      {grown.map(c => c.tree)}
      {shownGen.map(c => c.tree)}
      {footerShown?.tree}
    </Box>
  )
}

/** The rows each elastic card takes at `free` spare rows (they grow in order). */
export const elasticRows = (cards: readonly Pick<ElasticCard, 'minRows' | 'maxRows'>[], free: number): number[] => {
  let left = Math.max(0, free)

  return cards.map(c => {
    const extra = clamp(left, 0, Math.max(0, c.maxRows - c.minRows))
    left -= extra

    return c.minRows + extra
  })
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

const isElastic = (card: ExtraCard): card is ElasticCard =>
  typeof card === 'object' && card !== null && 'build' in card && typeof (card as { build: unknown }).build === 'function'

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

/**
 * The Session card: the goal, the headline, elapsed time and cost, context,
 * limits, tokens and files. The percent, the ETA and the phase are the
 * Outlook card's.
 */
const sessionCard = (el: PaneElements, data: PaneData, inner: number, inline: boolean): Card => {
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
  // (blank when it says the goal again).
  if (!inline) {
    const headline = gen === null ? 'Waiting for the first progress view…' : gen.headline !== goal ? gen.headline : ''
    body.push(
      <Text dimColor={gen === null} wrap="truncate-end">{headline === '' ? ' ' : truncate(headline, inner)}</Text>,
    )
    rows += 1
  }
  // elapsed · cost
  const elapsed = formatDuration(elapsedMs(tracker, now), 'clock')
  const cost = usage.costUsd === null ? '—' : formatUsd(usage.costUsd)
  body.push(
    statRow(el, 'elapsed', [<Text>{elapsed}</Text>, <Text dimColor>{'  cost '}</Text>, <Text>{cost}</Text>]),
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

// ---------------------------------------------------------------- outlook

export const OUTLOOK_TITLE = 'Outlook'

/** The mark and theme color of each confidence level. */
export const CONFIDENCE_LOOK: Record<ConfidenceLevel, { glyph: string; color: string }> = {
  high: { glyph: '●', color: 'success' },
  medium: { glyph: '◐', color: 'warning' },
  low: { glyph: '○', color: 'error' },
}

/**
 * The theme color of each bar look: the current phase in the accent, done
 * phases in turn in the lighter accent and the accent (with a lighter glyph,
 * `▓`), the hollow part and the separators in the border color.
 */
export const BAR_TONE_COLOR: Record<BarTone, string> = {
  current: 'claude',
  doneA: 'claudeShimmer',
  doneB: 'claude',
  hollow: 'inactive',
  sep: 'inactive',
}

/** The mark and color of an attention line. */
const ATTENTION_LOOK: Record<Attention['kind'], { glyph: string; color: string }> = {
  alert: { glyph: '⚠', color: 'warning' },
  risky: { glyph: '◆', color: 'error' },
  decision: { glyph: '◆', color: 'suggestion' },
}

/** The attention lines the Outlook card shows for `data`. */
export const outlookAttention = (data: PaneData): Attention[] => {
  const { tracker, gen } = data
  const watch = data.watch ?? initialWatch

  return attentionLines({
    now: data.now,
    watch,
    activity: data.activity,
    commands: data.commands ?? [],
    startedAt: tracker.startedAt,
    running: tracker.running && !gen.isFinal,
    decisions: gen.gen?.decisions ?? [],
    decisionsAt: gen.genAt,
  })
}

/**
 * The Outlook card, always drawn between Session and Commands:
 * - the title line: `Outlook` and the model's confidence on the right
 *   (`confidence ● high · tests pass`), `confidence —` before it says;
 * - one bar for the whole task, split into its phases by their time and
 *   filled by the percent, with `58% · ETA ~4m` at its end;
 * - the phases' names and times under the bar (the current one `name ▸`);
 * - the attention lines, only when there are some (at most 4): alerts
 *   (`⚠`), risky actions (`◆`, red) and the model's decisions (`◆`).
 */
const outlookCard = (el: PaneElements, data: PaneData, inner: number): Card => {
  const { Box, Text } = el
  const { gen: genState, tracker, forecast, now } = data
  const gen = genState.gen

  // Title line: the confidence, its reason cut first.
  const conf = gen?.confidence ?? null
  const look = conf === null ? null : CONFIDENCE_LOOK[conf.level]
  const head = conf === null ? 'confidence —' : `confidence ${look?.glyph ?? ''} ${conf.level}`
  const reasonRoom = inner - textWidth(OUTLOOK_TITLE) - 2 - textWidth(head) - 3
  const reason = conf === null || conf.reason === '' || reasonRoom < 4 ? '' : truncate(conf.reason, reasonRoom)
  const title = (
    <Box flexDirection="row" justifyContent="space-between">
      <Text weight="bold" color="claude">
        {OUTLOOK_TITLE}
      </Text>
      {conf === null || look === null ? (
        <Text dimColor>{head}</Text>
      ) : (
        <Text wrap="truncate-end">
          <Text dimColor>{'confidence '}</Text>
          <Text color={look.color}>{`${look.glyph} ${conf.level}`}</Text>
          {reason !== '' && <Text dimColor>{` · ${reason}`}</Text>}
        </Text>
      )}
    </Box>
  )

  // The bar: the whole task, by phase, filled by the percent.
  const percent = gen?.percent ?? forecast.taskPercent
  const eta = etaView(data)
  // No percent yet reads 0%: the bar is empty.
  const percentText = formatPercent(percent ?? 0)
  const etaText = genState.isFinal ? '' : ` · ETA ${eta.text ?? '—'}`
  const barWidth = Math.max(8, inner - 2 - 2 - textWidth(percentText) - textWidth(etaText))
  const { spans, totalMs } = phaseSpans({
    log: genState.phaseLog,
    startedAt: tracker.startedAt,
    end: tracker.stoppedAt ?? now,
    etaMs: eta.leftMs,
    percent,
    isFinal: genState.isFinal,
  })
  const runs = barRuns(spans, totalMs, percent, barWidth)
  const barLine = (
    <Text wrap="truncate-end">
      <Text dimColor>▕</Text>
      {runs.map(r => (
        <Text color={BAR_TONE_COLOR[r.tone]}>{r.text}</Text>
      ))}
      <Text dimColor>▏</Text>
      <Text>{`  ${percentText}`}</Text>
      {etaText !== '' && <Text color={eta.isOverdue ? 'warning' : undefined} dimColor={!eta.isOverdue}>{etaText}</Text>}
    </Text>
  )
  const labels = phaseLabels(spans, totalMs, barWidth, inner)
  const labelLine = <Text dimColor wrap="truncate-end">{labels === '' ? ' ' : labels}</Text>

  // The attention lines: only when there are some.
  const attention = outlookAttention(data).map(a => {
    const mark = ATTENTION_LOOK[a.kind]
    const age = a.age === '' ? '' : ` · ${a.age}`
    const room = Math.max(4, inner - 2 - textWidth(age))

    return (
      <Text wrap="truncate-end">
        <Text color={mark.color}>{mark.glyph}</Text>
        <Text>{` ${truncate(a.text, room)}`}</Text>
        {age !== '' && <Text dimColor>{age}</Text>}
      </Text>
    )
  })

  return {
    tree: (
      <Box flexDirection="column" borderStyle="round" borderColor="inactive" paddingX={1}>
        {title}
        {barLine}
        {labelLine}
        {attention}
      </Box>
    ),
    rows: cardRows(2 + attention.length),
  }
}

// ---------------------------------------------------------------- gen widgets

/**
 * A gen card. `maxItems` shrinks a list card (checklist, timeline) to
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
  w.type === 'checklist' || w.type === 'timeline' ? w.items.length : 0

/**
 * The items a list card draws within `maxItems`, and its `+N more` line. A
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
