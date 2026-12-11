import { describe, expect, test } from 'claude-code/testing'

import type { PhaseMark, WatchState } from '../types'
import {
  MAX_ATTENTION,
  MAX_RISKY,
  addRisky,
  attentionLines,
  barRuns,
  barSegments,
  clockTime,
  noteCommandEnd,
  noteEdit,
  noteEnd,
  noteKind,
  noteRead,
  noteToolStart,
  phaseLabels,
  phaseSpans,
  readKey,
  riskyAction,
  stallAlert,
} from '../hooks/outlook'
import type { AttentionInput, WatchDollar } from '../hooks/outlook'
import { initialWatch, readWatch } from '../hooks/state'

const NOW = 1_800_000_000_000
const MIN = 60_000

// ---------------------------------------------------------------- risky actions

describe('riskyAction', () => {
  test('matches the actions that cannot be undone', () => {
    const risky = [
      'rm -rf build',
      'rm -r /tmp/x',
      'rm --recursive dist',
      'sudo rm -Rf /var/cache/x',
      'git push origin main',
      'git push --force origin main',
      'git -C repo push',
      'git reset --hard HEAD~1',
      'git clean -fd',
      'git branch -D feat/x',
      'gh repo create me/x --public',
      'gh repo delete me/x --yes',
      'npm publish',
      'cargo publish --allow-dirty',
      'firebase deploy',
      'vercel --prod',
      'terraform apply -auto-approve',
      'kubectl delete pod web-1',
      'kill -9 4242',
      'pkill -KILL node',
      'chmod -R 777 .',
      'chown -R me /srv',
      'dd if=img.iso of=/dev/disk4',
      'mkfs.ext4 /dev/sdb1',
      'psql -c "DROP TABLE users"',
      'sqlite3 app.db "truncate table logs"',
    ]
    for (const cmd of risky) expect({ cmd, risky: riskyAction(cmd) !== null }).toEqual({ cmd, risky: true })
  })

  test('a single-file rm, a dry-run push and quoted text are not risky', () => {
    const safe = [
      'rm file.txt',
      'rm -f a.log b.log',
      'git push --dry-run origin main',
      'git push -n',
      'git status',
      'git reset HEAD file',
      'git clean -n',
      'echo "git push"',
      "echo 'rm -rf /'",
      'grep -r deploy .',
      'npm test',
      'kill 4242',
      'chmod +x run.sh',
      'gh repo view',
      'cat <<EOF\nrm -rf /\nEOF',
      'echo "DROP TABLE users" > notes.sql',
    ]
    for (const cmd of safe) expect({ cmd, risky: riskyAction(cmd) }).toEqual({ cmd, risky: null })
  })

  test('the risky part of a chain is the text shown, cut to 48 chars', () => {
    expect(riskyAction('cd repo && npm run build && git push origin main')).toBe('git push origin main')
    expect(riskyAction('if true; then rm -rf out; fi')).toBe('rm -rf out')
    expect(riskyAction(`rm -rf ${'very/long/path/'.repeat(6)}`)?.length).toBe(48)
  })
})

// ---------------------------------------------------------------- stuck / loop rules

const input = (watch: WatchState, over: Partial<AttentionInput> = {}): AttentionInput => ({
  now: NOW,
  watch,
  activity: { toolCalls: 0, recent: [] },
  commands: [],
  startedAt: NOW - 30 * MIN,
  running: true,
  decisions: [],
  decisionsAt: null,
  ...over,
})

describe('failure streaks', () => {
  test('the same command failing 3 times with the same exit code is an alert; a pass ends it', () => {
    const end = (failed: boolean, exitCode: number | null, at: number) => ({ name: 'npm test', failed, exitCode, at })
    let w = noteEnd(initialWatch, 'npm test', end(true, 1, NOW - 3 * MIN))
    w = noteEnd(w, 'npm test', end(true, 1, NOW - 2 * MIN))
    expect(attentionLines(input(w))).toEqual([])
    w = noteEnd(w, 'npm test', end(true, 1, NOW - 2 * MIN))
    expect(attentionLines(input(w))).toEqual([
      { kind: 'alert', text: 'npm test failed 3× in a row · exit 1', age: '2m ago', at: NOW - 2 * MIN },
    ])
    // A new exit code starts a new streak.
    expect(noteEnd(w, 'npm test', end(true, 2, NOW)).fails['npm test']?.count).toBe(1)
    // A pass ends the streak.
    expect(noteEnd(w, 'npm test', end(false, 0, NOW)).fails).toEqual({})
    // A pass of an unknown command leaves the watch as it is.
    expect(noteEnd(initialWatch, 'ls', end(false, 0, NOW))).toBe(initialWatch)
  })
})

describe('repeated reads', () => {
  test('the same range read 3 times in 10 minutes with no edit is an alert', () => {
    const key = readKey('main', '/repo/src/auth.ts', undefined, undefined)
    let w = initialWatch
    for (const ago of [9, 5, 1]) w = noteRead(w, key, NOW - ago * MIN)
    expect(attentionLines(input(w)).map(a => a.text)).toEqual(['read src/auth.ts 3× in 10m, no edit'])
    // An edit of the file clears its reads.
    expect(attentionLines(input(noteEdit(w, '/repo/src/auth.ts', NOW, 5)))).toEqual([])
    // Reads older than 10 minutes do not count.
    expect(attentionLines(input(w, { now: NOW + 5 * MIN }))).toEqual([])
  })

  test('paging through a file or 3 agents reading it once is not a loop', () => {
    let w = initialWatch
    for (const offset of [0, 200, 400]) w = noteRead(w, readKey('main', '/repo/a.ts', offset, 200), NOW - MIN)
    for (const agent of ['a1', 'a2', 'a3']) w = noteRead(w, readKey(agent, '/repo/b.ts', undefined, undefined), NOW - MIN)
    expect(attentionLines(input(w))).toEqual([])
  })
})

describe('stall', () => {
  const busy = { toolCalls: 40, recent: [{ at: NOW - 30_000 }] } as unknown as AttentionInput['activity']

  test('no file change and no new command for 10 minutes while tool calls go on', () => {
    const w = { ...initialWatch, progressAt: NOW - 12 * MIN, callsAtProgress: 10 }
    expect(stallAlert(input(w, { activity: busy }))).toEqual({
      kind: 'alert',
      text: 'no file change or new command for 12m · 30 tool calls',
      age: '',
      at: NOW,
    })
  })

  test('no alert for progress, few calls, an idle session, a stopped run or a command that still prints', () => {
    const w = { ...initialWatch, progressAt: NOW - 12 * MIN, callsAtProgress: 10 }
    expect(stallAlert(input({ ...w, progressAt: NOW - 9 * MIN }, { activity: busy }))).toBeNull()
    expect(stallAlert(input({ ...w, callsAtProgress: 30 }, { activity: busy }))).toBeNull()
    const idle = { ...busy, recent: [{ at: NOW - 5 * MIN }] } as unknown as AttentionInput['activity']
    expect(stallAlert(input(w, { activity: idle }))).toBeNull()
    expect(stallAlert(input(w, { activity: busy, running: false }))).toBeNull()
    const printing = [{ startedAt: NOW - 20 * MIN, lastOutputAt: NOW - 10_000 }]
    expect(stallAlert(input(w, { activity: busy, commands: printing }))).toBeNull()
    // A long command that stopped printing does not hide the stall.
    const silent = [{ startedAt: NOW - 20 * MIN, lastOutputAt: NOW - 5 * MIN }]
    expect(stallAlert(input(w, { activity: busy, commands: silent }))).not.toBeNull()
  })

  test('a new program is progress; one seen before is not', () => {
    const w = noteKind(initialWatch, 'npm', NOW - MIN, 3)
    expect(w).toMatchObject({ kinds: ['npm'], progressAt: NOW - MIN, callsAtProgress: 3 })
    expect(noteKind(w, 'npm', NOW, 9)).toBe(w)
  })
})

describe('attentionLines', () => {
  test('alerts first, then risky actions and decisions newest first; at most 4', () => {
    let w = noteEnd(initialWatch, 'make', { name: 'make', failed: true, exitCode: 2, at: NOW - 9 * MIN })
    w = noteEnd(w, 'make', { name: 'make', failed: true, exitCode: 2, at: NOW - 8 * MIN })
    w = noteEnd(w, 'make', { name: 'make', failed: true, exitCode: 2, at: NOW - 7 * MIN })
    w = addRisky(w, 'rm -rf build', NOW - 20 * MIN)
    w = addRisky(w, 'git push', NOW - 4 * MIN)
    w = addRisky(w, 'old push', NOW - 40 * MIN)
    const lines = attentionLines(input(w, { decisions: ['use SQLite', 'skip e2e'], decisionsAt: NOW - 10 * MIN }))
    expect(lines.map(l => `${l.kind}:${l.text}`)).toEqual([
      'alert:make failed 3× in a row · exit 2',
      'risky:git push',
      'decision:use SQLite',
      'decision:skip e2e',
    ])
    expect(lines).toHaveLength(MAX_ATTENTION)
    expect(lines[1]?.age).toBe(clockTime(NOW - 4 * MIN))
    // A risky action shows for 30 minutes.
    expect(attentionLines(input(w)).map(l => l.text)).not.toContain('old push')
  })

  test('the watch keeps the last 5 risky actions', () => {
    let w = initialWatch
    for (let i = 0; i < 8; i++) w = addRisky(w, `push ${i}`, NOW + i)
    expect(w.risky).toHaveLength(MAX_RISKY)
    expect(w.risky[0]?.text).toBe('push 3')
  })
})

// ---------------------------------------------------------------- timeline

describe('timeline', () => {
  const log: PhaseMark[] = [
    { name: 'explore', at: NOW - 30 * MIN },
    { name: 'build', at: NOW - 24 * MIN },
    { name: 'test', at: NOW - 2 * MIN },
  ]

  test('phaseSpans: done phases by their time, the current one plus the ETA', () => {
    const { spans, totalMs } = phaseSpans({ log, startedAt: NOW - 30 * MIN, end: NOW, etaMs: 10 * MIN, percent: 75, isFinal: false })
    expect(spans).toEqual([
      { name: 'explore', ms: 6 * MIN, current: false },
      { name: 'build', ms: 22 * MIN, current: false },
      { name: 'test', ms: 12 * MIN, current: true },
    ])
    expect(totalMs).toBe(40 * MIN)
    // No ETA: the time left comes from the percent.
    expect(phaseSpans({ log, startedAt: NOW - 30 * MIN, end: NOW, etaMs: null, percent: 75, isFinal: false }).totalMs).toBe(40 * MIN)
    // Final: no time left and no current phase.
    const final = phaseSpans({ log, startedAt: NOW - 30 * MIN, end: NOW, etaMs: 10 * MIN, percent: 100, isFinal: true })
    expect(final.totalMs).toBe(30 * MIN)
    expect(final.spans.some(s => s.current)).toBe(false)
  })

  const at = (width: number, percent = 75) => {
    const { spans, totalMs } = phaseSpans({ log, startedAt: NOW - 30 * MIN, end: NOW, etaMs: 10 * MIN, percent, isFinal: false })

    return { spans, totalMs, runs: barRuns(spans, totalMs, percent, width) }
  }

  test('barRuns: a 1-cell separator at each phase boundary; done phases in turn; the current phase; the rest hollow', () => {
    // 40 cells: explore 6, build 22, test 12 (of 40 min); filled to 30.
    const { runs } = at(40)
    expect(runs.map(r => r.text).join('')).toBe(`${'█'.repeat(6)}│${'▓'.repeat(21)}│█${'░'.repeat(10)}`)
    expect(runs.map(r => r.tone)).toEqual(['doneA', 'sep', 'doneB', 'sep', 'current', 'hollow'])
    // The separator shows in the hollow part too.
    expect(at(40, 10).runs.map(r => r.text).join('')).toBe(`${'█'.repeat(4)}${'░'.repeat(2)}│${'░'.repeat(21)}│${'░'.repeat(11)}`)
    // No phases: the fill is the current tone.
    expect(barRuns([], 0, null, 10)).toEqual([{ text: '░'.repeat(10), tone: 'hollow' }])
    expect(barRuns([], 0, 100, 4)).toEqual([{ text: '████', tone: 'current' }])
  })

  test('barRuns: done phases alternate A, B, A; a final view has no current phase', () => {
    const spans = [
      { name: 'a', ms: 10, current: false },
      { name: 'b', ms: 10, current: false },
      { name: 'c', ms: 10, current: false },
    ]
    const runs = barRuns(spans, 30, 100, 30)
    expect(runs.map(r => r.tone)).toEqual(['doneA', 'sep', 'doneB', 'sep', 'doneA'])
    expect(runs.filter(r => r.tone === 'sep').every(r => r.text === '│')).toBe(true)
  })

  test('barSegments: never 2 separators at one cell, none at the bar ends', () => {
    // A phase with no time: its separator is the next phase's too.
    const spans = [
      { name: 'a', ms: 10, current: false },
      { name: 'b', ms: 0, current: false },
      { name: 'c', ms: 10, current: true },
    ]
    expect(barSegments(spans, 20, 20).map(g => g.hasSep)).toEqual([false, true, false])
    expect(barRuns(spans, 20, 50, 20).map(r => r.text).join('')).toBe(`${'█'.repeat(10)}│${'░'.repeat(9)}`)
    // A last phase with no cells: no separator after the last cell.
    expect(barSegments([{ name: 'a', ms: 10, current: false }, { name: 'b', ms: 0, current: true }], 10, 10)[1]?.hasSep).toBe(false)
  })

  test('phaseLabels: each label under the first cell of its phase, cut to the phase; the current one keeps ▸', () => {
    const { spans, totalMs } = at(40)
    // explore has 6 cells: its label is cut; build fits with its time; test ▸ under its cell.
    const line = phaseLabels(spans, totalMs, 40, 60)
    expect(line).toBe(` explo… build 22:00${' '.repeat(11)}test ▸`)
    // Each label starts one column past its cell (the bar starts with ▕).
    const bar = `▕${at(40).runs.map(r => r.text).join('')}▏`
    expect(Array.from(bar)[line.indexOf('build') - 1]).toBe('│')
    expect(Array.from(bar)[line.indexOf('test') - 1]).toBe('│')
    expect(phaseLabels([{ name: 'a very long phase name', ms: 1, current: true }], 1, 40, 8)).toBe(' a ve… ▸')
    expect(phaseLabels([], 0, 40, 60)).toBe('')
  })

  test('narrow widths: a phase with less than 3 columns has no label; the others keep their place', () => {
    // A compact pane: a 13-cell bar on a 30-column line.
    const { spans, totalMs, runs } = at(13)
    expect(runs.map(r => r.text).join('')).toBe('██│▓▓▓▓▓▓│░░░')
    expect(phaseLabels(spans, totalMs, 13, 30)).toBe('    build  test ▸')
    // 8 cells: explore has 1 cell (no label), build 4 (cut), test ▸ stays.
    expect(phaseLabels(spans, totalMs, 8, 20)).toBe('   bui… test ▸')
  })
})

// ---------------------------------------------------------------- $ functions

const fakeDollar = (now: number) => {
  const cells = new Map<string, { value: unknown; version: number }>()
  const keyOf = (ref: { plugin: string; key: string; id?: string }) => `${ref.plugin}/${ref.key}/${ref.id ?? ''}`
  const state = {
    get: async (ref: { plugin: string; key: string; id?: string }) => cells.get(keyOf(ref)) ?? { value: undefined, version: 0 },
    set: async (ref: { plugin: string; key: string; id?: string }, value: unknown, options?: { ifVersion?: number }) => {
      const held = cells.get(keyOf(ref)) ?? { value: undefined, version: 0 }
      if (options?.ifVersion !== undefined && options.ifVersion !== held.version) return { isSet: false, version: held.version }
      cells.set(keyOf(ref), { value, version: held.version + 1 })

      return { isSet: true, version: held.version + 1 }
    },
  }
  const clock = { t: now }

  return { $: { state, clock: { now: async () => clock.t } } as unknown as WatchDollar, clock }
}

test('noteToolStart and noteCommandEnd fill the watch from the hooks', async () => {
  const { $, clock } = fakeDollar(NOW)
  for (let i = 0; i < 3; i++) await noteToolStart($, { tool: 'Read', file_path: '/r/a.ts' })
  await noteToolStart($, { tool: 'Bash', command: 'rm -r /tmp/scratch-dir' })
  await noteToolStart($, { tool: 'Bash', command: 'rm notes.txt' })
  for (let i = 0; i < 3; i++) {
    clock.t += 1000
    await noteCommandEnd($, 'false', { name: 'false', failed: true, exitCode: 1, at: clock.t })
  }
  const w = await readWatch($)
  expect(Object.values(w.reads)[0]).toHaveLength(3)
  expect(w.risky.map(r => r.text)).toEqual(['rm -r /tmp/scratch-dir'])
  expect(w.kinds).toEqual(['rm'])
  expect(Object.values(w.fails)[0]).toMatchObject({ name: 'false', count: 3, exitCode: 1 })
  await noteToolStart($, { tool: 'Edit', file_path: '/r/a.ts' })
  expect((await readWatch($)).reads).toEqual({})
  // A bad event never throws.
  await noteToolStart($, { tool: 'Bash', command: 42 } as unknown as Parameters<typeof noteToolStart>[1])
})
