import type {
  ToolCallInput,
  ToolCallResult,
  TurnCompleteInput,
  TurnCompleteResult,
  TurnStartInput,
  TurnUsage,
} from 'claude-code'

import type {
  AgentRow,
  AgentTable,
  MinuteBucket,
  TaskItem,
  TaskStatus,
  TokenCounts,
  ToolCallEntry,
} from '../types'
import { firstLine, oneLine, truncate } from './format'
import {
  throttleActivity,
  throttleAgents,
  throttleFiles,
  throttleTasks,
  throttleTokens,
  zeroTokens,
} from './state'
import type { ThrottleDollar } from './state'

// Deterministic collectors (plan section 3). register.tsx calls these from its
// hooks. Each `$` function is a function declaration with the parameter named
// `$` (loader rule), never throws, and writes through the throttled accessors.
// The pure helpers carry the logic so tests need no engine.

type Rec = Record<string, unknown>

export const MAIN_AGENT = 'main'
const MAX_BUCKETS = 60
const MAX_RECENT = 40
const MINUTE_MS = 60_000
const FILE_TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit']

const asRec = (value: unknown): Rec =>
  typeof value === 'object' && value !== null ? (value as Rec) : {}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

const num = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : 0

// ---------------------------------------------------------------- pure helpers

/** The tool's arguments: the event spread, minus the envelope keys. */
export function toolInput(e: unknown): Rec {
  const { tool: _tool, tool_use_id: _id, agentId: _agent, requestMeta: _meta, ...rest } = asRec(e)

  return rest
}

let sessionCwd = ''

/** register.tsx calls this at session.start with `await $.session.cwd()`. */
export function setCwd(cwd: string): void {
  sessionCwd = typeof cwd === 'string' ? cwd.replace(/[\\/]+$/, '') : ''
}

/**
 * A path for the activity line: relative to the session cwd when inside it,
 * else `…/<last two segments>` for a long absolute path. Relative paths stay.
 */
export function displayPath(path: string): string {
  if (sessionCwd !== '' && (path.startsWith(`${sessionCwd}/`) || path.startsWith(`${sessionCwd}\\`))) {
    return path.slice(sessionCwd.length + 1)
  }
  const isAbsolute = path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)
  const parts = path.split(/[\\/]/).filter(part => part.length > 0)
  if (!isAbsolute || parts.length <= 2) {
    return path
  }

  return `…/${parts.slice(-2).join('/')}`
}

/** The last two segments of a path: `/a/b/hooks/auth.ts` gives `hooks/auth.ts`. */
export function shortPath(path: string): string {
  const parts = path.split(/[\\/]/).filter(part => part.length > 0)

  return parts.slice(-2).join('/')
}

/** The path a file tool changes, or ''. */
export function filePathOf(input: Rec): string {
  return str(input.file_path) || str(input.notebook_path) || str(input.path)
}

/** A short target for the recent-calls list: a path, a command, a pattern. */
export function toolTarget(tool: string, input: Rec): string {
  const path = filePathOf(input)
  if (path !== '') {
    return shortPath(path)
  }
  if (tool === 'Bash') {
    return truncate(oneLine(str(input.command)), 60)
  }
  const pattern = str(input.pattern) || str(input.query) || str(input.url)
  if (pattern !== '') {
    return truncate(oneLine(pattern), 60)
  }
  if (tool === 'Agent') {
    return truncate(oneLine(str(input.description)), 60)
  }

  return ''
}

/**
 * A short human label for the activity line: `Edit hooks/auth.ts`,
 * `Bash: npm test`, `Read x.ts`, `Grep "foo"`, `Agent: <description>`.
 */
export function toolLabel(tool: string, input: Rec): string {
  switch (tool) {
    case 'Bash': {
      const command = truncate(oneLine(str(input.command)), 48)

      return command === '' ? 'Bash' : `Bash: ${command}`
    }
    case 'Grep': {
      const pattern = truncate(oneLine(str(input.pattern)), 40)

      return pattern === '' ? 'Grep' : `Grep "${pattern}"`
    }
    case 'Glob': {
      const pattern = truncate(oneLine(str(input.pattern)), 40)

      return pattern === '' ? 'Glob' : `Glob ${pattern}`
    }
    case 'Agent': {
      const description = truncate(oneLine(str(input.description) || str(input.name)), 48)

      return description === '' ? 'Agent' : `Agent: ${description}`
    }
    case 'WebFetch':
    case 'WebSearch': {
      const target = truncate(oneLine(str(input.url) || str(input.query)), 48)

      return target === '' ? tool : `${tool} ${target}`
    }
    case 'TaskCreate': {
      const subject = truncate(oneLine(str(input.subject)), 40)

      return subject === '' ? tool : `TaskCreate: ${subject}`
    }
    default: {
      const path = filePathOf(input)

      return path === '' ? tool : `${tool} ${displayPath(path)}`
    }
  }
}

/** Lines in a text: '' is 0, a trailing newline adds none. */
export function countLines(text: string): number {
  if (text === '') {
    return 0
  }
  const body = text.endsWith('\n') ? text.slice(0, -1) : text

  return body.split('\n').length
}

/**
 * Lines added and removed by one file-tool call, from its arguments.
 * Edit: new_string / old_string. Write: content (all added). MultiEdit: edits[].
 * NotebookEdit: new_source added (a delete adds none).
 */
export function countLineDelta(tool: string, input: Rec): { added: number; removed: number } {
  if (tool === 'Edit') {
    return { added: countLines(str(input.new_string)), removed: countLines(str(input.old_string)) }
  }
  if (tool === 'Write') {
    return { added: countLines(str(input.content)), removed: 0 }
  }
  if (tool === 'MultiEdit') {
    const edits = Array.isArray(input.edits) ? input.edits : []
    let added = 0
    let removed = 0
    for (const edit of edits) {
      const rec = asRec(edit)
      added += countLines(str(rec.new_string))
      removed += countLines(str(rec.old_string))
    }

    return { added, removed }
  }
  if (tool === 'NotebookEdit') {
    return input.edit_mode === 'delete'
      ? { added: 0, removed: 0 }
      : { added: countLines(str(input.new_source)), removed: 0 }
  }

  return { added: 0, removed: 0 }
}

/** True at the first Agent call or once 3 or more tasks exist. */
export function shouldAutoStart(tasksCount: number, sawAgentCall: boolean): boolean {
  return sawAgentCall || tasksCount >= 3
}

/** Adds `n` to the bucket of `minute`, keeping the ring at 60, oldest first. */
export function addToBuckets(buckets: MinuteBucket[], minute: number, n: number): MinuteBucket[] {
  const last = buckets[buckets.length - 1]
  const next =
    last !== undefined && last.minute === minute
      ? [...buckets.slice(0, -1), { minute, count: last.count + n }]
      : [...buckets, { minute, count: n }]

  return next.length > MAX_BUCKETS ? next.slice(next.length - MAX_BUCKETS) : next
}

/** A fresh agent row. */
export function newAgentRow(id: string, now: number): AgentRow {
  const isMain = id === MAIN_AGENT

  return {
    id,
    name: isMain ? MAIN_AGENT : id,
    type: isMain ? MAIN_AGENT : 'agent',
    status: 'running',
    activity: '',
    activityAt: null,
    lastJob: '',
    finishedAt: null,
    tokens: zeroTokens(),
    toolCalls: 0,
    startedAt: now,
    listed: isMain,
  }
}

/** Applies `fn` to the row of `id`, creating the row first when missing. */
export function withAgent(
  table: AgentTable,
  id: string,
  now: number,
  fn: (row: AgentRow) => AgentRow,
): AgentTable {
  return { ...table, [id]: fn(table[id] ?? newAgentRow(id, now)) }
}

/** Applies `fn` only to a row that exists; main is created on demand (never a phantom). */
export function updateAgent(
  table: AgentTable,
  id: string,
  now: number,
  fn: (row: AgentRow) => AgentRow,
): AgentTable {
  const held = table[id]
  if (held === undefined) {
    return id === MAIN_AGENT ? { ...table, [id]: fn(newAgentRow(id, now)) } : table
  }

  return { ...table, [id]: fn(held) }
}

export function addTokens(a: TokenCounts, b: TokenCounts): TokenCounts {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  }
}

/** A turn's usage as TokenCounts. */
export function usageToCounts(usage: TurnUsage): TokenCounts {
  const rec = usage as unknown as Rec

  return {
    input: num(rec.input_tokens),
    output: num(rec.output_tokens),
    cacheRead: num(rec.cache_read_input_tokens),
    cacheWrite: num(rec.cache_creation_input_tokens),
  }
}

const TASK_STATUSES: TaskStatus[] = ['pending', 'in_progress', 'completed']
const asStatus = (value: unknown): TaskStatus | null =>
  TASK_STATUSES.includes(value as TaskStatus) ? (value as TaskStatus) : null

/** The id a TaskCreate result gave: `result.task.id`, else `#N` in the text. */
export function taskIdFromResult(result: unknown, text: unknown): string | null {
  const id = asRec(asRec(asRec(result).task)).id
  if (typeof id === 'string' && id !== '') {
    return id
  }
  if (typeof id === 'number') {
    return String(id)
  }
  const match = /#(\d+)/.exec(str(text))

  return match?.[1] ?? null
}

/**
 * The task list after one task call.
 * TaskCreate adds (id from the result); TaskUpdate edits by id, status
 * `deleted` removes it; TodoWrite replaces the whole list.
 * `failed` (a result that errored) leaves the list as it was.
 */
export function mergeTasks(
  tasks: TaskItem[],
  tool: string,
  input: Rec,
  result: unknown,
  text: unknown,
): TaskItem[] {
  if (tool === 'TodoWrite') {
    const rec = asRec(result)
    const source = Array.isArray(rec.newTodos) ? rec.newTodos : Array.isArray(input.todos) ? input.todos : null
    if (source === null) {
      return tasks
    }

    return source.map((raw, index): TaskItem => {
      const todo = asRec(raw)
      const activeForm = str(todo.activeForm)

      return {
        id: `todo-${index + 1}`,
        subject: str(todo.content),
        status: asStatus(todo.status) ?? 'pending',
        ...(activeForm === '' ? {} : { activeForm }),
      }
    })
  }
  if (tool === 'TaskCreate') {
    const subject = str(input.subject)
    const id = taskIdFromResult(result, text) ?? `t${tasks.length + 1}`
    const activeForm = str(input.activeForm)
    const created: TaskItem = {
      id,
      subject,
      status: 'pending',
      ...(activeForm === '' ? {} : { activeForm }),
    }
    // A reused id (ids may restart after a clear) replaces the old item.
    if (tasks.some(task => task.id === id)) {
      return tasks.map(task => (task.id === id ? created : task))
    }

    return [...tasks, created]
  }
  if (tool === 'TaskUpdate') {
    const id = String(input.taskId ?? '')
    if (id === '' || asRec(result).success === false) {
      return tasks
    }
    if (input.status === 'deleted') {
      return tasks.filter(task => task.id !== id)
    }
    const status = asStatus(input.status)
    const subject = str(input.subject)
    const activeForm = str(input.activeForm)

    return tasks.map(task =>
      task.id !== id
        ? task
        : {
            ...task,
            ...(subject === '' ? {} : { subject }),
            ...(status === null ? {} : { status }),
            ...(activeForm === '' ? {} : { activeForm }),
          },
    )
  }

  return tasks
}

/** Maps one Agent tool result onto the agent table (name, type, running). */
export function applyAgentResult(
  table: AgentTable,
  input: Rec,
  result: unknown,
  now: number,
): AgentTable {
  const rec = asRec(result)
  const agentId = str(rec.agentId)
  if (agentId === '') {
    return table
  }
  const name = str(input.name) || str(input.description)
  const description = str(input.name) !== '' ? str(input.description) : ''
  const type = str(input.subagent_type) || str(rec.agentType)
  const isAsync = rec.status === 'async_launched'

  return withAgent(table, agentId, now, row => ({
    ...row,
    listed: true,
    name: name === '' ? row.name : truncate(oneLine(name), 60),
    ...(description === '' ? {} : { description: truncate(oneLine(description), 80) }),
    type: type === '' ? row.type : type,
    status: isAsync ? 'running' : row.status === 'running' ? 'completed' : row.status,
    finishedAt: isAsync ? row.finishedAt : (row.finishedAt ?? now),
  }))
}

// ---------------------------------------------------------------- collectors

/** Before a tool runs: the agent's current activity. Never throws. */
export async function collectToolStart($: ThrottleDollar, e: ToolCallInput): Promise<void> {
  try {
    const now = await $.clock.now()
    const id = e.agentId ?? MAIN_AGENT
    const label = toolLabel(e.tool, toolInput(e))
    void throttleAgents($, table =>
      updateAgent(table, id, now, row => ({ ...row, activity: label, activityAt: now })),
    )
  } catch {
    // A collector never breaks a tool call.
  }
}

/**
 * After a tool ran (`next(e)` resolved): counts, errors, buckets, recent,
 * files, tasks, and the Agent id map. Returns whether this was an Agent call.
 */
export async function collectToolResult(
  $: ThrottleDollar,
  e: ToolCallInput,
  result: ToolCallResult,
): Promise<{ agentCall: boolean }> {
  const tool = e.tool
  try {
    const now = await $.clock.now()
    const id = e.agentId ?? MAIN_AGENT
    const input = toolInput(e)
    const res = result as unknown as Rec
    const isError = typeof res.deny === 'string' || res.isError === true
    const entry: ToolCallEntry = { at: now, agentId: id, tool, target: toolTarget(tool, input), isError }
    const minute = Math.floor(now / MINUTE_MS)

    const writes: Promise<unknown>[] = [
      throttleActivity($, ledger => ({
        toolCalls: ledger.toolCalls + 1,
        errors: ledger.errors + (isError ? 1 : 0),
        buckets: addToBuckets(ledger.buckets, minute, 1),
        recent: [...ledger.recent, entry].slice(-MAX_RECENT),
      })),
    ]

    const agentName = tool === 'Agent' && !isError ? applyAgentResult : null
    writes.push(
      throttleAgents($, table => {
        const counted = updateAgent(table, id, now, row => ({ ...row, toolCalls: row.toolCalls + 1 }))

        return agentName === null ? counted : agentName(counted, input, res.result, now)
      }),
    )

    if (!isError && FILE_TOOLS.includes(tool)) {
      const path = filePathOf(input)
      if (path !== '') {
        const delta = countLineDelta(tool, input)
        writes.push(
          throttleFiles($, files => {
            const prev = files.byPath[path] ?? { added: 0, removed: 0, edits: 0 }

            return {
              byPath: {
                ...files.byPath,
                [path]: {
                  added: prev.added + delta.added,
                  removed: prev.removed + delta.removed,
                  edits: prev.edits + 1,
                },
              },
              added: files.added + delta.added,
              removed: files.removed + delta.removed,
            }
          }),
        )
      }
    }

    if (!isError && (tool === 'TaskCreate' || tool === 'TaskUpdate' || tool === 'TodoWrite')) {
      writes.push(throttleTasks($, tasks => mergeTasks(tasks, tool, input, res.result, res.text)))
    }

    // The writes land on the throttle's clock; the hook does not wait for them.
    void Promise.all(writes)
  } catch {
    // A collector never breaks a tool call.
  }

  return { agentCall: tool === 'Agent' }
}

/** After one model step: adds its usage to the ledger and the agent row. Never throws. */
export async function collectStepUsage(
  $: ThrottleDollar,
  agentId: string | undefined,
  usage: TurnUsage | null,
): Promise<void> {
  try {
    if (usage === null || usage === undefined) {
      return
    }
    const now = await $.clock.now()
    const id = agentId ?? MAIN_AGENT
    const counts = usageToCounts(usage)
    const minute = Math.floor(now / MINUTE_MS)
    const billed = counts.input + counts.output + counts.cacheWrite
    void throttleTokens($, ledger => ({
      byAgent: { ...ledger.byAgent, [id]: addTokens(ledger.byAgent[id] ?? zeroTokens(), counts) },
      total: addTokens(ledger.total, counts),
      buckets: addToBuckets(ledger.buckets, minute, billed),
    }))
    void throttleAgents($, table =>
      updateAgent(table, id, now, row => ({ ...row, tokens: addTokens(row.tokens, counts) })),
    )
  } catch {
    // A collector never breaks a turn.
  }
}

/**
 * At a turn's start. A subagent's turn marks its row running; the main loop's
 * prompt text is returned (for the auto-start goal), else undefined.
 */
export async function collectTurnStart(
  $: ThrottleDollar,
  e: TurnStartInput,
): Promise<string | undefined> {
  try {
    if (e.agentId === undefined) {
      const text = typeof e.text === 'string' ? e.text.trim() : ''

      return text === '' ? undefined : text
    }
    const now = await $.clock.now()
    const id = e.agentId
    void throttleAgents($, table =>
      updateAgent(table, id, now, row => ({
        ...row,
        status: 'running',
        startedAt: row.status === 'running' && row.startedAt !== null ? row.startedAt : now,
        finishedAt: null,
      })),
    )
  } catch {
    // A collector never breaks a turn.
  }

  return undefined
}

/**
 * At a turn's end. For a subagent: lastJob = first line of the answer,
 * finishedAt, and a status from the reason. The answer is `result.text` when
 * `next(e)` gave one, else `e.answer`.
 */
export async function collectTurnComplete(
  $: ThrottleDollar,
  e: TurnCompleteInput,
  result?: TurnCompleteResult,
): Promise<void> {
  try {
    if (e.agentId === undefined) {
      return
    }
    const now = await $.clock.now()
    const id = e.agentId
    const text = typeof result?.text === 'string' && result.text !== '' ? result.text : e.answer
    const lastJob = truncate(firstLine(typeof text === 'string' ? text : ''), 120)
    const status: AgentRow['status'] =
      e.reason === 'answer' ? 'completed' : e.reason === 'aborted' ? 'killed' : 'failed'
    void throttleAgents($, table =>
      updateAgent(table, id, now, row => ({
        ...row,
        status,
        finishedAt: now,
        activity: '',
        lastJob: lastJob === '' ? row.lastJob : lastJob,
      })),
    )
  } catch {
    // A collector never breaks a turn.
  }
}
