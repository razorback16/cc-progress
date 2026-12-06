import { expect, test } from 'claude-code/testing'
import type { TestBody } from 'claude-code/testing'

import type { CommandRow, DoneCommand } from '../types'
import { addDone, exitCodeOf } from '../hooks/cmdbars'
import {
  cardSlots,
  commandsCardRows,
  doneText,
  fitRow,
  renderCommandsCard,
  runningTail,
  shownCommands,
} from '../hooks/cmdcard'
import type { CommandsCard } from '../hooks/cmdcard'
import { updateCommands, updateRecentCommands } from '../hooks/state'

// The Commands card is always drawn, at one height for the run, one line per
// command: the running commands first, then the newest finished ones, else
// "No commands yet".

const NOW = 1_800_000_000_000

const row = (n: number, lastLine: string): CommandRow => ({
  toolUseId: `t${n}`,
  agentId: 'main',
  command: `make step${n}`,
  label: `make step${n}`,
  name: 'make',
  what: `Build step ${n}`,
  startedAt: NOW - n * 1000,
  isBackground: false,
  taskId: null,
  outputFile: null,
  lastSize: 0,
  lastOutputAt: null,
  lastLine,
  percent: null,
  estimateMs: null,
  source: 'animated',
})

const done = (n: number, over: Partial<DoneCommand> = {}): DoneCommand => ({
  toolUseId: `d${n}`,
  agentId: 'main',
  label: `bun test ${n}`,
  name: 'bun test',
  what: `Run suite ${n}`,
  startedAt: NOW - n * 60_000 - 42_000,
  endedAt: NOW - n * 60_000,
  status: 'done',
  exitCode: 0,
  ...over,
})

test('commandsCardRows is fixed: border, title and one line per slot', () => {
  expect(commandsCardRows(3)).toBe(6)
  expect(commandsCardRows(1)).toBe(4)
  expect(commandsCardRows(0)).toBe(4)
  expect(commandsCardRows(10)).toBe(13)
})

test('cardSlots: running first, then the newest finished ones in the free slots', () => {
  // 0 running, 4 finished: the 3 newest fill the slots.
  expect(cardSlots([], [done(1), done(2), done(3), done(4)], 3)).toEqual({
    running: [],
    hidden: 0,
    done: [done(1), done(2), done(3)],
  })
  // 1 running, finished below it.
  const mixed = cardSlots([row(1, 'x')], [done(1), done(2), done(3)], 3)
  expect(mixed.running.map(r => r.toolUseId)).toEqual(['t1'])
  expect(mixed.done.map(d => d.toolUseId)).toEqual(['d1', 'd2'])
  // A finished entry of a call that still runs is not shown twice.
  expect(cardSlots([row(1, '')], [done(1, { toolUseId: 't1' })], 3).done).toEqual([])
  // 5 running: 3 shown, 2 hidden, no finished.
  const full = cardSlots([row(1, ''), row(2, ''), row(3, ''), row(4, ''), row(5, '')], [done(1)], 3)
  expect(full.running.map(r => r.toolUseId)).toEqual(['t1', 't2', 't3'])
  expect(full.hidden).toBe(2)
  expect(full.done).toEqual([])
  expect(shownCommands([row(5, 'x'), row(1, ''), row(3, '')], 2).map(r => r.toolUseId)).toEqual(['t1', 't3'])
})

test('doneText says the result, the duration and the time since the end', () => {
  expect(doneText(done(3), NOW)).toBe('42s · 3m ago')
  expect(doneText(done(1, { status: 'failed', exitCode: 1 }), NOW)).toBe('exit 1 · 42s · 1m ago')
  expect(doneText(done(1, { status: 'failed', exitCode: null }), NOW)).toBe('failed · 42s · 1m ago')
  expect(doneText(done(0, { status: 'ended', exitCode: null }), NOW)).toBe('ended · 42s · just now')
})

test('addDone keeps the newest first, capped, and a known result over `ended`', () => {
  const list = [done(1), done(2)]
  expect(addDone(list, done(0)).map(d => d.toolUseId)).toEqual(['d0', 'd1', 'd2'])
  expect(addDone(list, done(0), 2).map(d => d.toolUseId)).toEqual(['d0', 'd1'])
  // The poll saw the file go (ended) after cmdEnd wrote the result: the result stays.
  expect(addDone(list, done(1, { status: 'ended', exitCode: null }))[0]?.status).toBe('done')
  // cmdEnd's result replaces the poll's `ended`.
  const ended = [done(1, { status: 'ended', exitCode: null })]
  expect(addDone(ended, done(1, { status: 'failed', exitCode: 2 }))[0]).toMatchObject({ status: 'failed', exitCode: 2 })
})

test('exitCodeOf: 0 for a good run, the code an error states, else null', () => {
  expect(exitCodeOf({ result: { stdout: 'ok', stderr: '', interrupted: false } } as never, false)).toBe(0)
  expect(exitCodeOf({ result: 'Exit code 2\nboom', isError: true } as never, true)).toBe(2)
  expect(exitCodeOf({ deny: 'no' } as never, true)).toBeNull()
})

test('fitRow: what takes all the room the name leaves, cut only at the edge; then the name', () => {
  const text = { name: 'pytest', what: 'Run auth unit tests' }
  expect(fitRow(text, 40)).toEqual(text)
  expect(fitRow(text, 27)).toEqual(text)
  // One column short: what is cut at the real edge.
  expect(fitRow(text, 26)).toEqual({ name: 'pytest', what: 'Run auth unit tes…' })
  expect(fitRow(text, 18)).toEqual({ name: 'pytest', what: 'Run auth …' })
  // Under 3 columns for what: dropped; then the name is cut.
  expect(fitRow(text, 10)).toEqual({ name: 'pytest', what: '' })
  expect(fitRow(text, 4)).toEqual({ name: 'pyt…', what: '' })
})

test('runningTail: percent, time left from the rate, elapsed; an estimate only until it passes', () => {
  const base = { percent: null, source: 'animated' as const, estimateMs: null }
  // Nothing known: the elapsed time alone.
  expect(runningTail(base, 31_000)).toBe('0:31')
  // A percent: the time left is elapsed x (100 - p) / p.
  expect(runningTail({ ...base, source: 'recipe', percent: 42.4 }, 31_000)).toBe('42% · ~42s left · 0:31')
  expect(runningTail({ ...base, source: 'parsed', percent: 25 }, 60_000)).toBe('25% · ~3m left · 1:00')
  // Under 5% or under 3 s: no time left yet.
  expect(runningTail({ ...base, source: 'parsed', percent: 3 }, 60_000)).toBe('3% · 1:00')
  expect(runningTail({ ...base, source: 'recipe', percent: 42 }, 2000)).toBe('42% · 0:02')
  expect(runningTail({ ...base, source: 'recipe', percent: 100 }, 31_000)).toBe('100% · 0:31')
  // A history estimate: the time left until it passes, then the elapsed time alone (no "over").
  expect(runningTail({ ...base, source: 'estimated', estimateMs: 18_000 }, 1000)).toBe('~17s left · 0:01')
  expect(runningTail({ ...base, source: 'estimated', estimateMs: 18_000 }, 23 * 60_000 + 16_000)).toBe('23:16')
  // Shorter forms for a narrow line.
  const known = { ...base, source: 'recipe' as const, percent: 42 }
  expect(runningTail(known, 72_000, 1)).toBe('42% · 1:12')
  expect(runningTail(known, 72_000, 2)).toBe('42%')
  expect(runningTail(base, 72_000, 2)).toBe('1:12')
})

type Cell = { value: unknown; version: number }

const fakeState = () => {
  const cells = new Map<string, Cell>()
  const keyOf = (ref: { plugin: string; key: string; id?: string }) => `${ref.plugin}/${ref.key}/${ref.id ?? ''}`

  return {
    get: async (ref: { plugin: string; key: string; id?: string }) =>
      cells.get(keyOf(ref)) ?? { value: undefined, version: 0 },
    set: async (ref: { plugin: string; key: string; id?: string }, value: unknown, options?: { ifVersion?: number }) => {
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

type Node = { type?: unknown; props?: Record<string, unknown>; children?: unknown }

const childrenOf = (node: Node): unknown[] => {
  const c = node.children ?? node.props?.children

  return c === undefined || c === null || c === false ? [] : Array.isArray(c) ? c.flat(Infinity) : [c]
}

/**
 * The terminal lines a drawn tree takes: a Text is one line (each one here
 * truncates, so none wraps); a column Box stacks its children, a row Box takes
 * its tallest; a border adds a line above and below.
 */
const linesOf = (value: unknown): number => {
  if (typeof value !== 'object' || value === null) return 0
  const node = value as Node
  if (node.type === 'Text') return 1
  if (node.type !== 'Box') return 0
  const parts = childrenOf(node).map(linesOf)
  const body =
    node.props?.flexDirection === 'column'
      ? parts.reduce((sum, n) => sum + n, 0)
      : Math.max(0, ...parts)

  return body + (node.props?.borderStyle !== undefined ? 2 : 0)
}

const CASES: { name: string; rows: CommandRow[]; recent: DoneCommand[]; text: RegExp }[] = [
  { name: 'nothing has run yet', rows: [], recent: [], text: /^No commands yet$/ },
  {
    name: '0 running, 2 finished',
    rows: [],
    recent: [done(1), done(2, { status: 'failed', exitCode: 1 })],
    text: /^✗ bun test  Run suite 2 · exit 1 · 42s · 2m ago$/,
  },
  { name: 'mixed: 1 running, 2 finished', rows: [row(1, 'step 1/9')], recent: [done(1), done(2)], text: /^✓ bun test  Run suite 1 · 42s · 1m ago$/ },
  { name: 'an unknown run shows elapsed only', rows: [row(1, ''), row(2, '')], recent: [], text: /^▸ make  Build step 1 +0:01$/ },
  { name: '5 running, +2 in the title', rows: [row(1, 'a'), row(2, ''), row(3, 'b'), row(4, 'c'), row(5, '')], recent: [done(1)], text: /^5 running · \+2$/ },
  {
    name: 'a recipe reading',
    rows: [{ ...row(1, ''), source: 'recipe', percent: 42, detail: '51/120' }],
    recent: [],
    text: /^▸ make  Build step 1 +42% · 0:01$/,
  },
]

/** One Pane hook (registered before the first `$` call) that draws the card from a seed set before each mount. */
const cardHarness = (on: Parameters<TestBody>[1], requestId: string) => {
  const state = fakeState()
  const world = { state } as unknown as Parameters<typeof updateCommands>[0]
  let card: CommandsCard | null = null
  let columns = 60
  on('ui.render', { component: 'Pane', requestId }, async (hook$, e) => {
    const cardDollar = { state, ui: { resolve: (x: typeof e) => hook$.ui.resolve(x) } } as unknown as Parameters<
      typeof renderCommandsCard
    >[0]
    card = await renderCommandsCard(cardDollar, e, { maxRows: 3, columns, now: NOW })

    return card.tree
  })

  return async ($: Parameters<TestBody>[0], width: number, seed: { rows: CommandRow[]; recent: DoneCommand[] }) => {
    columns = width
    await updateCommands(world, () => seed.rows)
    await updateRecentCommands(world, () => seed.recent)
    const ui = await $.ui.mount({
      plugin: 'cc-progress',
      surface: 'terminal',
      component: 'Pane',
      requestId,
      props: { title: 'Progress', isFocused: false, bodyColumns: width, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
      viewport: { columns: 200, rows: 50, isFullscreen: true },
    })

    return { ui, card: () => card as CommandsCard | null }
  }
}

test('the card always draws the rows it reserves, as commands start and end', async ($, on) => {
  const mount = cardHarness(on, 'cmdcard-rows')
  for (const c of CASES) {
    const { ui, card } = await mount($, 60, c)
    const drawn = await ui.drawn()
    const want = commandsCardRows(3)
    expect({ name: c.name, rows: card()?.rows }).toEqual({ name: c.name, rows: want })
    expect({ name: c.name, lines: linesOf(drawn) }).toEqual({ name: c.name, lines: want })
    expect({ name: c.name, found: (await ui.find({ type: 'Text', text: c.text })) !== undefined }).toEqual({ name: c.name, found: true })
    await ui.unmount()
  }
})

test('rows fit the width with no bar: text on the left, the time text at the right edge', async ($, on) => {
  const mount = cardHarness(on, 'cmdcard-width')
  const rows = [
    { ...row(31, ''), name: 'pytest', what: 'Run auth unit tests', source: 'recipe' as const, percent: 42, detail: '51/120' },
  ]
  const recent = [done(1, { name: 'tsc', what: 'Type-check the project' })]
  const want: Record<number, string> = {
    36: '▸ pytest  Run auth …  42% · 0:31',
    48: '▸ pytest  Run auth …  42% · ~42s left · 0:31',
    60: '▸ pytest  Run auth unit tests     42% · ~42s left · 0:31',
    90: `▸ pytest  Run auth unit tests${' '.repeat(35)}42% · ~42s left · 0:31`,
  }
  for (const columns of [36, 48, 60, 90]) {
    const { ui } = await mount($, columns, { rows, recent })
    const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
    const running = texts.find(t => t.startsWith('▸ pytest')) ?? ''
    const finished = texts.find(t => t.startsWith('✓ tsc')) ?? ''
    const inner = columns - 4
    // The running row fills the line exactly (the time text is right-aligned); none passes it.
    expect({ columns, running }).toEqual({ columns, running: want[columns] })
    expect({ columns, width: Array.from(running).length }).toEqual({ columns, width: inner })
    expect({ columns, fits: Array.from(finished).length <= inner }).toEqual({ columns, fits: true })
    // No bar glyph of any style.
    expect({ columns, bar: /[\u2500-\u259f\u2800-\u28ff]/.test(running) }).toEqual({ columns, bar: false })
    expect(finished).toEndWith('42s · 1m ago')
    if (columns === 90) expect(finished).toBe('✓ tsc  Type-check the project · 42s · 1m ago')
    await ui.unmount()
  }
})

test('rows never show an agent id', async ($, on) => {
  const mount = cardHarness(on, 'cmdcard-agents')
  const sub = { ...row(2, ''), agentId: 'ad8df5cf71f873d88', name: 'ls', what: '' }
  const ended = done(3, { agentId: 'ad8df5cf71f873d88' })
  const { ui } = await mount($, 90, { rows: [row(1, ''), sub], recent: [ended] })
  const texts = (await ui.findAll({ type: 'Text' })).map(t => t.text)
  expect(texts.some(t => t.includes('ad8df5'))).toBe(false)
  expect(texts.some(t => t.includes(' · main'))).toBe(false)
  expect(texts.some(t => /^▸ ls +0:02$/.test(t))).toBe(true)
  await ui.unmount()
})
