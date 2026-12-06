// Command recipes. When a Bash command starts, one small model call reads
// its text and writes a recipe: a short name ("pytest"), what it does in a
// few words ("Run auth unit tests"), and a rule that reads its progress from
// its output. The model writes JSON only; the mod checks it and applies the
// rule itself. Nothing the model writes is run.
//
// Recipes are cached for the user in `$.store` (key `cmdRecipes`, all
// projects), under the exact command text. A test copy of the mod (in a
// temp folder, or with CC_PROGRESS_STORE_NS set) uses its own keys
// (`test:cmdRecipes`), so it never uses the user's cache or daily calls. The same command later is a cache
// hit with no call. When a recipe's rule never matches the output it sees,
// one refine call with the last output lines replaces the rule.
//
// Pure helpers first (regex safety, apply, validate, keys, cache maths,
// prompt), then the `$` functions cmdbars.ts calls. The model call is a
// plain `$.model.complete`, as the tracker's.
import type { EngineInterface, ModelUsage } from 'claude-code'

import type { CommandRow } from '../types'

import { clamp, oneLine } from './format'
import { commandName, stripAnsi } from './cmdnorm'
import { updateGen } from './state'
import { addSelfCost, effortFor } from './tracker'

// ------------------------------------------------------------------ types

export type ProgressKind = 'fraction' | 'percent' | 'counter' | 'phases' | 'none'

/** One step of a `phases` rule: the line that starts it, and its label. */
export type Phase = { match: string; label: string }

/**
 * How a recipe reads progress. fraction: `regex` group 1 = done, group 2 =
 * total; percent: `regex` group 1 = 0..100; counter: lines that match `regex`
 * over `total` (or the total that `totalRegex` group 1 reads); phases: the
 * last step seen of `phases`, in order; none: no rule.
 */
export type RecipeProgress = {
  kind: ProgressKind
  regex?: string
  flags?: string
  total?: number
  totalRegex?: string
  phases?: Phase[]
}

export type Recipe = { name: string; what: string; progress: RecipeProgress }

export type RecipeEntry = {
  /** Null while the calls for this command failed (a fallback row shows). */
  recipe: Recipe | null
  model: string
  learnedAt: number
  lastUsedAt: number
  /** True once a refine call replaced (or confirmed) the progress rule. */
  refined: boolean
  /** Runs in a row whose output the rule never matched; or failed calls when `recipe` is null. */
  fails: number
  /** A failed command is not asked again before this time. */
  retryAt?: number
}

export type RecipeCache = Record<string, RecipeEntry>

/** One reading of a rule: the percent (not clamped), the counts, the phase label. */
export type Measure = { percent: number; current: number | null; total: number | null; phase: string }

// ------------------------------------------------------------------ limits

export const MAX_REGEX_CHARS = 200
export const MAX_LINE_CHARS = 500
export const APPLY_TAIL_CHARS = 4096
export const MAX_RECIPES = 500
export const MAX_KEY_CHARS = 1000
export const MAX_NAME_CHARS = 20
export const MAX_NAME_WORDS = 2
export const MAX_WHAT_CHARS = 48
export const MAX_WHAT_WORDS = 6
export const MAX_PHASES = 8
export const MAX_PHASE_LABEL_CHARS = 20
export const MAX_PHASE_LABEL_WORDS = 3
export const MAX_TOTAL = 10_000_000
/** Failed calls for one command before it is never asked again (until the cache drops it). */
export const MAX_FAILS = 3
export const FAIL_RETRY_MS = 86_400_000
export const MIN_RUN_LINES = 3
/** The describe calls a day when the plan is not known (a read error, an unknown plan). */
export const DESCRIBE_DAILY_CAP = 1000
/** Describe calls a day by plan (capForAccount). */
export const PLAN_CAPS = { max20x: 20_000, max5x: 10_000, pro: 1000, team: 10_000, enterprise: 10_000, apiKey: 10_000, unknown: DESCRIBE_DAILY_CAP } as const
/** The plan is read again at most this often (it can change). */
export const CAP_RECHECK_MS = 3_600_000
export const DESCRIBE_IN_FLIGHT = 3
export const REFINE_MIN_ELAPSED_MS = 8000
export const REFINE_MIN_LINES = 3
export const REFINE_EVERY_MS = 20_000
export const REFINE_DAILY_CAP = 30
export const SUSPECT_MS = 20_000
/** The reply is one small JSON object: a run-away reply is cut off. */
export const RECIPE_MAX_TOKENS = 500
export const RECIPE_TIMEOUT_MS = 30_000
/** A cache hit writes its new lastUsedAt at most this often (the LRU order). */
const TOUCH_EVERY_MS = 3_600_000
const PROMPT_COMMAND_CHARS = 1000
const PROMPT_LINES = 40
const PROMPT_OUTPUT_CHARS = 4000
const DAY_MS = 86_400_000

const KINDS: readonly ProgressKind[] = ['fraction', 'percent', 'counter', 'phases', 'none']

// ------------------------------------------------------------------ pure: regex safety

/**
 * True when the regex has a nested quantifier: a group whose body holds a
 * `+`, `*` or `{n` quantifier and that is itself followed by one, as in
 * `(a+)+`, `(.*)*`, `(\w+\s?)+` or `((ab)*c){2}`. A heuristic against
 * catastrophic backtracking; escapes and character classes are skipped.
 */
export function hasNestedQuantifier(source: string): boolean {
  const open: boolean[] = []
  let inClass = false
  const isQuant = (i: number): boolean => {
    const c = source[i]
    return c === '+' || c === '*' || (c === '{' && /^\{\d/.test(source.slice(i)))
  }
  const markOpen = () => {
    for (let k = 0; k < open.length; k++) open[k] = true
  }
  for (let i = 0; i < source.length; i++) {
    const c = source[i] as string
    if (c === '\\') {
      i++
      continue
    }
    if (inClass) {
      if (c === ']') inClass = false
      continue
    }
    if (c === '[') {
      inClass = true
    } else if (c === '(') {
      open.push(false)
    } else if (c === ')') {
      const quantified = open.pop() ?? false
      if (isQuant(i + 1)) {
        if (quantified) return true
        markOpen()
      }
    } else if (isQuant(i)) {
      markOpen()
    }
  }

  return false
}

/** A compiled regex, or null when it is too long, unsafe, or does not compile. */
const compiledCache = new Map<string, RegExp | null>()

export function compileSafe(source: unknown, flags: unknown): RegExp | null {
  if (typeof source !== 'string' || source.length === 0 || source.length > MAX_REGEX_CHARS) return null
  const f = typeof flags === 'string' ? flags : ''
  if (!/^[im]{0,2}$/.test(f) || new Set(f).size !== f.length) return null
  const key = `${f}/${source}`
  const held = compiledCache.get(key)
  if (held !== undefined) return held
  let re: RegExp | null = null
  if (!hasNestedQuantifier(source)) {
    try {
      re = new RegExp(source, f)
    } catch {
      re = null
    }
  }
  if (compiledCache.size > 64) compiledCache.clear()
  compiledCache.set(key, re)

  return re
}

// ------------------------------------------------------------------ pure: apply

/** The lines a rule sees: the last 4 KB, ANSI removed, `\r` a break, each cut to 500 chars. */
export const patternLines = (tail: string): string[] =>
  stripAnsi(tail.slice(-APPLY_TAIL_CHARS))
    .split(/[\r\n]+/)
    .filter(line => line.trim().length > 0)
    .map(line => line.slice(0, MAX_LINE_CHARS))

const numberAt = (m: RegExpExecArray, group: number): number | null => {
  const text = m[group]
  if (text === undefined) return null
  const n = Number(text.replace(/,/g, '').trim())

  return text.trim() !== '' && Number.isFinite(n) ? n : null
}

/** A counter's total: its fixed `total`, else the newest total `totalRegex` reads in `lines`. */
const counterTotal = (p: RecipeProgress, lines: readonly string[]): number | null => {
  if (typeof p.total === 'number') return p.total
  const re = compileSafe(p.totalRegex, p.flags)
  if (re === null) return null
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = re.exec(lines[i] as string)
    const n = m === null ? null : numberAt(m, 1)
    if (n !== null && n > 0) return n
  }

  return null
}

/** How many of `lines` match a counter's regex. */
const countLines = (p: RecipeProgress, lines: readonly string[]): number => {
  const re = compileSafe(p.regex, p.flags)

  return re === null ? 0 : lines.filter(line => re.test(line)).length
}

/** The index of the last phase any of `lines` starts, or -1. */
export function lastPhase(p: RecipeProgress, lines: readonly string[]): number {
  const phases = p.phases ?? []
  let best = -1
  for (const line of lines) {
    for (let k = phases.length - 1; k > best; k--) {
      const re = compileSafe((phases[k] as Phase).match, p.flags)
      if (re !== null && re.test(line)) {
        best = k
        break
      }
    }
  }

  return best
}

/** The phase reading for step `index` of `p`: (index + 1) / count, and its label. */
const phaseMeasure = (p: RecipeProgress, index: number): Measure => {
  const phases = p.phases ?? []

  return {
    percent: ((index + 1) / Math.max(1, phases.length)) * 100,
    current: null,
    total: null,
    phase: phases[index]?.label ?? '',
  }
}

/**
 * The raw reading of `p` on `tail` (not clamped), or null when nothing
 * matches. Only the last 4 KB counts (see patternLines). fraction and
 * percent: the newest matching line; counter: the matching lines over the
 * total; phases: the last step seen, (index + 1) / count.
 */
export function measureProgress(p: RecipeProgress, tail: string): Measure | null {
  if (p.kind === 'none') return null
  const lines = patternLines(tail)
  if (p.kind === 'phases') {
    const index = lastPhase(p, lines)

    return index < 0 ? null : phaseMeasure(p, index)
  }
  if (p.kind === 'counter') {
    const count = countLines(p, lines)
    const total = counterTotal(p, lines)
    if (total === null || count === 0) return null

    return { percent: (count / total) * 100, current: count, total, phase: '' }
  }
  const re = compileSafe(p.regex, p.flags)
  if (re === null) return null
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = re.exec(lines[i] as string)
    if (m === null) continue
    if (p.kind === 'percent') {
      const n = numberAt(m, 1)
      if (n !== null) return { percent: n, current: null, total: null, phase: '' }
    } else {
      const current = numberAt(m, 1)
      const total = numberAt(m, 2)
      if (current !== null && total !== null && total > 0) {
        return { percent: (current / total) * 100, current, total, phase: '' }
      }
    }
  }

  return null
}

/** The reading as the row shows it: `51/120` for counts, the label for a phase, else ''. */
export const detailOf = (m: Measure): string =>
  m.phase !== ''
    ? m.phase
    : m.current !== null && m.total !== null
      ? `${Math.round(Math.min(m.current, m.total))}/${Math.round(m.total)}`
      : ''

// ------------------------------------------------------------------ pure: validate


const TRAIL = /[\s.,;:!?。、-]+$/

/** Words a cut text never ends on: "Process rows one per" is "Process rows one". */
const STOP_WORDS = new Set(['of', 'per', 'to', 'the', 'a', 'an', 'and', 'in', 'for', 'with', 'on', 'by', 'or', 'at', 'from', 'into'])

const wordCount = (text: string): number => text.split(/\s+/).filter(w => w !== '').length

/**
 * A one-line text cut to the limits, or null (absent or empty). A text within
 * the limits is kept as given (trailing punctuation dropped). A longer one is
 * cut so it never ends on a fragment: its first `maxWords` words, cut at a
 * word end within `maxChars` (a single long word is cut at `maxChars`); then
 * at its last comma when that leaves 2 words or more; then trailing stop
 * words (of, per, to, ...) and joiners (+, &) go, keeping one word at the
 * least. A reply a word
 * too long still names the row.
 */
const shortText = (value: unknown, maxChars: number, maxWords: number): string | null => {
  if (typeof value !== 'string') return null
  const all = oneLine(value).trim().split(/\s+/).filter(w => w !== '')
  let text = all.slice(0, maxWords).join(' ')
  let isCut = all.length > maxWords
  if (Array.from(text).length > maxChars) {
    const cut = Array.from(text).slice(0, maxChars + 1).join('')
    const end = cut.lastIndexOf(' ')
    text = end > 0 ? cut.slice(0, end) : Array.from(text).slice(0, maxChars).join('')
    isCut = true
  }
  if (isCut) {
    const comma = text.lastIndexOf(',')
    if (comma > 0 && wordCount(text.slice(0, comma)) >= 2) text = text.slice(0, comma)
    const words = text.replace(TRAIL, '').split(' ')
    const dangles = (w: string) => STOP_WORDS.has(w.toLowerCase().replace(TRAIL, '')) || /^[+&|/=-]+$/.test(w)
    while (words.length > 1 && dangles(words[words.length - 1] ?? '')) words.pop()
    text = words.join(' ')
  }
  text = text.replace(TRAIL, '')

  return text === '' ? null : text
}

/**
 * A clean progress rule from a reply, or null. Each regex: at most 200
 * chars, compiles, no nested quantifier, flags a subset of `im`. fraction
 * and percent need `regex`; counter needs `regex` and a `total` (a whole
 * number 1..10M) or a safe `totalRegex`; phases need 2..8 steps, each a safe
 * `match` and a label of at most 3 words. With `sample`, the rule (unless
 * none) must read it, with a value 0..100.
 */
export function validateProgress(raw: unknown, sample?: string): RecipeProgress | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const kind = r.kind
  if (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)) return null
  if (kind === 'none') return { kind: 'none' }
  const flags = r.flags === undefined || r.flags === null ? '' : r.flags
  if (typeof flags !== 'string' || !/^[im]{0,2}$/.test(flags)) return null
  const p: RecipeProgress = { kind: kind as ProgressKind }
  if (flags !== '') p.flags = flags
  if (kind === 'phases') {
    const list = r.phases
    if (!Array.isArray(list) || list.length < 2 || list.length > MAX_PHASES) return null
    const phases: Phase[] = []
    for (const item of list) {
      if (item === null || typeof item !== 'object') return null
      const step = item as Record<string, unknown>
      const label = shortText(step.label, MAX_PHASE_LABEL_CHARS, MAX_PHASE_LABEL_WORDS)
      if (label === null || compileSafe(step.match, flags) === null) return null
      phases.push({ match: step.match as string, label })
    }
    p.phases = phases
  } else {
    if (compileSafe(r.regex, flags) === null) return null
    p.regex = r.regex as string
    if (kind === 'counter') {
      const total = r.total
      if (typeof total === 'number' && Number.isInteger(total) && total >= 1 && total <= MAX_TOTAL) {
        p.total = total
      } else if (compileSafe(r.totalRegex, flags) !== null) {
        p.totalRegex = r.totalRegex as string
      } else {
        return null
      }
    }
  }
  if (sample !== undefined) {
    const m = measureProgress(p, sample)
    if (m === null || !Number.isFinite(m.percent) || m.percent < 0 || m.percent > 100) return null
  }

  return p
}

/**
 * A clean recipe from a reply, or null. name: cut to 2 words, 20 chars;
 * what: cut to 6 words, 48 chars (one line, trailing punctuation dropped);
 * either empty or not text: null. progress: validateProgress. A first reply
 * (no `sample`) whose rule fails the checks keeps its name and what with
 * `none` (the rule is never used; a refine may fix it later); a refine
 * reply (with `sample`, the output it was given) must pass.
 */
export function validateRecipe(raw: unknown, sample?: string): Recipe | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const name = shortText(r.name, MAX_NAME_CHARS, MAX_NAME_WORDS)
  const what = shortText(r.what, MAX_WHAT_CHARS, MAX_WHAT_WORDS)
  const checked = validateProgress(r.progress, sample)
  const progress: RecipeProgress | null = checked ?? (sample === undefined ? { kind: 'none' } : null)
  if (name === null || what === null || progress === null) return null

  return { name, what, progress }
}

// ------------------------------------------------------------------ pure: keys and fallback

/** A short, stable hash (FNV-1a, 32 bit) as 8 hex digits. */
const hash = (text: string): string => {
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }

  return (h >>> 0).toString(16).padStart(8, '0')
}

/**
 * The cache key: the exact command text (outer spaces trimmed). A text over
 * 1000 chars is its first 1000 chars, `#`, and a hash of the whole text.
 */
export function recipeKey(cmd: string): string {
  const text = cmd.trim()
  if (text.length <= MAX_KEY_CHARS) return text

  return `${text.slice(0, MAX_KEY_CHARS)}#${hash(text)}`
}

/**
 * The row's name and what before (or without) a recipe: commandName (setup
 * and wrappers skipped, a loop is `loop` with words from its body).
 */
export function fallbackLabel(cmd: string): { name: string; what: string } {
  const { name, what } = commandName(cmd)

  return { name: name || 'command', what }
}

// ------------------------------------------------------------------ pure: cache

const isLiveFail = (e: RecipeEntry, now: number): boolean =>
  e.recipe === null && (e.fails >= MAX_FAILS || (e.retryAt ?? 0) > now)

/** `cache` with at most 500 entries: the least recently used drop first. */
export function pruneCache(cache: RecipeCache): RecipeCache {
  const all = Object.entries(cache).sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt)
  const next: RecipeCache = {}
  for (const [k, e] of all.slice(0, MAX_RECIPES)) next[k] = e

  return next
}

/** `cache` with `recipe` stored for `cmd` (a new entry, or a refine of the held one). */
export function storeRecipe(
  cache: RecipeCache,
  cmd: string,
  recipe: Recipe,
  opts: { model: string; now: number; refined: boolean },
): RecipeCache {
  const key = recipeKey(cmd)
  const entry: RecipeEntry = {
    recipe,
    model: opts.model,
    learnedAt: opts.now,
    lastUsedAt: opts.now,
    refined: opts.refined,
    fails: 0,
  }

  return pruneCache({ ...cache, [key]: entry })
}

/** `cache` after a failed call for `cmd`: a held recipe stays; else a failure that waits a day. */
export function storeFailure(cache: RecipeCache, cmd: string, opts: { model: string; now: number }): RecipeCache {
  const key = recipeKey(cmd)
  const held = cache[key]
  if (held?.recipe !== null && held !== undefined) {
    return { ...cache, [key]: { ...held, refined: true, lastUsedAt: opts.now } }
  }
  const fails = (held?.fails ?? 0) + 1

  return pruneCache({
    ...cache,
    [key]: {
      recipe: null,
      model: opts.model,
      learnedAt: opts.now,
      lastUsedAt: opts.now,
      refined: false,
      fails,
      retryAt: opts.now + FAIL_RETRY_MS,
    },
  })
}

/**
 * `cache` after one finished run of `cmd` that printed output: a rule that
 * matched sets fails to 0; one that never did adds a fail, and the third
 * frees the entry for one more refine (name and what stay).
 */
export function settleEntry(cache: RecipeCache, cmd: string, matched: boolean, now: number): RecipeCache {
  const key = recipeKey(cmd)
  const entry = cache[key]
  if (entry === undefined || entry.recipe === null) return cache
  if (matched) return { ...cache, [key]: { ...entry, fails: 0, lastUsedAt: now } }
  const fails = entry.fails + 1

  return {
    ...cache,
    [key]: fails >= MAX_FAILS ? { ...entry, fails: 0, refined: false, lastUsedAt: now } : { ...entry, fails, lastUsedAt: now },
  }
}

/** A stored cache cleaned of anything malformed or unsafe (the store outlives versions). */
export function cleanCache(raw: unknown): RecipeCache {
  const out: RecipeCache = {}
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out
  const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback)
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value !== 'object') continue
    const e = value as Record<string, unknown>
    const recipe = e.recipe === null ? null : validateRecipe(e.recipe)
    if (recipe === null && e.recipe !== null) continue
    const entry: RecipeEntry = {
      recipe,
      model: typeof e.model === 'string' ? e.model : '',
      learnedAt: num(e.learnedAt, 0),
      lastUsedAt: num(e.lastUsedAt, 0),
      refined: e.refined === true,
      fails: num(e.fails, 0),
    }
    if (typeof e.retryAt === 'number') entry.retryAt = e.retryAt
    out[key] = entry
  }

  return out
}

// ------------------------------------------------------------------ pure: reply and prompt

/** The first balanced `{...}` object in the text (fences and prose around it ignored), parsed; else null. */
export function parseReply(text: string): unknown {
  const body = text.replace(/```[a-zA-Z]*\s*/g, '')
  const start = body.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let quote = false
  for (let i = start; i < body.length; i++) {
    const c = body[i]
    if (quote) {
      if (c === '\\') i++
      else if (c === '"') quote = false
      continue
    }
    if (c === '"') quote = true
    else if (c === '{') depth++
    else if (c === '}' && --depth === 0) {
      try {
        return JSON.parse(body.slice(start, i + 1))
      } catch {
        return null
      }
    }
  }

  return null
}

export const RECIPE_PROMPT = String.raw`You describe a shell command for a progress dashboard. The dashboard shows one line for each running command: its name, what it does, and its progress and time. You also say how to read the command's progress from its output. The dashboard applies your rule itself; nothing you write is run.

Reply with ONE JSON object and nothing else (no prose, no code fence):
{"name": string, "what": string, "progress": {"kind": "fraction" | "percent" | "counter" | "phases" | "none", "regex": string, "flags": string, "total": number, "totalRegex": string, "phases": [{"match": string, "label": string}]}}

- name: 1 or 2 lowercase words for the tool or the job ("pytest", "tsc", "cargo build", "count loop"). At most 20 characters.
- what: 6 words or fewer that say what this command does ("Run auth unit tests", "Type-check the project"). No quotes, no period, no comma. At most 48 characters. A longer "what" is cut.
- progress: how to read progress from the output lines (ANSI codes removed, a carriage return starts a new line, each line cut to 500 characters).
  - fraction: "regex" matches a line with the done count in group 1 and the total in group 2. The newest matching line wins.
  - percent: "regex" matches a line with a percent 0..100 in group 1. The newest matching line wins.
  - counter: each finished item prints one line that "regex" matches. The total is "total" (a whole number you read from the command, for example seq 1 120 gives 120) or "totalRegex" (a line of the output that states the total in group 1).
  - phases: the command goes through known steps in order. "phases" lists 2 to 8 steps: "match" is a regex for the line that starts the step, "label" is at most 3 words.
  - none: you cannot know a progress signal. Send {"kind":"none"}. The dashboard then reads common forms (42%, 3/10, 3 of 10) by itself.
- Each regex: JavaScript syntax written as a JSON string (escape each backslash), at most 200 characters, no nested quantifiers such as (a+)+, (.*)* or (\w+\s?)+. "flags" may hold only i and m.
- Write a rule only for output you are sure the command prints. Else use {"kind":"none"}.
- When the request has an "Output:" part, the current rule did not match it: write a progress rule that matches the output you see now, or {"kind":"none"}.

Examples:

Command: pytest -v tests/auth
Reply: {"name":"pytest","what":"Run auth unit tests","progress":{"kind":"percent","regex":"\\[\\s*(\\d{1,3})%\\]\\s*$"}}

Command: for i in $(seq 1 120); do echo "item $i"; sleep 1; done
Reply: {"name":"count loop","what":"Print 120 numbered items","progress":{"kind":"counter","regex":"^item \\d+","total":120}}

Command: npx tsc --noEmit -p .
Reply: {"name":"tsc","what":"Type-check the project","progress":{"kind":"none"}}

Command: cargo build --release
Reply: {"name":"cargo build","what":"Build release binaries","progress":{"kind":"fraction","regex":"Building \\[[^\\]]*\\] (\\d+)/(\\d+)"}}

Command: npm run build && npm test
Reply: {"name":"build + test","what":"Build then run the tests","progress":{"kind":"phases","phases":[{"match":"^> \\S+ build","label":"build"},{"match":"^> \\S+ test","label":"test"}]}}

Command: cargo test
Output:
running 58 tests
test parser::tests::empty ... ok
Reply: {"name":"cargo test","what":"Run the Rust tests","progress":{"kind":"counter","regex":"^test \\S+ \\.\\.\\. (ok|FAILED|ignored)","totalRegex":"^running (\\d+) tests"}}

LIMIT: "what" has 6 words or fewer. Count them before you reply.
Good: "Run auth unit tests" (4 words). "Print 45 chunk lines" (4 words).
Bad: "Print 45 chunk pieces, one per second" (7 words). "Run the full test suite for all packages" (8 words).`

/** A prompt's folder line: the cwd's last part, when known. */
const folderLine = (cwdName: string): string => (cwdName === '' ? '' : `\nFolder: ${oneLine(cwdName).slice(0, 80)}`)

/** The user message of a describe call: the command (1000 chars) and its folder. */
export function describePrompt(cmd: string, cwdName: string): string {
  return `Command: ${oneLine(cmd).slice(0, PROMPT_COMMAND_CHARS)}${folderLine(cwdName)}\nReply:`
}

/**
 * The user message of a refine call: the command and folder, the held
 * recipe (when there is one) and the last 40 output lines (4000 chars).
 */
export function refinePrompt(cmd: string, cwdName: string, recipe: Recipe | null, tail: string): string {
  const lines = patternLines(tail).slice(-PROMPT_LINES).join('\n').slice(-PROMPT_OUTPUT_CHARS)
  const current = recipe === null ? '' : `\nCurrent recipe: ${JSON.stringify(recipe)}`

  return `Command: ${oneLine(cmd).slice(0, PROMPT_COMMAND_CHARS)}${folderLine(cwdName)}${current}\nOutput:\n${lines}\nReply:`
}

/**
 * The recipe a reply's text holds, checked, or null. A describe reply:
 * validateRecipe. A refine reply's rule must read the output it was given
 * (`refine.tail`); a refine of a held recipe keeps its name and what and
 * takes only the new rule.
 */
export function parseRecipe(text: string, refine?: { recipe: Recipe | null; tail: string }): Recipe | null {
  const raw = parseReply(text)
  if (refine === undefined) return validateRecipe(raw)
  if (refine.recipe === null) return validateRecipe(raw, refine.tail)
  const r = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>).progress : undefined
  const progress = validateProgress(r, refine.tail)

  return progress === null ? null : { ...refine.recipe, progress }
}

// ------------------------------------------------------------------ `$`

const STORE_BASE = 'cmdRecipes'
const CALLS_BASE = 'cmdRecipeCalls'
/** The learned regex patterns of the old version: dropped once (recipes replace them). */
const OLD_KEYS = ['cmdPatterns', 'cmdPatternCalls'] as const

export type RecipeStoreDollar = Pick<EngineInterface, 'store'>
export type RecipeDollar = Pick<EngineInterface, 'state' | 'store' | 'model'>

/** What one run did with its recipe (module map keyed by toolUseId). */
type RunInfo = {
  cmd: string
  /** True when the run used a recipe with a real rule (not none). */
  hasRule: boolean
  /** True once the rule read the output during the run. */
  matched: boolean
  /** The most non-empty lines one tail read held. */
  lines: number
  /** True once a refine call was made (or claimed) for this run. */
  refineTried: boolean
  /** The generic parser's value, since when it holds, and the file size then. */
  generic: { value: number; since: number; size: number } | null
  /** Counter counts that outlive the 4 KB window. */
  counter: { count: number; countedSize: number; regex: string } | null
  /** The furthest phase seen (phases outlive the window too). */
  phase: number
  touchedAt: number
}

type Calls = { day: number; describe: number; refine: number }

let cache: RecipeCache | null = null
let calls: Calls | null = null
/** The store key prefix: '' for the user's own copy, `test` for a test copy. */
let storeNs = ''
let nsReady = false
/** The describe calls a day: the plan's, or the recipeDailyLimit option when > 0. */
let planCap: number = DESCRIBE_DAILY_CAP
let capOverride = 0
let capKnown = false
let capCheckedAt = Number.NEGATIVE_INFINITY
let configuring: Promise<void> | null = null
let describing = 0
let refining = false
let lastRefineAt = Number.NEGATIVE_INFINITY
/** Commands asked about in this session (each is asked at most once per session). */
const asked = new Set<string>()
const runs = new Map<string, RunInfo>()
const MAX_RUNS = 100

/** Forgets the module copies, run bookkeeping and rate limits (tests, reload). */
export function resetRecipes(): void {
  cache = null
  calls = null
  storeNs = ''
  nsReady = false
  planCap = DESCRIBE_DAILY_CAP
  capOverride = 0
  capKnown = false
  capCheckedAt = Number.NEGATIVE_INFINITY
  configuring = null
  describing = 0
  refining = false
  lastRefineAt = Number.NEGATIVE_INFINITY
  asked.clear()
  runs.clear()
  compiledCache.clear()
}

// ------------------------------------------------------------------ plan cap and store namespace

/** The 3 fields of the person's Claude config that say the plan. No other field is read. */
export type PlanFields = { tier: string; type: string; billing: string }

/**
 * The describe calls a day for a plan. `null` is a config with no
 * `oauthAccount` (an API key or console login). max_20x 20000, max_5x
 * 10000, Pro 1000 (`claude_pro`, or a tier segment `pro`), Team, Enterprise
 * and API key or console billing 10000; an unknown plan 1000.
 */
export function capForPlan(plan: PlanFields | null): number {
  if (plan === null) return PLAN_CAPS.apiKey
  const tier = plan.tier.toLowerCase()
  const type = plan.type.toLowerCase()
  const billing = plan.billing.toLowerCase()
  const segments = tier.split(/[^a-z0-9]+/)
  if (tier.includes('max_20x')) return PLAN_CAPS.max20x
  if (tier.includes('max_5x')) return PLAN_CAPS.max5x
  if (type === 'claude_pro' || segments.includes('pro')) return PLAN_CAPS.pro
  if (type.includes('enterprise')) return PLAN_CAPS.enterprise
  if (type.includes('team')) return PLAN_CAPS.team
  if (billing.includes('console') || billing.includes('api')) return PLAN_CAPS.apiKey

  return PLAN_CAPS.unknown
}

/**
 * The plan fields from the text of `.claude.json`: `null` when it has no
 * `oauthAccount` (an API key login). Throws on bad JSON. Only the 3 plan
 * strings leave this function (the file also holds the email and names).
 */
export function planFieldsOf(configText: string): PlanFields | null {
  const parsed: unknown = JSON.parse(configText)
  const account = parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>).oauthAccount : undefined
  if (account === null || typeof account !== 'object') return null
  const a = account as Record<string, unknown>
  const text = (v: unknown): string => (typeof v === 'string' ? v : '')

  return { tier: text(a.organizationRateLimitTier), type: text(a.organizationType), billing: text(a.billingType) }
}

/**
 * The store key prefix: the CC_PROGRESS_STORE_NS value when set (letters,
 * digits, `_` and `-`), else `test` when the mod runs from a temp folder (a
 * test copy), else '' (the user's own copy keeps its keys).
 */
export function storeNamespace(o: { envNs?: string | undefined; root: string; tmpDir?: string | undefined }): string {
  const raw = (o.envNs ?? '').trim()
  if (raw !== '') return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'test'
  const temps = ['/tmp/', '/private/tmp/', '/var/folders/', '/private/var/folders/']
  const tmp = (o.tmpDir ?? '').trim()
  if (tmp !== '') temps.push(tmp.replace(/\/*$/, '/'))

  return temps.some(t => o.root.startsWith(t)) ? 'test' : ''
}

/** A store key in the current namespace (`test:cmdRecipes` in a test copy). */
const nsKey = (base: string): string => (storeNs === '' ? base : `${storeNs}:${base}`)

/** The describe calls allowed today. */
export const describeCap = (): number => (capOverride > 0 ? capOverride : planCap)

/** The current store namespace ('' for the user's own keys). */
export const recipeNamespace = (): string => storeNs

/** The plan's cap from the person's `.claude.json` (CLAUDE_CONFIG_DIR, else HOME). Throws on a read or parse error. */
async function readPlanCap($: Pick<EngineInterface, 'env' | 'fs'>): Promise<number> {
  const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) ?? ''
  const home = (await $.env.get('HOME')) ?? ''
  const base = dir !== '' ? dir : home
  if (base === '') throw new Error('no config folder')

  return capForPlan(planFieldsOf(await $.fs.read(`${base.replace(/\/+$/, '')}/.claude.json`)))
}

/**
 * Sets the store namespace (once) and the daily describe cap: the
 * recipeDailyLimit option when > 0, else the plan, read at most once an
 * hour. A read error before any good read gives 1000; after one, the last
 * plan stays. Never throws.
 */
export async function configureRecipes(
  $: Pick<EngineInterface, 'env' | 'fs' | 'plugin'>,
  opts: { dailyLimit: number; now: number },
): Promise<void> {
  capOverride = Number.isFinite(opts.dailyLimit) && opts.dailyLimit > 0 ? Math.round(opts.dailyLimit) : 0
  if (nsReady && (capOverride > 0 || opts.now - capCheckedAt < CAP_RECHECK_MS)) return
  if (configuring !== null) return configuring
  configuring = (async () => {
    try {
      if (!nsReady) {
        const ns = storeNamespace({
          envNs: await $.env.get('CC_PROGRESS_STORE_NS'),
          root: $.plugin.root,
          tmpDir: await $.env.get('TMPDIR'),
        })
        if (ns !== storeNs) {
          cache = null
          calls = null
        }
        storeNs = ns
        nsReady = true
      }
      if (capOverride > 0) return
      capCheckedAt = opts.now
      try {
        planCap = await readPlanCap($)
        capKnown = true
      } catch {
        if (!capKnown) planCap = PLAN_CAPS.unknown
      }
    } catch {
      // the defaults stay
    } finally {
      configuring = null
    }
  })()

  return configuring
}

const runOf = (id: string, cmd: string, now: number): RunInfo => {
  let run = runs.get(id)
  if (run === undefined) {
    if (runs.size >= MAX_RUNS) {
      const oldest = [...runs.entries()].sort((a, b) => a[1].touchedAt - b[1].touchedAt)[0]
      if (oldest !== undefined) runs.delete(oldest[0])
    }
    run = {
      cmd,
      hasRule: false,
      matched: false,
      lines: 0,
      refineTried: false,
      generic: null,
      counter: null,
      phase: -1,
      touchedAt: now,
    }
    runs.set(id, run)
  }
  run.touchedAt = now

  return run
}

/** The cache, read from the store once (a failed read is tried again later). The old keys go on the first read. */
export async function loadRecipes($: RecipeStoreDollar): Promise<RecipeCache> {
  if (cache !== null) return cache
  try {
    cache = cleanCache(await $.store.get(nsKey(STORE_BASE)))
  } catch {
    return {}
  }
  for (const key of OLD_KEYS) {
    try {
      await $.store.delete(key)
    } catch {
      // best effort: an old key left behind is never read
    }
  }

  return cache
}

/**
 * Applies `fn` to the store's current cache (read fresh, so another session's
 * entries survive), writes it, and keeps the result as the module copy.
 */
async function mutateRecipes($: RecipeStoreDollar, fn: (c: RecipeCache) => RecipeCache): Promise<void> {
  try {
    const fresh = cleanCache(await $.store.get(nsKey(STORE_BASE)))
    const next = fn(fresh)
    cache = next
    await $.store.set(nsKey(STORE_BASE), next)
  } catch {
    // the store is best effort; the module copy stays as it was
  }
}

/** The UTC day number of an epoch-ms time (the daily caps reset with it). */
const dayOf = (now: number): number => Math.floor(now / DAY_MS)

/** Today's call counts, read from the store once. */
async function callsToday($: RecipeStoreDollar, now: number): Promise<Calls> {
  if (calls === null) {
    try {
      const raw = (await $.store.get(nsKey(CALLS_BASE))) as Partial<Calls> | null | undefined
      calls =
        raw !== null && typeof raw === 'object' && typeof raw.day === 'number'
          ? { day: raw.day, describe: Number(raw.describe) || 0, refine: Number(raw.refine) || 0 }
          : { day: dayOf(now), describe: 0, refine: 0 }
    } catch {
      calls = { day: dayOf(now), describe: 0, refine: 0 }
    }
  }
  if (calls.day !== dayOf(now)) calls = { day: dayOf(now), describe: 0, refine: 0 }

  return calls
}

async function countCall($: RecipeStoreDollar, kind: 'describe' | 'refine', now: number): Promise<void> {
  const held = await callsToday($, now)
  calls = { ...held, [kind]: held[kind] + 1 }
  try {
    await $.store.set(nsKey(CALLS_BASE), calls)
  } catch {
    // the module copy still counts
  }
}

/**
 * A model reply. `answered` is false for an api error, a timeout, an abort
 * or a refusal: that is not the command's fault, so it stores no failure.
 */
type Reply = { text: string | null; answered: boolean }

/**
 * One recipe call: `$.model.complete` at low effort (effortFor), with the
 * recipe prompt and a small token cap. The reply text when answered, else
 * null; the usage joins the tracker's own cost.
 */
async function completeRecipe($: RecipeDollar, model: string, prompt: string): Promise<Reply> {
  let usage: ModelUsage | null = null
  let reply: Reply = { text: null, answered: false }
  try {
    const effort = effortFor(model)
    const result = await $.model.complete({
      model,
      system: [{ text: RECIPE_PROMPT, cache: true }],
      prompt,
      maxTokens: RECIPE_MAX_TOKENS,
      timeoutMs: RECIPE_TIMEOUT_MS,
      // A model with no known effort runs at its own default: the key is left out, never undefined.
      ...(effort === undefined ? {} : { effort }),
    })
    usage = result.usage ?? null
    if (result.isAnswered) reply = { text: result.text, answered: true }
  } catch {
    reply = { text: null, answered: false }
  }
  await addCost($, model, usage)

  return reply
}

/** Adds a call's usage to the tracker's own cost. */
async function addCost($: RecipeDollar, model: string, usage: ModelUsage | null): Promise<void> {
  try {
    await updateGen($, g => ({ ...g, selfCost: addSelfCost(g.selfCost, model, usage) }))
  } catch {
    // no state (tests) or a refused write: the cost is not counted
  }
}

/**
 * The cached recipe for the exact command, or null. A hit refreshes its
 * place in the LRU order (written at most once an hour per entry).
 */
export async function cachedRecipe($: RecipeStoreDollar, cmd: string, now: number): Promise<Recipe | null> {
  try {
    const key = recipeKey(cmd)
    const entry = (await loadRecipes($))[key]
    if (entry?.recipe == null) return null
    if (now - entry.lastUsedAt >= TOUCH_EVERY_MS) {
      void mutateRecipes($, c => (c[key] === undefined ? c : { ...c, [key]: { ...c[key], lastUsedAt: now } as RecipeEntry }))
    }

    return entry.recipe
  } catch {
    return null
  }
}

export type LearnOutcome = 'skipped' | 'busy' | 'stored' | 'failed'

/** True while all describe call slots are in use. */
export const describeBusy = (): boolean => describing >= DESCRIBE_IN_FLIGHT

/**
 * Asks the model for the recipe of a new command (no cached recipe), at
 * its start, from its text. Each command is asked at most once a session; a
 * failed one waits a day, and after 3 failures it is not asked again. At most
 * 3 calls run at once, and the plan's number a day (describeCap). The reply is stored and handed back
 * (the caller puts it on the row, or on the finished entry when the command
 * already ended). Never throws.
 */
export async function learnRecipe(
  $: RecipeDollar,
  cmd: string,
  opts: { model: string; folder: string; now: number },
): Promise<{ outcome: LearnOutcome; recipe: Recipe | null }> {
  const skipped = { outcome: 'skipped' as const, recipe: null }
  const key = recipeKey(cmd)
  if (key === '' || asked.has(key)) return skipped
  // All call slots are in use: the caller may try again later.
  if (describing >= DESCRIBE_IN_FLIGHT) return { outcome: 'busy', recipe: null }
  // The key and the slot are taken before any await, so calls that start
  // together never pass the limit or ask twice.
  asked.add(key)
  describing += 1
  try {
    const entry = (await loadRecipes($))[key]
    if (entry !== undefined && (entry.recipe !== null || isLiveFail(entry, opts.now))) return skipped
    if ((await callsToday($, opts.now)).describe >= describeCap()) return skipped
    await countCall($, 'describe', opts.now)
    const reply = await completeRecipe($, opts.model, describePrompt(cmd, opts.folder))
    // No answer: nothing is stored, so a later session asks again.
    if (!reply.answered) return { outcome: 'failed', recipe: null }
    const recipe = reply.text === null ? null : parseRecipe(reply.text)
    if (recipe === null) {
      await mutateRecipes($, c => storeFailure(c, cmd, { model: opts.model, now: opts.now }))

      return { outcome: 'failed', recipe: null }
    }
    await mutateRecipes($, c => storeRecipe(c, cmd, recipe, { model: opts.model, now: opts.now, refined: false }))

    return { outcome: 'stored', recipe }
  } catch {
    return { outcome: 'failed', recipe: null }
  } finally {
    describing -= 1
  }
}

/** A recipe's reading for one tail read. */
export type RecipeReading = { percent: number; detail: string }

/**
 * What the command's cached recipe reads from this tail, or null (no recipe,
 * a `none` rule, or no match). Records for the run whether it had a rule,
 * whether it matched and how many lines it saw. A counter keeps its count
 * across reads (lines added since the last read, by file size), and phases
 * keep the furthest step seen, so output that left the 4 KB window still
 * counts. Never throws.
 */
export async function recipeProgress(
  $: RecipeStoreDollar,
  row: Pick<CommandRow, 'toolUseId' | 'command'>,
  tail: string,
  size: number,
  now: number,
): Promise<RecipeReading | null> {
  try {
    const run = runOf(row.toolUseId, row.command, now)
    run.lines = Math.max(run.lines, patternLines(tail).length)
    const recipe = (await loadRecipes($))[recipeKey(row.command)]?.recipe ?? null
    if (recipe === null || recipe.progress.kind === 'none') {
      run.hasRule = false

      return null
    }
    const p = recipe.progress
    run.hasRule = true
    let m: Measure | null
    if (p.kind === 'counter') {
      m = countRun(run, p, tail, size)
    } else if (p.kind === 'phases') {
      run.phase = Math.max(run.phase, lastPhase(p, patternLines(tail)))
      m = run.phase < 0 ? null : phaseMeasure(p, run.phase)
    } else {
      m = measureProgress(p, tail)
    }
    if (m === null || !Number.isFinite(m.percent)) return null
    run.matched = true

    return { percent: clamp(m.percent, 0, 100), detail: detailOf(m) }
  } catch {
    return null
  }
}

/** A counter's reading over the whole run (see recipeProgress). */
function countRun(run: RunInfo, p: RecipeProgress, tail: string, size: number): Measure | null {
  const window = tail.slice(-APPLY_TAIL_CHARS)
  // The trailing partial line is counted on the next read, once it is whole.
  const cut = Math.max(window.lastIndexOf('\n'), window.lastIndexOf('\r')) + 1
  const whole = window.slice(0, cut)
  const wholeEnd = size - (window.length - cut)
  let c = run.counter
  if (c === null || c.regex !== p.regex || wholeEnd < c.countedSize) {
    // Started mid-run on a big file: scale the window's count to the file.
    const scale = size > window.length && whole.length > 0 ? wholeEnd / whole.length : 1
    c = { count: Math.round(countLines(p, patternLines(whole)) * scale), countedSize: wholeEnd, regex: p.regex ?? '' }
    run.counter = c
  } else if (wholeEnd > c.countedSize) {
    const added = wholeEnd - c.countedSize
    const fresh = added <= whole.length ? whole.slice(-added) : whole
    const scale = added > whole.length && whole.length > 0 ? added / whole.length : 1
    c.count += Math.round(countLines(p, patternLines(fresh)) * scale)
    c.countedSize = wholeEnd
  }
  const total = counterTotal(p, patternLines(window))
  if (total === null || c.count === 0) return null

  return { percent: (c.count / total) * 100, current: Math.min(c.count, total), total, phase: '' }
}

/**
 * Notes the generic parser's value for a run. True when that hit looks false:
 * the same value for >= 20 s while the output grew.
 */
export function noteGeneric(id: string, cmd: string, value: number | null, size: number, now: number): boolean {
  const run = runOf(id, cmd, now)
  if (value === null) {
    run.generic = null

    return false
  }
  if (run.generic === null || run.generic.value !== value) {
    run.generic = { value, since: now, size }

    return false
  }

  return now - run.generic.since >= SUSPECT_MS && size > run.generic.size
}

/**
 * One refine call for a running command whose recipe read nothing, when: no
 * reading came from the recipe or the generic parser (or the generic one
 * looks false, `opts.suspect`), the run is >= 8 s old with >= 3 output lines,
 * this run has not tried, the entry was not refined yet, no refine is in
 * flight, the last was >= 20 s ago, and fewer than 30 were made today. The
 * new rule must read the output it was given; a held recipe keeps its name
 * and what. A command with no recipe yet gets a whole one. Never throws.
 */
export async function maybeRefine(
  $: RecipeDollar,
  row: Pick<CommandRow, 'toolUseId' | 'command' | 'startedAt'>,
  tail: string,
  opts: { model: string; folder: string; now: number; hasReading: boolean; suspect?: boolean },
): Promise<{ outcome: LearnOutcome; recipe: Recipe | null }> {
  const skipped = { outcome: 'skipped' as const, recipe: null }
  const { now } = opts
  if (refining || now - lastRefineAt < REFINE_EVERY_MS) return skipped
  if (opts.hasReading && opts.suspect !== true) return skipped
  if (now - row.startedAt < REFINE_MIN_ELAPSED_MS) return skipped
  const run = runOf(row.toolUseId, row.command, now)
  if (run.refineTried || run.matched || patternLines(tail).length < REFINE_MIN_LINES) return skipped
  refining = true
  try {
    const entry = (await loadRecipes($))[recipeKey(row.command)]
    if (entry?.refined === true) return skipped
    if (entry !== undefined && entry.recipe === null && isLiveFail(entry, now)) return skipped
    if ((await callsToday($, now)).refine >= REFINE_DAILY_CAP) return skipped
    run.refineTried = true
    lastRefineAt = now
    await countCall($, 'refine', now)
    const held = entry?.recipe ?? null
    const reply = await completeRecipe($, opts.model, refinePrompt(row.command, opts.folder, held, tail))
    if (!reply.answered) return { outcome: 'failed', recipe: null }
    const recipe = reply.text === null ? null : parseRecipe(reply.text, { recipe: held, tail })
    if (recipe === null) {
      await mutateRecipes($, c => storeFailure(c, row.command, { model: opts.model, now }))

      return { outcome: 'failed', recipe: null }
    }
    await mutateRecipes($, c => storeRecipe(c, row.command, recipe, { model: opts.model, now, refined: true }))
    run.counter = null
    run.phase = -1

    return { outcome: 'stored', recipe }
  } catch {
    return { outcome: 'failed', recipe: null }
  } finally {
    refining = false
  }
}

/**
 * A run ended (cmdEnd, or the poll dropped its row). When it used a real
 * rule and printed >= 3 lines, the entry is settled: a match clears its
 * fails; no match adds one (the third frees it for one more refine). Never
 * throws.
 */
export async function settleRun($: RecipeStoreDollar, id: string, now: number): Promise<void> {
  const run = runs.get(id)
  runs.delete(id)
  if (run === undefined || !run.hasRule || run.lines < MIN_RUN_LINES) return
  const { cmd, matched } = run
  await mutateRecipes($, c => settleEntry(c, cmd, matched, now))
}
