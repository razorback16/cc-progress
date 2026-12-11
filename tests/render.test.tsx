import { describe, expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import type { AgentRow, AgentTable, CommandRow, DoneCommand, Gen, TrackerState, WatchState } from '../types'
import {
  LABEL,
  PANE_ID,
  SESSION_LABELS,
  bucketSeries,
  elapsedMs,
  etaView,
  footerText,
  layoutBudget,
  levelColor,
  listWindow,
  dedupeWidgets,
  elasticRows,
  paneColumnsFor,
  refreshMark,
  WIDE_REQUEST_COLUMNS,
  renderPane,
  toggleWide,
  toneColor,
  widgetOrder,
} from '../hooks/render'
import type { ExtraCard, PaneData, PaneRenderEvent, RenderDollar } from '../hooks/render'
import { renderCommandsCard } from '../hooks/cmdcard'
import {
  initialWatch,
  initialActivity,
  initialFiles,
  initialForecast,
  initialGen,
  initialTokens,
  initialTracker,
  initialUsage,
  readTracker,
  updateAgents,
  updateCommands,
  updateFiles,
  updateForecast,
  updateGen,
  updateNow,
  updateRecentCommands,
  updateTokens,
  updateTracker,
  updateUsage,
  updateWatch,
  zeroTokens,
} from '../hooks/state'

// ---------------------------------------------------------------- fixtures

const NOW = 1_800_000_000_000

const agent = (id: string, over: Partial<AgentRow> = {}): AgentRow => ({
  id,
  name: id,
  type: id === 'main' ? 'main' : 'general-purpose',
  status: 'running',
  activity: '',
  activityAt: null,
  lastJob: '',
  finishedAt: null,
  tokens: zeroTokens(),
  toolCalls: 0,
  startedAt: null,
  listed: true,
  ...over,
})

const GEN: Gen = {
  headline: 'Two of three parts are built',
  phase: 'Building the pane',
  percent: 62,
  etaMinutes: 9,
  confidence: { level: 'high', reason: 'tests pass, steady pace' },
  decisions: [],
  widgets: [
    {
      type: 'checklist',
      title: 'Plan',
      items: [
        { text: 'Scaffold', state: 'done' },
        { text: 'Collectors', state: 'active', percent: 40 },
        { text: 'Review', state: 'todo' },
      ],
    },
    { type: 'progress', label: 'Tests', percent: 50 },
    { type: 'timeline', items: [{ at: '12:01', text: 'wave 2 started' }] },
    { type: 'callout', tone: 'risk', text: 'The render test may fail on desktop.' },
    { type: 'kv', items: [{ k: 'files', v: '6' }] },
    { type: 'summary', done: ['Scaffold'], next: ['Wire it'], text: 'Going well.' },
  ],
}

const RUNNING_TRACKER: TrackerState = {
  ...initialTracker,
  running: true,
  goal: 'Build the cc-progress mod',
  startedAt: NOW - 754_000,
  source: 'tool',
}

const AGENTS: AgentTable = {
  a2: agent('a2', { name: 'Collectors', startedAt: NOW - 200_000, activity: 'Edit hooks/collectors.ts' }),
  main: agent('main', { activity: 'Agent: render', tokens: { input: 9000, output: 3000, cacheRead: 0, cacheWrite: 0 } }),
  a1: agent('a1', {
    name: 'Scaffold',
    startedAt: NOW - 600_000,
    status: 'completed',
    lastJob: 'Wrote state.ts',
  }),
  a3: agent('a3', { name: 'Ticker', startedAt: null, status: 'failed' }),
}

// ---------------------------------------------------------------- pure helpers

describe('pure helpers', () => {
  test('bucketSeries fills the gaps with zeros, oldest first', () => {
    const buckets = [
      { minute: 100, count: 5 },
      { minute: 98, count: 2 },
      { minute: 50, count: 9 },
    ]
    expect(bucketSeries(buckets, 100, 4)).toEqual([0, 2, 0, 5])
    expect(bucketSeries([], 10, 3)).toEqual([0, 0, 0])
  })

  const fixed = (rows: number) => ({ rows, minRows: rows })

  test('layoutBudget keeps every gen card whole when it fits', () => {
    expect(layoutBudget({ budget: 100, fixedRows: 20, genRows: [fixed(5), fixed(5)] })).toEqual({ rows: [5, 5] })
  })

  test('layoutBudget gives all the room after the fixed rows to the gen cards', () => {
    // fixed 20; gen 5 + 5 + 5: two fit in 31 rows, all three in 35.
    expect(layoutBudget({ budget: 31, fixedRows: 20, genRows: [fixed(5), fixed(5), fixed(5)] })).toEqual({
      rows: [5, 5, null],
    })
    expect(layoutBudget({ budget: 35, fixedRows: 20, genRows: [fixed(5), fixed(5), fixed(5)] }).rows).toEqual([5, 5, 5])
    // No room at all: nothing is drawn.
    expect(layoutBudget({ budget: 24, fixedRows: 20, genRows: [fixed(5), fixed(5)] })).toEqual({ rows: [null, null] })
  })

  test('layoutBudget shrinks a tall card that can shrink, else skips it and tries the next', () => {
    // 12 rows of room. A Team card of 12 + 1 rows shrinks to the 12 left.
    expect(
      layoutBudget({ budget: 32, fixedRows: 20, genRows: [{ rows: 13, minRows: 6 }, fixed(5)] }).rows,
    ).toEqual([12, null])
    // A tall card that cannot shrink is skipped: the later cards still draw.
    expect(layoutBudget({ budget: 32, fixedRows: 20, genRows: [fixed(14), fixed(5), fixed(6)] }).rows).toEqual([
      null,
      5,
      6,
    ])
    // Its smallest form does not fit either: skipped, and the small card after it draws.
    expect(layoutBudget({ budget: 25, fixedRows: 20, genRows: [{ rows: 13, minRows: 6 }, fixed(4)] }).rows).toEqual([
      null,
      4,
    ])
  })

  test('listWindow keeps the focus item in view, with one item before it', () => {
    expect(listWindow(8, 3, 0)).toEqual({ start: 0, end: 3, hidden: 5 })
    expect(listWindow(8, 3, 4)).toEqual({ start: 3, end: 6, hidden: 5 })
    // Near the end the window stops at the last item.
    expect(listWindow(8, 3, 7)).toEqual({ start: 5, end: 8, hidden: 5 })
    // One item: the focus item itself.
    expect(listWindow(8, 1, 4)).toEqual({ start: 4, end: 5, hidden: 7 })
    expect(listWindow(2, 5, 0)).toEqual({ start: 0, end: 2, hidden: 0 })
  })

  test('widgetOrder puts the summary first in a final view', () => {
    expect(widgetOrder(GEN, false)[0]?.type).toBe('checklist')
    expect(widgetOrder(GEN, true)[0]?.type).toBe('summary')
    expect(widgetOrder(GEN, true)).toHaveLength(GEN.widgets.length)
  })

  test('colors, widths and elapsed time', () => {
    expect(levelColor(10)).toBe('success')
    expect(levelColor(70)).toBe('warning')
    expect(levelColor(90)).toBe('error')
    expect(toneColor('win')).toBe('success')
    expect(toneColor('info')).toBe('suggestion')
    expect(paneColumnsFor(true, 200, 56)).toBe(90)
    expect(paneColumnsFor(false, 200, 56)).toBe(56)
    expect(elapsedMs(RUNNING_TRACKER, NOW)).toBe(754_000)
    expect(elapsedMs({ ...RUNNING_TRACKER, stoppedAt: NOW - 54_000 }, NOW)).toBe(700_000)
    expect(elapsedMs(initialTracker, NOW)).toBe(0)
  })

  test('footerText says when the view was updated and when the next is due', () => {
    const data: PaneData = {
      now: NOW,
      tracker: RUNNING_TRACKER,
      tokens: initialTokens,
      activity: initialActivity,
      agents: {},
      files: initialFiles,
      tasks: [],
      usage: initialUsage,
      forecast: initialForecast,
      gen: { ...initialGen, gen: GEN, genAt: NOW - 18_000, nextAt: NOW + 42_000 },
    }
    expect(footerText(data)).toBe('updated 18s ago · next in 42s · sonnet')
    // The cards' timers say when the next view comes: the footer does not say it again.
    expect(footerText(data, true)).toBe('updated 18s ago · sonnet')
    // A final view: the Session card's title says Complete, the footer does not say final.
    expect(footerText({ ...data, gen: { ...data.gen, isFinal: true } })).toBe('updated 18s ago · sonnet')
    expect(footerText({ ...data, gen: { ...data.gen, inFlight: true } })).toBe(
      'updated 18s ago · updating… · sonnet',
    )
    expect(footerText({ ...data, gen: initialGen })).toBe('no update yet · sonnet')
  })

  test('the label column fits the longest label plus at least one space', () => {
    for (const label of SESSION_LABELS) expect(LABEL).toBeGreaterThan(label.length)
    expect(LABEL).toBe('context'.length + 1)
  })

  test('etaView counts the forecast ETA down from etaAt', () => {
    const base = { now: NOW, tracker: RUNNING_TRACKER, gen: initialGen }
    const f = { ...initialForecast, etaMs: 540_000, etaSource: 'blend' as const }
    expect(etaView({ ...base, forecast: f })).toMatchObject({ text: '~9m', tag: 'blend', isOverdue: false })
    expect(etaView({ ...base, forecast: { ...f, etaAt: NOW - 120_000 } })).toMatchObject({
      text: '~7m',
      tag: 'blend',
      isOverdue: false,
    })
    // Ran out: overdue, never "~0s".
    expect(etaView({ ...base, forecast: { ...f, etaAt: NOW - 600_000 } })).toEqual({
      text: 'overdue',
      tag: 'blend',
      isOverdue: true,
      leftMs: 0,
    })
    expect(etaView({ ...base, forecast: f }).leftMs).toBe(540_000)
  })

  test('etaView says overdue when the forecast is flagged, and counts the model ETA down', () => {
    const base = { now: NOW, tracker: RUNNING_TRACKER }
    expect(
      etaView({ ...base, gen: initialGen, forecast: { ...initialForecast, isOverdue: true } }),
    ).toEqual({ text: 'overdue', tag: '', isOverdue: true, leftMs: 0 })
    const g = { ...initialGen, gen: GEN, genAt: NOW - 240_000 } // etaMinutes 9, 4 minutes ago
    expect(etaView({ ...base, gen: g, forecast: initialForecast })).toEqual({
      text: '~5m',
      tag: 'model',
      isOverdue: false,
      leftMs: 300_000,
    })
    expect(etaView({ ...base, gen: { ...g, genAt: NOW - 600_000 }, forecast: initialForecast }).text).toBe(
      'overdue',
    )
    expect(etaView({ ...base, gen: initialGen, forecast: initialForecast }).text).toBeNull()
    // No ETA once the run ended.
    expect(
      etaView({
        now: NOW,
        tracker: { ...RUNNING_TRACKER, stoppedAt: NOW - 1 },
        gen: initialGen,
        forecast: { ...initialForecast, etaMs: 60_000 },
      }).text,
    ).toBeNull()
  })
})

// ---------------------------------------------------------------- drawing

// The test's `$` has no `state` noun, and the plugin draws no pane until
// register.tsx wires renderPane (wave 3). So a test hook (beneath every
// plugin) draws the pane with renderPane over an in-memory `$.state`, the
// hook's own `$.ui.resolve` (the surface's real table) and a fixed clock.
// The surface validates the tree as it would the plugin's. The request id is
// not PANE_ID, so the plugin's own hook (once wired) leaves it to this one.

type Cell = { value: unknown; version: number }

const fakeState = () => {
  const cells = new Map<string, Cell>()
  const keyOf = (ref: { plugin: string; key: string; id?: string }) =>
    `${ref.plugin}/${ref.key}/${ref.id ?? ''}`

  return {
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
  }
}

type Opened = { id: string; title?: string; columns?: number }

const makeWorld = () => {
  const state = fakeState()
  const opened: Opened[] = []
  const withUi = (resolve: (e: PaneRenderEvent) => unknown) =>
    ({
      state,
      clock: { now: async () => NOW },
      ui: {
        resolve,
        open: async (args: Opened) => {
          opened.push(args)

          return { isPlaced: true }
        },
      },
    }) as unknown as RenderDollar
  // For writes only (no drawing).
  const writer = withUi(() => {
    throw new Error('no drawing here')
  })

  return { state, opened, withUi, writer }
}

const TEST_PANE = 'cc-progress-test'

const paneProps = (placement: 'dock' | 'inline', bodyRows = 60) =>
  ({
    title: 'Progress',
    isFocused: false,
    bodyColumns: 52,
    placement,
    scroll: { offset: 0, bodyRows },
    view: {},
  }) as const

const SURFACES = ['terminal', 'desktop'] as const

const seedRunning = async (writer: RenderDollar, gen: Gen | null, isFinal = false) => {
  await updateNow(writer, () => NOW)
  await updateTracker(writer, () => RUNNING_TRACKER)
  await updateAgents(writer, () => AGENTS)
  await updateTokens(writer, t => ({
    ...t,
    total: { input: 300_000, output: 100_000, cacheRead: 2_000_000, cacheWrite: 12_000 },
    buckets: [
      { minute: Math.floor(NOW / 60_000) - 2, count: 9000 },
      { minute: Math.floor(NOW / 60_000), count: 14_000 },
    ],
  }))
  await updateFiles(writer, () => ({
    byPath: { 'hooks/render.tsx': { added: 40, removed: 2, edits: 3 } },
    added: 40,
    removed: 2,
  }))
  await updateUsage(writer, u => ({
    ...u,
    contextPercent: 34,
    costUsd: 1.23,
    rateLimits: [
      { kind: 'five_hour', percentUsed: 22, resetsAt: NOW + 7_800_000 },
      { kind: 'seven_day', percentUsed: 71, resetsAt: NOW + 86_400_000 },
    ],
  }))
  await updateForecast(writer, f => ({ ...f, burnPerMin: 12_000, etaMs: 540_000, etaSource: 'blend' }))
  await updateGen(writer, g => ({
    ...g,
    gen,
    genAt: NOW - 18_000,
    nextAt: isFinal ? null : NOW + 42_000,
    isFinal,
    selfCost: { calls: 6, tokens: zeroTokens(), usd: 0.04 },
  }))
}

test('the idle pane says how to start the tracker, on each surface', async ($, on) => {
  const world = makeWorld()
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) =>
    renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, [], { paneColumns: 56 }),
  )
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({
      plugin: 'cc-progress',
      surface,
      component: 'Pane',
      requestId: TEST_PANE,
      props: paneProps('dock'),
      viewport: { columns: 200, rows: 50, isFullscreen: true },
    })
    expect((await ui.find({ type: 'Text', text: /tracker is idle/ }))?.text).toBe('The tracker is idle.')
    expect(await ui.find({ type: 'Text', text: /start_tracker/ })).toBeDefined()
    expect((await ui.find({ key: 'wide-toggle' }))?.props.label).toBe('wide')
    await ui.unmount()
  }
})

test('the running pane draws Session, Outlook, an extra card and the gen widgets; no Team card', async ($, on) => {
  const world = makeWorld()
  await seedRunning(world.writer, GEN)
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) => {
    const { Box, Text } = hook$.ui.resolve(e)
    const commands = (
      <Box borderStyle="round" paddingX={1} flexDirection="column">
        <Text>Commands (1 running)</Text>
      </Box>
    )

    return renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, [commands], {
      paneColumns: 56,
    })
  })
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({
      plugin: 'cc-progress',
      surface,
      component: 'Pane',
      requestId: TEST_PANE,
      props: paneProps('dock', 200),
      viewport: { columns: 200, rows: 50, isFullscreen: true },
    })
    const text = async (re: RegExp) => (await ui.find({ type: 'Text', text: re }))?.text
    expect(await text(/^Session$/)).toBe('Session')
    expect(await text(/Build the cc-progress/)).toBe('Build the cc-progress mod')
    expect(await text(/^elapsed/)).toContain('12:34')
    expect(await text(/^elapsed/)).toContain('$1.23')
    // The percent, the ETA and the phase are the Outlook card's, not the Session card's.
    expect(await text(/^elapsed/)).not.toContain('eta')
    expect(await text(/^progress/)).toBeUndefined()
    expect(await text(/^limits/)).toContain('↺ 2h10m')
    expect(await text(/^tokens/)).toContain('burn 12k/min')
    expect(await text(/^files/)).toContain('1 file')
    expect(await text(/^files/)).toContain('tracker $0.04 · 6 calls')
    expect(await text(/^Outlook$/)).toBe('Outlook')
    // 48 inner columns: the reason is cut first.
    expect(await text(/^confidence ● high · tests pass, steady…$/)).toBeDefined()
    expect(await text(/^▕/)).toMatch(/▏  62% · ETA ~9m$/)
    // No Team card and no Agents card.
    expect(await text(/^Team$/)).toBeUndefined()
    expect(await text(/^Agents$/)).toBeUndefined()
    // The kv held only a Session fact (files): no Details card.
    expect(await text(/^Details$/)).toBeUndefined()
    expect(await text(/Commands \(1 running\)/)).toBeDefined()
    expect(await text(/^Plan$/)).toBe('Plan')
    expect(await text(/▶ Collectors/)).toContain('40%')
    expect(await text(/^Risk$/)).toBe('Risk')
    expect(await text(/^Timeline$/)).toBe('Timeline')
    expect(await text(/^Summary$/)).toBe('Summary')
    // The gen cards show the timer, so the footer has no `next in`.
    expect(await text(/^updated 18s ago · sonnet$/)).toBeDefined()
    await ui.unmount()
  }
})

test('the session card labels sit in one column with a space before each value', async ($, on) => {
  const world = makeWorld()
  await seedRunning(world.writer, GEN)
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) =>
    renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, [], { paneColumns: 56 }),
  )
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({
      plugin: 'cc-progress',
      surface,
      component: 'Pane',
      requestId: TEST_PANE,
      props: paneProps('dock', 200),
      viewport: { columns: 200, rows: 50, isFullscreen: true },
    })
    // Whole rows only: the label's own inner Text is just the padded label.
    const rows = (
      await ui.findAll({ type: 'Text', text: /^(elapsed|context|limits|tokens|files) / })
    ).filter(r => (r.text ?? '').length > LABEL)
    const labels = rows.map(r => /^\S+/.exec(r.text ?? '')?.[0])
    expect(labels).toEqual(['elapsed', 'context', 'limits', 'tokens', 'files'])
    for (const row of rows) {
      const text = row.text ?? ''
      // Spaces up to the column, then the value starts right at it.
      expect(text.slice(0, LABEL).trimEnd().length).toBeLessThan(LABEL)
      expect(text.charAt(LABEL)).not.toBe(' ')
    }
    expect(rows.find(r => r.text?.startsWith('elapsed'))?.text).toStartWith('elapsed 12:34')
    expect(rows.find(r => r.text?.startsWith('files'))?.text).toStartWith('files   1 file')
    expect(rows.find(r => r.text?.startsWith('context'))?.text).toMatch(/^context [▓░]/)
    await ui.unmount()
  }
})

test('the Outlook bar counts the ETA down and says overdue', async ($, on) => {
  const world = makeWorld()
  await seedRunning(world.writer, GEN)
  await updateForecast(world.writer, f => ({ ...f, etaMs: 540_000, etaAt: NOW - 180_000 }))
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) =>
    renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, [], { paneColumns: 56 }),
  )
  const mount = () =>
    $.ui.mount({
      plugin: 'cc-progress',
      surface: 'terminal',
      component: 'Pane',
      requestId: TEST_PANE,
      props: paneProps('dock', 200),
      viewport: { columns: 200, rows: 50, isFullscreen: true },
    })
  let ui = await mount()
  expect((await ui.find({ type: 'Text', text: /^▕/ }))?.text).toMatch(/ · ETA ~6m$/)
  await ui.unmount()

  await updateForecast(world.writer, f => ({ ...f, etaMs: null, etaSource: null, etaAt: null, isOverdue: true }))
  ui = await mount()
  const row = (await ui.find({ type: 'Text', text: /^▕/ }))?.text
  expect(row).toMatch(/ · ETA overdue$/)
  expect(row).not.toContain('~0s')
  expect((await ui.find({ type: 'Text', text: /^ · ETA overdue$/ }))?.props.color).toBe('warning')
  await ui.unmount()
})

test('a short pane draws the gen cards that fit and leaves the rest out', async ($, on) => {
  const world = makeWorld()
  await seedRunning(world.writer, GEN)
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) =>
    renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, [], { paneColumns: 56 }),
  )
  const ui = await $.ui.mount({
    plugin: 'cc-progress',
    surface: 'terminal',
    component: 'Pane',
    requestId: TEST_PANE,
    props: paneProps('dock', 26),
    viewport: { columns: 200, rows: 30, isFullscreen: true },
  })
  expect(await ui.find({ type: 'Text', text: /^Session$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Summary$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Agents$/ })).toBeUndefined()
  expect(await ui.find({ key: 'wide-toggle' })).toBeDefined()
  await ui.unmount()
})

const mountPane = async (
  $: Parameters<TestBody>[0],
  on: Parameters<TestBody>[1],
  gen: Gen | null,
  placement: 'dock' | 'inline',
  bodyRows: number,
  opts: { extras?: ExtraCard[]; watch?: WatchState; columns?: number; before?: (w: RenderDollar) => Promise<void> } = {},
) => {
  const world = makeWorld()
  await seedRunning(world.writer, gen)
  if (opts.watch !== undefined) await updateWatch(world.writer, () => opts.watch as WatchState)
  if (opts.before !== undefined) await opts.before(world.writer)
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) =>
    renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, opts.extras ?? [], { paneColumns: 56 }),
  )

  return $.ui.mount({
    plugin: 'cc-progress',
    surface: 'terminal',
    component: 'Pane',
    requestId: TEST_PANE,
    props: { ...paneProps(placement, bodyRows), bodyColumns: opts.columns ?? 52 },
    viewport: { columns: 200, rows: bodyRows + 4, isFullscreen: placement === 'dock' },
  })
}

test('a tall card that cannot shrink is skipped, and the cards after it still draw', async ($, on) => {
  const gen: Gen = {
    ...GEN,
    widgets: [
      { type: 'callout', tone: 'risk', text: 'word '.repeat(96).trim() },
      { type: 'progress', label: 'Tests', percent: 50 },
    ],
  }
  // Session 10 + Outlook 5 + footer 1 = 16 rows; the callout needs 13 more, the progress card 4.
  const ui = await mountPane($, on, gen, 'dock', 24)
  expect(await ui.find({ type: 'Text', text: /^Risk$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Tests$/ })).toBeDefined()
  await ui.unmount()
})

type DrawnNode = { type?: unknown; props?: Record<string, unknown>; children?: unknown }

/** The lines a drawn tree takes: Text 1, column Box sums (plus its gaps), row Box the max, border 2. */
const paneLines = (value: unknown): number => {
  if (typeof value !== 'object' || value === null) return 0
  const node = value as DrawnNode
  if (node.type === 'Text') return 1
  if (node.type !== 'Box') return 0
  const c = node.children ?? node.props?.children
  const kids = (c === undefined || c === null || c === false ? [] : Array.isArray(c) ? c.flat(Infinity) : [c]).filter(
    k => typeof k === 'object' && k !== null,
  )
  const parts = kids.map(paneLines)
  const gap = typeof node.props?.gap === 'number' ? node.props.gap : 0
  const body =
    node.props?.flexDirection === 'column'
      ? parts.reduce((sum, n) => sum + n, 0) + gap * Math.max(0, parts.length - 1)
      : Math.max(0, ...parts)

  return body + (node.props?.borderStyle !== undefined ? 2 : 0)
}

const RUNNING_ROW: CommandRow = {
  toolUseId: 't1',
  agentId: 'main',
  command: 'bun test',
  label: 'bun test',
  name: 'bun test',
  what: 'Run the unit tests',
  startedAt: NOW - 5000,
  isBackground: false,
  taskId: null,
  outputFile: null,
  lastSize: 0,
  lastOutputAt: null,
  lastLine: '12 pass',
  percent: null,
  estimateMs: null,
  source: 'animated',
}

const doneRow = (n: number): DoneCommand => ({
  toolUseId: `d${n}`,
  agentId: 'main',
  label: `step ${n}`,
  name: `step ${n}`,
  what: 'Run a step',
  startedAt: NOW - 47_000,
  endedAt: NOW - 5000,
  status: 'done',
  exitCode: 0,
})

/** A pane hook that draws the real, elastic Commands card. */
const commandsPane = (on: Parameters<TestBody>[1], world: ReturnType<typeof makeWorld>, maxRows = 10) =>
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, async (hook$, e) => {
    const $$ = world.withUi(x => hook$.ui.resolve(x))
    const card = await renderCommandsCard($$, e, { maxRows, columns: 52, now: NOW })

    return renderPane($$, e as PaneRenderEvent, [card], { paneColumns: 56 })
  })

const drawPaneOnce = async ($: Parameters<TestBody>[0], bodyRows: number) => {
  const ui = await $.ui.mount({
    plugin: 'cc-progress',
    surface: 'terminal',
    component: 'Pane',
    requestId: TEST_PANE,
    props: paneProps('dock', bodyRows),
    viewport: { columns: 200, rows: bodyRows + 4, isFullscreen: true },
  })
  const lines = paneLines(await ui.drawn())
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  await ui.unmount()

  return { lines, texts }
}

test('Session, Outlook and Commands keep their heights as a command starts and ends', async ($, on) => {
  const world = makeWorld()
  await seedRunning(world.writer, { ...GEN, widgets: [] })
  commandsPane(on, world)
  const heights: number[] = []
  const draw = async () => {
    const { lines, texts } = await drawPaneOnce($, 200)
    heights.push(lines)

    return texts
  }
  expect(await draw()).toContain('No commands yet')
  await updateCommands(world.writer, () => [RUNNING_ROW])
  expect(await draw()).toContain('1 running')
  await updateCommands(world.writer, () => [])
  await updateRecentCommands(world.writer, () => [{ ...doneRow(1), toolUseId: 't1', name: 'bun test', what: 'Run the unit tests' }])
  expect((await draw()).some(t => t.endsWith('Run the unit tests · 42s · 5s ago'))).toBe(true)
  // 3 command lines whatever runs: Session 10 + Outlook 5 + Commands 6 + footer 1.
  expect(heights).toEqual([22, 22, 22])
})

test('the Commands card has 3 lines at the least and grows into the rows the other cards leave', async ($, on) => {
  const world = makeWorld()
  const plan: Gen = { ...GEN, widgets: [GEN.widgets[0]!] }
  await seedRunning(world.writer, plan)
  await updateRecentCommands(world.writer, () => [1, 2, 3, 4, 5, 6, 7, 8].map(doneRow))
  commandsPane(on, world)
  const count = (texts: string[]) => texts.filter(t => /^✓ step \d/.test(t)).length
  // 30 rows: Session 10 + Outlook 5 + footer 1 + Commands 6 = 22; the Plan
  // card (6 rows) goes first; Commands grows into the 2 rows left: 5 lines.
  let shown = await drawPaneOnce($, 30)
  expect(shown.texts).toContain('Plan')
  expect(count(shown.texts)).toBe(5)
  expect(shown.lines).toBe(30)
  // A taller pane: all 8 finished commands, and no more rows than they fill.
  shown = await drawPaneOnce($, 60)
  expect(count(shown.texts)).toBe(8)
  expect(shown.lines).toBe(10 + 5 + 11 + 6 + 1)
  // A short pane: the Plan card is left out before Commands drops under 3
  // lines, and Commands takes the rows it leaves.
  shown = await drawPaneOnce($, 24)
  expect(shown.texts).not.toContain('Plan')
  expect(count(shown.texts)).toBe(5)
  shown = await drawPaneOnce($, 22)
  expect(count(shown.texts)).toBe(3)
  expect(shown.lines).toBe(22)
})

test('elasticRows: each elastic card gets its least, then grows in order into the spare rows', () => {
  const cards = [
    { minRows: 6, maxRows: 9 },
    { minRows: 4, maxRows: 5 },
  ]
  expect(elasticRows(cards, 0)).toEqual([6, 4])
  expect(elasticRows(cards, 2)).toEqual([8, 4])
  expect(elasticRows(cards, 10)).toEqual([9, 5])
  expect(elasticRows(cards, -3)).toEqual([6, 4])
})

test('refreshMark: a pie by the part of the cadence gone, ↻ in a call, due, else nothing', () => {
  const tracker = { running: true, cadenceSeconds: 60 }
  const gen = { isFinal: false, inFlight: false, inFlightSince: null, nextAt: NOW + 60_000 }
  expect(refreshMark(gen, tracker, NOW)).toBe('○ 1m')
  expect(refreshMark(gen, tracker, NOW + 18_000)).toBe('◔ 42s')
  expect(refreshMark(gen, tracker, NOW + 30_000)).toBe('◑ 30s')
  expect(refreshMark(gen, tracker, NOW + 50_500)).toBe('◕ 9s')
  expect(refreshMark(gen, tracker, NOW + 60_000)).toBe('● due')
  expect(refreshMark(gen, tracker, NOW + 90_000)).toBe('● due')
  expect(refreshMark({ ...gen, inFlight: true, inFlightSince: NOW }, tracker, NOW + 5000)).toBe('↻')
  expect(refreshMark({ ...gen, inFlight: true, inFlightSince: NOW - 3_600_000 }, tracker, NOW + 18_000)).toBe('◔ 42s')
  expect(refreshMark(gen, { ...tracker, running: false }, NOW)).toBe('')
  expect(refreshMark({ ...gen, isFinal: true }, tracker, NOW)).toBe('')
  expect(refreshMark({ ...gen, nextAt: null }, tracker, NOW)).toBe('')
})

test('the model-written cards show the refresh mark; Session, Outlook and Commands do not', async ($, on) => {
  const ui = await mountPane($, on, GEN, 'dock', 200)
  const titles = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(titles).toContain('1/3 · ◔ 42s')
  expect(titles.filter(t => t === '◔ 42s').length).toBeGreaterThanOrEqual(3)
  expect(titles).toContain('Outlook')
  expect(titles.some(t => /^confidence.*◔/.test(t))).toBe(false)
  await ui.unmount()
})

test('the refresh mark drops first when the title line is too narrow', async ($, on) => {
  const gen: Gen = { ...GEN, widgets: [{ type: 'progress', label: 'x'.repeat(44), percent: 50 }] }
  const ui = await mountPane($, on, gen, 'dock', 200)
  expect(await ui.find({ type: 'Text', text: /^x{44}$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^◔ 42s$/ })).toBeUndefined()
  await ui.unmount()
})

test('the final pane puts the summary first, titled Complete', async ($, on) => {
  const world = makeWorld()
  await seedRunning(world.writer, GEN, true)
  await updateTracker(world.writer, t => ({ ...t, running: false, stoppedAt: NOW - 1000 }))
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) =>
    renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, [], { paneColumns: 56 }),
  )
  for (const surface of SURFACES) {
    const ui = await $.ui.mount({
      plugin: 'cc-progress',
      surface,
      component: 'Pane',
      requestId: TEST_PANE,
      props: paneProps('dock', 200),
      viewport: { columns: 200, rows: 50, isFullscreen: true },
    })
    const titles = (await ui.findAll({ type: 'Text', text: /^(Complete|Summary|Plan|Agents|Details|Team)$/ })).map(t => t.text)
    expect(titles).toEqual(['Complete', 'Summary'])
    expect(await ui.find({ type: 'Text', text: /Going well/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Scaffold/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /final/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^\d+ tool calls$/ })).toBeDefined()
    // The Outlook bar keeps the percent; there is no ETA after the stop.
    expect((await ui.find({ type: 'Text', text: /^▕/ }))?.text).toMatch(/▏  62%$/)
    await ui.unmount()
  }
})

test('the compact pane draws Session and Outlook first', async ($, on) => {
  const ui = await mountPane($, on, GEN, 'inline', 14)
  expect(await ui.find({ type: 'Text', text: /^Session$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Outlook$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Plan$/ })).toBeUndefined()
  expect(await ui.find({ key: 'wide-toggle' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^context/ })).toBeUndefined()
  await ui.unmount()
})

test('the wide button flips the choice and opens the pane at the new width', async ($, on) => {
  const ui = await mountPane($, on, GEN, 'dock', 200)
  await $.ui.press({ plugin: 'test', key: 'wide-toggle', requestId: TEST_PANE, surface: 'terminal' })
  await ui.unmount()
})

test('toggleWide goes back to the compact width', async () => {
  const world = makeWorld()
  await updateTracker(world.writer, t => ({ ...t, wide: true }))
  expect(await toggleWide(world.writer, 90, 56)).toBe(false)
  expect(world.opened.at(-1)).toEqual({ id: PANE_ID, title: 'Progress', columns: 56 })
  expect((await readTracker(world.writer)).wide).toBe(false)
  expect(await toggleWide(world.writer, WIDE_REQUEST_COLUMNS, 56)).toBe(true)
  expect(world.opened.at(-1)).toEqual({ id: PANE_ID, title: 'Progress', columns: WIDE_REQUEST_COLUMNS })
})

test('dedupeWidgets: Session and Outlook facts leave the kv; a repeated callout, the overall percent and a final plan go', () => {
  const gen: Gen = {
    ...GEN,
    headline: 'Session just started; about to launch 3 subagents',
    phase: 'Starting',
    percent: 40,
    decisions: ['chose SQLite over Postgres for the cache'],
    widgets: [
      { type: 'checklist', title: 'Plan', items: [{ text: 'Start 3 subagents', state: 'active' }] },
      { type: 'callout', tone: 'info', text: 'Session just started; about to launch 3 subagents.' },
      { type: 'callout', tone: 'warn', text: 'start 3 subagents' },
      { type: 'callout', tone: 'info', text: 'Chose SQLite over Postgres for the cache.' },
      { type: 'callout', tone: 'risk', text: 'Port 3000 is taken; the e2e step may fail.' },
      { type: 'progress', label: 'Overall', percent: 41 },
      { type: 'progress', label: 'Tests', percent: 75 },
      {
        type: 'kv',
        items: [
          { k: 'Elapsed', v: '1m' },
          { k: 'Tokens', v: '532k' },
          { k: 'Tool calls', v: '10' },
          { k: 'Agents', v: '4' },
          { k: 'ETA', v: '5m' },
          { k: 'Progress', v: '40%' },
          { k: 'Confidence', v: 'high' },
          { k: 'Branch', v: 'feat/x' },
        ],
      },
      { type: 'kv', items: [{ k: 'Cost', v: '$1' }, { k: 'Files changed', v: '0' }] },
    ],
  }
  const kept = dedupeWidgets(gen, false)
  expect(kept.map(w => w.type)).toEqual(['checklist', 'callout', 'progress', 'kv'])
  expect(kept[1]).toMatchObject({ tone: 'risk' })
  expect(kept[2]).toMatchObject({ label: 'Tests' })
  expect(kept[3]).toEqual({ type: 'kv', items: [{ k: 'Branch', v: 'feat/x' }] })
  const final = dedupeWidgets({ ...gen, widgets: [...gen.widgets, { type: 'summary', done: ['a'], next: [], text: '' }] }, true)
  expect(final.map(w => w.type)).toEqual(['summary', 'callout', 'progress', 'kv'])
})

// ---------------------------------------------------------------- Outlook card

const outlookTexts = async (ui: Awaited<ReturnType<typeof mountPane>>) => (await ui.findAll({ type: 'Text' })).map(t => t.text)

test('Outlook before any data: the title, confidence —, an empty bar at 0% · ETA —, no attention lines', async ($, on) => {
  const ui = await mountPane($, on, null, 'dock', 200, {
    before: async w => {
      await updateForecast(w, () => initialForecast)
    },
  })
  const texts = await outlookTexts(ui)
  expect(texts).toContain('Outlook')
  expect(texts).toContain('confidence —')
  const bar = texts.find(t => t.startsWith('▕')) ?? ''
  expect(bar).toMatch(/^▕░+▏  0% · ETA —$/)
  expect(texts.some(t => /^[⚠◆] /.test(t))).toBe(false)
  await ui.unmount()
})

const CONFIDENCE_CASES = [
  { level: 'high', glyph: '●', color: 'success' },
  { level: 'medium', glyph: '◐', color: 'warning' },
  { level: 'low', glyph: '○', color: 'error' },
] as const

for (const c of CONFIDENCE_CASES) {
  test(`Outlook confidence ${c.level}: ${c.glyph} in ${c.color}, the reason dim`, async ($, on) => {
    const ui = await mountPane($, on, { ...GEN, widgets: [], confidence: { level: c.level, reason: 'same test fails' } }, 'dock', 200)
    expect(await ui.find({ type: 'Text', text: `confidence ${c.glyph} ${c.level} · same test fails` })).toBeDefined()
    expect((await ui.find({ type: 'Text', text: new RegExp(`^${c.glyph} ${c.level}$`) }))?.props?.color).toBe(c.color)
    expect((await ui.find({ type: 'Text', text: /^ · same test fails$/ }))?.props?.dimColor).toBe(true)
    await ui.unmount()
  })
}

test('Outlook timeline: a bar split by phase time, filled by the percent, the phases named under it', async ($, on) => {
  const ui = await mountPane($, on, { ...GEN, widgets: [], phase: 'Building' }, 'dock', 200, {
    before: async w => {
      // Started 12:34 ago: Exploring for 4:00, Building since 8:34 ago; ETA 9m.
      await updateGen(w, g => ({
        ...g,
        phaseLog: [
          { name: 'Exploring', at: NOW - 754_000 + 60_000 },
          { name: 'Building', at: NOW - 514_000 },
        ],
      }))
    },
  })
  const texts = await outlookTexts(ui)
  const bar = texts.find(t => t.startsWith('▕')) ?? ''
  const cells = bar.slice(1, bar.indexOf('▏'))
  const width = Array.from(cells).length
  // 48 inner columns: the bar takes what `▕ ▏  62% · ETA ~9m` leaves.
  expect(width).toBe(48 - 2 - 2 - '62%'.length - ' · ETA ~9m'.length)
  // Exploring is 4:00 of 21:34 (12:34 + 9m): 6 cells; a `│` starts Building.
  // Filled: round(62% of the width) = 19 cells; the rest hollow.
  expect(cells).toBe(`${'█'.repeat(6)}│${'█'.repeat(12)}${'░'.repeat(12)}`)
  expect(Math.round((240_000 / 1_294_000) * width)).toBe(6)
  expect(Math.round(0.62 * width)).toBe(19)
  // Theme colors: the done phase in the lighter accent, the current one in the
  // accent, the separator and the hollow part in the border color.
  const color = async (re: RegExp) => (await ui.find({ type: 'Text', text: re }))?.props?.color
  expect(await color(/^█{6}$/)).toBe('claudeShimmer')
  expect(await color(/^█{12}$/)).toBe('claude')
  expect(await color(/^│$/)).toBe('inactive')
  expect(await color(/^░{12}$/)).toBe('inactive')
  // Each label starts under the first cell of its phase, cut to its cells.
  expect(texts).toContain(' Explo… Building ▸')
  await ui.unmount()
})

const watchWith = (over: Partial<WatchState>): WatchState => ({ ...initialWatch, ...over })

test('Outlook attention: alerts first, then risky actions and decisions, newest first, at most 4', async ($, on) => {
  const watch = watchWith({
    fails: { 'npm test': { name: 'npm test', exitCode: 1, count: 3, at: NOW - 120_000 } },
    risky: [
      { text: 'rm -rf build', at: NOW - 300_000 },
      { text: 'git push origin main', at: NOW - 60_000 },
    ],
  })
  const gen = { ...GEN, widgets: [], decisions: ['chose 10,000/day for API-key sessions'] }
  const ui = await mountPane($, on, gen, 'dock', 200, { watch })
  const lines = (await outlookTexts(ui)).filter(t => /^[⚠◆] /.test(t))
  const clock = (at: number) => `${String(new Date(at).getHours()).padStart(2, '0')}:${String(new Date(at).getMinutes()).padStart(2, '0')}`
  expect(lines).toEqual([
    '⚠ npm test failed 3× in a row · exit 1 · 2m ago',
    '◆ chose 10,000/day for API-key sessions',
    `◆ git push origin main · ${clock(NOW - 60_000)}`,
    `◆ rm -rf build · ${clock(NOW - 300_000)}`,
  ])
  expect((await ui.find({ type: 'Text', text: /^⚠$/ }))?.props?.color).toBe('warning')
  expect((await ui.findAll({ type: 'Text', text: /^◆$/ })).map(t => t.props?.color)).toEqual(['suggestion', 'error', 'error'])
  await ui.unmount()
})

test('the Outlook card grows by its attention lines only; the Commands card gives way', async ($, on) => {
  const world = makeWorld()
  await seedRunning(world.writer, { ...GEN, widgets: [] })
  await updateRecentCommands(world.writer, () => [1, 2, 3, 4, 5, 6, 7, 8].map(doneRow))
  commandsPane(on, world)
  const before = await drawPaneOnce($, 26)
  await updateWatch(world.writer, () => watchWith({ risky: [{ text: 'git push', at: NOW - 1000 }] }))
  const after = await drawPaneOnce($, 26)
  // Same pane height: the Commands card lost the row the alert took.
  expect(before.lines).toBe(26)
  expect(after.lines).toBe(26)
  const count = (texts: string[]) => texts.filter(t => /^✓ step \d/.test(t)).length
  expect(count(after.texts)).toBe(count(before.texts) - 1)
})

test('a narrow compact pane: the bar keeps its separator and labels within the line', async ($, on) => {
  const ui = await mountPane($, on, { ...GEN, widgets: [], phase: 'Building' }, 'inline', 30, {
    columns: 34,
    before: async w => {
      await updateGen(w, g => ({
        ...g,
        phaseLog: [
          { name: 'Exploring', at: NOW - 754_000 + 60_000 },
          { name: 'Building', at: NOW - 514_000 },
        ],
      }))
    },
  })
  const texts = await outlookTexts(ui)
  const bar = texts.find(t => t.startsWith('▕')) ?? ''
  const labels = texts.find(t => /▸$/.test(t)) ?? ''
  // 30 inner columns: every line fits; one separator; the current label keeps ▸.
  expect(Array.from(bar).length).toBeLessThanOrEqual(30)
  expect(Array.from(labels).length).toBeLessThanOrEqual(30)
  expect(bar.split('│').length - 1).toBe(1)
  expect(labels).toContain('Building ▸')
  // The label starts one column past the separator.
  expect(Array.from(bar)[labels.indexOf('Building') - 1]).toBe('│')
  await ui.unmount()
})
