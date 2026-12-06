import type { EngineInterface } from 'claude-code'

import type {
  AgentRow,
  AgentTable,
  Forecast,
  GenState,
  MinuteBucket,
  RateLimitRow,
  TaskItem,
  TokenLedger,
  TrackerState,
  UsageSample,
  UsageSnapshot,
} from '../types'
import {
  readForecast,
  readGen,
  readTasks,
  readTokens,
  readTracker,
  readUsage,
  updateAgents,
  updateForecast,
  updateNow,
  updateUsage,
  zeroTokens,
} from './state'

// The 1 s and 5 s ticks (plan §4). register.tsx calls `tickSecond` from a
// `$.clock.every(1000)` timer and `tickUsage` from one every 5000 ms, only while
// the tracker runs. Every `$` function here is a function declaration whose
// parameter is spelled `$` (loader rule) and none of them throws.

const MINUTE_MS = 60_000
const SAMPLE_WINDOW_MS = 30 * MINUTE_MS
const MAX_SAMPLES = 90

export type TickerDollar = Pick<EngineInterface, 'state' | 'clock' | 'session' | 'agent'>

// ---------------------------------------------------------------- pure

/** Tokens per minute over the last `windowMin` minutes, the current one included. */
export function burnPerMin(buckets: MinuteBucket[], nowMinute: number, windowMin = 5): number {
  if (windowMin <= 0) {
    return 0
  }
  const from = nowMinute - windowMin + 1
  let sum = 0
  let earliest = nowMinute
  for (const bucket of buckets) {
    if (bucket.minute <= nowMinute) {
      earliest = Math.min(earliest, bucket.minute)
    }
    if (bucket.minute >= from && bucket.minute <= nowMinute) {
      sum += bucket.count
    }
  }
  // Divide by the minutes actually covered (at least 1), not the whole window.
  const covered = Math.min(windowMin, Math.max(1, nowMinute - earliest + 1))

  return sum / covered
}

/** Least-squares slope in percent per minute; null with under two samples or no time spread. */
function slopePerMin(samples: UsageSample[]): number | null {
  if (samples.length < 2) {
    return null
  }
  const n = samples.length
  const t0 = samples[0]?.at ?? 0
  let sx = 0
  let sy = 0
  for (const s of samples) {
    sx += (s.at - t0) / MINUTE_MS
    sy += s.percent
  }
  const mx = sx / n
  const my = sy / n
  let num = 0
  let den = 0
  for (const s of samples) {
    const dx = (s.at - t0) / MINUTE_MS - mx
    num += dx * (s.percent - my)
    den += dx * dx
  }

  return den === 0 ? null : num / den
}

/**
 * When the 5h window hits 100% at the slope of the last 30 minutes. `limitInMs`
 * is null when unknown, flat or falling, or when the window resets first.
 */
export function limitProjection(
  samples: UsageSample[],
  current: RateLimitRow | undefined,
  now: number,
): { limitInMs: number | null; resetsFirst: boolean } {
  const none = { limitInMs: null, resetsFirst: false }
  if (current === undefined) {
    return none
  }
  const recent = samples.filter(s => s.at >= now - SAMPLE_WINDOW_MS && s.at <= now)
  const slope = slopePerMin(recent)
  if (slope === null || !(slope > 0)) {
    return none
  }
  const remaining = 100 - current.percentUsed
  const limitMs = remaining <= 0 ? 0 : (remaining / slope) * MINUTE_MS
  if (current.resetsAt !== null && current.resetsAt - now < limitMs) {
    return { limitInMs: null, resetsFirst: true }
  }

  return { limitInMs: limitMs, resetsFirst: false }
}

/** completed = 1, in_progress = 0.5, a deleted task is left out. */
export function taskProgress(tasks: TaskItem[]): { done: number; total: number; percent: number } {
  let done = 0
  let total = 0
  for (const task of tasks) {
    const status = task.status as string
    if (status === 'deleted') {
      continue
    }
    total += 1
    if (status === 'completed') {
      done += 1
    } else if (status === 'in_progress') {
      done += 0.5
    }
  }

  return { done, total, percent: total === 0 ? 0 : (done / total) * 100 }
}

export type BlendInput = {
  elapsedMs: number
  tasks: TaskItem[]
  modelEtaMin: number | null
  genAt: number | null
  now: number
  /** Completed tasks when the run started; they do not count as progress of this run. */
  doneAtStart?: number
}

/** The blended ETA of plan §4. `overdue`: the model's estimate ran out and no task ETA replaces it. */
export function blendEta(input: BlendInput): {
  etaMs: number | null
  source: 'blend' | 'tasks' | 'model' | null
  overdue: boolean
} {
  const { done, total } = taskProgress(input.tasks)
  const base = Math.max(0, input.doneAtStart ?? 0)
  const doneRun = done - base
  const hasDet = total > 0 && doneRun > 0
  const det = hasDet ? Math.max(0, input.elapsedMs) * (Math.max(0, total - done) / doneRun) : null
  let model: number | null = null
  let expired = false
  if (input.modelEtaMin !== null && Number.isFinite(input.modelEtaMin)) {
    const age = input.genAt === null ? 0 : input.now - input.genAt
    const left = input.modelEtaMin * MINUTE_MS - Math.max(0, age)
    if (left > 0) {
      model = left
    } else {
      expired = true
    }
  }
  if (det !== null && model !== null) {
    const f = Math.min(1, doneRun / Math.max(1, total - base))

    return { etaMs: f * det + (1 - f) * model, source: 'blend', overdue: false }
  }
  if (det !== null) {
    return { etaMs: det, source: 'tasks', overdue: false }
  }
  if (model !== null) {
    return { etaMs: model, source: 'model', overdue: false }
  }

  return { etaMs: null, source: null, overdue: expired }
}

export type ForecastInput = {
  tokens: TokenLedger
  tasks: TaskItem[]
  gen: GenState
  usage: UsageSnapshot
  tracker: TrackerState
  now: number
}

/** All derived figures of the `forecast` value. */
export function computeForecast(input: ForecastInput): Forecast {
  const { tokens, tasks, gen, usage, tracker, now } = input
  const progress = taskProgress(tasks)
  const fiveHour = usage.rateLimits.find(r => r.kind === 'five_hour')
  const projection = limitProjection(usage.fiveHourSamples, fiveHour, now)
  const elapsedMs = tracker.startedAt === null ? 0 : now - tracker.startedAt
  const eta = blendEta({
    elapsedMs,
    tasks,
    modelEtaMin: gen.gen?.etaMinutes ?? null,
    genAt: gen.genAt,
    now,
    doneAtStart: tracker.doneAtStart,
  })

  return {
    burnPerMin: burnPerMin(tokens.buckets, Math.floor(now / MINUTE_MS)),
    limitInMs: projection.limitInMs,
    resetsFirst: projection.resetsFirst,
    etaMs: eta.etaMs,
    etaSource: eta.source,
    taskPercent: progress.total === 0 ? null : Math.round(progress.percent),
    etaAt: eta.etaMs === null ? null : now,
    isOverdue: eta.overdue,
  }
}

/** Slack before a drifting figure is rewritten: the render counts down from etaAt. */
const DRIFT_MS = 15_000

/**
 * True when `next` adds nothing to `held`: the held ETA, counted down to `now`,
 * is still within DRIFT_MS of the new one, and the other figures match.
 */
export function sameForecast(held: Forecast, next: Forecast, now: number): boolean {
  const heldEta =
    held.etaMs === null ? null : Math.max(0, held.etaMs - (held.etaAt === null ? 0 : now - held.etaAt))
  const nextEta = next.etaMs

  return (
    Math.round(held.burnPerMin) === Math.round(next.burnPerMin) &&
    held.resetsFirst === next.resetsFirst &&
    held.isOverdue === next.isOverdue &&
    held.etaSource === next.etaSource &&
    held.taskPercent === next.taskPercent &&
    (held.limitInMs === null
      ? next.limitInMs === null
      : next.limitInMs !== null && Math.abs(held.limitInMs - next.limitInMs) < DRIFT_MS) &&
    (heldEta === null ? nextEta === null : nextEta !== null && Math.abs(heldEta - nextEta) < DRIFT_MS)
  )
}

// ---------------------------------------------------------------- ticks

/** Every second: the clock reading, then the forecast when it changed. Never throws. */
export async function tickSecond($: TickerDollar): Promise<void> {
  try {
    const now = await $.clock.now()
    await updateNow($, () => now)
    const [tokens, tasks, gen, usage, tracker, held] = await Promise.all([
      readTokens($),
      readTasks($),
      readGen($),
      readUsage($),
      readTracker($),
      readForecast($),
    ])
    const next = computeForecast({ tokens, tasks, gen, usage, tracker, now })
    if (!sameForecast(held, next, now)) {
      await updateForecast($, () => next)
    }
  } catch {
    // The tick is best effort: the next one tries again.
  }
}

function parseResetsAt(value: string | undefined): number | null {
  if (value === undefined) {
    return null
  }
  const ms = Date.parse(value)

  return Number.isFinite(ms) ? ms : null
}

/** Every 5 s: usage figures and the agent roster. Never throws. */
export async function tickUsage($: TickerDollar): Promise<void> {
  try {
    const now = await $.clock.now()
    const usage = await $.session.usage()
    const rateLimits: RateLimitRow[] = usage.rateLimits.map(r => ({
      kind: r.kind,
      percentUsed: r.percentUsed,
      resetsAt: parseResetsAt(r.resetsAt),
    }))
    await updateUsage($, held => {
      const fiveHour = rateLimits.find(r => r.kind === 'five_hour')
      let samples = held.fiveHourSamples
      const last = samples[samples.length - 1]
      if (fiveHour !== undefined && (last === undefined || now - last.at >= MINUTE_MS)) {
        samples = [...samples, { at: now, percent: fiveHour.percentUsed }].slice(-MAX_SAMPLES)
      }

      return {
        updatedAt: now,
        sessionStartedAt: usage.startedAt,
        contextPercent: usage.context.percent ?? null,
        contextTokens: usage.context.tokens ?? null,
        contextWindow: usage.context.window,
        rateLimits,
        costUsd: usage.cost?.usd ?? null,
        fiveHourSamples: samples,
      }
    })
  } catch {
    // Keep the last figures.
  }
  try {
    const infos = await $.agent.list()
    if (infos.length === 0) {
      return
    }
    await updateAgents($, (table: AgentTable) => {
      const next: AgentTable = { ...table }
      for (const info of infos) {
        const name = info.name || info.description || info.type
        // The description adds to a name; alone it is the name.
        const description = info.name && info.description ? info.description : (next[info.id]?.description ?? '')
        const extra = description === '' ? {} : { description }
        const held: AgentRow | undefined = next[info.id]
        next[info.id] =
          held === undefined
            ? {
                id: info.id,
                name,
                type: info.type,
                status: info.status,
                activity: '',
                activityAt: null,
                lastJob: '',
                finishedAt: null,
                tokens: zeroTokens(),
                toolCalls: 0,
                startedAt: null,
                listed: true,
                ...extra,
              }
            : { ...held, name, type: info.type, status: info.status, listed: true, ...extra }
      }

      return next
    })
  } catch {
    // Keep the last roster.
  }
}

