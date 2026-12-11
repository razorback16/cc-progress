// The cc-progress contract: every value the plugin keeps in `$.state`, and
// the value types its modules import from '../types'. All values are JSON
// data (no Set, Map, Date or undefined inside a stored value). Times are
// epoch milliseconds as `$.clock.now()` reads them.

// ---------------------------------------------------------------- config

export type TrackerModel = 'haiku' | 'sonnet' | 'opus'
export type TriggerMode = 'tool' | 'auto' | 'both'
/** The model that writes a command's recipe (name, what, progress rule); `off` makes no call. */
export type CommandModel = TrackerModel | 'off'

/** `register(on, options)` options after defaults and validation (plan §1). */
export type ProgressOptions = {
  model: TrackerModel
  cadenceSeconds: number
  trigger: TriggerMode
  paneColumns: number
  /** The most command lines the Commands card grows to (it always has 3). */
  maxCommandRows: number
  progressHint: boolean
  /** The model that writes each new command's recipe (hooks/recipes.ts). */
  commandModel: CommandModel
  /** Recipe describe calls a day; 0 = by plan (hooks/recipes.ts configureRecipes). */
  recipeDailyLimit: number
}

// ---------------------------------------------------------------- tracker

/** Who started the tracker. */
export type TrackerSource = 'tool' | 'auto' | 'command'

/** The tracker's settings and lifecycle (key `tracker`). */
export type TrackerState = {
  /** True between start and stop; the timers run only while true. */
  running: boolean
  goal: string
  /** Notes the orchestrator added with update_tracker (newest last, max 20). */
  notes: string[]
  /** The plan steps start_tracker received, if any. */
  plan: string[]
  model: TrackerModel
  cadenceSeconds: number
  source: TrackerSource | null
  startedAt: number | null
  stoppedAt: number | null
  /** True while the final summary call runs. */
  finalizing: boolean
  /** Wide (45%) or compact (`paneColumns`) pane. */
  wide: boolean
  /** True once the pane was opened in this session. */
  paneOpen: boolean
  /** Completed-task count when the run started (the ETA counts only tasks done since). */
  doneAtStart: number
}

// ---------------------------------------------------------------- metrics

export type TokenCounts = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

/** One minute of a ring: `minute` is Math.floor(epochMs / 60000). */
export type MinuteBucket = { minute: number; count: number }

/** Token totals (key `tokens`). Agent id "main" is the main loop. */
export type TokenLedger = {
  byAgent: Record<string, TokenCounts>
  total: TokenCounts
  /** Tokens (input + output + cache write; cache reads left out) per minute, oldest first, max 60. */
  buckets: MinuteBucket[]
}

/** One recent tool call, for the tracker snapshot. */
export type ToolCallEntry = {
  at: number
  agentId: string
  tool: string
  /** Short target: a file path, a command label, a pattern. */
  target: string
  isError: boolean
}

/** Tool-call activity (key `activity`). */
export type ActivityLedger = {
  toolCalls: number
  errors: number
  /** Tool calls per minute, oldest first, max 60. */
  buckets: MinuteBucket[]
  /** The last 40 tool calls, oldest first. */
  recent: ToolCallEntry[]
}

export type FileChange = { added: number; removed: number; edits: number }

/** Files changed by Edit / Write / MultiEdit (key `files`). */
export type FileLedger = {
  byPath: Record<string, FileChange>
  added: number
  removed: number
}

// ---------------------------------------------------------------- agents

export type AgentRowStatus =
  | 'pending'
  | 'running'
  | 'waiting'
  | 'idle'
  | 'completed'
  | 'failed'
  | 'killed'

/** One agent the pane lists (key `agents`, by agent id; "main" is the main loop). */
export type AgentRow = {
  id: string
  /** The Agent call's name (else its description), or "main". */
  name: string
  /** The Agent call's description when it differs from the name: what the agent works on. */
  description?: string
  /** The subagent type (`general-purpose`, `Explore`, ...), "main" for the main loop. */
  type: string
  status: AgentRowStatus
  /** The current activity, as `Edit hooks/auth.ts` or `Bash: npm test`; '' when none. */
  activity: string
  activityAt: number | null
  /** The first line of the agent's last finished answer; '' when none. */
  lastJob: string
  finishedAt: number | null
  tokens: TokenCounts
  toolCalls: number
  startedAt: number | null
  /** True once seen in `$.agent.list()` or created from an Agent tool result. */
  listed: boolean
}

export type AgentTable = Record<string, AgentRow>

// ---------------------------------------------------------------- tasks

export type TaskStatus = 'pending' | 'in_progress' | 'completed'

/** One item of the task list (TaskCreate / TaskUpdate / TodoWrite). */
export type TaskItem = {
  id: string
  subject: string
  status: TaskStatus
  activeForm?: string
}

// ---------------------------------------------------------------- usage

export type RateLimitRow = {
  /** `five_hour`, `seven_day`, `spend_limit`. */
  kind: string
  percentUsed: number
  /** Epoch ms; null when the engine gave none. */
  resetsAt: number | null
}

export type UsageSample = { at: number; percent: number }

/** What `$.session.usage()` gave, polled every 5 s (key `usage`). */
export type UsageSnapshot = {
  updatedAt: number | null
  sessionStartedAt: number | null
  contextPercent: number | null
  contextTokens: number | null
  contextWindow: number | null
  rateLimits: RateLimitRow[]
  costUsd: number | null
  /** five_hour percentUsed samples, one per minute, oldest first, max 90. */
  fiveHourSamples: UsageSample[]
}

/** The ticker's derived figures (key `forecast`). */
export type Forecast = {
  /** Tokens per minute over the last 5 minutes. */
  burnPerMin: number
  /** Time until the 5h limit at the current slope; null when unknown or not reached first. */
  limitInMs: number | null
  /** True when the 5h window resets before the limit is reached. */
  resetsFirst: boolean
  /** The blended ETA (plan §4); null when unknown. */
  etaMs: number | null
  etaSource: 'blend' | 'tasks' | 'model' | null
  /** Task-weighted completion, 0..100; null with no tasks. */
  taskPercent: number | null
  /** Epoch ms when etaMs was computed; render shows max(0, etaMs - (now - etaAt)). */
  etaAt: number | null
  /** True when the model's ETA ran out and no task ETA replaces it. */
  isOverdue: boolean
}

// ---------------------------------------------------------------- gen

/** The model-written progress view (plan §6). */
export type Gen = {
  headline: string
  phase: string
  /** 0..100 */
  percent: number
  etaMinutes: number | null
  /** How sure the model is that the run is on track, and why; null when it gave none. */
  confidence: Confidence | null
  /** Choices the agent made without asking the person (max 3, 8 words each). */
  decisions: string[]
  /** Max 8. */
  widgets: Widget[]
}

export type ConfidenceLevel = 'high' | 'medium' | 'low'

/** The model's confidence: a level and a reason of 8 words or fewer. */
export type Confidence = { level: ConfidenceLevel; reason: string }
export type ChecklistWidget = {
  type: 'checklist'
  title: string
  items: { text: string; state: 'done' | 'active' | 'todo'; percent?: number }[]
}
export type ProgressWidget = { type: 'progress'; label: string; percent: number }
export type TimelineWidget = { type: 'timeline'; items: { at: string; text: string }[] }
export type CalloutWidget = {
  type: 'callout'
  tone: 'info' | 'win' | 'warn' | 'risk'
  text: string
}
export type KvWidget = { type: 'kv'; items: { k: string; v: string }[] }
export type SummaryWidget = { type: 'summary'; done: string[]; next: string[]; text: string }

export type Widget =
  | ChecklistWidget
  | ProgressWidget
  | TimelineWidget
  | CalloutWidget
  | KvWidget
  | SummaryWidget

export type WidgetType = Widget['type']

/** What the tracker itself spent on model calls. */
export type SelfCost = {
  calls: number
  tokens: TokenCounts
  usd: number
}

/** The tracker's output and its own bookkeeping (key `gen`). */
export type GenState = {
  gen: Gen | null
  genAt: number | null
  /** Short reason the last call failed ("tracker: bad reply"); null after a good one. */
  lastError: string | null
  /** True while a model call runs. */
  inFlight: boolean
  /** When the running model call claimed the tick; null when none. A stale claim may be taken over. */
  inFlightSince: number | null
  /** Hash of the snapshot whose call failed last; null after a good one. */
  failHash: string | null
  /** How many calls in a row failed for `failHash`. */
  failCount: number
  /** Hash of the last snapshot sent; a tick with the same hash is skipped. */
  lastHash: string | null
  /** When the next tick is due; null when not running. */
  nextAt: number | null
  /** True once the final summary landed. */
  isFinal: boolean
  selfCost: SelfCost
  /** Each phase the model named, with the time its view landed, oldest first (max 12). */
  phaseLog: PhaseMark[]
}

/** A phase the model named, and when (epoch ms) the view that named it landed. */
export type PhaseMark = { name: string; at: number }

// ---------------------------------------------------------------- watch

/** One command that failed again and again with the same exit code (by its normalized key). */
export type FailStreak = { name: string; exitCode: number | null; count: number; at: number }

/** One action that cannot be undone, from a Bash call. */
export type RiskyAction = { text: string; at: number }

/**
 * What the Outlook card's alerts read (key `watch`): failure streaks, Read
 * calls per file, the command kinds of the run, the last sign of progress,
 * and the risky actions.
 */
export type WatchState = {
  /** By normalized command: reset when it passes. */
  fails: Record<string, FailStreak>
  /** By file path: the times it was read in the last 10 minutes, cleared by an edit. */
  reads: Record<string, number[]>
  /** The programs the run's commands used (a new one is progress), max 100. */
  kinds: string[]
  /** The last file change, new command kind or finished task; null before one (the run start counts). */
  progressAt: number | null
  /** The tool-call count at progressAt. */
  callsAtProgress: number
  /** Newest last, max 5. */
  risky: RiskyAction[]
}

// ---------------------------------------------------------------- commands

export type CommandProgressSource = 'recipe' | 'parsed' | 'estimated' | 'animated'

/** One running Bash command (key `commands`, youngest last). */
export type CommandRow = {
  toolUseId: string
  agentId: string
  /** The full command as given. */
  command: string
  /** A short label for the row: the normalized command. */
  label: string
  /** The command's short name ("pytest"): from its recipe, else the program it runs. */
  name: string
  /** What it does, in a few words ("Run auth unit tests"); '' until known. */
  what: string
  startedAt: number
  isBackground: boolean
  /** The background task id the result gave, if any. */
  taskId: string | null
  /** The `.output` file the command writes to, once found. */
  outputFile: string | null
  lastSize: number
  lastOutputAt: number | null
  /** The last non-empty output line, trimmed. */
  lastLine: string
  /** Parsed percent 0..100, or null. */
  percent: number | null
  /** History estimate of the whole run, or null. */
  estimateMs: number | null
  source: CommandProgressSource
  /** The recipe's counts (`51/120`) or phase label (`linking`); '' or absent when none. */
  detail?: string
  /**
   * The longest the engine lets this foreground command run (its `timeout`,
   * else the default): past it plus a grace the row is over. Absent on old rows.
   */
  timeoutMs?: number
  /** The pid of the shell that runs the command (`eval '<command>'`), once lsof or ps found it. */
  shellPid?: number
}

/** How a finished command ended: `ended` when the mod saw it stop but not its result. */
export type DoneCommandStatus = 'done' | 'failed' | 'ended'

/** One finished Bash command of this run (key `recentCommands`, newest first, capped). */
export type DoneCommand = {
  toolUseId: string
  agentId: string
  /** A short label for the row. */
  label: string
  /** The command's short name, as on its running row. */
  name: string
  /** What it did, in a few words; '' when not known. */
  what: string
  /** The command text, to merge back-to-back runs of it; absent in entries from before. */
  command?: string
  startedAt: number
  endedAt: number
  status: DoneCommandStatus
  /** The exit code when the result said it; null when not known. */
  exitCode: number | null
}

declare module 'claude-code' {
  interface PluginState {
    'cc-progress': {
      tracker: Shaped<TrackerState>
      /** The 1 s tick's clock reading (epoch ms); 0 before the first tick. */
      now: number
      tokens: Shaped<TokenLedger>
      activity: Shaped<ActivityLedger>
      files: Shaped<FileLedger>
      agents: Shaped<AgentTable>
      tasks: Shaped<TaskItem[]>
      usage: Shaped<UsageSnapshot>
      forecast: Shaped<Forecast>
      gen: Shaped<GenState>
      commands: Shaped<CommandRow[]>
      recentCommands: Shaped<DoneCommand[]>
      watch: Shaped<WatchState>
    }
  }
}
