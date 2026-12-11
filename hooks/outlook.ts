// The Outlook card's data: the phase timeline (a bar split by the time of
// each phase, filled by the progress), the alerts the mod finds itself
// (a command that keeps failing, a file read again and again, a run that
// makes no progress), the risky actions (commands that cannot be undone),
// and the model's decisions. Pure rules first, then the `$` functions that
// keep the `watch` value. render.tsx draws the card.
import type { EngineInterface } from 'claude-code'

import type { ActivityLedger, CommandRow, PhaseMark, RiskyAction, WatchState } from '../types'

import { commandKey, commandName, commandWordsOf, stripHeredocs } from './cmdnorm'
import { formatDuration, oneLine, relativeTime, truncate } from './format'
import { readActivity, updateWatch } from './state'

// ---------------------------------------------------------------- limits

/** Failures in a row (same command, same exit code) before an alert. */
export const FAIL_ALERT = 3
/** Reads of the same file (same agent, same range) with no edit before an alert. */
export const READ_ALERT = 3
export const READ_WINDOW_MS = 10 * 60_000
/** No progress (file change, new command kind, finished task) for this long, with STALL_CALLS calls, is an alert. */
export const STALL_MS = 10 * 60_000
export const STALL_CALLS = 20
/** A tool call in this window means the run still works (not just waits). */
export const STALL_ACTIVE_MS = 2 * 60_000
/** A command that printed in this window is still working: no stall alert. */
export const OUTPUT_FRESH_MS = 60_000
/** A risky action shows this long. */
export const RISKY_SHOW_MS = 30 * 60_000
export const MAX_RISKY = 5
export const MAX_KINDS = 100
export const MAX_STREAKS = 20
/** The most attention lines the card shows. */
export const MAX_ATTENTION = 4
const RISKY_TEXT = 48

// ---------------------------------------------------------------- risky actions

/** SQL clients: a DROP or TRUNCATE in their command is risky. */
const SQL_CLIENT = /\b(psql|mysql|mariadb|sqlite3|sqlcmd|duckdb|clickhouse(-client)?|cockroach|supabase)\b/
const SQL_DESTROY = /\b(drop\s+(table|database|schema)|truncate\s+(table\s+)?[A-Za-z_"`])/i

const hasFlag = (args: readonly string[], letters: RegExp, long: readonly string[] = []): boolean =>
  args.some(a => (/^-[A-Za-z]+$/.test(a) && letters.test(a.slice(1))) || long.includes(a))

/** The git subcommand and its args, after the global flags (`-C dir`, `-c k=v`). */
const gitSub = (args: readonly string[]): { sub: string; rest: string[] } => {
  let i = 0
  while (i < args.length && /^-/.test(args[i] as string)) i += args[i] === '-C' || args[i] === '-c' ? 2 : 1

  return { sub: args[i] ?? '', rest: args.slice(i + 1) }
}

/** True when one simple command (its words) cannot be undone. */
const isRiskyWords = (words: readonly string[]): boolean => {
  const head = words[0]
  if (head === undefined) return false
  const program = head.split('/').filter(p => p !== '').at(-1) ?? head
  const args = words.slice(1)
  const first = args[0] ?? ''
  switch (program) {
    case 'rm':
      return hasFlag(args, /[rR]/, ['--recursive'])
    case 'git': {
      const { sub, rest } = gitSub(args)
      if (sub === 'push') return !rest.includes('--dry-run') && !hasFlag(rest, /n/)
      if (sub === 'reset') return rest.includes('--hard')
      if (sub === 'clean') return hasFlag(rest, /f/, ['--force'])
      if (sub === 'branch') return rest.includes('-D')
      return sub === 'filter-branch' || sub === 'filter-repo'
    }
    case 'gh':
      return first === 'repo' && (args[1] === 'create' || args[1] === 'delete')
    case 'npm':
    case 'yarn':
    case 'pnpm':
    case 'bun':
    case 'cargo':
    case 'poetry':
      return first === 'publish' || args.includes('deploy')
    case 'twine':
      return first === 'upload'
    case 'gem':
      return first === 'push'
    case 'vercel':
      return first === 'deploy' || args.includes('--prod')
    case 'wrangler':
      return first === 'deploy' || first === 'publish'
    case 'terraform':
    case 'tofu':
      return first === 'apply' || first === 'destroy'
    case 'kubectl':
      return first === 'apply' || first === 'delete'
    case 'helm':
      return ['install', 'upgrade', 'uninstall', 'delete'].includes(first)
    case 'eas':
      return first === 'submit'
    case 'kill':
    case 'pkill':
    case 'killall':
      return args.some(a => /^-(9|KILL|SIGKILL)$/.test(a)) || (args.includes('-s') && args.some(a => /^(KILL|SIGKILL|9)$/.test(a)))
    case 'chmod':
    case 'chown':
      return hasFlag(args, /R/, ['--recursive'])
    case 'dd':
      return args.some(a => /^of=\/dev\//.test(a))
    default:
      // `firebase deploy`, `fly deploy`, `gcloud app deploy`, `make deploy`, `mkfs.ext4`.
      return /^mkfs(\.|$)/.test(program) || (args.includes('deploy') && !/^(echo|printf|grep|rg|cat|less|man)$/.test(program))
  }
}

/**
 * The short text of the first action in `cmd` that cannot be undone, or
 * null: a recursive `rm`, `git push` (not `--dry-run`), `git reset --hard`,
 * `git clean -f`, `git branch -D`, `gh repo create/delete`, a publish or
 * deploy, `terraform apply/destroy`, `kubectl apply/delete`, `kill -9`,
 * `chmod -R`, `dd of=/dev/…`, `mkfs`, or DROP/TRUNCATE in a SQL client.
 * Quoted text is never a command (`echo "git push"` is not risky), and
 * here-document bodies are skipped. `rm file.txt` is not risky.
 */
export function riskyAction(cmd: string): string | null {
  const text = stripHeredocs(cmd)
  const quoted: string[] = []
  const bare = text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, q => {
    quoted.push(q)

    return `\u0000${quoted.length - 1}\u0000`
  })
  const restore = (s: string): string => s.replace(/\u0000(\d+)\u0000/g, (_, i: string) => quoted[Number(i)] ?? '')
  for (const segment of bare.split(/&&|\|\||[;|\n&]|\$\(|`|[{}()]|\b(?:then|do|else)\b/)) {
    const words = commandWordsOf(segment)
    if (words.length > 0 && isRiskyWords(words)) return truncate(oneLine(restore(words.join(' '))), RISKY_TEXT)
  }
  if (SQL_CLIENT.test(bare) && SQL_DESTROY.test(text)) return truncate(oneLine(text), RISKY_TEXT)

  return null
}

// ---------------------------------------------------------------- watch rules (pure)

/** The watch with one more risky action (newest last, at most 5). */
export const addRisky = (w: WatchState, text: string, at: number): WatchState => ({
  ...w,
  risky: [...w.risky, { text, at }].slice(-MAX_RISKY),
})

/** The key of a Read: the agent, the file and the range (paging through a file is not a loop). */
export const readKey = (agentId: string, path: string, offset: unknown, limit: unknown): string =>
  `${agentId}|${path}#${typeof offset === 'number' ? offset : ''}:${typeof limit === 'number' ? limit : ''}`

/** The path part of a read key. */
const pathOfKey = (key: string): string => key.slice(key.indexOf('|') + 1, key.lastIndexOf('#'))

/** The watch with one more Read at `at` (reads older than 10 minutes drop). */
export const noteRead = (w: WatchState, key: string, at: number): WatchState => ({
  ...w,
  reads: { ...w.reads, [key]: [...(w.reads[key] ?? []).filter(t => at - t < READ_WINDOW_MS), at] },
})

/** The watch after an edit of `path`: its reads clear (by any agent), and it is progress. */
export const noteEdit = (w: WatchState, path: string, at: number, calls: number): WatchState => {
  const reads: WatchState['reads'] = {}
  for (const [key, times] of Object.entries(w.reads)) if (pathOfKey(key) !== path) reads[key] = times

  return { ...w, reads, progressAt: at, callsAtProgress: calls }
}

/** Progress: a finished task, or a command kind not seen before in the run. */
export const noteProgress = (w: WatchState, at: number, calls: number): WatchState => ({
  ...w,
  progressAt: at,
  callsAtProgress: calls,
})

/** The watch after a command started: a new program is a new kind, and progress. */
export const noteKind = (w: WatchState, program: string, at: number, calls: number): WatchState => {
  if (program === '' || w.kinds.includes(program)) return w

  return { ...noteProgress(w, at, calls), kinds: [...w.kinds, program].slice(-MAX_KINDS) }
}

/**
 * The watch after a command ended: a failure adds to its streak when the
 * exit code is the same (else a new streak of 1); a pass ends the streak.
 */
export const noteEnd = (
  w: WatchState,
  key: string,
  end: { name: string; failed: boolean; exitCode: number | null; at: number },
): WatchState => {
  if (key === '') return w
  const fails = { ...w.fails }
  if (!end.failed) {
    if (fails[key] === undefined) return w
    delete fails[key]

    return { ...w, fails }
  }
  const held = fails[key]
  const count = held !== undefined && held.exitCode === end.exitCode ? held.count + 1 : 1
  fails[key] = { name: end.name, exitCode: end.exitCode, count, at: end.at }
  const kept = Object.entries(fails)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_STREAKS)

  return { ...w, fails: Object.fromEntries(kept) }
}

// ---------------------------------------------------------------- attention lines

export type AttentionKind = 'alert' | 'risky' | 'decision'

/** One line under the timeline: `⚠ text · age`, `◆ text · 09:12`, `◆ decision`. */
export type Attention = { kind: AttentionKind; text: string; age: string; at: number }

/** A local clock time, `09:12`. */
export const clockTime = (at: number): string => {
  const d = new Date(at)

  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export type AttentionInput = {
  now: number
  watch: WatchState
  activity: Pick<ActivityLedger, 'toolCalls' | 'recent'>
  commands: readonly Pick<CommandRow, 'lastOutputAt' | 'startedAt'>[]
  /** The run's start (the first progress mark); null before a run. */
  startedAt: number | null
  /** True while the run works (not stopped, not final). */
  running: boolean
  decisions: readonly string[]
  /** When the decisions' view landed. */
  decisionsAt: number | null
}

/**
 * The stall alert, or null: no file change, new command kind or finished
 * task for 10 minutes, while tool calls go on (20 or more since, the last
 * within 2 minutes) and no running command printed in the last minute.
 */
export const stallAlert = (input: AttentionInput): Attention | null => {
  const { now, watch, activity, commands, running } = input
  const since = watch.progressAt ?? input.startedAt
  if (!running || since === null || now - since < STALL_MS) return null
  const calls = activity.toolCalls - watch.callsAtProgress
  const lastCall = activity.recent.at(-1)?.at ?? null
  if (calls < STALL_CALLS || lastCall === null || now - lastCall > STALL_ACTIVE_MS) return null
  const printing = commands.some(c => now - (c.lastOutputAt ?? c.startedAt) < OUTPUT_FRESH_MS)
  if (printing) return null

  return {
    kind: 'alert',
    text: `no file change or new command for ${formatDuration(now - since)} · ${calls} tool calls`,
    age: '',
    at: now,
  }
}

/**
 * The lines the Outlook card shows, at most 4: the alerts first (newest
 * first: failure streaks, repeated reads, a stall), then the risky actions
 * of the last 30 minutes and the model's decisions, newest first.
 */
export const attentionLines = (input: AttentionInput): Attention[] => {
  const { now, watch } = input
  const alerts: Attention[] = []
  for (const streak of Object.values(watch.fails)) {
    if (streak.count < FAIL_ALERT) continue
    const code = streak.exitCode === null ? '' : ` · exit ${streak.exitCode}`
    alerts.push({ kind: 'alert', text: `${streak.name} failed ${streak.count}× in a row${code}`, age: relativeTime(streak.at, now), at: streak.at })
  }
  const byPath = new Map<string, number[]>()
  for (const [key, times] of Object.entries(watch.reads)) {
    const fresh = times.filter(t => now - t < READ_WINDOW_MS)
    if (fresh.length < READ_ALERT) continue
    const path = pathOfKey(key)
    if (!byPath.has(path) || (byPath.get(path) as number[]).length < fresh.length) byPath.set(path, fresh)
  }
  for (const [path, times] of byPath) {
    const short = path.split('/').filter(p => p !== '').slice(-2).join('/')
    const last = times.at(-1) as number
    alerts.push({ kind: 'alert', text: `read ${short} ${times.length}× in 10m, no edit`, age: relativeTime(last, now), at: last })
  }
  const stall = stallAlert(input)
  if (stall !== null) alerts.push(stall)
  alerts.sort((a, b) => b.at - a.at)

  const rest: Attention[] = [
    ...watch.risky
      .filter((r: RiskyAction) => now - r.at < RISKY_SHOW_MS)
      .map((r): Attention => ({ kind: 'risky', text: r.text, age: clockTime(r.at), at: r.at })),
    ...input.decisions.map((d): Attention => ({ kind: 'decision', text: d, age: '', at: input.decisionsAt ?? 0 })),
  ]
  // Newest first; the decisions keep the model's order among themselves.
  rest.sort((a, b) => b.at - a.at)

  return [...alerts, ...rest].slice(0, MAX_ATTENTION)
}

// ---------------------------------------------------------------- timeline

/** One phase on the bar: its name, its time (done: real; current: so far plus the ETA), and whether it is the current one. */
export type PhaseSpan = { name: string; ms: number; current: boolean }

export type TimelineInput = {
  log: readonly PhaseMark[]
  startedAt: number | null
  /** Now, or the stop time. */
  end: number
  /** The time left, or null when unknown. */
  etaMs: number | null
  percent: number | null
  isFinal: boolean
}

/**
 * The phases on the bar and the whole time the bar stands for. A done
 * phase lasts from its mark to the next; the first starts at the run start.
 * The current phase (the last, unless the view is final) lasts from its mark
 * to now plus the time left. The whole is elapsed + the ETA; with no ETA it
 * is worked out from the percent (elapsed × 100 / percent, from 5%), else
 * the elapsed time alone.
 */
export const phaseSpans = (input: TimelineInput): { spans: PhaseSpan[]; totalMs: number } => {
  const { log, startedAt, end, etaMs, percent, isFinal } = input
  const start = startedAt ?? log[0]?.at ?? end
  const elapsed = Math.max(0, end - start)
  let left = 0
  if (!isFinal) {
    if (etaMs !== null) left = Math.max(0, etaMs)
    else if (percent !== null && percent >= 5 && percent < 100) left = (elapsed * (100 - percent)) / percent
  }
  const spans: PhaseSpan[] = log.map((mark, i) => {
    const from = i === 0 ? start : Math.max(start, mark.at)
    const to = i + 1 < log.length ? Math.max(from, (log[i + 1] as PhaseMark).at) : end
    const isLast = i === log.length - 1

    return { name: mark.name, ms: Math.max(0, to - from) + (isLast ? left : 0), current: isLast && !isFinal }
  })

  return { spans, totalMs: elapsed + left }
}

/**
 * The look of a bar cell: a done phase (`doneA` and `doneB` in turn, so
 * each phase is its own block), the current phase (the brightest), the
 * hollow part that is left, or the separator between two phases.
 */
export type BarTone = 'doneA' | 'doneB' | 'current' | 'hollow' | 'sep'

/** One run of bar cells with one look. */
export type BarRun = { text: string; tone: BarTone }

/** The glyph of each look. */
const BAR_GLYPH: Record<BarTone, string> = { doneA: '█', doneB: '▓', current: '█', hollow: '░', sep: '│' }

/** The cells of one phase on the bar: from `start` (its separator, when it has one) to `end`. */
export type BarSegment = { start: number; end: number; hasSep: boolean }

/**
 * Where each phase sits on a bar `width` cells wide, by its share of the
 * time. Each phase after the first starts with a 1-cell separator, but only
 * where a phase before it has cells (never 2 separators in one place, and
 * never one in the first or after the last cell).
 */
export const barSegments = (spans: readonly PhaseSpan[], totalMs: number, width: number): BarSegment[] => {
  const w = Math.max(1, width)
  const segments: BarSegment[] = []
  let acc = 0
  let lastSep = 0
  for (const [i, s] of spans.entries()) {
    const start = totalMs > 0 ? Math.round((acc / totalMs) * w) : 0
    acc += s.ms
    const end = totalMs > 0 ? Math.round((acc / totalMs) * w) : i === spans.length - 1 ? w : 0
    const hasSep = i > 0 && start > lastSep && start < w
    if (hasSep) lastSep = start
    segments.push({ start, end: Math.max(start, end), hasSep })
  }

  return segments
}

/**
 * The bar's cells, `width` wide, as runs. The filled part (the percent)
 * takes each phase's tone: done phases `doneA` and `doneB` in turn, the
 * current phase `current`; the rest is hollow (`░`). A `│` separator starts
 * each phase after the first, in the filled and the hollow part.
 */
export const barRuns = (spans: readonly PhaseSpan[], totalMs: number, percent: number | null, width: number): BarRun[] => {
  const w = Math.max(1, width)
  const fill = Math.round((Math.max(0, Math.min(100, percent ?? 0)) / 100) * w)
  const segments = barSegments(spans, totalMs, w)
  const seps = new Set(segments.filter(g => g.hasSep).map(g => g.start))
  const runs: BarRun[] = []
  for (let c = 0; c < w; c++) {
    const phase = segments.findIndex(g => c >= g.start && c < g.end)
    const span = phase < 0 ? undefined : spans[phase]
    let tone: BarTone
    if (seps.has(c)) tone = 'sep'
    else if (c >= fill) tone = 'hollow'
    else if (span === undefined || span.current) tone = 'current'
    else tone = phase % 2 === 0 ? 'doneA' : 'doneB'
    const last = runs.at(-1)
    if (last !== undefined && last.tone === tone) last.text += BAR_GLYPH[tone]
    else runs.push({ text: BAR_GLYPH[tone], tone })
  }

  return runs
}

/** The fewest columns a phase label keeps; a phase with less room shows none. */
const MIN_LABEL = 3

/**
 * The label line under the bar, at most `width` columns. Each label starts
 * under the first cell of its phase (one column in, past `▕`; after its
 * separator) and is cut to the phase's cells: `explore 6:00`, else
 * `explore`, else `expl…`. A phase with less than 3 columns has no label.
 * The current phase reads `name ▸` and may use the line up to its end. ''
 * with no phases.
 */
export const phaseLabels = (spans: readonly PhaseSpan[], totalMs: number, barWidth: number, width: number): string => {
  if (spans.length === 0) return ''
  const segments = barSegments(spans, totalMs, barWidth)
  const seps = segments.filter(g => g.hasSep).map(g => g.start)
  const cells: string[] = Array.from({ length: Math.max(0, width) }, () => ' ')
  for (const [i, s] of spans.entries()) {
    const g = segments[i] as BarSegment
    // The phase's first cell: past the separator at its start, if any.
    const from = seps.includes(g.start) ? g.start + 1 : g.start
    if (!s.current && g.end <= from) continue
    const col = 1 + from
    const next = seps.find(at => at > from)
    // The column under the next separator stays blank as the gap.
    const room = Math.min(width - col, next === undefined || s.current ? width - col : next - from)
    if (room < MIN_LABEL) continue
    let label: string
    if (s.current) {
      label = room >= 3 ? `${truncate(s.name, Math.max(1, room - 2))} ▸` : truncate(s.name, room)
    } else {
      const full = `${s.name} ${formatDuration(s.ms, 'clock')}`
      label = Array.from(full).length <= room ? full : truncate(s.name, room)
    }
    Array.from(label).forEach((ch, k) => {
      if (col + k < cells.length) cells[col + k] = ch
    })
  }

  return cells.join('').trimEnd()
}

// ---------------------------------------------------------------- $ functions

export type WatchDollar = Pick<EngineInterface, 'state' | 'clock'>

type ToolStart = { tool: string; agentId?: string | undefined } & Record<string, unknown>

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/**
 * Notes one tool call at its start for the alerts: a Read (by agent, file
 * and range), an edit (progress, clears the file's reads), a Bash command
 * (risky? a new kind?), a task set to completed (progress). Never throws.
 */
export async function noteToolStart($: WatchDollar, e: ToolStart): Promise<void> {
  try {
    const tool = e.tool
    const path = str(e.file_path) || str(e.notebook_path)
    const isEdit = tool === 'Edit' || tool === 'MultiEdit' || tool === 'Write' || tool === 'NotebookEdit'
    const isTaskDone = tool === 'TaskUpdate' && e.status === 'completed'
    if (tool !== 'Read' && tool !== 'Bash' && !isEdit && !isTaskDone) return
    const now = await $.clock.now()
    const calls = (await readActivity($)).toolCalls
    if (tool === 'Read' && path !== '') {
      const key = readKey(e.agentId ?? 'main', path, e.offset, e.limit)
      await updateWatch($, w => noteRead(w, key, now))
    } else if (isEdit && path !== '') {
      await updateWatch($, w => noteEdit(w, path, now, calls))
    } else if (isTaskDone) {
      await updateWatch($, w => noteProgress(w, now, calls))
    } else if (tool === 'Bash') {
      const command = str(e.command)
      const risky = riskyAction(command)
      const program = commandName(command).name.split(' ')[0] ?? ''
      await updateWatch($, w => {
        const kinded = noteKind(w, program, now, calls)

        return risky === null ? kinded : addRisky(kinded, risky, now)
      })
    }
  } catch {
    // the alerts are best effort
  }
}

/** Notes a finished command for the failure streaks. Never throws. */
export async function noteCommandEnd(
  $: Pick<EngineInterface, 'state'>,
  command: string,
  end: { name: string; failed: boolean; exitCode: number | null; at: number },
): Promise<void> {
  try {
    const key = commandKey(command)
    await updateWatch($, w => noteEnd(w, key, end))
  } catch {
    // best effort
  }
}
