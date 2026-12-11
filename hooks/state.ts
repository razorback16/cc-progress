import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type {
  ActivityLedger,
  AgentTable,
  CommandRow,
  DoneCommand,
  FileLedger,
  Forecast,
  GenState,
  TaskItem,
  TokenCounts,
  TokenLedger,
  TrackerState,
  UsageSnapshot,
  WatchState,
} from '../types'

// The engine's loader scans each file for the values it reads and writes: a
// `read` / `update` must name an atom that is a const of the same file. So the
// atoms stay private here, and other files reach them only through the
// accessor functions below (readX / updateX / throttleX), each a function
// declaration whose parameter is spelled `$` (the loader follows `$` past an
// import only into one). Never keep `$` in an object or pass it to an arrow
// function exported from another file.
//
// Change a shape tag when that value's fields change: it declines what an
// earlier version stored, which outlives a reload.

export const zeroTokens = (): TokenCounts => ({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
})

export const initialTracker: TrackerState = {
  running: false,
  goal: '',
  notes: [],
  plan: [],
  model: 'sonnet',
  cadenceSeconds: 60,
  source: null,
  startedAt: null,
  stoppedAt: null,
  finalizing: false,
  wide: false,
  paneOpen: false,
  doneAtStart: 0,
}

export const initialTokens: TokenLedger = {
  byAgent: {},
  total: zeroTokens(),
  buckets: [],
}

export const initialActivity: ActivityLedger = {
  toolCalls: 0,
  errors: 0,
  buckets: [],
  recent: [],
}

export const initialFiles: FileLedger = { byPath: {}, added: 0, removed: 0 }

export const initialAgents: AgentTable = {}

export const initialTasks: TaskItem[] = []

export const initialCommands: CommandRow[] = []

export const initialRecentCommands: DoneCommand[] = []

/**
 * The most finished commands kept: twice the largest `maxCommandRows` (20),
 * so the card still fills when back-to-back runs merge into one line.
 */
export const MAX_RECENT_COMMANDS = 40

export const initialUsage: UsageSnapshot = {
  updatedAt: null,
  sessionStartedAt: null,
  contextPercent: null,
  contextTokens: null,
  contextWindow: null,
  rateLimits: [],
  costUsd: null,
  fiveHourSamples: [],
}

export const initialForecast: Forecast = {
  burnPerMin: 0,
  limitInMs: null,
  resetsFirst: false,
  etaMs: null,
  etaSource: null,
  taskPercent: null,
  etaAt: null,
  isOverdue: false,
}

export const initialGen: GenState = {
  gen: null,
  genAt: null,
  lastError: null,
  inFlight: false,
  inFlightSince: null,
  failHash: null,
  failCount: 0,
  lastHash: null,
  nextAt: null,
  isFinal: false,
  selfCost: { calls: 0, tokens: zeroTokens(), usd: 0 },
  phaseLog: [],
}

export const initialWatch: WatchState = {
  fails: {},
  reads: {},
  kinds: [],
  progressAt: null,
  callsAtProgress: 0,
  risky: [],
}

/** What a read or an update needs of `$`. */
export type StateDollar = Pick<EngineInterface, 'state'>

/** What a throttled update needs of `$`: state for the write, clock for the trailing flush. */
export type ThrottleDollar = Pick<EngineInterface, 'state' | 'clock'>

const trackerAtom = atom({ plugin: 'cc-progress', key: 'tracker' } as const, initialTracker, {
  shape: 'tracker-2',
})

const nowAtom = atom({ plugin: 'cc-progress', key: 'now' } as const, 0)

const tokensAtom = atom({ plugin: 'cc-progress', key: 'tokens' } as const, initialTokens, {
  shape: 'tokens-1',
})

const activityAtom = atom({ plugin: 'cc-progress', key: 'activity' } as const, initialActivity, {
  shape: 'activity-1',
})

const filesAtom = atom({ plugin: 'cc-progress', key: 'files' } as const, initialFiles, {
  shape: 'files-1',
})

const agentsAtom = atom({ plugin: 'cc-progress', key: 'agents' } as const, initialAgents, {
  shape: 'agents-2',
})

const tasksAtom = atom({ plugin: 'cc-progress', key: 'tasks' } as const, initialTasks, {
  shape: 'tasks-1',
})

const usageAtom = atom({ plugin: 'cc-progress', key: 'usage' } as const, initialUsage, {
  shape: 'usage-1',
})

const forecastAtom = atom({ plugin: 'cc-progress', key: 'forecast' } as const, initialForecast, {
  shape: 'forecast-2',
})

const genAtom = atom({ plugin: 'cc-progress', key: 'gen' } as const, initialGen, {
  shape: 'gen-3',
})

const watchAtom = atom({ plugin: 'cc-progress', key: 'watch' } as const, initialWatch, { shape: 'watch-1' })

const commandsAtom = atom({ plugin: 'cc-progress', key: 'commands' } as const, initialCommands, {
  shape: 'commands-3',
})

const recentCommandsAtom = atom(
  { plugin: 'cc-progress', key: 'recentCommands' } as const,
  initialRecentCommands,
  { shape: 'recent-2' },
)

// ---------------------------------------------------------------- accessors

export function readWatch($: StateDollar): Promise<WatchState> {
  return read($, watchAtom)
}

export function updateWatch($: StateDollar, fn: (value: WatchState) => WatchState): Promise<WatchState> {
  return update($, watchAtom, fn)
}

export function readTracker($: StateDollar): Promise<TrackerState> {
  return read($, trackerAtom)
}

export function updateTracker($: StateDollar, fn: (value: TrackerState) => TrackerState): Promise<TrackerState> {
  return update($, trackerAtom, fn)
}

/** As updateTracker, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleTracker($: ThrottleDollar, fn: (value: TrackerState) => TrackerState): Promise<boolean> {
  return throttle($, 'tracker', fn, compose => update($, trackerAtom, compose))
}

export function readNow($: StateDollar): Promise<number> {
  return read($, nowAtom)
}

export function updateNow($: StateDollar, fn: (value: number) => number): Promise<number> {
  return update($, nowAtom, fn)
}

/** As updateNow, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleNow($: ThrottleDollar, fn: (value: number) => number): Promise<boolean> {
  return throttle($, 'now', fn, compose => update($, nowAtom, compose))
}

export function readTokens($: StateDollar): Promise<TokenLedger> {
  return read($, tokensAtom)
}

export function updateTokens($: StateDollar, fn: (value: TokenLedger) => TokenLedger): Promise<TokenLedger> {
  return update($, tokensAtom, fn)
}

/** As updateTokens, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleTokens($: ThrottleDollar, fn: (value: TokenLedger) => TokenLedger): Promise<boolean> {
  return throttle($, 'tokens', fn, compose => update($, tokensAtom, compose))
}

export function readActivity($: StateDollar): Promise<ActivityLedger> {
  return read($, activityAtom)
}

export function updateActivity($: StateDollar, fn: (value: ActivityLedger) => ActivityLedger): Promise<ActivityLedger> {
  return update($, activityAtom, fn)
}

/** As updateActivity, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleActivity($: ThrottleDollar, fn: (value: ActivityLedger) => ActivityLedger): Promise<boolean> {
  return throttle($, 'activity', fn, compose => update($, activityAtom, compose))
}

export function readFiles($: StateDollar): Promise<FileLedger> {
  return read($, filesAtom)
}

export function updateFiles($: StateDollar, fn: (value: FileLedger) => FileLedger): Promise<FileLedger> {
  return update($, filesAtom, fn)
}

/** As updateFiles, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleFiles($: ThrottleDollar, fn: (value: FileLedger) => FileLedger): Promise<boolean> {
  return throttle($, 'files', fn, compose => update($, filesAtom, compose))
}

export function readAgents($: StateDollar): Promise<AgentTable> {
  return read($, agentsAtom)
}

export function updateAgents($: StateDollar, fn: (value: AgentTable) => AgentTable): Promise<AgentTable> {
  return update($, agentsAtom, fn)
}

/** As updateAgents, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleAgents($: ThrottleDollar, fn: (value: AgentTable) => AgentTable): Promise<boolean> {
  return throttle($, 'agents', fn, compose => update($, agentsAtom, compose))
}

export function readTasks($: StateDollar): Promise<TaskItem[]> {
  return read($, tasksAtom)
}

export function updateTasks($: StateDollar, fn: (value: TaskItem[]) => TaskItem[]): Promise<TaskItem[]> {
  return update($, tasksAtom, fn)
}

/** As updateTasks, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleTasks($: ThrottleDollar, fn: (value: TaskItem[]) => TaskItem[]): Promise<boolean> {
  return throttle($, 'tasks', fn, compose => update($, tasksAtom, compose))
}

export function readUsage($: StateDollar): Promise<UsageSnapshot> {
  return read($, usageAtom)
}

export function updateUsage($: StateDollar, fn: (value: UsageSnapshot) => UsageSnapshot): Promise<UsageSnapshot> {
  return update($, usageAtom, fn)
}

/** As updateUsage, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleUsage($: ThrottleDollar, fn: (value: UsageSnapshot) => UsageSnapshot): Promise<boolean> {
  return throttle($, 'usage', fn, compose => update($, usageAtom, compose))
}

export function readForecast($: StateDollar): Promise<Forecast> {
  return read($, forecastAtom)
}

export function updateForecast($: StateDollar, fn: (value: Forecast) => Forecast): Promise<Forecast> {
  return update($, forecastAtom, fn)
}

/** As updateForecast, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleForecast($: ThrottleDollar, fn: (value: Forecast) => Forecast): Promise<boolean> {
  return throttle($, 'forecast', fn, compose => update($, forecastAtom, compose))
}

export function readGen($: StateDollar): Promise<GenState> {
  return read($, genAtom)
}

export function updateGen($: StateDollar, fn: (value: GenState) => GenState): Promise<GenState> {
  return update($, genAtom, fn)
}

/** As updateGen, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleGen($: ThrottleDollar, fn: (value: GenState) => GenState): Promise<boolean> {
  return throttle($, 'gen', fn, compose => update($, genAtom, compose))
}

export function readCommands($: StateDollar): Promise<CommandRow[]> {
  return read($, commandsAtom)
}

export function updateCommands($: StateDollar, fn: (value: CommandRow[]) => CommandRow[]): Promise<CommandRow[]> {
  return update($, commandsAtom, fn)
}

/** As updateCommands, at most one write per THROTTLE_MS (see `throttle`). */
export function throttleCommands($: ThrottleDollar, fn: (value: CommandRow[]) => CommandRow[]): Promise<boolean> {
  return throttle($, 'commands', fn, compose => update($, commandsAtom, compose))
}

/** The finished commands of this run, newest first. */
export function readRecentCommands($: StateDollar): Promise<DoneCommand[]> {
  return read($, recentCommandsAtom)
}

export function updateRecentCommands(
  $: StateDollar,
  fn: (value: DoneCommand[]) => DoneCommand[],
): Promise<DoneCommand[]> {
  return update($, recentCommandsAtom, fn)
}

/**
 * Puts every value but `tracker` and `commands` back to its initial (a new
 * tracker run, or /clear). The command rows stay: each is a command that still
 * runs (its row goes at its end), and a new run must not lose it. With
 * `keepTasks`, the task list stays too (the caller filters it).
 */
export async function resetRunState($: StateDollar, opts?: { keepTasks?: boolean }): Promise<void> {
  const keepTasks = opts?.keepTasks === true
  await Promise.all([
    update($, nowAtom, () => 0),
    update($, tokensAtom, () => initialTokens),
    update($, activityAtom, () => initialActivity),
    update($, filesAtom, () => initialFiles),
    update($, agentsAtom, () => initialAgents),
    update($, tasksAtom, tasks => (keepTasks ? tasks : initialTasks)),
    update($, usageAtom, () => initialUsage),
    update($, forecastAtom, () => initialForecast),
    update($, genAtom, () => initialGen),
    update($, recentCommandsAtom, () => initialRecentCommands),
    update($, watchAtom, () => initialWatch),
  ])
}

// ---------------------------------------------------------------- throttle

/** The least time between two writes of one value. */
export const THROTTLE_MS = 250

type Change = (value: never) => never
type Commit = (compose: (value: never) => never) => Promise<unknown>

type Lane = {
  pending: Change[]
  lastWriteAt: number
  isTimed: boolean
  waiters: ((isWritten: boolean) => void)[]
  commit: Commit
  /** The write that runs now, if any. */
  running: Promise<void> | null
}

// Module state: a reload starts fresh, and a write still pending then is dropped.
const lanes = new Map<string, Lane>()

function flushLane(lane: Lane): Promise<void> {
  lane.isTimed = false
  if (lane.pending.length === 0) {
    return Promise.resolve()
  }
  const fns = lane.pending as unknown as ((value: unknown) => unknown)[]
  const waiters = lane.waiters
  lane.pending = []
  lane.waiters = []
  lane.lastWriteAt = performance.now()
  const write = (async () => {
    try {
      await lane.commit(((value: unknown) =>
        fns.reduce((acc, fn) => fn(acc), value)) as unknown as Change)
      for (const waiter of waiters) waiter(true)
    } catch {
      for (const waiter of waiters) waiter(false)
    }
  })()
  const held = write.finally(() => {
    if (lane.running === held) lane.running = null
  })
  lane.running = held

  return held
}

/** Resolves once the lane has nothing pending and no write running. */
async function settleLane(lane: Lane): Promise<void> {
  while (lane.running !== null || lane.pending.length > 0) {
    if (lane.running !== null) {
      await lane.running
    } else {
      await flushLane(lane)
    }
  }
}

/**
 * Queues `fn` for the value named `key`, writing at most once per THROTTLE_MS
 * per key. Calls inside one window are composed in order into one write (no
 * change is lost). The promise resolves once the write that holds `fn` has
 * landed (true) or failed (false); it never rejects, so `void` it in a hook
 * that must not wait up to THROTTLE_MS.
 *
 * The first call after a quiet window writes at once; later ones wait for a
 * `$.clock.after` timer (a reload drops it with the pending changes).
 */
function throttle<T>(
  $: ThrottleDollar,
  key: string,
  fn: (value: T) => T,
  commit: (compose: (value: T) => T) => Promise<unknown>,
): Promise<boolean> {
  let lane = lanes.get(key)
  if (lane === undefined) {
    lane = {
      pending: [],
      lastWriteAt: Number.NEGATIVE_INFINITY,
      isTimed: false,
      waiters: [],
      commit: commit as unknown as Commit,
      running: null,
    }
    lanes.set(key, lane)
  }
  lane.commit = commit as unknown as Commit
  lane.pending.push(fn as unknown as Change)
  const held = lane
  const done = new Promise<boolean>(resolve => {
    held.waiters.push(resolve)
  })
  if (!held.isTimed) {
    const wait = held.lastWriteAt + THROTTLE_MS - performance.now()
    if (wait <= 0) {
      void flushLane(held)
    } else {
      held.isTimed = true
      $.clock.after(Math.ceil(wait), () => {
        void flushLane(held)
      })
    }
  }

  return done
}

/**
 * Writes every pending throttled change now, and resolves once every write
 * (a running one too) has landed: a read after it sees them all (on stop,
 * before a read that must be current, or in a test).
 */
export async function flushThrottled(): Promise<void> {
  await Promise.all([...lanes.values()].map(lane => settleLane(lane)))
}

/** Forgets every pending throttled change (a test's fresh start). */
export const resetThrottle = (): void => {
  lanes.clear()
}
