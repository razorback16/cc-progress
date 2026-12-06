import { expect, test } from 'claude-code/testing'

import {
  addRun,
  aliveRows,
  cmdEnd,
  cmdGone,
  cmdStart,
  commandKey,
  estimateFromHistory,
  labelFor,
  lastLine,
  median,
  normalizeCommand,
  pairByProcess,
  parseLsof,
  holdsArg,
  parseProgress,
  parsePs,
  pollCommands,
  resetCmdBars,
  shellArgOf,
} from '../hooks/cmdbars'
import type { CmdStartDollar, PollDollar } from '../hooks/cmdbars'
import { flushThrottled, readCommands, readRecentCommands, resetThrottle } from '../hooks/state'

test('parseProgress: percent, decimals, n/m, n of m', () => {
  expect(parseProgress('Downloading 42%')).toBe(42)
  expect(parseProgress('done 37.5% of file')).toBe(37.5)
  expect(parseProgress('[3/10] building')).toBe(30)
  expect(parseProgress('step 4 of 8')).toBe(50)
  expect(parseProgress('no numbers here')).toBeNull()
  expect(parseProgress('')).toBeNull()
})

test('parseProgress: newest wins, \\r redraw lines count', () => {
  expect(parseProgress('10%\n50%\n90%\n')).toBe(90)
  expect(parseProgress('10%\r20%\r30%')).toBe(30)
  expect(parseProgress('9/10 files\nstill working')).toBe(90)
  expect(parseProgress('5% 7/10')).toBe(70)
})

test('parseProgress: dates, paths and impossible fractions are ignored', () => {
  expect(parseProgress('2024-05-10 10/12 build')).toBeNull()
  expect(parseProgress('Mon Jan 10/12 done')).toBeNull()
  expect(parseProgress('src/a/b.ts')).toBeNull()
  expect(parseProgress('3/2 odd')).toBeNull()
  expect(parseProgress('12:30 7/9')).toBeNull()
  expect(parseProgress('usage 250%')).toBeNull()
})

test('normalizeCommand', () => {
  expect(normalizeCommand('cd /x && npm test')).toBe('npm test')
  expect(normalizeCommand('cd /x; FOO=1 BAR=2 npm run build')).toBe('npm run build')
  expect(normalizeCommand('sudo -n apt update')).toBe('apt update')
  expect(normalizeCommand('timeout 30 pytest -v')).toBe('pytest -v')
  expect(normalizeCommand('timeout -k 5 1m make')).toBe('make')
  expect(normalizeCommand('rtk git status')).toBe('git status')
  expect(normalizeCommand('env A=1 node x.js | tail -5')).toBe('node x.js')
  expect(normalizeCommand('echo "a && b"')).toBe('echo "a && b"')
  expect(normalizeCommand('a && b && sleep 25')).toBe('sleep 25')
  expect(commandKey('cd /y && sleep 25')).toBe('sleep 25')
})

test('median, lastLine, labelFor', () => {
  expect(median([])).toBeNull()
  expect(median([3, 1, 2])).toBe(2)
  expect(median([1, 2, 3, 10])).toBe(2.5)
  expect(lastLine('a\nb  \n\n')).toBe('b')
  expect(lastLine('10%\r20%\r')).toBe('20%')
  expect(lastLine('\u001b[32mok\u001b[0m')).toBe('ok')
  expect(labelFor('cd x && npm run a-very-long-script-name', 12)).toBe('npm run a-v…')
})

test('estimateFromHistory: exact key, then same first two words within 3x', () => {
  const history = { 'sleep 25': [25000, 26000, 24000], 'npm test a': [10, 12], 'npm test b': [20] }
  expect(estimateFromHistory(history, 'cd z && sleep 25')).toBe(25000)
  expect(estimateFromHistory(history, 'npm test c')).toBe(12)
  expect(estimateFromHistory({ 'npm test a': [10], 'npm test b': [40] }, 'npm test c')).toBeNull()
  expect(estimateFromHistory(history, 'unknown thing')).toBeNull()
  expect(estimateFromHistory({}, '')).toBeNull()
})

test('addRun keeps 7 runs and 200 keys', () => {
  let h = {}
  for (let i = 1; i <= 9; i++) h = addRun(h, 'make', i * 1000)
  expect((h as Record<string, number[]>)['make']).toEqual([3000, 4000, 5000, 6000, 7000, 8000, 9000])
  for (let i = 0; i < 205; i++) h = addRun(h, `cmd${i}`, 1000)
  expect(Object.keys(h).length).toBe(200)
  expect('make' in h).toBe(false)
})

// ---- `$` functions on a fake `$`

const DIR = '/private/tmp/claude-501/-proj/sess1/tasks'

/** A queued reply that the fake answers as an api error. */
const API_ERROR = '<api-error>'

const fake = () => {
  const cells = new Map<string, { value: unknown; version: number }>()
  const store = new Map<string, unknown>()
  const files = new Map<string, { text: string; mtimeMs: number }>()
  const timers: (() => void)[] = []
  let now = 1_000_000
  const envs = new Map<string, string>()
  const runs: string[][] = []
  const counts = { list: 0, stat: 0, read: 0, storeGet: 0 }
  // Answers for `lsof` and `ps` (the process that writes each file); empty by default.
  const procs = { lsof: '', ps: '' }
  // While set, a model call waits for it (a reply that lands later).
  let gate: Promise<void> | null = null
  let idFails = false
  let dir = DIR
  const modelReplies: string[] = []
  const modelRequests: Record<string, unknown>[] = []
  const keyOf = (r: { plugin: string; key: string; id?: string }) => `${r.plugin}/${r.key}/${r.id ?? ''}`
  const $ = {
    state: {
      get: async (r: { plugin: string; key: string; id?: string }) =>
        cells.get(keyOf(r)) ?? { value: undefined, version: 0 },
      set: async (r: { plugin: string; key: string; id?: string }, value: unknown, o?: { ifVersion?: number }) => {
        const held = cells.get(keyOf(r)) ?? { value: undefined, version: 0 }
        if (o?.ifVersion !== undefined && o.ifVersion !== held.version) return { isSet: false, version: held.version }
        cells.set(keyOf(r), { value, version: held.version + 1 })
        return { isSet: true, version: held.version + 1 }
      },
    },
    store: {
      get: async (k: string) => {
        if (k === 'cmdHistory') counts.storeGet++
        return store.get(k)
      },
      set: async (k: string, v: unknown) => void store.set(k, JSON.parse(JSON.stringify(v))),
      delete: async (k: string) => void store.delete(k),
    },
    clock: {
      now: async () => now,
      after: (_ms: number, fn: () => void) => {
        timers.push(fn)
        return { cancel: () => {} }
      },
    },
    model: {
      complete: async (req: Record<string, unknown>) => {
        modelRequests.push(req)
        if (gate !== null) await gate
        const text = modelReplies.shift()
        if (text === undefined) throw new Error('no reply queued')
        if (text === API_ERROR) return { isAnswered: false, reason: 'api-error', status: 529 }
        return { isAnswered: true, text, usage: { input_tokens: 10, output_tokens: 5 } }
      },
    },
    session: { id: async () => 'sess1', cwd: async () => '/proj', root: async () => '/proj' },
    env: { get: async (k: string) => envs.get(k) },
    process: {
      run: async (argv: string[]) => {
        runs.push(argv)
        if (argv[0] === 'id') {
          if (idFails) throw new Error('no id')
          return { exitCode: 0, stdout: '501\n', stderr: '' }
        }
        if (argv[0] === 'lsof') return { exitCode: procs.lsof === '' ? 1 : 0, stdout: procs.lsof, stderr: '' }
        if (argv[0] === 'ps') return { exitCode: 0, stdout: procs.ps, stderr: '' }
        return { exitCode: 0, stdout: 'TAILED 77%\n', stderr: '' }
      },
    },
    fs: {
      exists: async (p: string) => p === dir,
      list: async () => {
        counts.list++
        return [...files.entries()].map(([path, f]) => ({
          name: path.slice(DIR.length + 1),
          kind: 'file',
          size: f.text.length,
          mtimeMs: f.mtimeMs,
          isLink: false,
        }))
      },
      stat: async (p: string) => {
        counts.stat++
        const f = files.get(p)
        if (!f) throw new Error('missing')
        return { kind: 'file', size: f.text.length, mtimeMs: f.mtimeMs, isLink: false }
      },
      read: async (p: string) => {
        counts.read++
        const f = files.get(p)
        if (!f) throw new Error('missing')
        return f.text
      },
    },
  }

  return {
    $: $ as unknown as CmdStartDollar & PollDollar,
    advance: (ms: number) => void (now += ms),
    write: (name: string, text: string) => files.set(`${DIR}/${name}`, { text, mtimeMs: now }),
    store,
    envs,
    runs,
    counts,
    del: (name: string) => files.delete(`${DIR}/${name}`),
    setDir: (d: string) => void (dir = d),
    failId: () => void (idFails = true),
    now: () => now,
    modelReplies,
    modelRequests,
    procs,
    /** Holds every model call until the returned function is called. */
    hold: () => {
      let release = () => {}
      gate = new Promise<void>(resolve => {
        release = () => {
          gate = null
          resolve()
        }
      })

      return release
    },
  }
}

const bash = (id: string, command: string, extra: Record<string, unknown> = {}) =>
  ({ tool: 'Bash', tool_use_id: id, command, ...extra }) as never

test('cmdStart adds a row, with an estimate from history', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.store.set('cmdHistory', { 'sleep 25': [25000] })
  await cmdStart(f.$, bash('t1', 'cd /x && sleep 25'))
  await cmdStart(f.$, { tool: 'Read', tool_use_id: 't2' } as never)
  await cmdStart(f.$, bash('t3', 'ls', { agentId: 'ag1' }))
  await flushThrottled()
  const rows = await readCommands(f.$)
  expect(rows.map(r => r.toolUseId)).toEqual(['t1', 't3'])
  expect(rows[0]).toMatchObject({
    agentId: 'main',
    label: 'sleep 25',
    estimateMs: 25000,
    source: 'estimated',
    isBackground: false,
    startedAt: 1_000_000,
  })
  expect(rows[1]).toMatchObject({ agentId: 'ag1', estimateMs: null, source: 'animated' })
})

test('pollCommands finds the file, parses progress and goes quiet', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('t1', 'for i in 1 2 3; do echo $i/3; done'))
  await flushThrottled()
  f.advance(1000)
  f.write('abc.output', '1/3\n')
  await pollCommands(f.$)
  let row = (await readCommands(f.$))[0]!
  expect(row).toMatchObject({ outputFile: `${DIR}/abc.output`, percent: (1 / 3) * 100, lastLine: '1/3', source: 'parsed' })
  expect(row.lastOutputAt).toBe(1_001_000)
  f.advance(2000)
  f.write('abc.output', '1/3\n2/3\n')
  await pollCommands(f.$)
  row = (await readCommands(f.$))[0]!
  expect(row.lastLine).toBe('2/3')
  expect(row.lastSize).toBe(8)
  expect(Math.round(row.percent ?? 0)).toBe(67)
  // an old file from an earlier command is not claimed
  f.write('old.output', 'x')
})

test('pollCommands: an old file is not claimed; two rows pair by order', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.write('old.output', 'stale')
  f.advance(10_000)
  await cmdStart(f.$, bash('a', 'make one'))
  f.advance(100)
  await cmdStart(f.$, bash('b', 'make two'))
  await flushThrottled()
  await pollCommands(f.$)
  expect((await readCommands(f.$)).map(r => r.outputFile)).toEqual([null, null])
  f.write('first.output', 'one')
  await pollCommands(f.$)
  // two rows, one candidate: waits
  expect((await readCommands(f.$)).map(r => r.outputFile)).toEqual([null, null])
  f.advance(1000)
  f.write('second.output', 'two')
  await pollCommands(f.$)
  expect((await readCommands(f.$)).map(r => r.outputFile)).toEqual([`${DIR}/first.output`, `${DIR}/second.output`])
})

test('quiet: no growth leaves lastOutputAt behind; a stale background row is dropped', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('bg', 'server', { run_in_background: true }))
  await flushThrottled()
  await cmdEnd(f.$, bash('bg', 'server', { run_in_background: true }), { result: { backgroundTaskId: 'task9' } } as never)
  await flushThrottled()
  let row = (await readCommands(f.$))[0]!
  expect(row).toMatchObject({ isBackground: true, taskId: 'task9' })
  f.write('task9.output', 'hello 5%\n')
  f.advance(1000)
  await pollCommands(f.$)
  row = (await readCommands(f.$))[0]!
  expect(row).toMatchObject({ outputFile: `${DIR}/task9.output`, percent: 5, lastLine: 'hello 5%' })
  f.advance(11 * 60_000)
  await pollCommands(f.$)
  expect(await readCommands(f.$)).toEqual([])
})

test('cmdEnd removes a foreground row and records its duration', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('t1', 'cd q && sleep 25'))
  await flushThrottled()
  f.advance(25_000)
  await cmdEnd(f.$, bash('t1', 'cd q && sleep 25'), { result: { stdout: '', stderr: '', interrupted: false } } as never)
  await flushThrottled()
  expect(await readCommands(f.$)).toEqual([])
  expect(f.store.get('cmdHistory')).toEqual({ 'sleep 25': [25000] })
  // a failed or very short run adds nothing
  await cmdStart(f.$, bash('t2', 'false'))
  await flushThrottled()
  f.advance(500)
  await cmdEnd(f.$, bash('t2', 'false'), { result: {}, isError: true } as never)
  await flushThrottled()
  expect(Object.keys(f.store.get('cmdHistory') as object)).toEqual(['sleep 25'])
})

test('cmdEnd keeps the finished command, with its result, for the Commands card', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('t1', 'bun test'))
  await flushThrottled()
  f.advance(42_000)
  await cmdEnd(f.$, bash('t1', 'bun test'), { result: { stdout: '', stderr: '', interrupted: false } } as never)
  await cmdStart(f.$, bash('t2', 'false'))
  await flushThrottled()
  f.advance(1000)
  await cmdEnd(f.$, bash('t2', 'false'), { result: 'Exit code 1', isError: true } as never)
  const recent = await readRecentCommands(f.$)
  expect(recent.map(d => [d.toolUseId, d.label, d.status, d.exitCode])).toEqual([
    ['t2', 'false', 'failed', 1],
    ['t1', 'bun test', 'done', 0],
  ])
  expect(recent[1]!.endedAt - recent[1]!.startedAt).toBe(42_000)
})

test('a command whose file goes away is kept as ended; cmdEnd then gives its result', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'make'))
  await flushThrottled()
  f.advance(1000)
  f.write('x.output', 'hi')
  f.advance(500)
  await pollCommands(f.$)
  f.del('x.output')
  f.advance(1000)
  await pollCommands(f.$)
  expect((await readRecentCommands(f.$)).map(d => [d.toolUseId, d.status])).toEqual([['a', 'ended']])
  await cmdEnd(f.$, bash('a', 'make'), { result: { stdout: '', stderr: '', interrupted: false } } as never)
  const after = await readRecentCommands(f.$)
  expect(after.map(d => [d.toolUseId, d.label, d.status])).toEqual([['a', 'make', 'done']])
  // The start time comes from the poll's entry when the row is already gone.
  expect(after[0]!.startedAt).toBe(1_000_000)
})

// ---- L1: shell compounds keep the command as typed

const LOOP = 'for i in $(seq 1 25); do echo "step $i/25"; sleep 1; done'

test('L1: a for loop keeps its whole text as label and key', () => {
  expect(normalizeCommand(LOOP)).toBe(LOOP)
  expect(labelFor(LOOP, 40)).toBe('for i in $(seq 1 25); do echo "step $i/…')
  expect(labelFor(LOOP, 200)).toBe(LOOP)
  expect(commandKey(LOOP)).toBe(LOOP)
  expect(normalizeCommand(`cd /x && ${LOOP}`)).toBe(LOOP)
  expect(normalizeCommand(`${LOOP} | tail -1`)).toBe(LOOP)
})

test('L1: while, until, if, case, braces and subshells stay whole', () => {
  const w = 'while true; do date; sleep 2; done'
  const i = 'if test -f a; then echo yes; else echo no; fi'
  const c = 'case $x in a) echo a;; b) echo b;; esac'
  const b = '{ echo one; echo two; }'
  const p = '(cd /x; make)'
  for (const cmd of [w, i, c, b, p]) expect(normalizeCommand(cmd)).toBe(cmd)
  expect(normalizeCommand(`echo start; ${w}`)).toBe(w)
  expect(normalizeCommand('x=$(a; b) && npm test')).toBe('npm test')
  expect(normalizeCommand('echo "for"; echo done; sleep 3')).toBe('sleep 3')
  expect(normalizeCommand('echo for x; echo y')).toBe('echo y')
  expect(normalizeCommand('for f in a b; do cat $f | wc -l; done && echo ok')).toBe('echo ok')
})

test('L1: compound history keys are not pooled with look-alikes', () => {
  const history = { 'for i in 1 2; do sleep 1; done': [5000] }
  expect(estimateFromHistory(history, 'for i in 1 2; do sleep 1; done')).toBe(5000)
  expect(estimateFromHistory(history, 'for i in 9 9; do sleep 9; done')).toBeNull()
})

// ---- 5: file to row matching

test('5: a live background file seen before the new row is never claimed by it', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('bg', 'server', { run_in_background: true }))
  await flushThrottled()
  f.advance(1000)
  f.write('live.output', 'up')
  await pollCommands(f.$) // finds the dir, sees live.output
  f.advance(1000)
  f.write('live.output', 'up again') // still being written
  await cmdStart(f.$, bash('fg', 'make'))
  await flushThrottled()
  f.advance(1000)
  f.write('live.output', 'up again and again')
  await pollCommands(f.$)
  const fg = (await readCommands(f.$)).find(r => r.toolUseId === 'fg')!
  expect(fg.outputFile).toBeNull()
  f.advance(1000)
  f.write('mine.output', 'building')
  await pollCommands(f.$)
  expect((await readCommands(f.$)).find(r => r.toolUseId === 'fg')!.outputFile).toBe(`${DIR}/mine.output`)
})

test('5: two files first seen in the same poll are a tie, so the row waits', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'make'))
  await flushThrottled()
  f.advance(1000)
  f.write('x.output', '1')
  f.write('y.output', '2')
  await pollCommands(f.$)
  expect((await readCommands(f.$))[0]!.outputFile).toBeNull()
})

test('5: one row takes the newest of two files seen in different polls', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'make'))
  await flushThrottled()
  f.advance(1000)
  f.write('x.output', '1')
  f.write('y.output', '2')
  await pollCommands(f.$)
  f.advance(1000)
  f.write('z.output', '3')
  await pollCommands(f.$)
  expect((await readCommands(f.$))[0]!.outputFile).toBe(`${DIR}/z.output`)
})

// ---- 6: cleanup

test('6: a foreground row is dropped when its file vanishes; lastOutputAt is the file mtime', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'make'))
  await flushThrottled()
  f.advance(1000)
  f.write('x.output', 'hi')
  f.advance(500) // the poll comes later than the write
  await pollCommands(f.$)
  const row = (await readCommands(f.$))[0]!
  expect(row.outputFile).toBe(`${DIR}/x.output`)
  expect(row.lastOutputAt).toBe(1_001_000)
  f.del('x.output')
  f.advance(1000)
  await pollCommands(f.$)
  expect(await readCommands(f.$)).toEqual([])
})

test('6: the stored command is cut and background rows are capped', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('long', `echo ${'x'.repeat(5000)}`))
  await flushThrottled()
  expect((await readCommands(f.$))[0]!.command.length).toBe(2000)
  for (let i = 0; i < 25; i++) {
    f.advance(10)
    await cmdStart(f.$, bash(`bg${i}`, `srv ${i}`, { run_in_background: true }))
    await flushThrottled()
    await cmdEnd(f.$, bash(`bg${i}`, `srv ${i}`), { result: { backgroundTaskId: `t${i}` } } as never)
    await flushThrottled()
    f.write(`t${i}.output`, 'up')
  }
  f.advance(1000)
  await pollCommands(f.$)
  const ids = (await readCommands(f.$)).filter(r => r.isBackground).map(r => r.toolUseId)
  expect(ids.length).toBe(20)
  expect(ids).not.toContain('bg0')
  expect(ids).toContain('bg24')
})

// ---- 11: poll cost

test('11: no stat per row; the tail is read at most every 2 s; a big file uses tail -c', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'make'))
  await flushThrottled()
  f.advance(1000)
  f.write('x.output', 'a 10%\n')
  await pollCommands(f.$)
  expect(f.counts.stat).toBe(0)
  expect(f.counts.read).toBe(1)
  f.advance(1000)
  f.write('x.output', 'a 10%\nb 20%\n')
  await pollCommands(f.$)
  expect(f.counts.read).toBe(1) // too soon
  expect((await readCommands(f.$))[0]!.lastLine).toBe('a 10%')
  f.advance(1000)
  await pollCommands(f.$)
  expect(f.counts.read).toBe(2) // size still differs from lastSize: read now
  expect((await readCommands(f.$))[0]!.lastLine).toBe('b 20%')
  f.advance(2000)
  f.write('x.output', `${'z'.repeat(40_000)}\n`)
  await pollCommands(f.$)
  expect(f.runs.some(r => r[0] === 'tail' && r.includes('-c'))).toBe(true)
  const row = (await readCommands(f.$))[0]!
  expect(row.lastLine).toBe('TAILED 77%')
  expect(row.percent).toBe(77)
})

test('11: the history is read from the store once and written through', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.store.set('cmdHistory', { 'sleep 25': [25000] })
  await cmdStart(f.$, bash('a', 'sleep 25'))
  await cmdStart(f.$, bash('b', 'sleep 25'))
  await cmdStart(f.$, bash('c', 'sleep 30'))
  await flushThrottled()
  expect(f.counts.storeGet).toBe(1)
  f.advance(30_000)
  await cmdEnd(f.$, bash('c', 'sleep 30'), { result: {} } as never)
  await flushThrottled()
  await cmdStart(f.$, bash('d', 'sleep 30'))
  await flushThrottled()
  expect(f.counts.storeGet).toBe(1)
  expect((await readCommands(f.$)).find(r => r.toolUseId === 'd')!.estimateMs).toBe(30000)
  expect(f.store.get('cmdHistory')).toEqual({ 'sleep 25': [25000], 'sleep 30': [30000] })
})

// ---- 13: parsed percent follows the tail

test('13: percent goes back to null (source estimated or animated) when the tail has no match', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'make'))
  await flushThrottled()
  f.advance(1000)
  f.write('x.output', 'progress 100%\n')
  await pollCommands(f.$)
  expect((await readCommands(f.$))[0]).toMatchObject({ percent: 100, source: 'parsed' })
  f.advance(2000)
  f.write('x.output', 'progress 100%\nnow linking the thing\n'.repeat(1) + 'a\n'.repeat(20))
  await pollCommands(f.$)
  expect((await readCommands(f.$))[0]).toMatchObject({ percent: null, source: 'animated', lastLine: 'a' })
})

// ---- 15: tmp bases and Windows

test('15: CLAUDE_CODE_TMPDIR is a base candidate and wins', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.envs.set('CLAUDE_CODE_TMPDIR', '/custom/')
  f.setDir('/custom/claude-501/-proj/sess1/tasks')
  await cmdStart(f.$, bash('a', 'make'))
  await flushThrottled()
  f.advance(1000)
  await pollCommands(f.$)
  // the dir was found (a second look is not rate-limited away)
  f.advance(1000)
  await pollCommands(f.$)
  expect(f.counts.list).toBeGreaterThan(0)
})

test('15: where `id -u` fails (Windows) the poll skips quietly and never retries', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.failId()
  await cmdStart(f.$, bash('a', 'make'))
  await flushThrottled()
  for (let i = 0; i < 4; i++) {
    f.advance(5000)
    await pollCommands(f.$)
  }
  expect(f.runs.filter(r => r[0] === 'id').length).toBe(1)
  expect(f.counts.list).toBe(0)
  expect((await readCommands(f.$)).length).toBe(1)
})

// ---- recipes: a name, what, and a progress rule for each exact command

const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve()
}

const RECIPE = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ name: 'make', what: 'Build the units', progress: { kind: 'fraction', regex: 'unit (\\d+) / (\\d+)' }, ...over })

test('recipes: a new command asks the model once; the same exact text is a cache hit; another text asks again', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.modelReplies.push(RECIPE())
  await cmdStart(f.$, bash('a', 'make units'))
  await flushThrottled()
  await settle()
  expect(f.modelRequests).toHaveLength(1)
  expect(f.modelRequests[0]).toMatchObject({ model: 'haiku', effort: 'low', maxTokens: 500 })
  expect(String(f.modelRequests[0]!.prompt)).toContain('Command: make units')
  expect(String(f.modelRequests[0]!.prompt)).toContain('Folder: proj')
  expect((await readCommands(f.$))[0]).toMatchObject({ name: 'make', what: 'Build the units' })
  const stored = f.store.get('cmdRecipes') as Record<string, unknown>
  expect(Object.keys(stored)).toEqual(['make units'])
  // The same text: no call, named at once.
  await cmdStart(f.$, bash('b', 'make units'))
  await flushThrottled()
  expect(f.modelRequests).toHaveLength(1)
  expect((await readCommands(f.$)).find(r => r.toolUseId === 'b')).toMatchObject({ name: 'make', what: 'Build the units' })
  // One more space is another command.
  f.modelReplies.push(RECIPE({ what: 'Build them again' }))
  await cmdStart(f.$, bash('c', 'make  units'))
  await settle()
  expect(f.modelRequests).toHaveLength(2)
})

test('recipes: with commandModel off (or before the reply) the row shows the first word', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'cd /x && /usr/bin/python3 -m pytest -q'), { commandModel: 'off' })
  await flushThrottled()
  expect((await readCommands(f.$))[0]).toMatchObject({ name: 'pytest', what: '' })
  expect(f.modelRequests).toHaveLength(0)
})

test('recipes: a fast command still gets its recipe; a reply after its end names the log entry', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  const release = f.hold()
  f.modelReplies.push(RECIPE({ name: 'ls', what: 'List the files' }))
  await cmdStart(f.$, bash('a', 'ls -la'))
  await flushThrottled()
  f.advance(300)
  await cmdEnd(f.$, bash('a', 'ls -la'), { result: { stdout: 'x', stderr: '', interrupted: false } } as never)
  await flushThrottled()
  expect((await readRecentCommands(f.$))[0]).toMatchObject({ toolUseId: 'a', name: 'ls', what: '' })
  release()
  await settle()
  expect((await readRecentCommands(f.$))[0]).toMatchObject({ toolUseId: 'a', name: 'ls', what: 'List the files' })
})

test('recipes: at most 3 calls at once; a command that found no free slot is asked when one frees', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  const release = f.hold()
  for (const n of [1, 2, 3, 4]) f.modelReplies.push(RECIPE({ name: `job ${n}`, what: `Run job ${n}` }))
  // 4 commands start together (subagents): only 3 calls go out.
  await Promise.all([1, 2, 3, 4].map(n => cmdStart(f.$, bash(`c${n}`, `job${n} --all`, { agentId: `ag${n}` }))))
  await settle()
  expect(f.modelRequests).toHaveLength(3)
  // While the slots are in use, the poll does not ask.
  await pollCommands(f.$)
  expect(f.modelRequests).toHaveLength(3)
  release()
  await settle()
  await pollCommands(f.$)
  await settle()
  expect(f.modelRequests).toHaveLength(4)
  const rows = await readCommands(f.$)
  expect(rows.map(r => r.what).sort()).toEqual(['Run job 1', 'Run job 2', 'Run job 3', 'Run job 4'])
})

test('recipes: a bad reply is a failure that waits a day; the row keeps its first word', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.modelReplies.push('{"name":"","what":"","progress":{"kind":"none"}}')
  await cmdStart(f.$, bash('a', 'deploy now'))
  await settle()
  expect((await readCommands(f.$))[0]).toMatchObject({ name: 'deploy', what: '' })
  const stored = f.store.get('cmdRecipes') as Record<string, unknown>
  expect(stored['deploy now']).toMatchObject({ recipe: null, fails: 1 })
  // Not asked again in this session, nor after a reload within the day.
  await cmdStart(f.$, bash('b', 'deploy now'))
  await settle()
  resetCmdBars()
  await cmdStart(f.$, bash('c', 'deploy now'))
  await settle()
  expect(f.modelRequests).toHaveLength(1)
})

test('recipes: no answer (api error or a throw) stores nothing; a later session asks again', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.modelReplies.push(API_ERROR)
  await cmdStart(f.$, bash('a', 'deploy now'))
  await settle()
  expect(f.store.get('cmdRecipes') ?? {}).toEqual({})
  // The same session does not ask again.
  await cmdStart(f.$, bash('b', 'deploy now'))
  await settle()
  expect(f.modelRequests).toHaveLength(1)
  // A later session asks again; nothing is queued, so the call throws: still nothing stored.
  resetCmdBars()
  await cmdStart(f.$, bash('c', 'deploy now'))
  await settle()
  expect(f.modelRequests).toHaveLength(2)
  expect(f.store.get('cmdRecipes') ?? {}).toEqual({})
  // And the next answer is stored.
  resetCmdBars()
  f.modelReplies.push(RECIPE())
  await cmdStart(f.$, bash('d', 'deploy now'))
  await settle()
  expect((f.store.get('cmdRecipes') as Record<string, { recipe: unknown }>)['deploy now']?.recipe).toMatchObject({ name: 'make' })
})

test('recipes: the poll reads progress with the recipe first, then the generic parser', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.store.set('cmdRecipes', {
    make: { recipe: JSON.parse(RECIPE()), model: 'haiku', learnedAt: 0, lastUsedAt: 0, refined: false, fails: 0 },
  })
  await cmdStart(f.$, bash('a', 'make'))
  await flushThrottled()
  expect(f.modelRequests).toHaveLength(0)
  f.advance(1000)
  // The generic parser would read 90% here; the recipe reads 3/12.
  f.write('m.output', 'start\nunit 3 / 12 done 90%\nmore\n')
  await pollCommands(f.$)
  expect((await readCommands(f.$))[0]).toMatchObject({ percent: 25, source: 'recipe', detail: '3/12' })
  // A read with no recipe match falls back to the generic parser.
  f.advance(2000)
  f.write('m.output', 'start\nunit 3 / 12 done 90%\nmore\n' + 'x\n'.repeat(3000) + 'step 1 of 4\n')
  await pollCommands(f.$)
  expect((await readCommands(f.$))[0]).toMatchObject({ percent: 25, source: 'parsed', detail: '' })
})

test('recipes: phases read the furthest step seen, with its label', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  const phases = {
    kind: 'phases',
    phases: [
      { match: '^> build', label: 'build' },
      { match: '^> test', label: 'test' },
      { match: '^> pack', label: 'pack' },
    ],
  }
  f.store.set('cmdRecipes', {
    'npm run all': {
      recipe: { name: 'npm', what: 'Build, test, pack', progress: phases },
      model: 'haiku', learnedAt: 0, lastUsedAt: 0, refined: false, fails: 0,
    },
  })
  await cmdStart(f.$, bash('a', 'npm run all'))
  await flushThrottled()
  f.advance(1000)
  f.write('n.output', '> build\nok\n> test\n')
  await pollCommands(f.$)
  const row = (await readCommands(f.$))[0]!
  expect(row).toMatchObject({ source: 'recipe', detail: 'test' })
  expect(Math.round(row.percent ?? 0)).toBe(67)
})

test('recipes: a rule that never reads the output gets ONE refine call with the last lines; name and what stay', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.store.set('cmdRecipes', {
    'deploy check --all': {
      recipe: { name: 'deploy', what: 'Check every target', progress: { kind: 'none' } },
      model: 'haiku', learnedAt: 0, lastUsedAt: 0, refined: false, fails: 0,
    },
  })
  f.modelReplies.push('```json\n{"name":"x","what":"y","progress":{"kind":"counter","regex":"^ok \\\\w+","totalRegex":"^plan (\\\\d+)"}}\n```')
  await cmdStart(f.$, bash('a', 'deploy check --all'), { commandModel: 'sonnet' })
  await flushThrottled()
  f.advance(1000)
  f.write('d.output', 'plan 4\nok alpha\n')
  await pollCommands(f.$, { commandModel: 'sonnet' })
  await settle()
  expect(f.modelRequests).toHaveLength(0) // too young and too few lines
  f.advance(9000)
  f.write('d.output', 'plan 4\nok alpha\nok beta\n')
  await pollCommands(f.$, { commandModel: 'sonnet' })
  await settle()
  expect(f.modelRequests).toHaveLength(1)
  expect(f.modelRequests[0]).toMatchObject({ model: 'sonnet', effort: 'low' })
  expect(String(f.modelRequests[0]!.prompt)).toContain('Output:\nplan 4\nok alpha\nok beta')
  const stored = f.store.get('cmdRecipes') as Record<string, unknown>
  expect(stored['deploy check --all']).toMatchObject({ refined: true, recipe: { name: 'deploy', progress: { kind: 'counter' } } })
  f.advance(2000)
  f.write('d.output', 'plan 4\nok alpha\nok beta\nok gamma\n')
  await pollCommands(f.$, { commandModel: 'sonnet' })
  await settle()
  expect((await readCommands(f.$))[0]).toMatchObject({
    percent: 75,
    source: 'recipe',
    detail: '3/4',
    name: 'deploy',
    what: 'Check every target',
  })
  // Refined once: no second refine for this command.
  expect(f.modelRequests).toHaveLength(1)
})

// ---- the output source: parallel commands pair with their files by process

test('parallel commands (subagents) pair with their output files by the process that writes each', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  const loop = (n: number) => `for i in $(seq 1 30); do echo "s${n} $i/30"; sleep 1; done`
  await cmdStart(f.$, bash('a', loop(1), { agentId: 'ag1' }), { commandModel: 'off' })
  await cmdStart(f.$, bash('b', loop(2), { agentId: 'ag2' }), { commandModel: 'off' })
  await flushThrottled()
  f.advance(1000)
  // Both files first seen in the same poll: time alone cannot pair them.
  f.write('bq1.output', 's2 3/30\n')
  f.write('bq2.output', 's1 6/30\n')
  f.procs.lsof = `p11\nf1\nn${DIR}/bq1.output\np12\nf1\nn${DIR}/bq2.output\np13\nf1\nn${DIR}/bq2.output\n`
  f.procs.ps = `11 /bin/zsh -c source x && eval '${loop(2)}' < /dev/null\n12 /bin/zsh -c source x && eval '${loop(1)}' < /dev/null\n13 sleep 1\n`
  await pollCommands(f.$)
  const rows = await readCommands(f.$)
  expect(rows.find(r => r.toolUseId === 'a')).toMatchObject({ outputFile: `${DIR}/bq2.output`, percent: 20 })
  expect(rows.find(r => r.toolUseId === 'b')).toMatchObject({ outputFile: `${DIR}/bq1.output`, percent: 10 })
  expect(f.runs.some(r => r[0] === 'ps' && r.includes('-ww'))).toBe(true)
})

test('shellArgOf and pairByProcess: quotes in the command, and identical commands in start order', () => {
  expect(shellArgOf("echo 'hi'")).toBe("eval 'echo '\\''hi'\\''")
  const files = new Map([
    ['/t/b.output', ["zsh -c eval 'make' < /dev/null"]],
    ['/t/a.output', ["zsh -c eval 'make' < /dev/null"]],
    ['/t/c.output', ['sleep 1']],
  ])
  const rows = [
    { toolUseId: 'late', command: 'make', startedAt: 2 },
    { toolUseId: 'early', command: 'make', startedAt: 1 },
    { toolUseId: 'none', command: 'npm test', startedAt: 3 },
  ]
  expect([...pairByProcess(rows, files)]).toEqual([
    ['early', '/t/a.output'],
    ['late', '/t/b.output'],
  ])
  expect([...parseLsof('p1\nf1\nn/a\np2\nf1\nn/b\nn/c\n')]).toEqual([
    ['1', ['/a']],
    ['2', ['/b', '/c']],
  ])
  expect(parsePs(' 41 zsh -c x\n7 sleep 1\n').get('41')).toBe('zsh -c x')
})

// ---- rows that must not stay as running (a missed end)

const zsh = (cmd: string) => `/bin/zsh -c source x && eval '${cmd.replace(/'/g, "'\\''")}' < /dev/null`

test('the end removes the row at once, even when no timer ever fires (a hot reload cancels them)', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  // The fake clock never runs `after` callbacks: a throttled write left in a
  // timed window would never land. Start and end write directly.
  await cmdStart(f.$, bash('a', 'pgrep -fl app; cat brief.md'), { commandModel: 'off' })
  await cmdStart(f.$, bash('b', 'make all'), { commandModel: 'off' })
  await cmdEnd(f.$, bash('a', 'pgrep -fl app; cat brief.md'), { result: { stdout: 'x', stderr: '', interrupted: false } } as never)
  expect((await readCommands(f.$)).map(r => r.toolUseId)).toEqual(['b'])
  expect((await readRecentCommands(f.$))[0]).toMatchObject({ toolUseId: 'a', status: 'done', name: 'pgrep' })
})

test('a run that threw (an abort) leaves no running row: it is logged as ended', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'npm test'), { commandModel: 'off' })
  await cmdGone(f.$, bash('a', 'npm test'))
  expect(await readCommands(f.$)).toEqual([])
  expect((await readRecentCommands(f.$))[0]).toMatchObject({ toolUseId: 'a', status: 'ended', name: 'npm test' })
})

test('safety net: a row with no shell found, no writer and no output for 20 s ends as `ended` once 2 min old; a live one stays', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  // `a` lost its end (it finished long ago); `b` runs quietly (no output).
  await cmdStart(f.$, bash('a', 'ls /tmp/x', { agentId: 'ad8df5cf71f873d88' }), { commandModel: 'off' })
  await cmdStart(f.$, bash('b', 'sleep 300', { agentId: 'ad8df5cf71f873d88' }), { commandModel: 'off' })
  f.write('bb1.output', '')
  f.procs.lsof = `p21\nf1\nn${DIR}/bb1.output\n`
  f.procs.ps = `21 ${zsh('sleep 300')}\n`
  for (let t = 0; t < 19; t++) {
    f.advance(6000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  // 114 s: no pid ever found for `a`, but it is not 2 min old yet.
  expect((await readCommands(f.$)).map(r => r.toolUseId)).toEqual(['a', 'b'])
  for (let t = 0; t < 3; t++) {
    f.advance(6000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  const rows = await readCommands(f.$)
  // `b` keeps the pid of its shell.
  expect(rows[0]?.shellPid).toBe(21)
  expect(rows.map(r => r.toolUseId)).toEqual(['b'])
  expect((await readRecentCommands(f.$)).find(d => d.toolUseId === 'a')).toMatchObject({ status: 'ended', name: 'ls' })
  expect(f.store.get('cmdLsofOk')).toBe(true)
  // The title counts only the rows left: `1 running`.
  expect(rows.length).toBe(1)
  // A late real end still writes the known result over `ended`.
  await cmdEnd(f.$, bash('a', 'ls /tmp/x'), { result: { stdout: 'x', stderr: '', interrupted: false } } as never)
  expect((await readRecentCommands(f.$)).find(d => d.toolUseId === 'a')).toMatchObject({ status: 'done' })
})

test('safety net: no writer ever seen (lsof cannot see them) proves nothing; the time limit still ends a row', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'ls', { timeout: 5000 }), { commandModel: 'off' })
  await cmdStart(f.$, bash('b', 'make all'), { commandModel: 'off' })
  for (let t = 0; t < 6; t++) {
    f.advance(10_000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  // 60 s: `a` is past its 5 s limit + 60 s grace? Not yet (65 s).
  expect((await readCommands(f.$)).map(r => r.toolUseId)).toEqual(['a', 'b'])
  f.advance(10_000)
  await pollCommands(f.$, { commandModel: 'off' })
  expect((await readCommands(f.$)).map(r => r.toolUseId)).toEqual(['b'])
  // `b` has no timeout: the default 2 min + 1 min.
  f.advance(111_000)
  await pollCommands(f.$, { commandModel: 'off' })
  expect(await readCommands(f.$)).toEqual([])
  expect((await readRecentCommands(f.$)).map(d => `${d.toolUseId}:${d.status}`).sort()).toEqual(['a:ended', 'b:ended'])
})

test('a process seen running keeps a row past the time limit (BASH_MAX_TIMEOUT_MS may be higher)', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'cargo build', { timeout: 1000 }), { commandModel: 'off' })
  f.write('bc1.output', '')
  f.procs.lsof = `p31\nf1\nn${DIR}/bc1.output\n`
  f.procs.ps = `31 ${zsh('cargo build')}\n`
  for (let t = 0; t < 10; t++) {
    f.advance(10_000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  expect((await readCommands(f.$)).map(r => r.toolUseId)).toEqual(['a'])
})

test('aliveRows: an open own file; else the newest rows of a command text take its writers', () => {
  const files = new Map([
    ['/t/own.output', ['node x.js']],
    ['/t/m1.output', ["zsh -c eval 'make' < /dev/null"]],
  ])
  const rows = [
    { toolUseId: 'own', command: 'npm test', startedAt: 1, outputFile: '/t/own.output' },
    { toolUseId: 'oldMake', command: 'make', startedAt: 2, outputFile: null },
    { toolUseId: 'newMake', command: 'make', startedAt: 3, outputFile: null },
    { toolUseId: 'gone', command: 'ls', startedAt: 4, outputFile: null },
  ]
  expect([...aliveRows(rows, files)].sort()).toEqual(['newMake', 'own'])
})

test('a subagent command gets a recipe call at its start, named by its program until then', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  const release = f.hold()
  f.modelReplies.push(RECIPE({ name: 'history probe', what: 'Check history rows in app' }))
  const cmd = "S=/tmp/real-i; cat > $S/hist.mjs <<'EOF'\nimport { Driver } from './driver.mjs';\nconst d = await Driver.connect();\nEOF\ncd $S && node hist.mjs"
  await cmdStart(f.$, bash('a', cmd, { agentId: 'ad8df5cf71f873d88' }))
  await settle()
  expect(f.modelRequests).toHaveLength(1)
  expect((await readCommands(f.$))[0]).toMatchObject({ name: 'node', what: '' })
  release()
  await settle()
  expect((await readCommands(f.$))[0]).toMatchObject({ name: 'history probe', what: 'Check history rows in app' })
})

test('a background command whose process ended leaves the list (its file stays)', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  await cmdStart(f.$, bash('a', 'sleep 25', { run_in_background: true }), { commandModel: 'off' })
  await cmdEnd(f.$, bash('a', 'sleep 25'), { result: { backgroundTaskId: 'bgs1' } } as never)
  await cmdStart(f.$, bash('b', 'npm run dev', { run_in_background: true }), { commandModel: 'off' })
  await cmdEnd(f.$, bash('b', 'npm run dev'), { result: { backgroundTaskId: 'bgs2' } } as never)
  f.write('bgs1.output', '')
  f.write('bgs2.output', '')
  // Only the dev server still runs (silent); the sleep's file stays after it ended.
  f.procs.lsof = `p41\nf1\nn${DIR}/bgs2.output\n`
  f.procs.ps = `41 ${zsh('npm run dev')}\n`
  for (let t = 0; t < 22; t++) {
    f.advance(6000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  expect((await readCommands(f.$)).map(r => r.toolUseId)).toEqual(['b'])
  expect((await readRecentCommands(f.$)).find(d => d.toolUseId === 'a')).toMatchObject({ status: 'ended' })
  // A silent server that runs is not dropped after 10 min.
  for (let t = 0; t < 70; t++) {
    f.advance(10_000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  expect((await readCommands(f.$)).map(r => r.toolUseId)).toEqual(['b'])
})

test('after a reload, a running row with no recipe is asked again; a cached recipe names it with no call', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  // Rows from before a reload whose calls the reload cancelled (here: never made).
  await cmdStart(f.$, bash('a', 'for i in 1 2; do echo $i; done'), { commandModel: 'off' })
  await cmdStart(f.$, bash('b', 'make units'), { commandModel: 'off' })
  resetCmdBars()
  f.store.set('cmdRecipes', {
    'make units': { recipe: JSON.parse(RECIPE()), model: 'haiku', learnedAt: 0, lastUsedAt: 0, refined: false, fails: 0 },
  })
  f.modelReplies.push(RECIPE({ name: 'batch loop', what: 'Count 50 batch parts' }))
  await pollCommands(f.$)
  await settle()
  const rows = await readCommands(f.$)
  expect(rows.find(r => r.toolUseId === 'b')).toMatchObject({ name: 'make', what: 'Build the units' })
  expect(rows.find(r => r.toolUseId === 'a')).toMatchObject({ name: 'batch loop', what: 'Count 50 batch parts' })
  // One call (for `a`); `b` came from the cache. A second poll asks nothing more.
  expect(f.modelRequests).toHaveLength(1)
  await pollCommands(f.$)
  await settle()
  expect(f.modelRequests).toHaveLength(1)
})

test('lsof known to work on this machine (store): a lone row with no process ends, also after a reload', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.store.set('cmdLsofOk', true)
  await cmdStart(f.$, bash('a', 'ls -la'), { commandModel: 'off' })
  resetCmdBars()
  for (let t = 0; t < 22; t++) {
    f.advance(6000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  expect(await readCommands(f.$)).toEqual([])
  expect((await readRecentCommands(f.$))[0]).toMatchObject({ toolUseId: 'a', status: 'ended', name: 'ls' })
})

test('a command that moved its own stdout and is silent for 60 s stays while its shell pid lives; it goes once the pid is gone', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.store.set('cmdLsofOk', true)
  const cmd = 'node server.js > /tmp/server.log 2>&1'
  await cmdStart(f.$, bash('a', cmd), { commandModel: 'off' })
  await cmdStart(f.$, bash('b', 'make all'), { commandModel: 'off' })
  f.write('bd1.output', '')
  f.write('bd2.output', '')
  // At first the shell holds its file: the pairing keeps its pid.
  f.procs.lsof = `p51\nf1\naw\nn${DIR}/bd1.output\np52\nf1\naw\nn${DIR}/bd2.output\n`
  f.procs.ps = `51 ${zsh(cmd)}\n52 ${zsh('make all')}\n`
  f.advance(2000)
  await pollCommands(f.$, { commandModel: 'off' })
  expect((await readCommands(f.$)).find(r => r.toolUseId === 'a')?.shellPid).toBe(51)
  // Then the command moves its stdout: no process has the file open; it prints nothing.
  f.procs.lsof = `p52\nf1\naw\nn${DIR}/bd2.output\n`
  for (let t = 0; t < 30; t++) {
    f.advance(6000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  // 3 min silent with no writer: it stays, as pid 51 lives.
  expect((await readCommands(f.$)).map(r => r.toolUseId).sort()).toEqual(['a', 'b'])
  // The shell exits: the row ends within the next check and 3 s.
  f.procs.ps = `52 ${zsh('make all')}\n`
  for (let t = 0; t < 14; t++) {
    f.advance(1000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  expect((await readCommands(f.$)).map(r => r.toolUseId)).toEqual(['b'])
  expect((await readRecentCommands(f.$)).find(d => d.toolUseId === 'a')).toMatchObject({ status: 'ended' })
  // A pid check is one ps for all known pids, at most each 10 s.
  const pidChecks = f.runs.filter(a => a[0] === 'ps' && a.includes('-p') && a.includes('pid='))
  expect(pidChecks.length).toBeLessThanOrEqual(Math.ceil((2000 + 180_000 + 14_000) / 10_000) + 1)
})

test('a shell with no open file is still found by its argument (ps -A), and its pid keeps the row', async () => {
  resetThrottle()
  resetCmdBars()
  const f = fake()
  f.store.set('cmdLsofOk', true)
  await cmdStart(f.$, bash('a', 'sleep 600 > /dev/null'), { commandModel: 'off' })
  f.procs.ps = `61 ${zsh('sleep 600 > /dev/null')}\n`
  for (let t = 0; t < 30; t++) {
    f.advance(6000)
    await pollCommands(f.$, { commandModel: 'off' })
  }
  expect((await readCommands(f.$))[0]).toMatchObject({ toolUseId: 'a', shellPid: 61 })
  expect(f.runs.some(a => a[0] === 'ps' && a.includes('-A'))).toBe(true)
})

test('parseLsof: any fd open for writing counts; a reader or watcher does not', () => {
  const out = parseLsof('p1\nf1\naw\nn/t/a.output\nf2\naw\nn/t/a.output\np2\nf3\nar\nn/t/a.output\np3\nf2\nau\nn/t/b.output\n')
  expect([...out]).toEqual([
    ['1', ['/t/a.output']],
    ['3', ['/t/b.output']],
  ])
  // No mode field (older output): counts.
  expect([...parseLsof('p9\nf1\nn/t/c.output\n')]).toEqual([['9', ['/t/c.output']]])
})

test('holdsArg: ps shows a newline of the command as \\012', () => {
  const cmd = "cat > x <<'EOF'\nhi\nEOF\nnode x"
  const ps = `zsh -c source s && ${shellArgOf(cmd).replace(/\n/g, '\\012')}' < /dev/null`
  expect(holdsArg(ps, shellArgOf(cmd))).toBe(true)
  expect(holdsArg(ps, shellArgOf('node y'))).toBe(false)
})
