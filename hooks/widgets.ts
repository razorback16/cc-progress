// The model-written progress view: its schema (declared in '../types') and a
// validator that turns any parsed reply into a safe Gen or null.

import type {
  ChecklistWidget,
  Confidence,
  Gen,
  Widget,
  WidgetType,
} from '../types'

import { clamp, oneLine, truncate } from './format'

export type {
  CalloutWidget,
  ChecklistWidget,
  Gen,
  KvWidget,
  ProgressWidget,
  SummaryWidget,
  TimelineWidget,
  Widget,
  WidgetType,
} from '../types'

export const MAX_WIDGETS = 8
export const MAX_ITEMS = 8
export const MAX_TEXT = 120

export const WIDGET_TYPES: readonly WidgetType[] = [
  'checklist',
  'progress',
  'timeline',
  'callout',
  'kv',
  'summary',
]

type Raw = Record<string, unknown>

const isRecord = (value: unknown): value is Raw =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A string, number or boolean as one line of at most MAX_TEXT chars; '' otherwise. */
const text = (value: unknown): string => {
  if (typeof value === 'string') {
    return truncate(oneLine(value), MAX_TEXT)
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  if (typeof value === 'boolean') {
    return String(value)
  }

  return ''
}

/** A finite number (a numeric string counts) or null. */
const num = (value: unknown): number | null => {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value.trim().replace(/%$/, ''))

    return Number.isFinite(n) ? n : null
  }

  return null
}

const percent = (value: unknown): number => clamp(num(value) ?? 0, 0, 100)

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback

/** The first MAX_ITEMS entries of a list, each mapped, the nulls dropped. */
const items = <T>(value: unknown, map: (one: unknown) => T | null): T[] => {
  if (!Array.isArray(value)) {
    return []
  }
  const out: T[] = []
  for (const one of value) {
    if (out.length >= MAX_ITEMS) {
      break
    }
    const mapped = map(one)
    if (mapped !== null) {
      out.push(mapped)
    }
  }

  return out
}

const strings = (value: unknown): string[] =>
  items(value, one => {
    const t = text(one)

    return t === '' ? null : t
  })

/** The most decisions a view keeps, and the words of each. */
export const MAX_DECISIONS = 3
export const MAX_SHORT_WORDS = 8

/** A text cut to its first 8 words (the confidence reason, a decision). */
const shortText = (value: unknown): string =>
  text(value)
    .split(' ')
    .filter(w => w !== '')
    .slice(0, MAX_SHORT_WORDS)
    .join(' ')

/**
 * The confidence: `{ level, reason }` (a bare level counts; `med` is
 * medium), or null when there is no known level.
 */
const confidence = (value: unknown): Confidence | null => {
  const raw = isRecord(value) ? value.level : value
  const word = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  const level = word === 'med' ? 'medium' : word
  if (level !== 'high' && level !== 'medium' && level !== 'low') {
    return null
  }

  return { level, reason: isRecord(value) ? shortText(value.reason) : '' }
}

const checklistItem = (one: unknown): ChecklistWidget['items'][number] | null => {
  if (!isRecord(one)) {
    return null
  }
  const t = text(one.text)
  if (t === '') {
    return null
  }
  const item: ChecklistWidget['items'][number] = {
    text: t,
    state: oneOf(one.state, ['done', 'active', 'todo'] as const, 'todo'),
  }
  const p = num(one.percent)
  if (p !== null) {
    item.percent = clamp(p, 0, 100)
  }

  return item
}

/** One widget, cleaned; null for an unknown type or one with nothing to show. */
export const validateWidget = (raw: unknown): Widget | null => {
  if (!isRecord(raw)) {
    return null
  }
  switch (raw.type) {
    case 'checklist': {
      const list = items(raw.items, checklistItem)

      return list.length === 0
        ? null
        : { type: 'checklist', title: text(raw.title), items: list }
    }
    case 'progress': {
      return { type: 'progress', label: text(raw.label), percent: percent(raw.percent) }
    }
    case 'timeline': {
      const list = items(raw.items, one => {
        if (!isRecord(one)) {
          return null
        }
        const t = text(one.text)

        return t === '' ? null : { at: text(one.at), text: t }
      })

      return list.length === 0 ? null : { type: 'timeline', items: list }
    }
    case 'callout': {
      const t = text(raw.text)

      return t === ''
        ? null
        : {
            type: 'callout',
            tone: oneOf(raw.tone, ['info', 'win', 'warn', 'risk'] as const, 'info'),
            text: t,
          }
    }
    case 'kv': {
      const list = items(raw.items, one => {
        if (!isRecord(one)) {
          return null
        }
        const k = text(one.k)

        return k === '' ? null : { k, v: text(one.v) }
      })

      return list.length === 0 ? null : { type: 'kv', items: list }
    }
    case 'summary': {
      const done = strings(raw.done)
      const next = strings(raw.next)
      const t = text(raw.text)

      return done.length === 0 && next.length === 0 && t === ''
        ? null
        : { type: 'summary', done, next, text: t }
    }
    default:
      return null
  }
}

/**
 * A parsed reply as a Gen: unknown widget types dropped, at most MAX_WIDGETS
 * widgets and MAX_ITEMS items per list, strings one line of at most MAX_TEXT
 * chars, percents within 0..100. Null when `raw` is not an object.
 */
export const validateGen = (raw: unknown): Gen | null => {
  if (!isRecord(raw)) {
    return null
  }
  const eta = num(raw.etaMinutes)
  const widgets: Widget[] = []
  if (Array.isArray(raw.widgets)) {
    for (const one of raw.widgets) {
      if (widgets.length >= MAX_WIDGETS) {
        break
      }
      const widget = validateWidget(one)
      if (widget !== null) {
        widgets.push(widget)
      }
    }
  }

  return {
    headline: text(raw.headline),
    phase: text(raw.phase),
    percent: percent(raw.percent),
    etaMinutes: eta === null || eta < 0 ? null : eta,
    confidence: confidence(raw.confidence),
    decisions: items(raw.decisions, one => {
      const t = shortText(one)

      return t === '' ? null : t
    }).slice(0, MAX_DECISIONS),
    widgets,
  }
}

/** The first balanced `{...}` in `source` (strings and escapes respected), or null. */
const firstObject = (source: string): string | null => {
  const start = source.indexOf('{')
  if (start < 0) {
    return null
  }
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      }
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}') {
      depth -= 1
      if (depth === 0) {
        return source.slice(start, i + 1)
      }
    }
  }

  return null
}

/**
 * The model's reply text as a Gen: ```json fences stripped, the first {...}
 * block parsed and validated. Null when no valid object is found.
 */
export const parseGenReply = (reply: string): Gen | null => {
  const unfenced = reply.replace(/```[a-zA-Z]*\s*/g, '').replace(/```/g, '')
  const block = firstObject(unfenced)
  if (block === null) {
    return null
  }
  try {
    return validateGen(JSON.parse(block))
  } catch {
    return null
  }
}
