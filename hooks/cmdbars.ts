// Command progress bars (plan 6b). The idea comes from claude-progressbar
// (MIT); this is a re-implementation, no code is copied.
//
// Pure helpers first (parse, normalize, history), then the `$` functions the
// hooks in register.tsx call: cmdStart / cmdEnd on `tool.call`, and
// pollCommands on a 1 s timer.
import type { EngineInterface, ToolCallInput, ToolCallResult } from 'claude-code'

import type { CommandModel, CommandRow, DoneCommand } from '../types'

import { clamp, oneLine, truncate } from './format'
import { commandKey, firstTwoWords, isCompoundKey, lastLine, linesOf, normalizeCommand } from './cmdnorm'
import { noteCommandEnd } from './outlook'
import {
  cachedRecipe,
  describeBusy,
  fallbackLabel,
  learnRecipe,
  maybeRefine,
  noteGeneric,
  recipeProgress,
  resetRecipes,
  settleRun,
} from './recipes'
import type { Recipe } from './recipes'
import {
  MAX_RECENT_COMMANDS,
  readCommands,
  updateCommands,
  updateRecentCommands,
} from './state'

// ------------------------------------------------------------------ pure

// The command-text helpers live in cmdnorm.ts (patterns.ts shares them).
export { commandKey, lastLine, normalizeCommand }

// A date or time on the line makes a small `n/m` suspect.
const DATEISH =
  /\b\d{4}-\d{2}(-\d{2})?\b|\b\d{1,2}\/\d{1,2}\/\d{2,4}\b|\b\d{1,2}:\d{2}\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/i

const SCAN_LINES = 8

type Hit = { index: number; percent: number }

const hitsInLine = (line: string): Hit[] => {
  const hits: Hit[] = []
  for (const m of line.matchAll(/(?<![\w.])(\d{1,3}(?:\.\d+)?)\s?%/g)) {
    const value = Number(m[1])
    if (value <= 100) {
      hits.push({ index: m.index ?? 0, percent: value })
    }
  }
  const dated = DATEISH.test(line)
  // n/m not part of a path (a/b/c, ./1/2), a version (1.2/3) or a date.
  for (const m of line.matchAll(/(?<![\w./-])(\d+)\s?\/\s?(\d+)(?![\w./-]|\s?\/)/g)) {
    const n = Number(m[1])
    const total = Number(m[2])
    if (total <= 0 || n > total || total > 1e9) continue
    // Document: a small total (m <= 12, or n <= 31 with m <= 31) on a line
    // that holds a date/time/month name reads as a date, not progress.
    if (dated && total <= 31) continue
    hits.push({ index: m.index ?? 0, percent: (n / total) * 100 })
  }
  for (const m of line.matchAll(/(?<![\w.])(\d+)\s+of\s+(\d+)(?!\w)/gi)) {
    const n = Number(m[1])
    const total = Number(m[2])
    if (total <= 0 || n > total || total > 1e9) continue
    hits.push({ index: m.index ?? 0, percent: (n / total) * 100 })
  }

  return hits
}

/**
 * The newest progress in the tail as a percent 0..100, or null: `NN%`,
 * `NN.N%`, `n/m` or `n of m`, looked for in the last 8 lines (a `\r` redraw
 * counts as a line). The newest line with a hit wins, and the right-most hit
 * in that line. `n/m` is ignored when n > m, m is 0, it sits in a path or
 * version, or the line looks like a date (month name, `2024-05`, `10/12/24`,
 * `12:30`) and m <= 31.
 */
export function parseProgress(tail: string): number | null {
  const lines = linesOf(tail).slice(-SCAN_LINES)
  for (let i = lines.length - 1; i >= 0; i--) {
    const hits = hitsInLine(lines[i] as string)
    if (hits.length > 0) {
      const newest = hits.reduce((a, b) => (b.index >= a.index ? b : a))

      return clamp(newest.percent, 0, 100)
    }
  }

  return null
}


/** The median of the numbers; null when empty. An even count gives the mean of the middle two. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)

  return sorted.length % 2 === 1
    ? (sorted[mid] as number)
    : ((sorted[mid - 1] as number) + (sorted[mid] as number)) / 2
}

export type CmdHistory = Record<string, number[]>

export const HISTORY_RUNS = 7
export const HISTORY_KEYS = 200

/**
 * The expected run time (ms): the median of the last 7 runs of the same key;
 * else the median of the pooled last runs of keys with the same first two
 * words, but only when those runs agree within 3x (max <= 3 * min); else null.
 */
export function estimateFromHistory(history: CmdHistory, cmd: string): number | null {
  const key = commandKey(cmd)
  if (key === '') return null
  const exact = history[key]
  if (exact !== undefined && exact.length > 0) {
    return median(exact.slice(-HISTORY_RUNS))
  }
  // A shell compound (for/while/if ...) shares no history with look-alikes.
  if (isCompoundKey(key)) return null
  const prefix = firstTwoWords(key)
  const pooled: number[] = []
  for (const [other, runs] of Object.entries(history)) {
    if (firstTwoWords(other) === prefix) pooled.push(...runs.slice(-HISTORY_RUNS))
  }
  if (pooled.length === 0) return null
  const lo = Math.min(...pooled)
  const hi = Math.max(...pooled)
  if (lo <= 0 || hi > lo * 3) return null

  return median(pooled)
}

/** `history` with one more run for `cmd`: 7 runs per key, 200 keys (least recently used drop first). */
export function addRun(history: CmdHistory, cmd: string, ms: number): CmdHistory {
  const key = commandKey(cmd)
  if (key === '' || !Number.isFinite(ms) || ms <= 0) return history
  const next: CmdHistory = {}
  for (const [k, runs] of Object.entries(history)) {
    if (k !== key) next[k] = runs
  }
  // Re-inserted last: key order is recency.
  next[key] = [...(history[key] ?? []), Math.round(ms)].slice(-HISTORY_RUNS)
  const keys = Object.keys(next)
  for (const old of keys.slice(0, Math.max(0, keys.length - HISTORY_KEYS))) {
    delete next[old]
  }

  return next
}

/** A short row label: the normalized command on one line, cut to `width`. */
export const labelFor = (cmd: string, width: number): string =>
  truncate(normalizeCommand(cmd) || oneLine(cmd), Math.max(1, Math.floor(width)))

/**
 * `list` with `done` added: newest end first, at most `cap`. An entry for the
 * same call is replaced, but a known result (done, failed) is never replaced
 * by `ended` (the poll saw the file go before cmdEnd read the result).
 */
export const addDone = (
  list: readonly DoneCommand[],
  done: DoneCommand,
  cap = MAX_RECENT_COMMANDS,
): DoneCommand[] => {
  const held = list.find(d => d.toolUseId === done.toolUseId)
  const next = held !== undefined && held.status !== 'ended' && done.status === 'ended' ? held : done

  return [next, ...list.filter(d => d.toolUseId !== done.toolUseId)]
    .sort((a, b) => b.endedAt - a.endedAt)
    .slice(0, Math.max(0, cap))
}

/** The exit code a Bash result says: 0 for a good run, the `Exit code N` of an error, else null. */
export const exitCodeOf = (result: ToolCallResult, failed: boolean): number | null => {
  if (!failed) return 0
  const r = (result as { result?: unknown }).result
  const out = typeof r === 'object' && r !== null ? (r as Record<string, unknown>) : {}
  const text = [r, out.stderr, out.stdout].filter((t): t is string => typeof t === 'string').join('\n')
  const m = /\bExit code (\d{1,3})\b/i.exec(text)

  return m === null ? null : Number(m[1])
}

/**
 * The text a foreground command's shell shows in its arguments: the engine
 * runs `eval '<command>'`, a `'` written as `'\''`. The first 300 chars are
 * enough to tell commands apart.
 */
export const shellArgOf = (cmd: string): string => `eval '${cmd.replace(/'/g, `'\\''`)}`.slice(0, 300)

/** True when process arguments hold `arg` (shellArgOf); ps shows a newline as `\012`. */
export const holdsArg = (args: string, arg: string): boolean =>
  args.includes(arg) || (arg.includes('\n') && args.includes(arg.replace(/\n/g, '\\012')))

/**
 * `lsof -Fpfan` output as the files each process has open for writing:
 * `p<pid>` starts a process, `f<fd>` a file, `a<mode>` its access mode
 * (r, w or u), `n<path>` its name. A file opened only to read (or watch) is
 * left out; one with no mode field (`-Fpn`) counts.
 */
export function parseLsof(text: string): Map<string, string[]> {
  const byPid = new Map<string, string[]>()
  let pid = ''
  let access: string | null = null
  for (const line of text.split('\n')) {
    if (line.startsWith('p')) {
      pid = line.slice(1)
      access = null
    } else if (line.startsWith('f')) {
      access = null
    } else if (line.startsWith('a')) {
      access = line.slice(1)
    } else if (line.startsWith('n') && pid !== '' && (access === null || /[wu]/.test(access))) {
      const paths = byPid.get(pid) ?? []
      if (!paths.includes(line.slice(1))) byPid.set(pid, [...paths, line.slice(1)])
    }
  }

  return byPid
}

/** One process that holds an output file open for writing: its pid and arguments. */
export type Writer = { pid: number; args: string }

/** The writers' arguments of each file (what pairByProcess and aliveRows read). */
export const argsByFile = (writers: ReadonlyMap<string, readonly Writer[]>): Map<string, string[]> =>
  new Map([...writers].map(([path, list]) => [path, list.map(w => w.args)]))

/** The pid of the shell that runs `command` among `writers` (its args hold shellArgOf), or null. */
export const shellPidIn = (writers: readonly Writer[], command: string): number | null => {
  const arg = shellArgOf(command)

  return writers.find(w => holdsArg(w.args, arg))?.pid ?? null
}

/** `ps -o pid=,args=` output as each process's arguments. */
export function parsePs(text: string): Map<string, string> {
  const out = new Map<string, string>()
  for (const line of text.split('\n')) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (m !== null) out.set(m[1] as string, m[2] as string)
  }

  return out
}

/**
 * Pairs rows with output files by the process that writes each file: a
 * row's file is the one whose writer's arguments hold the row's command
 * (shellArgOf). Rows with the same command text pair in start order with
 * their files in name order. `files` maps each candidate path to the
 * arguments of the processes that write it.
 */
export function pairByProcess(
  rows: readonly Pick<CommandRow, 'toolUseId' | 'command' | 'startedAt'>[],
  files: ReadonlyMap<string, readonly string[]>,
): Map<string, string> {
  const out = new Map<string, string>()
  const taken = new Set<string>()
  for (const r of [...rows].sort((a, b) => a.startedAt - b.startedAt)) {
    const arg = shellArgOf(r.command)
    const path = [...files.keys()]
      .sort()
      .find(p => !taken.has(p) && (files.get(p) ?? []).some(args => holdsArg(args, arg)))
    if (path !== undefined) {
      out.set(r.toolUseId, path)
      taken.add(path)
    }
  }

  return out
}

/**
 * The rows whose command still runs, by the writers of the `.output` files
 * (`files`: each path to the arguments of the processes that hold it open).
 * A row whose own file is open runs. Else, for each command text, the paths
 * whose writers hold that text (shellArgOf) count, and the newest rows of
 * that text without an open file take them.
 */
export function aliveRows(
  rows: readonly Pick<CommandRow, 'toolUseId' | 'command' | 'startedAt' | 'outputFile'>[],
  files: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const alive = new Set<string>()
  const taken = new Set<string>()
  for (const r of rows) {
    if (r.outputFile !== null && files.has(r.outputFile)) {
      alive.add(r.toolUseId)
      taken.add(r.outputFile)
    }
  }
  const groups = new Map<string, typeof rows[number][]>()
  for (const r of rows) {
    if (alive.has(r.toolUseId)) continue
    const arg = shellArgOf(r.command)
    groups.set(arg, [...(groups.get(arg) ?? []), r])
  }
  for (const [arg, group] of groups) {
    const open = [...files].filter(([path, args]) => !taken.has(path) && args.some(a => holdsArg(a, arg))).length
    for (const r of [...group].sort((a, b) => b.startedAt - a.startedAt).slice(0, open)) alive.add(r.toolUseId)
  }

  return alive
}

// ------------------------------------------------------------------ `$`

const HISTORY_KEY = 'cmdHistory'
const QUIET_MS = 30_000
const BACKGROUND_STALE_MS = 10 * 60_000
/** The engine's foreground Bash limits when no env var or `timeout` says otherwise. */
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
/** Past its time limit by this much, a foreground row is over. */
const TIMEOUT_GRACE_MS = 60_000
/** A foreground row with no process and no new output this long is over. */
const DEAD_MS = 20_000
/** How often the poll checks that commands still run, and from what age. */
const LIVE_EVERY_MS = 10_000
/** A row whose shell pid is gone ends this long after (its real end usually comes first). */
const PID_GONE_MS = 3000
/** A row with no shell pid ever found ends on "no writer, no output" only past this age. */
const NO_PID_MIN_AGE_MS = 120_000
const LIVE_MIN_AGE_MS = 5_000
const TAIL_BYTES = 4096
/** Over this size the whole file is not read: `tail -c` reads the end instead. */
const WHOLE_READ_LIMIT = 32 * 1024
/** One tail read per file at most this often. */
const READ_EVERY_MS = 2000
const DIR_RECHECK_MS = 30_000
const MAX_COMMAND_CHARS = 2000
const MAX_BACKGROUND_ROWS = 20
const MAX_ROWS = 40

export type CmdStartDollar = Pick<EngineInterface, 'state' | 'clock' | 'store' | 'fs' | 'model' | 'session'>
export type CmdEndDollar = Pick<EngineInterface, 'state' | 'clock' | 'store'>
export type PollDollar = Pick<
  EngineInterface,
  'state' | 'clock' | 'fs' | 'session' | 'process' | 'env' | 'store' | 'model'
>

/** cmdStart and pollCommands options: the model that writes recipes (default haiku; `off` makes no call). */
export type CommandOptions = { commandModel?: CommandModel }

/** The history, loaded from the store once and written through on change. */
let historyCache: CmdHistory | null = null

async function readHistory($: Pick<EngineInterface, 'store'>): Promise<CmdHistory> {
  if (historyCache !== null) return historyCache
  try {
    const raw = await $.store.get(HISTORY_KEY)
    if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) {
      historyCache = raw as CmdHistory

      return historyCache
    }
  } catch {
    // an unreadable store reads as no history (and is tried again later)
    return {}
  }
  historyCache = {}

  return historyCache
}

/** Output files already handed to a finished row: never claimed again (reload clears it). */
const retiredFiles = new Set<string>()
/** When the poll first saw each file: creation order to a 1 s grain. */
const firstSeen = new Map<string, number>()
let tasksDirCache: { key: string; dir: string } | null = null
let uidCache: string | null = null
let lastDiscoverAt = Number.NEGATIVE_INFINITY
let dirCheckedAt = Number.NEGATIVE_INFINITY
/** True once `id -u` failed (Windows): the poll then skips quietly. */
let noTasksDir = false
/** True once `lsof` or `ps` failed (not installed): files pair by time alone. */
let noLsof = false
let lastLsofAt = Number.NEGATIVE_INFINITY
const LSOF_EVERY_MS = 2000
/** When the tail of each file was last read. */
const lastReadAt = new Map<string, number>()
/** Rows (id to command) whose recipe call found no free slot; the poll asks again. */
const waitingRecipe = new Map<string, string>()
const MAX_WAITING = 50
/** Running rows this module asked a recipe for (a reload forgets, so its rows are asked again). */
const askedRows = new Set<string>()
/** When each foreground row was first seen with no process that runs it. */
const deadSince = new Map<string, number>()
/** When each foreground row was last seen with a process that runs it. */
const seenAlive = new Map<string, number>()
/** When each row's known shell pid was first seen gone. */
const pidGoneAt = new Map<string, number>()
let lastLiveAt = Number.NEGATIVE_INFINITY
/**
 * True once lsof showed a writer on this machine (kept in the store, so a
 * reload or a new session knows it): only then does "no writer" mean a
 * command ended. Null until the store was read.
 */
let lsofSeesWriters: boolean | null = null
const LSOF_OK_KEY = 'cmdLsofOk'
/** The engine's Bash time limits (env), read once. */
let limits: { defaultMs: number; maxMs: number } | null = null

/** Forgets the discovered tasks directory and file bookkeeping (tests, reload). */
export function resetCmdBars(): void {
  retiredFiles.clear()
  firstSeen.clear()
  tasksDirCache = null
  uidCache = null
  lastDiscoverAt = Number.NEGATIVE_INFINITY
  dirCheckedAt = Number.NEGATIVE_INFINITY
  noTasksDir = false
  noLsof = false
  lastLsofAt = Number.NEGATIVE_INFINITY
  lastReadAt.clear()
  historyCache = null
  waitingRecipe.clear()
  askedRows.clear()
  deadSince.clear()
  seenAlive.clear()
  pidGoneAt.clear()
  lastLiveAt = Number.NEGATIVE_INFINITY
  lsofSeesWriters = null
  limits = null
  resetRecipes()
}

const slugOf = (path: string): string => path.replace(/[^A-Za-z0-9]/g, '-')

/**
 * The directory `<tmp>/claude-<uid>/<cwd-slug>/<sessionId>/tasks`, found once
 * and cached in a module variable (a reload finds it again). The base is
 * `/private/tmp`, `/tmp`, then `$TMPDIR`; the uid comes from `id -u`; the slug
 * is the session's cwd (or root) with every non-alphanumeric as `-`. Null
 * while no such directory exists (it appears with the first command), and a
 * failed search is not repeated sooner than every 3 s.
 */
async function findTasksDir($: PollDollar): Promise<string | null> {
  if (noTasksDir) return null
  const now = await $.clock.now()
  // A found directory is trusted for 30 s: no session calls each second.
  if (tasksDirCache !== null && now - dirCheckedAt < DIR_RECHECK_MS) return tasksDirCache.dir
  const sessionId = await $.session.id()
  const cwd = await $.session.cwd()
  const cacheKey = `${sessionId}|${cwd}`
  if (tasksDirCache !== null && tasksDirCache.key === cacheKey) {
    dirCheckedAt = now

    return tasksDirCache.dir
  }
  if (now - lastDiscoverAt < 3000) return null
  lastDiscoverAt = now
  if (uidCache === null) {
    try {
      const ran = await $.process.run(['id', '-u'])
      const uid = ran.stdout.trim()
      if (ran.exitCode !== 0 || !/^\d+$/.test(uid)) {
        noTasksDir = true

        return null
      }
      uidCache = uid
    } catch {
      // no `id` (Windows): there is no such tasks directory to find
      noTasksDir = true

      return null
    }
  }
  const roots = [cwd]
  try {
    const root = await $.session.root()
    if (root !== cwd) roots.push(root)
  } catch {
    // the cwd alone
  }
  const bases: string[] = []
  const claudeTmp = await $.env.get('CLAUDE_CODE_TMPDIR')
  if (claudeTmp !== undefined && claudeTmp !== '') bases.push(claudeTmp.replace(/\/+$/, ''))
  bases.push('/private/tmp', '/tmp')
  const tmpdir = await $.env.get('TMPDIR')
  if (tmpdir !== undefined && tmpdir !== '') bases.push(tmpdir.replace(/\/+$/, ''))
  for (const base of bases) {
    for (const root of roots) {
      const dir = `${base}/claude-${uidCache}/${slugOf(root)}/${sessionId}/tasks`
      if (await $.fs.exists(dir)) {
        tasksDirCache = { key: cacheKey, dir }
        dirCheckedAt = now

        return dir
      }
    }
  }

  return null
}

/** The last 4 KB of a file, or null when it cannot be read. `$.fs.read` has no range, so a big file is read with `tail -c`. */
async function readTail($: PollDollar, path: string, size: number): Promise<string | null> {
  try {
    if (size <= WHOLE_READ_LIMIT) {
      const text = await $.fs.read(path)

      return text.length > TAIL_BYTES ? text.slice(-TAIL_BYTES) : text
    }
    const ran = await $.process.run(['tail', '-c', String(TAIL_BYTES), path])

    return ran.exitCode === 0 ? ran.stdout : null
  } catch {
    return null
  }
}

/**
 * The writers of the `.output` files in `dir`: for each file, the pid and
 * arguments of each process that holds it open for writing, on any fd (`lsof
 * +d`, then `ps`): the shell on fd 1 and 2, and a child that kept the file
 * after the command moved its own stdout. A process that only reads the
 * file (the engine, a watcher) is no writer. Null when either tool is
 * missing or fails (the poll then pairs by time).
 */
async function writersOf($: PollDollar, dir: string): Promise<Map<string, Writer[]> | null> {
  if (noLsof) return null
  try {
    const open = await $.process.run(['lsof', '-Fpfan', '+d', dir])
    // lsof exits 1 when no file is open; any output still counts.
    if (open.exitCode !== 0 && open.stdout.trim() === '') {
      if (open.exitCode === 1) return new Map()
      noLsof = true

      return null
    }
    const byPid = parseLsof(open.stdout)
    if (byPid.size === 0) return new Map()
    const ps = await $.process.run(['ps', '-ww', '-o', 'pid=,args=', '-p', [...byPid.keys()].join(',')])
    const args = parsePs(ps.stdout)
    const files = new Map<string, Writer[]>()
    for (const [pid, paths] of byPid) {
      const a = args.get(pid)
      if (a === undefined) continue
      for (const path of paths) {
        if (path.endsWith('.output')) files.set(path, [...(files.get(path) ?? []), { pid: Number(pid), args: a }])
      }
    }

    return files
  } catch {
    noLsof = true

    return null
  }
}

const sourceOf = (percent: number | null, estimateMs: number | null): CommandRow['source'] =>
  percent !== null ? 'parsed' : estimateMs !== null ? 'estimated' : 'animated'

/**
 * Files already in the tasks directory (when it is known) are marked as seen
 * before this command: they belong to earlier commands, never to the new row.
 */
async function markExisting($: CmdStartDollar, now: number): Promise<void> {
  const dir = tasksDirCache?.dir
  if (dir === undefined) return
  try {
    for (const f of await $.fs.list(dir)) {
      const path = `${dir}/${f.name}`
      if (!firstSeen.has(path)) firstSeen.set(path, now - 1)
    }
  } catch {
    // no listing: the poll's own sight decides
  }
}

/**
 * `tool.call` before the run: a Bash call gets a row (every agent). Never
 * throws.
 */
export async function cmdStart($: CmdStartDollar, e: ToolCallInput, opts?: CommandOptions): Promise<void> {
  try {
    if (e.tool !== 'Bash') return
    const command = String((e as { command?: unknown }).command ?? '').slice(0, MAX_COMMAND_CHARS)
    const now = await $.clock.now()
    await markExisting($, now)
    const estimateMs = estimateFromHistory(await readHistory($), command)
    const model = opts?.commandModel ?? 'haiku'
    // The recipe names the row: a cached one at once, else the first word until the reply lands.
    const recipe = model === 'off' ? null : await cachedRecipe($, command, now)
    const shown = recipe ?? fallbackLabel(command)
    const timeout = (e as { timeout?: unknown }).timeout
    const row: CommandRow = {
      toolUseId: e.tool_use_id,
      agentId: e.agentId ?? 'main',
      command,
      label: labelFor(command, 40),
      name: shown.name,
      what: recipe === null ? shown.what : recipe.what,
      startedAt: now,
      isBackground: (e as { run_in_background?: unknown }).run_in_background === true,
      taskId: null,
      outputFile: null,
      lastSize: 0,
      lastOutputAt: null,
      lastLine: '',
      percent: null,
      estimateMs,
      source: sourceOf(null, estimateMs),
      ...(typeof timeout === 'number' && timeout > 0 ? { timeoutMs: timeout } : {}),
    }
    // A direct write, not a throttled one: it lands before the command runs,
    // so the end (also direct) always finds the row. A throttled write waits
    // on a timer that a hot reload of the mod cancels.
    await updateCommands($, rows => [...rows.filter(r => r.toolUseId !== row.toolUseId), row])
    if (model !== 'off' && recipe === null) {
      askedRows.add(row.toolUseId)
      void describeRow($, row.toolUseId, command, model, now)
    }
  } catch {
    // a hot path never throws
  }
}

/** The cwd's last part, for the recipe request; '' when unknown. */
async function cwdName($: Pick<EngineInterface, 'session'>): Promise<string> {
  try {
    return (await $.session.cwd()).split('/').filter(part => part !== '').at(-1) ?? ''
  } catch {
    return ''
  }
}

/**
 * Puts a recipe's name and what on the command's row, or on its finished
 * entry when it already ended (a fast command is logged too).
 */
export async function applyRecipe($: Pick<EngineInterface, 'state'>, id: string, recipe: Recipe): Promise<void> {
  const named = <T extends { toolUseId: string; name: string; what: string }>(list: T[]): T[] =>
    list.map(r => (r.toolUseId === id ? { ...r, name: recipe.name, what: recipe.what } : r))
  await updateCommands($, named)
  await updateRecentCommands($, named)
}

/** The recipe call for a new command (fire-and-forget from cmdStart). Never throws. */
async function describeRow(
  $: CmdStartDollar,
  id: string,
  command: string,
  model: Exclude<CommandModel, 'off'>,
  now: number,
): Promise<void> {
  try {
    // Learned since (by another row of the same text, or before a reload).
    const cached = await cachedRecipe($, command, now)
    if (cached !== null) {
      waitingRecipe.delete(id)
      await applyRecipe($, id, cached)

      return
    }
    const learned = await learnRecipe($, command, { model, folder: await cwdName($), now })
    // No free call slot: the poll asks again when one is free.
    if (learned.outcome === 'busy') {
      if (waitingRecipe.size < MAX_WAITING) waitingRecipe.set(id, command)
    } else {
      waitingRecipe.delete(id)
    }
    if (learned.recipe !== null) await applyRecipe($, id, learned.recipe)
  } catch {
    // a failed call leaves the first-word name
  }
}

/**
 * `tool.call` after the run. A result with `backgroundTaskId` keeps the row as
 * a background command (taskId, outputFile). Otherwise the row is removed
 * first (a direct write, so nothing later can keep it), then it joins the
 * finished list and, when the run succeeded and took >= 2 s, its duration
 * joins the history. Never throws.
 */
export async function cmdEnd(
  $: CmdEndDollar,
  e: ToolCallInput,
  result: ToolCallResult,
): Promise<void> {
  if (e.tool !== 'Bash') return
  const id = e.tool_use_id
  let row: CommandRow | undefined
  try {
    const out = (result as { result?: Record<string, unknown> }).result
    const taskId = typeof out?.backgroundTaskId === 'string' ? out.backgroundTaskId : null
    if (taskId !== null) {
      const given =
        typeof out?.backgroundOutputPath === 'string' ? out.backgroundOutputPath : null
      const dir = tasksDirCache?.dir ?? null
      const outputFile = given ?? (dir !== null ? `${dir}/${taskId}.output` : null)
      await updateCommands($, rows =>
        rows.map(r =>
          r.toolUseId === id ? { ...r, isBackground: true, taskId, outputFile } : r,
        ),
      )

      return
    }
    await updateCommands($, rows => {
      row = rows.find(r => r.toolUseId === id)

      return row === undefined ? rows : rows.filter(r => r.toolUseId !== id)
    })
  } catch {
    // the poll's checks remove a row that is still there
  }
  deadSince.delete(id)
  seenAlive.delete(id)
  try {
    const out = (result as { result?: Record<string, unknown> }).result
    const failed =
      (result as { deny?: unknown }).deny !== undefined ||
      (result as { isError?: unknown }).isError === true ||
      out?.interrupted === true
    const endedAt = await $.clock.now()
    // The finished list (the Commands card shows it when few commands run).
    const command = String((e as { command?: unknown }).command ?? '').slice(0, MAX_COMMAND_CHARS)
    // A recipe that landed after the row was read still names the entry.
    const recipe = await cachedRecipe($, command, endedAt)
    const held = row as CommandRow | undefined
    await updateRecentCommands($, list =>
      addDone(list, {
        toolUseId: id,
        agentId: held?.agentId ?? e.agentId ?? 'main',
        label: held?.label ?? labelFor(command, 40),
        command: held?.command ?? command,
        name: recipe?.name ?? held?.name ?? fallbackLabel(command).name,
        what: recipe?.what ?? held?.what ?? '',
        startedAt: held?.startedAt ?? list.find(d => d.toolUseId === id)?.startedAt ?? endedAt,
        endedAt,
        status: failed ? 'failed' : 'done',
        exitCode: exitCodeOf(result, failed),
      }),
    )
    // A command that keeps failing the same way is an Outlook alert.
    await noteCommandEnd($, command, {
      name: recipe?.name ?? held?.name ?? fallbackLabel(command).name,
      failed,
      exitCode: exitCodeOf(result, failed),
      at: endedAt,
    })
    if (held !== undefined) {
      if (held.outputFile !== null) retiredFiles.add(held.outputFile)
      await settleRun($, id, endedAt)
      const ms = endedAt - held.startedAt
      if (!failed && ms >= 2000) {
        const history = await readHistory($)
        const next = addRun(history, held.command, ms)
        historyCache = next
        await $.store.set(HISTORY_KEY, next)
      }
    }
  } catch {
    // a hot path never throws
  }
}

/**
 * A Bash call whose run threw (an abort, an engine error): its row goes to
 * the finished list as `ended`. Never throws.
 */
export async function cmdGone($: CmdEndDollar, e: ToolCallInput): Promise<void> {
  if (e.tool !== 'Bash') return
  try {
    const id = e.tool_use_id
    let row: CommandRow | undefined
    await updateCommands($, rows => {
      row = rows.find(r => r.toolUseId === id)

      return row === undefined ? rows : rows.filter(r => r.toolUseId !== id)
    })
    deadSince.delete(id)
    const held = row as CommandRow | undefined
    if (held === undefined) return
    const endedAt = await $.clock.now()
    await updateRecentCommands($, list => addDone(list, endedEntry(held, endedAt)))
    await settleRun($, id, endedAt)
  } catch {
    // as above
  }
}

/** A row's finished entry when the mod saw it stop but not its result. */
const endedEntry = (r: CommandRow, endedAt: number): DoneCommand => ({
  toolUseId: r.toolUseId,
  agentId: r.agentId,
  label: r.label,
  command: r.command,
  name: r.name,
  what: r.what,
  startedAt: r.startedAt,
  endedAt,
  status: 'ended',
  exitCode: null,
})

type Patch = Partial<CommandRow>
type Entry = { name: string; kind: string; size: number; mtimeMs: number }

/**
 * The 1 s poll. One `fs.list` of the tasks dir gives every file's size and
 * mtime; no per-row `stat`. A file's tail is read at most every 2 s, and only
 * when its size changed (`tail -c` over 32 KB). Percent and last line come
 * from each read (percent goes back to null when the tail has no match):
 * the command's cached recipe first (source `recipe`), else the generic
 * parser; a read may start one refine call without waiting for it.
 *
 * Foreground files: the unclaimed `.output` files first seen at or after the
 * row's start (mtime not older than start - 1 s), not retired by a finished
 * row. When several rows or files are new at once, they pair by the process
 * that writes each file (lsof, ps); else one unresolved row takes the newest
 * such file, or several pair by order when files and rows are equal in
 * number and first-seen times differ.
 *
 * Ended (to the finished list as `ended`): a row whose resolved file is gone
 * (the engine deletes a foreground file when its command ends); a row whose
 * known shell pid is gone (3 s after a check saw it gone); a row with no
 * pid ever found that no process writes, silent 20 s and 2 min old
 * (checkAlive); a foreground row past its time limit plus 1 min, unless a
 * process was seen running it lately. Dropped: a background row silent for
 * 10 min that no process runs. Rows are capped (20 background, 40 in all,
 * oldest first).
 */
export async function pollCommands($: PollDollar, opts?: CommandOptions): Promise<void> {
  try {
    await retryWaiting($, opts?.commandModel ?? 'haiku')
    const rows = await readCommands($)
    if (rows.length === 0) return
    const now = await $.clock.now()
    askMissing($, rows, opts?.commandModel ?? 'haiku', now)
    const dir = await findTasksDir($)
    const patches = new Map<string, Patch>()
    const dropped = new Set<string>()
    // Rows whose output file went away: the command ended (result unknown here).
    const finished = new Set<string>()
    const patch = (id: string, p: Patch) => patches.set(id, { ...patches.get(id), ...p })

    const byName = new Map<string, Entry>()
    if (dir !== null) {
      try {
        for (const f of await $.fs.list(dir)) {
          if (f.kind === 'file' && f.name.endsWith('.output')) byName.set(f.name, f)
        }
      } catch {
        byName.clear()
      }
      for (const f of byName.values()) {
        if (!firstSeen.has(`${dir}/${f.name}`)) firstSeen.set(`${dir}/${f.name}`, now)
      }
    }
    const seenAt = (f: Entry): number => firstSeen.get(`${dir}/${f.name}`) ?? 0

    // Resolve output files.
    const claimed = new Set(rows.map(r => r.outputFile).filter((f): f is string => f !== null))
    const resolved = new Map<string, string>()
    for (const r of rows) {
      if (r.outputFile === null && r.taskId !== null && dir !== null) {
        resolved.set(r.toolUseId, `${dir}/${r.taskId}.output`)
      }
    }
    let unresolved = rows
      .filter(r => r.outputFile === null && !resolved.has(r.toolUseId) && !r.isBackground)
      .sort((a, b) => a.startedAt - b.startedAt)
    // Several new rows or files at once (parallel subagents): pair them by
    // the process that writes each file; time alone cannot tell them apart.
    if (dir !== null && unresolved.length > 0 && now - lastLsofAt >= LSOF_EVERY_MS) {
      const taken = new Set([...claimed, ...resolved.values()])
      const open = [...byName.values()]
        .map(f => `${dir}/${f.name}`)
        .filter(path => !taken.has(path) && !retiredFiles.has(path))
      if (open.length > 0 && (unresolved.length > 1 || open.length > 1)) {
        lastLsofAt = now
        const writers = await writersOf($, dir)
        if (writers !== null) {
          const files = argsByFile(new Map([...writers].filter(([path]) => open.includes(path))))
          for (const [id, path] of pairByProcess(unresolved, files)) {
            resolved.set(id, path)
            const row = unresolved.find(r => r.toolUseId === id)
            const pid = row === undefined ? null : shellPidIn(writers.get(path) ?? [], row.command)
            if (pid !== null) patch(id, { shellPid: pid })
          }
          unresolved = unresolved.filter(r => !resolved.has(r.toolUseId))
        }
      }
    }
    if (dir !== null && unresolved.length > 0) {
      const taken = new Set([...claimed, ...resolved.values()])
      const first = unresolved[0] as CommandRow
      const candidates = [...byName.values()]
        .filter(f => {
          const path = `${dir}/${f.name}`
          return (
            !taken.has(path) &&
            !retiredFiles.has(path) &&
            f.mtimeMs >= first.startedAt - 1000 &&
            seenAt(f) >= first.startedAt
          )
        })
        .sort((a, b) => seenAt(a) - seenAt(b))
      const distinct = new Set(candidates.map(seenAt)).size === candidates.length
      if (unresolved.length === 1) {
        const newest = candidates.at(-1)
        const second = candidates.at(-2)
        if (newest !== undefined && (second === undefined || seenAt(second) !== seenAt(newest))) {
          resolved.set(first.toolUseId, `${dir}/${newest.name}`)
        }
      } else if (unresolved.length === candidates.length && distinct) {
        unresolved.forEach((r, i) =>
          resolved.set(r.toolUseId, `${dir}/${(candidates[i] as Entry).name}`),
        )
      }
    }

    // Commands that no process runs any more (a missed end).
    await checkAlive($, rows, resolved, dir, now, patch)
    const limit = await timeLimits($)
    for (const r of rows) {
      const file = r.outputFile ?? resolved.get(r.toolUseId) ?? null
      const silentFor = now - (r.lastOutputAt ?? r.startedAt)
      // Over: its known shell pid is gone; or, with no pid ever found, no
      // writer and no output for 20 s and 2 min old; or (foreground) past the
      // engine's time limit unless a process was seen running it lately.
      const maxMs = Math.min(r.timeoutMs ?? limit.defaultMs, limit.maxMs) + TIMEOUT_GRACE_MS
      const hasPid = (r.shellPid ?? patches.get(r.toolUseId)?.shellPid) !== undefined
      const gone = pidGoneAt.get(r.toolUseId)
      const dead = deadSince.get(r.toolUseId)
      const isDead = hasPid
        ? gone !== undefined && now - gone >= PID_GONE_MS
        : dead !== undefined &&
          now - dead >= DEAD_MS &&
          silentFor >= DEAD_MS &&
          now - r.startedAt >= NO_PID_MIN_AGE_MS
      const isRunning = now - (seenAlive.get(r.toolUseId) ?? Number.NEGATIVE_INFINITY) < 2 * LIVE_EVERY_MS
      if (isDead || (!r.isBackground && now - r.startedAt > maxMs && !isRunning)) {
        dropped.add(r.toolUseId)
        finished.add(r.toolUseId)
        continue
      }
      // A silent background command (a server) that a process still runs stays.
      const stale = r.isBackground && silentFor > BACKGROUND_STALE_MS && !isRunning
      if (file === null) {
        if (stale) dropped.add(r.toolUseId)
        continue
      }
      let entry: Entry | undefined
      if (dir !== null && file.startsWith(`${dir}/`)) {
        entry = byName.get(file.slice(dir.length + 1))
      } else {
        try {
          const st = await $.fs.stat(file)
          entry = { name: file, kind: st.kind, size: st.size, mtimeMs: st.mtimeMs }
        } catch {
          entry = undefined
        }
      }
      if (entry === undefined) {
        // Gone: a foreground file is deleted when its command ends, a background one is over.
        if (dir !== null || r.isBackground || r.outputFile !== null) {
          dropped.add(r.toolUseId)
          finished.add(r.toolUseId)
        }
        continue
      }
      const p: Patch = {}
      if (file !== r.outputFile) p.outputFile = file
      if (entry.size !== r.lastSize) {
        if (r.lastOutputAt !== entry.mtimeMs) p.lastOutputAt = entry.mtimeMs
        if (now - (lastReadAt.get(file) ?? Number.NEGATIVE_INFINITY) >= READ_EVERY_MS) {
          lastReadAt.set(file, now)
          const tail = await readTail($, file, entry.size)
          p.lastSize = entry.size
          if (tail !== null) {
            const line = lastLine(tail)
            if (line !== '') p.lastLine = line
            // Source order: the command's recipe, generic parser, estimate, animated.
            const reading = await recipeProgress($, r, tail, entry.size, now)
            let suspect = false
            let hasReading = reading !== null
            if (reading !== null) {
              p.percent = reading.percent
              p.source = 'recipe'
              p.detail = reading.detail
            } else {
              const percent = parseProgress(tail)
              p.percent = percent
              p.source = sourceOf(percent, r.estimateMs)
              if ((r.detail ?? '') !== '') p.detail = ''
              suspect = noteGeneric(r.toolUseId, r.command, percent, entry.size, now)
              hasReading = percent !== null
            }
            const model = opts?.commandModel ?? 'haiku'
            if (model !== 'off') void refineRow($, r, tail, { model, now, hasReading, suspect })
          }
        }
      } else if (stale) {
        dropped.add(r.toolUseId)
      }
      if (Object.keys(p).length > 0) patch(r.toolUseId, p)
    }
    for (const path of [...lastReadAt.keys()]) {
      if (dir !== null && path.startsWith(`${dir}/`) && !byName.has(path.slice(dir.length + 1))) {
        lastReadAt.delete(path)
      }
    }

    // Caps: background rows first, then all rows; the oldest go.
    const live = rows.filter(r => !dropped.has(r.toolUseId))
    const byAge = (list: CommandRow[]) => [...list].sort((a, b) => a.startedAt - b.startedAt)
    const bg = live.filter(r => r.isBackground)
    for (const r of byAge(bg).slice(0, Math.max(0, bg.length - MAX_BACKGROUND_ROWS))) {
      dropped.add(r.toolUseId)
    }
    const left = live.filter(r => !dropped.has(r.toolUseId))
    for (const r of byAge(left).slice(0, Math.max(0, left.length - MAX_ROWS))) {
      dropped.add(r.toolUseId)
    }

    for (const id of dropped) await settleRun($, id, now)
    const kept = new Set(rows.filter(r => !dropped.has(r.toolUseId)).map(r => r.toolUseId))
    for (const map of [deadSince, seenAlive, pidGoneAt]) {
      for (const id of [...map.keys()]) if (!kept.has(id)) map.delete(id)
    }
    const ended = rows.filter(r => finished.has(r.toolUseId))
    if (ended.length > 0) {
      await updateRecentCommands($, list => ended.reduce((acc, r) => addDone(acc, endedEntry(r, now)), list))
    }
    if (patches.size === 0 && dropped.size === 0) return
    await updateCommands($, list =>
      list
        .filter(r => !dropped.has(r.toolUseId))
        .map(r => {
          const p = patches.get(r.toolUseId)

          return p === undefined ? r : { ...r, ...p }
        }),
    )
  } catch {
    // the ticker never throws
  }
}

/**
 * Every 10 s, for rows 5 s old or more, which commands still run:
 * - A row with a known shell pid (from the pairing or an earlier check):
 *   `ps -p` says if that pid lives. Alive: seen running; gone: pidGoneAt.
 *   This holds when the command moved its own stdout away from its file.
 * - A row with none: the writers of the output files (lsof, ps; any fd open
 *   for writing). The shell among its file's writers gives its pid. Else
 *   aliveRows says if a process runs it (seen running) or not (deadSince
 *   from then). Used only once lsof has shown a writer on this machine.
 * - A row still with no pid: one `ps -A` finds the shell by its
 *   `eval '<command>'` argument (rows of the same text take the oldest
 *   free pids in start order).
 * Found pids go on the rows through `patch`. Never throws.
 */
async function checkAlive(
  $: PollDollar,
  rows: readonly CommandRow[],
  resolved: ReadonlyMap<string, string>,
  dir: string | null,
  now: number,
  patch: (id: string, p: Patch) => void,
): Promise<void> {
  const due = rows.filter(r => now - r.startedAt >= LIVE_MIN_AGE_MS)
  if (due.length === 0 || now - lastLiveAt < LIVE_EVERY_MS) return
  lastLiveAt = now
  const alive = (id: string) => {
    deadSince.delete(id)
    pidGoneAt.delete(id)
    seenAlive.set(id, now)
  }
  try {
    // Known pids: one ps for all.
    const withPid = due.filter(r => r.shellPid !== undefined)
    if (withPid.length > 0) {
      const ps = await $.process.run(['ps', '-o', 'pid=', '-p', withPid.map(r => String(r.shellPid)).join(',')])
      const live = new Set(ps.stdout.split('\n').map(l => Number(l.trim().split(/\s+/)[0])).filter(n => n > 0))
      for (const r of withPid) {
        if (live.has(r.shellPid as number)) alive(r.toolUseId)
        else if (!pidGoneAt.has(r.toolUseId)) pidGoneAt.set(r.toolUseId, now)
      }
    }
    let noPid = due.filter(r => r.shellPid === undefined)
    if (noPid.length === 0) return

    // The writers of the output files.
    const inDir = (r: CommandRow) => dir !== null && (r.outputFile === null || r.outputFile.startsWith(`${dir}/`))
    const writers = dir !== null && !noLsof && noPid.some(inDir) ? await writersOf($, dir) : null
    if (writers !== null) {
      if (lsofSeesWriters === null) {
        try {
          lsofSeesWriters = (await $.store.get(LSOF_OK_KEY)) === true
        } catch {
          lsofSeesWriters = false
        }
      }
      if (writers.size > 0 && !lsofSeesWriters) {
        lsofSeesWriters = true
        try {
          await $.store.set(LSOF_OK_KEY, true)
        } catch {
          // known for this module only
        }
      }
      const fileOf = (r: CommandRow) => r.outputFile ?? resolved.get(r.toolUseId) ?? null
      for (const r of noPid) {
        const file = fileOf(r)
        const pid = file === null ? null : shellPidIn(writers.get(file) ?? [], r.command)
        if (pid !== null) {
          patch(r.toolUseId, { shellPid: pid })
          alive(r.toolUseId)
        }
      }
      // lsof has never shown a writer here (no access?): "none" proves nothing.
      if (lsofSeesWriters) {
        const judged = noPid.filter(inDir)
        const running = aliveRows(judged.map(r => ({ ...r, outputFile: fileOf(r) })), argsByFile(writers))
        for (const r of judged) {
          if (running.has(r.toolUseId)) alive(r.toolUseId)
          else if (seenAlive.get(r.toolUseId) !== now && !deadSince.has(r.toolUseId)) deadSince.set(r.toolUseId, now)
        }
      }
      noPid = noPid.filter(r => shellPidIn(writers.get(fileOf(r) ?? '') ?? [], r.command) === null)
    }
    if (noPid.length === 0) return

    // The shell by its argument, for rows still with no pid.
    const ps = await $.process.run(['ps', '-A', '-ww', '-o', 'pid=,args='])
    if (ps.exitCode !== 0) return
    const taken = new Set(rows.map(r => r.shellPid).filter((n): n is number => n !== undefined))
    const shells = [...parsePs(ps.stdout)].map(([pid, args]) => ({ pid: Number(pid), args }))
    for (const r of [...noPid].sort((a, b) => a.startedAt - b.startedAt)) {
      const arg = shellArgOf(r.command)
      const hit = shells.find(w => !taken.has(w.pid) && holdsArg(w.args, arg))
      if (hit === undefined) continue
      taken.add(hit.pid)
      patch(r.toolUseId, { shellPid: hit.pid })
      alive(r.toolUseId)
    }
  } catch {
    // no judgement this round
  }
}

/** The engine's foreground Bash time limits: BASH_DEFAULT_TIMEOUT_MS and BASH_MAX_TIMEOUT_MS, else 2 and 10 min. */
async function timeLimits($: Pick<EngineInterface, 'env'>): Promise<{ defaultMs: number; maxMs: number }> {
  if (limits !== null) return limits
  const num = (raw: string | undefined, fallback: number): number => {
    const n = Number(raw)
    return raw !== undefined && Number.isFinite(n) && n > 0 ? n : fallback
  }
  let maxMs = MAX_TIMEOUT_MS
  let defaultMs = DEFAULT_TIMEOUT_MS
  try {
    maxMs = num(await $.env.get('BASH_MAX_TIMEOUT_MS'), MAX_TIMEOUT_MS)
    defaultMs = num(await $.env.get('BASH_DEFAULT_TIMEOUT_MS'), DEFAULT_TIMEOUT_MS)
  } catch {
    // the engine's defaults
  }
  limits = { defaultMs: Math.min(defaultMs, maxMs), maxMs }

  return limits
}

/**
 * Rows with no recipe that this module has not asked for (they started
 * before a reload, whose calls it cancelled) get their recipe call now: a
 * cached recipe names them at once. Never throws.
 */
function askMissing($: PollDollar, rows: readonly CommandRow[], model: CommandModel, now: number): void {
  if (model === 'off') return
  for (const r of rows) {
    if (r.what !== '' || askedRows.has(r.toolUseId)) continue
    askedRows.add(r.toolUseId)
    void describeRow($, r.toolUseId, r.command, model, now)
  }
  if (askedRows.size > MAX_ROWS * 4) {
    const live = new Set(rows.map(r => r.toolUseId))
    for (const id of [...askedRows]) if (!live.has(id)) askedRows.delete(id)
  }
}

/**
 * Asks again for the recipes of commands that started while all call slots
 * were in use (also for a command that ended since: its log entry gets the
 * reply). Never throws.
 */
async function retryWaiting($: PollDollar, model: CommandModel): Promise<void> {
  if (waitingRecipe.size === 0) return
  if (model === 'off') {
    waitingRecipe.clear()

    return
  }
  if (describeBusy()) return
  try {
    const now = await $.clock.now()
    for (const [id, command] of [...waitingRecipe]) {
      waitingRecipe.delete(id)
      void describeRow($, id, command, model, now)
    }
  } catch {
    // tried again at the next poll
  }
}

/** The refine call for a running row whose recipe read nothing (fire-and-forget from the poll). Never throws. */
async function refineRow(
  $: PollDollar,
  row: CommandRow,
  tail: string,
  opts: { model: Exclude<CommandModel, 'off'>; now: number; hasReading: boolean; suspect: boolean },
): Promise<void> {
  try {
    const refined = await maybeRefine($, row, tail, {
      model: opts.model,
      folder: await cwdName($),
      now: opts.now,
      hasReading: opts.hasReading,
      suspect: opts.suspect,
    })
    if (refined.recipe !== null) await applyRecipe($, row.toolUseId, refined.recipe)
  } catch {
    // the row keeps what it has
  }
}

/** True when a row has printed nothing for 30 s (its row dims). */
export const isQuiet = (row: CommandRow, now: number): boolean =>
  now - (row.lastOutputAt ?? row.startedAt) > QUIET_MS
