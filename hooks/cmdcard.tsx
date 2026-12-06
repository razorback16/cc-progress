// The Commands card of the pane (plan 6b): one line per running Bash command,
// then the newest finished ones in the free rows. Each command shows its
// recipe's name and what (hooks/recipes.ts) and, on the right, its time: the
// percent, the time left and the elapsed time. No bars.
import type { EngineInterface, RenderElement } from 'claude-code'

import type { CommandRow, DoneCommand } from '../types'

import { isQuiet } from './cmdbars'
import { formatDuration, relativeTime, truncate } from './format'
import { readCommands, readRecentCommands } from './state'

type CardDollar = Pick<EngineInterface, 'state' | 'ui'>
type CardEvent = Parameters<EngineInterface['ui']['resolve']>[0]

export type CommandsCardOptions = {
  maxRows: number
  /** The pane width in columns (e.props.bodyColumns). */
  columns: number
  /** Epoch ms now. */
  now: number
}

/** The card and the rows it takes in the pane. */
export type CommandsCard = { tree: RenderElement; rows: number }

/** The running rows the card draws: youngest first, at most `maxRows` (one at the least). */
export const shownCommands = (rows: readonly CommandRow[], maxRows: number): CommandRow[] =>
  [...rows].sort((a, b) => b.startedAt - a.startedAt).slice(0, Math.max(1, maxRows))

/**
 * The rows the card always takes, whatever runs: its border (2), its title
 * (1) and one line for each of the `maxRows` slots. The count of hidden rows
 * is in the title line, and a free slot at the end draws a blank line, so
 * the card keeps its height as commands start and end. Every line
 * truncates, so none wraps.
 */
export const commandsCardRows = (maxRows: number): number => 3 + Math.max(1, maxRows)

/** What fills the slots: the running rows, how many more run, then the newest finished ones. */
export type CardSlots = { running: CommandRow[]; hidden: number; done: DoneCommand[] }

/**
 * The running rows first (youngest first, at most `maxRows`); the free slots
 * take the newest finished commands that do not still run.
 */
export const cardSlots = (
  rows: readonly CommandRow[],
  recent: readonly DoneCommand[],
  maxRows: number,
): CardSlots => {
  const max = Math.max(1, maxRows)
  const running = rows.length === 0 ? [] : shownCommands(rows, max)
  const live = new Set(rows.map(r => r.toolUseId))
  const done = recent.filter(d => !live.has(d.toolUseId)).slice(0, max - running.length)

  return { running, hidden: rows.length - running.length, done }
}

/** The mark of a finished command. */
export const doneMark = (d: DoneCommand): string => (d.status === 'failed' ? '✗' : d.status === 'done' ? '✓' : '◦')

/** A finished command's result: `42s · 3m ago`, `exit 1 · 42s · 3m ago`, `ended · 42s · just now`. */
export const doneText = (d: DoneCommand, now: number): string => {
  const result =
    d.status === 'failed'
      ? d.exitCode !== null && d.exitCode !== 0
        ? `exit ${d.exitCode}`
        : 'failed'
      : d.status === 'ended'
        ? 'ended'
        : ''
  const parts = [result, formatDuration(d.endedAt - d.startedAt), relativeTime(d.endedAt, now)]

  return parts.filter(p => p !== '').join(' · ')
}

/** The parts of a row that bend to the width: the name and what. */
export type RowText = { name: string; what: string }

/** The fewest columns `what` keeps before it is dropped. */
const MIN_WHAT = 3

/**
 * The row's name and what cut to fit `room` columns (the line width less its
 * fixed parts; the gap before what is 2 columns). What takes all the room
 * the name leaves and is cut with `…` only at the real edge (dropped under 3
 * columns); then the name is cut.
 */
export function fitRow(text: RowText, room: number): RowText {
  const { name, what } = text
  if (width(name) + (what === '' ? 0 : 2 + width(what)) <= room) return { name, what }
  const whatRoom = room - width(name) - 2
  if (what !== '' && whatRoom >= MIN_WHAT) return { name, what: truncate(what, whatRoom) }

  return { name: truncate(name, Math.max(1, room)), what: '' }
}

/** The least progress (percent) and run time (ms) before a time left is worked out from the rate. */
const RATE_MIN_PERCENT = 5
const RATE_MIN_MS = 3000

/**
 * The time text on the right of a running row: `42% · ~1m left · 0:31`.
 * With a percent (from the recipe or the output), the time left comes from
 * the rate so far, elapsed × (100 − p) / p, once p >= 5% and 3 s have
 * passed. With only a history estimate: `~17s left · 0:01`, and the elapsed
 * time alone once the estimate has passed. Else the elapsed time alone.
 * `level` gives shorter forms for a narrow line: 1 drops the time left, 2
 * keeps only the percent (or the elapsed time).
 */
export const runningTail = (
  row: Pick<CommandRow, 'percent' | 'source' | 'estimateMs'>,
  elapsedMs: number,
  level = 0,
): string => {
  const known = (row.source === 'parsed' || row.source === 'recipe') && row.percent !== null
  const p = known ? Math.max(0, Math.min(100, row.percent as number)) : null
  const percent = p === null ? '' : `${Math.round(p)}%`
  let leftMs: number | null = null
  if (p !== null) {
    if (p >= RATE_MIN_PERCENT && p < 100 && elapsedMs >= RATE_MIN_MS) leftMs = (elapsedMs * (100 - p)) / p
  } else if (row.source === 'estimated' && row.estimateMs !== null && row.estimateMs > elapsedMs) {
    leftMs = row.estimateMs - elapsedMs
  }
  const left = leftMs === null ? '' : `~${formatDuration(leftMs)} left`
  const elapsed = formatDuration(elapsedMs, 'clock')
  const parts = level <= 0 ? [percent, left, elapsed] : level === 1 ? [percent, elapsed] : [percent || elapsed]

  return parts.filter(part => part !== '').join(' · ')
}

/** The fewest columns the name and what keep before the time text gets shorter. */
const MIN_NAME_ROOM = 12

/**
 * The card with its height in rows. It is always drawn, at the same height
 * (commandsCardRows), one line per command: the running rows first
 * (youngest first; the title says how many more run), then the newest
 * finished commands, dimmed, with their result; `No commands yet` before the
 * first one. A running row reads `▸ name  what` and, at the right edge, its
 * time text (`42% · ~1m left · 0:31`); a finished one
 * `✓ name  what · 42s · 3m ago`. A row that printed nothing for 30 s is dim.
 */
export async function renderCommandsCard(
  $: CardDollar,
  e: CardEvent,
  opts: CommandsCardOptions,
): Promise<CommandsCard> {
  const [rows, recent] = await Promise.all([readCommands($), readRecentCommands($)])
  const { Box, Text } = $.ui.resolve(e)
  const max = Math.max(1, opts.maxRows)
  const { running, hidden, done } = cardSlots(rows, recent, max)
  const inner = Math.max(20, opts.columns - 4)

  const runningLines = running.map(row => {
    const elapsedMs = Math.max(0, opts.now - row.startedAt)
    const quiet = isQuiet(row, opts.now)
    // ▸ + space, then name and what, then at least 2 spaces and the time text.
    const roomFor = (t: string) => inner - 2 - 2 - width(t)
    let tail = runningTail(row, elapsedMs)
    for (let level = 1; level <= 2 && roomFor(tail) < MIN_NAME_ROOM; level++) {
      tail = runningTail(row, elapsedMs, level)
    }
    const room = roomFor(tail)
    const fit = fitRow({ name: row.name, what: row.what }, room)
    const used = width(fit.name) + (fit.what === '' ? 0 : 2 + width(fit.what))
    const pad = ' '.repeat(Math.max(0, room - used))
    const percent = /^\d+%/.exec(tail)?.[0] ?? ''

    return (
      <Text dimColor={quiet} wrap="truncate-end">
        <Text color="claude">▸</Text> {fit.name}
        {fit.what !== '' && <Text dimColor>{`  ${fit.what}`}</Text>}
        {`${pad}  `}
        {percent !== '' && <Text color={quiet ? undefined : 'claude'}>{percent}</Text>}
        <Text dimColor>{tail.slice(percent.length)}</Text>
      </Text>
    )
  })
  const doneLines = done.map(d => {
    const result = doneText(d, opts.now)
    // mark + space, then name and what, then ` · ` and the result.
    const room = inner - 2 - 3 - width(result)
    const fit = fitRow({ name: d.name, what: d.what }, room)

    return (
      <Text dimColor wrap="truncate-end">
        <Text color={d.status === 'failed' ? 'error' : d.status === 'done' ? 'success' : undefined}>{doneMark(d)}</Text>{' '}
        {fit.name}
        {fit.what !== '' && `  ${fit.what}`}
        {` · ${result}`}
      </Text>
    )
  })
  const empty = running.length === 0 && done.length === 0
  // A free slot keeps a blank line at the end, so the card height never moves.
  const free = Array.from({ length: max - running.length - done.length }, (_, i) =>
    empty && i === 0 ? <Text dimColor>No commands yet</Text> : <Text> </Text>,
  )
  const aside = hidden > 0 ? `${rows.length} running · +${hidden}` : `${rows.length} running`

  const tree = (
    <Box borderStyle="round" flexDirection="column" paddingX={1}>
      <Box flexDirection="row" justifyContent="space-between">
        <Text bold wrap="truncate-end">Commands</Text>
        <Text dimColor>{aside}</Text>
      </Box>
      {runningLines}
      {doneLines}
      {free}
    </Box>
  )

  return { tree, rows: commandsCardRows(max) }
}

/** The columns a one-line text takes (one per code point). */
const width = (text: string): number => Array.from(text).length
