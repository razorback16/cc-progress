import { describe, expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import type { AgentRow, AgentTable, CommandRow, Gen, TrackerState } from '../types'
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
  matchModelItems,
  paneColumnsFor,
  teamActivity,
  teamRows,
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
  confidence: 'med',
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
    { type: 'agents', items: [{ name: 'Collectors', doing: 'render.tsx', status: 'running' }] },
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
    expect(LABEL).toBe('progress'.length + 1)
  })

  test('etaView counts the forecast ETA down from etaAt', () => {
    const base = { now: NOW, tracker: RUNNING_TRACKER, gen: initialGen }
    const f = { ...initialForecast, etaMs: 540_000, etaSource: 'blend' as const }
    expect(etaView({ ...base, forecast: f })).toEqual({ text: '~9m', tag: 'blend', isOverdue: false })
    expect(etaView({ ...base, forecast: { ...f, etaAt: NOW - 120_000 } })).toEqual({
      text: '~7m',
      tag: 'blend',
      isOverdue: false,
    })
    // Ran out: overdue, never "~0s".
    expect(etaView({ ...base, forecast: { ...f, etaAt: NOW - 600_000 } })).toEqual({
      text: 'overdue',
      tag: 'blend',
      isOverdue: true,
    })
  })

  test('etaView says overdue when the forecast is flagged, and counts the model ETA down', () => {
    const base = { now: NOW, tracker: RUNNING_TRACKER }
    expect(
      etaView({ ...base, gen: initialGen, forecast: { ...initialForecast, isOverdue: true } }),
    ).toEqual({ text: 'overdue', tag: '', isOverdue: true })
    const g = { ...initialGen, gen: GEN, genAt: NOW - 240_000 } // etaMinutes 9, 4 minutes ago
    expect(etaView({ ...base, gen: g, forecast: initialForecast })).toEqual({
      text: '~5m',
      tag: 'model',
      isOverdue: false,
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

test('the running pane draws the session, an extra card and every gen widget, with no live Agents card', async ($, on) => {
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
    expect(await text(/^elapsed/)).toContain('~9m')
    expect(await text(/^elapsed/)).toContain('$1.23')
    expect(await text(/^limits/)).toContain('↺ 2h10m')
    expect(await text(/^tokens/)).toContain('burn 12k/min')
    expect(await text(/^files/)).toContain('1 file')
    expect(await text(/^files/)).toContain('tracker $0.04 · 6 calls')
    // One Team card (no Agents card): the live agents, with the model's text on its match.
    expect(await text(/^Agents$/)).toBeUndefined()
    expect(await text(/^Team$/)).toBe('Team')
    expect(await text(/^● Collectors  render\.tsx +3:20$/)).toBeDefined()
    expect(await text(/^✓ Scaffold  Wrote state\.ts$/)).toBeDefined()
    // The Plan card shows the active step: the phase is not on the progress row too.
    expect(await text(/^progress/)).not.toContain('Building the pane')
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
      await ui.findAll({ type: 'Text', text: /^(progress|elapsed|context|limits|tokens|files) / })
    ).filter(r => (r.text ?? '').length > LABEL)
    const labels = rows.map(r => /^\S+/.exec(r.text ?? '')?.[0])
    expect(labels).toEqual(['progress', 'elapsed', 'context', 'limits', 'tokens', 'files'])
    for (const row of rows) {
      const text = row.text ?? ''
      // Spaces up to the column, then the value starts right at it.
      expect(text.slice(0, LABEL).trimEnd().length).toBeLessThan(LABEL)
      expect(text.charAt(LABEL)).not.toBe(' ')
    }
    expect(rows.find(r => r.text?.startsWith('elapsed'))?.text).toStartWith('elapsed  12:34')
    expect(rows.find(r => r.text?.startsWith('files'))?.text).toStartWith('files    1 file')
    expect(rows.find(r => r.text?.startsWith('progress'))?.text).toMatch(/^progress [▓░]/)
    expect(rows.find(r => r.text?.startsWith('context'))?.text).toMatch(/^context  [▓░]/)
    await ui.unmount()
  }
})

test('the session card counts the ETA down and says overdue', async ($, on) => {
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
  expect((await ui.find({ type: 'Text', text: /^elapsed/ }))?.text).toContain('eta ~6m blend')
  await ui.unmount()

  await updateForecast(world.writer, f => ({ ...f, etaMs: null, etaSource: null, etaAt: null, isOverdue: true }))
  ui = await mount()
  const row = (await ui.find({ type: 'Text', text: /^elapsed/ }))?.text
  expect(row).toContain('eta overdue')
  expect(row).not.toContain('~0s')
  expect((await ui.find({ type: 'Text', text: /^overdue$/ }))?.props.color).toBe('warning')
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

const TALL_TEAM: Gen = {
  ...GEN,
  widgets: [
    {
      type: 'agents',
      items: ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'].map(name => ({
        name,
        doing: 'Bash: npm test',
        status: 'running' as const,
      })),
    },
    { type: 'progress', label: 'Tests', percent: 50 },
  ],
}

/** 8 live subagents: the Team card reserves its cap (6 lines). */
const EIGHT_AGENTS: AgentTable = Object.fromEntries(
  ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'].map((name, i) => [
    `id${i}`,
    agent(`id${i}`, { name, startedAt: NOW - 100 + i }),
  ]),
)

const mountPane = async (
  $: Parameters<TestBody>[0],
  on: Parameters<TestBody>[1],
  gen: Gen | null,
  placement: 'dock' | 'inline',
  bodyRows: number,
  agents?: AgentTable,
  extras: ExtraCard[] = [],
) => {
  const world = makeWorld()
  await seedRunning(world.writer, gen)
  if (agents !== undefined) await updateAgents(world.writer, () => agents)
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) =>
    renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, extras, { paneColumns: 56 }),
  )

  return $.ui.mount({
    plugin: 'cc-progress',
    surface: 'terminal',
    component: 'Pane',
    requestId: TEST_PANE,
    props: paneProps(placement, bodyRows),
    viewport: { columns: 200, rows: bodyRows + 4, isFullscreen: placement === 'dock' },
  })
}

test('the Team card reserves at most TEAM_CAP lines; more agents fold into +N more', async ($, on) => {
  const ui = await mountPane($, on, TALL_TEAM, 'dock', 200, EIGHT_AGENTS)
  const agents = (await ui.findAll({ type: 'Text', text: /^● s\d/ })).map(t => t.text.slice(0, 4))
  expect(agents).toEqual(['● s1', '● s2', '● s3', '● s4', '● s5'])
  expect((await ui.find({ type: 'Text', text: /^\+\d+ more$/ }))?.text).toBe('+3 more')
  await ui.unmount()
})

test('a short pane shrinks the Team card to the rows left, with +N more', async ($, on) => {
  // Session 11 + footer 1 = 12 fixed rows (no gaps); 7 rows left. The Team
  // card reserves 6 lines (9 rows): it shrinks to its title, 3 agents and +5 more.
  const ui = await mountPane($, on, TALL_TEAM, 'dock', 19, EIGHT_AGENTS)
  expect(await ui.find({ type: 'Text', text: /^Team$/ })).toBeDefined()
  const agents = (await ui.findAll({ type: 'Text', text: /^● s\d/ })).map(t => t.text.slice(0, 4))
  expect(agents).toEqual(['● s1', '● s2', '● s3'])
  expect((await ui.find({ type: 'Text', text: /^\+\d+ more$/ }))?.text).toBe('+5 more')
  // No room is left for the other cards.
  expect(await ui.find({ type: 'Text', text: /^Tests$/ })).toBeUndefined()
  await ui.unmount()
})

test('a tall card that cannot shrink is skipped, and the cards after it still draw', async ($, on) => {
  const gen: Gen = {
    ...GEN,
    widgets: [
      { type: 'callout', tone: 'risk', text: 'word '.repeat(96).trim() },
      { type: 'progress', label: 'Tests', percent: 50 },
    ],
  }
  // 12 fixed rows + the live Team card (4 agents: 7 rows) = 19; the callout
  // needs 13 more (no gap), the progress card 4.
  const ui = await mountPane($, on, gen, 'dock', 27)
  expect(await ui.find({ type: 'Text', text: /^Risk$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Tests$/ })).toBeDefined()
  await ui.unmount()
})

test('the compact pane shrinks a tall Team card too', async ($, on) => {
  // Inline: Session 7 rows and no gaps; 4 rows left: title, 1 agent and +7 more.
  const ui = await mountPane($, on, TALL_TEAM, 'inline', 11, EIGHT_AGENTS)
  expect(await ui.find({ type: 'Text', text: /^Team$/ })).toBeDefined()
  expect((await ui.findAll({ type: 'Text', text: /^● s\d/ })).length).toBe(1)
  expect((await ui.find({ type: 'Text', text: /^\+\d+ more$/ }))?.text).toBe('+7 more')
  await ui.unmount()
})

test('with no agents widget from the model, the Team card shows the live agents', async ($, on) => {
  // A view with no agents widget: the Team card comes from the agent table.
  const ui = await mountPane($, on, { ...GEN, widgets: GEN.widgets.filter(w => w.type !== 'agents') }, 'dock', 200)
  expect(await ui.find({ type: 'Text', text: /^Team$/ })).toBeDefined()
  const rows = (await ui.findAll({ type: 'Text', text: /^[●✓✗◌] / })).map(t => t.text)
  // Running first (main first), then done or failed.
  expect(rows.slice(0, 4).map(r => r.replace(/ +/g, ' '))).toEqual([
    '● main Start a subagent 12k',
    '● Collectors Edit hooks/collectors.ts 3:20',
    '✓ Scaffold Wrote state.ts',
    '✗ Ticker',
  ])
  await ui.unmount()
})

test('before the first view, with only main known, the Team card is one line', async ($, on) => {
  const first = await mountPane($, on, null, 'dock', 200, { main: agent('main', { status: 'idle' }) })
  expect((await first.findAll({ type: 'Text', text: /^[●✓✗◌] / })).map(t => t.text)).toEqual(['◌ main'])
  expect(await first.find({ type: 'Text', text: /Waiting for the first progress view/ })).toBeDefined()
  await first.unmount()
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

test('Session, Commands and Team keep their heights as a command starts and ends', async ($, on) => {
  const world = makeWorld()
  // A view with only the Team widget: the pane is just the 3 reserved cards.
  await seedRunning(world.writer, { ...GEN, widgets: GEN.widgets.filter(w => w.type === 'agents') })
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, async (hook$, e) => {
    const $$ = world.withUi(x => hook$.ui.resolve(x))
    const card = await renderCommandsCard($$, e, { maxRows: 3, columns: 52, now: NOW })

    return renderPane($$, e as PaneRenderEvent, [card], { paneColumns: 56 })
  })
  const heights: number[] = []
  const draw = async () => {
    const ui = await $.ui.mount({
      plugin: 'cc-progress',
      surface: 'terminal',
      component: 'Pane',
      requestId: TEST_PANE,
      props: paneProps('dock', 200),
      viewport: { columns: 200, rows: 204, isFullscreen: true },
    })
    heights.push(paneLines(await ui.drawn()))
    const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    await ui.unmount()

    return texts
  }
  // Nothing has run yet.
  expect(await draw()).toContain('No commands yet')
  // A command starts (with an output line).
  await updateCommands(world.writer, () => [
    {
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
    },
  ])
  expect(await draw()).toContain('1 running')
  // It ends; an agent finishes too.
  await updateCommands(world.writer, () => [])
  await updateRecentCommands(world.writer, () => [
    {
      toolUseId: 't1',
      agentId: 'main',
      label: 'bun test',
      name: 'bun test',
      what: 'Run the unit tests',
      startedAt: NOW - 47_000,
      endedAt: NOW - 5000,
      status: 'done',
      exitCode: 0,
    },
  ])
  await updateAgents(world.writer, list => ({ ...list, a2: { ...list.a2!, status: 'completed', lastJob: 'Wired collectors' } }))
  expect((await draw()).some(t => t.endsWith('Run the unit tests · 42s · 5s ago'))).toBe(true)
  expect(new Set(heights).size).toBe(1)
})

test('refreshMark: a pie by the part of the cadence gone, ↻ in a call, due, else nothing', () => {
  const tracker = { running: true, cadenceSeconds: 60 }
  const gen = { isFinal: false, inFlight: false, inFlightSince: null, nextAt: NOW + 60_000 }
  // The pie steps: ○ ◔ ◑ ◕ as the cadence goes by.
  expect(refreshMark(gen, tracker, NOW)).toBe('○ 1m')
  expect(refreshMark(gen, tracker, NOW + 18_000)).toBe('◔ 42s')
  expect(refreshMark(gen, tracker, NOW + 30_000)).toBe('◑ 30s')
  expect(refreshMark(gen, tracker, NOW + 50_500)).toBe('◕ 9s')
  // Due (or a tick that will be skipped): no seconds.
  expect(refreshMark(gen, tracker, NOW + 60_000)).toBe('● due')
  expect(refreshMark(gen, tracker, NOW + 90_000)).toBe('● due')
  // A model call with a live claim runs.
  expect(refreshMark({ ...gen, inFlight: true, inFlightSince: NOW }, tracker, NOW + 5000)).toBe('↻')
  // A stale claim does not count as a call.
  expect(refreshMark({ ...gen, inFlight: true, inFlightSince: NOW - 3_600_000 }, tracker, NOW + 18_000)).toBe('◔ 42s')
  // Stopped, final, or no tick planned: nothing.
  expect(refreshMark(gen, { ...tracker, running: false }, NOW)).toBe('')
  expect(refreshMark({ ...gen, isFinal: true }, tracker, NOW)).toBe('')
  expect(refreshMark({ ...gen, nextAt: null }, tracker, NOW)).toBe('')
})

test('the model-written cards show the refresh mark; the live Team, Session and Commands do not', async ($, on) => {
  const ui = await mountPane($, on, GEN, 'dock', 200)
  const titles = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  // The checklist keeps its own aside first.
  expect(titles).toContain('1/3 · ◔ 42s')
  expect(titles.filter(t => t === '◔ 42s').length).toBeGreaterThanOrEqual(3)
  expect(titles).toContain('Team')
  await ui.unmount()
})

test('the live Team card has no refresh mark', async ($, on) => {
  // No agents widget from the model: only the progress card has the mark.
  const live = await mountPane(
    $,
    on,
    { ...GEN, widgets: [{ type: 'progress', label: 'Tests', percent: 50 }] },
    'dock',
    200,
  )
  const liveTexts = (await live.findAll({ type: 'Text' })).map(t => t.text)
  expect(liveTexts.filter(t => t === '◔ 42s').length).toBe(1)
  await live.unmount()
})

test('the refresh mark drops first when the title line is too narrow', async ($, on) => {
  const gen: Gen = { ...GEN, widgets: [{ type: 'progress', label: 'x'.repeat(44), percent: 50 }] }
  const ui = await mountPane($, on, gen, 'dock', 200)
  // 48 inner columns: a 44-column title leaves no room for "◔ 42s".
  expect(await ui.find({ type: 'Text', text: /^x{44}$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^◔ 42s$/ })).toBeUndefined()
  await ui.unmount()
})

test('a busy run (5 subagents, a full Commands card) still draws the model view', async ($, on) => {
  // A /progress start in the middle of a task: the subagents and their
  // commands already run. The live Agents card took the room and every gen
  // card dropped, so the model view looked as if it never updated.
  const world = makeWorld()
  const team: Gen = {
    ...GEN,
    widgets: [
      {
        type: 'agents',
        items: ['main', 's1', 's2', 's3', 's4', 's5'].map(name => ({
          name,
          doing: 'Bash: for i in $(seq 1 60)',
          status: 'running' as const,
        })),
      },
      GEN.widgets[0]!,
      { type: 'callout', tone: 'info', text: 'Five loops run in parallel.' },
    ],
  }
  await seedRunning(world.writer, team)
  await updateAgents(world.writer, () => ({
    main: agent('main', { activity: 'Agent: loops' }),
    ...Object.fromEntries(
      [1, 2, 3, 4, 5].map(n => [
        `x${n}`,
        agent(`x${n}`, { name: `s${n}`, startedAt: NOW - n, activity: 'Bash: for i in $(seq 1 60)' }),
      ]),
    ),
  }))
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) => {
    const { Box, Text } = hook$.ui.resolve(e)
    // The Commands card at its full height: 3 rows of 5, then "+2 more".
    const commands = (
      <Box borderStyle="round" paddingX={1} flexDirection="column">
        <Text>Commands (5 running)</Text>
      </Box>
    )

    return renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, [{ tree: commands, rows: 10 }], {
      paneColumns: 56,
    })
  })
  const ui = await $.ui.mount({
    plugin: 'cc-progress',
    surface: 'terminal',
    component: 'Pane',
    requestId: TEST_PANE,
    props: paneProps('dock', 44),
    viewport: { columns: 200, rows: 50, isFullscreen: true },
  })
  expect(await ui.find({ type: 'Text', text: /^Agents$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Team$/ })).toBeDefined()
  // The model's text for s5 is a shell command (the Commands card has it): the row has none.
  expect((await ui.find({ type: 'Text', text: /^● s5\b/ }))?.text).not.toMatch(/Bash|seq/)
  expect(await ui.find({ type: 'Text', text: /^Plan$/ })).toBeDefined()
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
    const titles = (await ui.findAll({ type: 'Text', text: /^(Complete|Summary|Plan|Agents|Details)$/ })).map(t => t.text)
    // One "Complete" (the Session card); the summary card is "Summary"; its done
    // list replaces the Plan card; the kv held only a Session fact (files).
    expect(titles).toEqual(['Complete', 'Summary'])
    // The headline is the verdict: the summary text is not said again.
    expect(await ui.find({ type: 'Text', text: /Going well/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /Scaffold/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /final/ })).toBeUndefined()
    expect(await ui.find({ type: 'Text', text: /^\d+ tool calls$/ })).toBeDefined()
    await ui.unmount()
  }
})

test('the compact pane draws the session and the Team card first', async ($, on) => {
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
    props: paneProps('inline', 14),
    viewport: { columns: 100, rows: 30, isFullscreen: false },
  })
  expect(await ui.find({ type: 'Text', text: /^Session$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Team$/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /^Agents$/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^Plan$/ })).toBeUndefined()
  expect(await ui.find({ key: 'wide-toggle' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /^context/ })).toBeUndefined()
  await ui.unmount()
})

test('the wide button flips the choice and opens the pane at the new width', async ($, on) => {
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
    props: paneProps('dock', 200),
    viewport: { columns: 200, rows: 50, isFullscreen: true },
  })
  // The test hook drew the tree, so its Button is the test's own ("test").
  await $.ui.press({ plugin: 'test', key: 'wide-toggle', requestId: TEST_PANE, surface: 'terminal' })
  expect((await readTracker(world.writer)).wide).toBe(true)
  expect(world.opened.at(-1)).toEqual({ id: PANE_ID, title: 'Progress', columns: WIDE_REQUEST_COLUMNS })
  await ui.unmount()
})

test('toggleWide goes back to the compact width', async () => {
  const world = makeWorld()
  await updateTracker(world.writer, t => ({ ...t, wide: true }))
  expect(await toggleWide(world.writer, 90, 56)).toBe(false)
  expect(world.opened.at(-1)).toEqual({ id: PANE_ID, title: 'Progress', columns: 56 })
})

// ---------------------------------------------------------------- Team rows: live list, model text

const LIVE_FOUR: AgentTable = {
  main: agent('main', { status: 'waiting', activity: 'Waiting for subagents' }),
  ...Object.fromEntries(
    [1, 2, 3, 4].map(n => [`ab${n}c`, agent(`ab${n}c`, { name: `Run shard ${n} loop`, startedAt: NOW - 10 + n, activity: `Bash: shard ${n}` })]),
  ),
}

test('a model widget with 1 agent and 4 live subagents: 5 rows, the model text on its match only', async ($, on) => {
  const gen: Gen = {
    ...GEN,
    widgets: [{ type: 'agents', items: [{ name: 'main', doing: 'Preparing to start 3 subagents', status: 'running' }] }],
  }
  const withText: Gen = {
    ...GEN,
    widgets: [{ type: 'agents', items: [{ id: 'ab2c', name: 'Run shard 2 loop', doing: 'Looping, 46/50', status: 'running' }] }],
  }
  // A model view that knows only main: every live subagent still shows.
  const ui = await mountPane($, on, gen, 'dock', 200, LIVE_FOUR)
  const rows = (await ui.findAll({ type: 'Text', text: /^[●✓✗◌] / })).map(t => t.text)
  // A Bash activity is the Commands card's: the subagent rows show their name and time only.
  expect(rows.map(r => r.replace(/ +/g, ' '))).toEqual([
    '● Run shard 1 loop 0:00',
    '● Run shard 2 loop 0:00',
    '● Run shard 3 loop 0:00',
    '● Run shard 4 loop 0:00',
    '● main Preparing to start 3 subagents',
  ])
  await ui.unmount()
  const t = teamRows({ gen: { ...initialGen, gen: withText }, agents: LIVE_FOUR })
  expect(t.widget.items.map(i => i.doing)).toEqual(['', 'Looping, 46/50', '', '', ''])
  expect(t.fromModel).toEqual([false, true, false, false, false])
})

test('the live status beats the model status; a stale model text gives way to the live one', () => {
  const agents: AgentTable = {
    a1: agent('a1', { name: 'Build', status: 'completed', lastJob: 'Built 3 parts', startedAt: NOW - 5 }),
    a2: agent('a2', { name: 'Test', status: 'running', activity: 'Bash: npm test', startedAt: NOW - 4 }),
  }
  const gen: Gen = {
    ...GEN,
    widgets: [
      {
        type: 'agents',
        items: [
          { name: 'Build', doing: 'Building part 3', status: 'running' },
          { name: 'Test', doing: 'Runs the suite', status: 'done' },
        ],
      },
    ],
  }
  const t = teamRows({ gen: { ...initialGen, gen }, agents })
  expect(t.widget.items).toEqual([
    { name: 'Test', doing: '', status: 'running' },
    { name: 'Build', doing: 'Built 3 parts', status: 'done' },
  ])
  expect(t.fromModel).toEqual([false, false])
})

test('an agent unknown to the live table is not shown; a new agent shows before the model knows it', () => {
  const agents: AgentTable = { a1: agent('a1', { name: 'Build', startedAt: NOW - 5 }), main: agent('main', { status: 'idle' }) }
  const gen: Gen = {
    ...GEN,
    widgets: [{ type: 'agents', items: [{ name: 'Ghost', doing: 'Haunting', status: 'running' }] }],
  }
  const t = teamRows({ gen: { ...initialGen, gen }, agents })
  // main is idle with a subagent: not listed.
  expect(t.widget.items.map(i => i.name)).toEqual(['Build'])
  // A subagent whose name is not known yet shows its type, never its id.
  const fresh = teamRows({ gen: initialGen, agents: { f00ba4: agent('f00ba4', { type: 'Explore' }) } })
  expect(fresh.widget.items.map(i => i.name)).toEqual(['Explore'])
})

test('matchModelItems is strict: exact id, else a name only one live agent has', () => {
  const rows = [
    agent('aa1', { name: 'Run batch loop' }),
    agent('aa2', { name: 'Run batch loop' }),
    agent('aa3', { name: `Long ${'x'.repeat(100)}` }),
    agent('main'),
  ]
  const item = (over: Partial<{ id: string; name: string }>) => ({ name: '', doing: 'd', status: 'running' as const, ...over })
  // The same name twice: no match by name; the id decides.
  expect([...matchModelItems([item({ name: 'Run batch loop' })], rows).keys()]).toEqual([])
  expect([...matchModelItems([item({ id: 'aa2', name: 'Run batch loop' })], rows).keys()]).toEqual(['aa2'])
  // An id that no agent has matches nothing (no fall back to the name).
  expect([...matchModelItems([item({ id: 'zz9', name: 'main' })], rows).keys()]).toEqual([])
  // Case and spaces do not matter; the snapshot's cut name counts; a part of a name does not.
  expect([...matchModelItems([item({ name: '  MAIN ' })], rows).keys()]).toEqual(['main'])
  expect([...matchModelItems([item({ name: `Long ${'x'.repeat(74)}…` })], rows).keys()]).toEqual(['aa3'])
  expect([...matchModelItems([item({ name: 'Run batch' })], rows).keys()]).toEqual([])
  // One item, one agent: the first item wins.
  const two = matchModelItems([item({ id: 'aa1', name: 'a' }), { ...item({ id: 'aa1', name: 'b' }), doing: 'late' }], rows)
  expect(two.get('aa1')?.doing).toBe('d')
})

const TIMER_GEN = (name: string): Gen => ({
  ...GEN,
  widgets: [
    { type: 'agents', items: [{ name, doing: 'Looping', status: 'running' }] },
    { type: 'progress', label: 'Tests', percent: 50 },
  ],
})

test('the Team card shows the refresh timer while a shown row has the model text', async ($, on) => {
  const ui = await mountPane($, on, TIMER_GEN('Run shard 1 loop'), 'dock', 200, LIVE_FOUR)
  // The progress card and the Team card.
  expect((await ui.findAll({ type: 'Text', text: /^◔ 42s$/ })).length).toBe(2)
  expect(await ui.find({ type: 'Text', text: /^● Run shard 1 loop  Looping +0:00$/ })).toBeDefined()
  await ui.unmount()
})

test('the Team card has no refresh timer when no shown row has the model text', async ($, on) => {
  const ui = await mountPane($, on, TIMER_GEN('Ghost'), 'dock', 200, LIVE_FOUR)
  // Only the progress card.
  expect((await ui.findAll({ type: 'Text', text: /^◔ 42s$/ })).length).toBe(1)
  expect(await ui.find({ type: 'Text', text: /Ghost/ })).toBeUndefined()
  await ui.unmount()
})

// ---------------------------------------------------------------- Team rows: each fact in one card

const CMD = (over: Partial<CommandRow>): CommandRow => ({
  toolUseId: 't1',
  agentId: 'x1',
  command: 'for i in $(seq 1 40); do echo "stripe 3 step $i/40"; sleep 1; done',
  label: 'for i in $(seq 1 40)',
  name: 'step loop',
  what: 'Print 40 numbered steps',
  startedAt: NOW - 5000,
  isBackground: false,
  taskId: null,
  outputFile: null,
  lastSize: 0,
  lastOutputAt: null,
  lastLine: '',
  percent: null,
  estimateMs: null,
  source: 'animated',
  ...over,
})

const genWith = (items: { id?: string; name: string; doing: string; status: 'running' | 'done' | 'blocked' | 'idle' }[]) => ({
  ...initialGen,
  gen: { ...GEN, headline: 'Three stripes count in parallel', widgets: [{ type: 'agents' as const, items }] },
})

test('Team rows never repeat a command, its recipe name or what, or the headline', () => {
  const cmd = CMD({})
  const agents: AgentTable = {
    x1: agent('x1', { name: 'Stripe 3', startedAt: NOW - 20_000, activity: `Bash: ${cmd.command.slice(0, 48)}` }),
    x2: agent('x2', { name: 'Stripe 2', startedAt: NOW - 19_000, activity: 'Bash: npm test' }),
    x3: agent('x3', { name: 'Stripe 1', startedAt: NOW - 18_000 }),
    x4: agent('x4', { name: 'Stripe 4', startedAt: NOW - 17_000 }),
  }
  const t = teamRows(
    {
      now: NOW,
      agents,
      gen: genWith([
        { id: 'x1', name: 'Stripe 3', doing: 'Print 40 numbered steps', status: 'running' },
        { id: 'x2', name: 'Stripe 2', doing: 'step loop', status: 'running' },
        { id: 'x3', name: 'Stripe 1', doing: `Bash: ${cmd.command}`, status: 'running' },
        { id: 'x4', name: 'Stripe 4', doing: 'Three stripes count in parallel', status: 'running' },
      ]),
    },
    [cmd, CMD({ toolUseId: 't2', command: 'npm test', name: 'step loop', what: 'Run the tests' })],
  )
  expect(t.widget.items.map(i => i.doing)).toEqual(['', '', '', ''])
  expect(t.fromModel).toEqual([false, false, false, false])
  for (const i of t.widget.items) expect(i.doing).not.toMatch(/Bash|seq|step loop|numbered steps/)
})

test('Team task text: a) model text, b) description, c) a live activity no card shows, d) last job', () => {
  const base = (over: Partial<AgentRow>) => agent('a1', { name: 'Stripe 1', startedAt: NOW - 42_000, ...over })
  const row = (a: AgentRow, items: Parameters<typeof genWith>[0] = []) =>
    teamRows({ now: NOW, agents: { a1: a }, gen: items.length === 0 ? initialGen : genWith(items) })
  const full = base({ description: 'Count the stripe 1 steps', activity: 'Edit hooks/render.tsx', lastJob: 'Counted 40 steps' })
  // a) the model's text wins.
  expect(row(full, [{ id: 'a1', name: 'Stripe 1', doing: 'Fix the auth token refresh', status: 'running' }]).widget.items[0]?.doing).toBe(
    'Fix the auth token refresh',
  )
  // b) else the description.
  expect(row(full).widget.items[0]?.doing).toBe('Count the stripe 1 steps')
  // c) else a live activity that no other card shows (file work, searches, web reads).
  expect(row(base({ activity: 'Edit /repo/hooks/render.tsx' })).widget.items[0]?.doing).toBe('Edit hooks/render.tsx')
  expect(row(base({ activity: 'Grep "token"' })).widget.items[0]?.doing).toBe('Search for "token"')
  // Bash is the Commands card's: d) the last job instead, else nothing.
  expect(row(base({ activity: 'Bash: npm test', lastJob: 'Counted 40 steps' })).widget.items[0]?.doing).toBe('done: Counted 40 steps')
  expect(row(base({ activity: 'Bash: npm test' })).widget.items[0]?.doing).toBe('')
  // The dim right side: elapsed and tokens while it runs.
  expect(row(base({ tokens: { input: 30_000, output: 11_000, cacheRead: 0, cacheWrite: 0 } })).asides[0]).toBe('0:42 · 41k')
})

test('Team rows never say the name twice', () => {
  const t = teamRows({
    now: NOW,
    agents: { a1: agent('a1', { name: 'Stripe 3', description: 'stripe 3', startedAt: NOW - 1000 }) },
    gen: genWith([{ name: 'Stripe 3', doing: 'Stripe 3', status: 'running' }]),
  })
  expect(t.widget.items[0]).toEqual({ name: 'Stripe 3', doing: '', status: 'running' })
})

test('a done row: ✓ name, task text and its run time, dim; a failed one has ✗', async ($, on) => {
  const agents: AgentTable = {
    d1: agent('d1', { name: 'Stripe 1', description: 'Count the stripe 1 steps', status: 'completed', startedAt: NOW - 100_000, finishedAt: NOW - 40_000, lastJob: 'Counted 40 steps' }),
    f1: agent('f1', { name: 'Stripe 2', status: 'failed', startedAt: NOW - 90_000, finishedAt: NOW - 60_000, lastJob: 'Exit 1 in step 7' }),
  }
  const t = teamRows({ now: NOW, agents, gen: initialGen })
  expect(t.widget.items).toEqual([
    { name: 'Stripe 1', doing: 'Count the stripe 1 steps', status: 'done' },
    { name: 'Stripe 2', doing: 'Exit 1 in step 7', status: 'blocked' },
  ])
  expect(t.asides).toEqual(['1m', '30s'])
  const ui = await mountPane($, on, { ...GEN, widgets: [] }, 'dock', 200, agents)
  const done = await ui.find({ type: 'Text', text: /^✓ Stripe 1/ })
  expect(done?.text.replace(/ +/g, ' ')).toBe('✓ Stripe 1 Count the stripe 1 steps 1m')
  expect(done?.props?.dimColor).toBe(true)
  expect((await ui.find({ type: 'Text', text: /^✗ Stripe 2/ }))?.text.replace(/ +/g, ' ')).toBe('✗ Stripe 2 Exit 1 in step 7 30s')
  await ui.unmount()
})

test('teamActivity: file work, searches, web reads and spawning show; Bash, tasks and other tools do not', () => {
  expect(teamActivity('Edit /a/b/hooks/render.tsx')).toBe('Edit hooks/render.tsx')
  expect(teamActivity('Read README.md')).toBe('Read README.md')
  expect(teamActivity('MultiEdit src/x.ts')).toBe('Edit src/x.ts')
  expect(teamActivity('Grep "refresh token"')).toBe('Search for "refresh token"')
  expect(teamActivity('Glob **/*.ts')).toBe('Search for **/*.ts')
  expect(teamActivity('WebFetch https://example.com/docs/x')).toBe('Fetch example.com')
  expect(teamActivity('Agent: Stripe 1')).toBe('Start a subagent')
  expect(teamActivity('Bash: npm test')).toBe('')
  expect(teamActivity('Bash')).toBe('')
  expect(teamActivity('TaskCreate: Write docs')).toBe('')
  expect(teamActivity('mcp__cc-progress__update_tracker')).toBe('')
})

test('the main row: no elapsed (the Session card has it); tokens only beside subagents', () => {
  const tokens = { input: 9000, output: 3000, cacheRead: 0, cacheWrite: 0 }
  const alone = teamRows({ now: NOW, gen: initialGen, agents: { main: agent('main', { startedAt: NOW - 60_000, tokens }) } })
  expect(alone.asides).toEqual([''])
  const withSub = teamRows({
    now: NOW,
    gen: initialGen,
    agents: { main: agent('main', { startedAt: NOW - 60_000, tokens }), s1: agent('s1', { name: 'Stripe 1', startedAt: NOW - 5000 }) },
  })
  expect(withSub.asides).toEqual(['12k', '0:05'])
})

test('dedupeWidgets: Session facts leave the kv, a callout that repeats goes, a final summary replaces the plan', () => {
  const gen: Gen = {
    ...GEN,
    headline: 'Session just started; about to launch 3 subagents',
    phase: 'Starting',
    widgets: [
      { type: 'checklist', title: 'Plan', items: [{ text: 'Start 3 subagents', state: 'active' }] },
      { type: 'callout', tone: 'info', text: 'Session just started; about to launch 3 subagents.' },
      { type: 'callout', tone: 'warn', text: 'start 3 subagents' },
      { type: 'callout', tone: 'risk', text: 'Port 3000 is taken; the e2e step may fail.' },
      { type: 'kv', items: [{ k: 'Elapsed', v: '1m' }, { k: 'Tokens', v: '532k' }, { k: 'Tool calls', v: '10' }, { k: 'Agents', v: '4' }, { k: 'Branch', v: 'feat/x' }] },
      { type: 'kv', items: [{ k: 'Cost', v: '$1' }, { k: 'Files changed', v: '0' }] },
    ],
  }
  const kept = dedupeWidgets(gen, false)
  expect(kept.map(w => w.type)).toEqual(['checklist', 'callout', 'kv'])
  expect(kept[1]).toMatchObject({ tone: 'risk' })
  expect(kept[2]).toEqual({ type: 'kv', items: [{ k: 'Branch', v: 'feat/x' }] })
  const final = dedupeWidgets({ ...gen, widgets: [...gen.widgets, { type: 'summary', done: ['a'], next: [], text: '' }] }, true)
  expect(final.map(w => w.type)).toEqual(['summary', 'callout', 'kv'])
})

test('the progress row drops a phase that the headline already says', async ($, on) => {
  const ui = await mountPane($, on, { ...GEN, headline: 'Testing', phase: 'testing', widgets: [] }, 'dock', 200)
  expect((await ui.find({ type: 'Text', text: /^progress/ }))?.text).not.toMatch(/testing/i)
  await ui.unmount()
})

test('a final view says done once: no `Done` phase after the `done` label', async ($, on) => {
  const world = makeWorld()
  await seedRunning(world.writer, { ...GEN, phase: 'Done' }, true)
  on('ui.render', { component: 'Pane', requestId: TEST_PANE }, (hook$, e) =>
    renderPane(world.withUi(x => hook$.ui.resolve(x)), e as PaneRenderEvent, [], { paneColumns: 56 }),
  )
  const ui = await $.ui.mount({
    plugin: 'cc-progress',
    surface: 'terminal',
    component: 'Pane',
    requestId: TEST_PANE,
    props: paneProps('dock', 200),
    viewport: { columns: 200, rows: 50, isFullscreen: true },
  })
  const row = (await ui.find({ type: 'Text', text: /^done / }))?.text ?? ''
  expect(row).toContain('62%')
  expect(row).not.toMatch(/Done/)
  await ui.unmount()
})

test('a done row drops "Completed." and, in a final view with a summary, the last job', () => {
  const agents: AgentTable = { d1: agent('d1', { name: 'Stripe 1', status: 'completed', lastJob: 'Completed. Last line: step 60/60' }) }
  expect(teamRows({ now: NOW, agents, gen: initialGen }).widget.items[0]?.doing).toBe('Last line: step 60/60')
  const final = { ...initialGen, isFinal: true, gen: { ...GEN, widgets: [{ type: 'summary' as const, done: ['x'], next: [], text: '' }] } }
  expect(teamRows({ now: NOW, agents, gen: final }).widget.items[0]?.doing).toBe('')
})
