// Pure formatting helpers: no `$`, no state.

/** `n` held within lo..hi; NaN gives `lo`. */
export const clamp = (n: number, lo: number, hi: number): number =>
  Number.isNaN(n) ? lo : Math.min(hi, Math.max(lo, n))

/**
 * A duration, short form: "42s", "9m", "1h05m" (default), or the clock form:
 * "14:32" (m:ss under an hour) and "1:05:09" (h:mm:ss) past it.
 * Negative or NaN reads as 0.
 */
export const formatDuration = (
  ms: number,
  style: 'short' | 'clock' = 'short',
): string => {
  const total = Math.floor(Math.max(0, Number.isNaN(ms) ? 0 : ms) / 1000)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  if (style === 'clock') {
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`
  }
  if (h > 0) {
    return `${h}h${pad(m)}m`
  }
  if (m > 0) {
    return `${m}m`
  }

  return `${s}s`
}

const trimZero = (text: string): string => text.replace(/\.0$/, '')

/** A token count: "412", "1.2k", "412k", "1.2M", "12M". */
export const formatTokens = (n: number): string => {
  const v = Math.max(0, Math.round(Number.isNaN(n) ? 0 : n))
  if (v < 1000) {
    return String(v)
  }
  if (v < 10_000) {
    return `${trimZero((v / 1000).toFixed(1))}k`
  }
  if (Math.round(v / 1000) < 1000) {
    return `${Math.round(v / 1000)}k`
  }
  if (v < 9_950_000) {
    return `${trimZero((v / 1_000_000).toFixed(1))}M`
  }

  return `${Math.round(v / 1_000_000)}M`
}

/** US dollars: "$0.00", "<$0.01", "$1.23", "$12.34", "$123". */
export const formatUsd = (usd: number): string => {
  const v = Number.isNaN(usd) ? 0 : usd
  if (v <= 0) {
    return '$0.00'
  }
  if (v < 0.01) {
    return '<$0.01'
  }
  if (v < 100) {
    return `$${v.toFixed(2)}`
  }

  return `$${Math.round(v)}`
}

/** A whole percent: "42%". */
export const formatPercent = (percent: number): string =>
  `${Math.round(clamp(percent, 0, 100))}%`

export type BarChars = { full: string; empty: string }

export const BAR_CHARS: BarChars = { full: '▓', empty: '░' }

/** A bar `width` cells wide, filled to `percent` (0..100, rounded to a cell). */
export const bar = (
  percent: number,
  width: number,
  chars: BarChars = BAR_CHARS,
): string => {
  const cells = Math.max(0, Math.floor(width))
  const filled = Math.round((clamp(percent, 0, 100) / 100) * cells)

  return chars.full.repeat(filled) + chars.empty.repeat(cells - filled)
}

export const SPARK_CHARS = ['▁', '▂', '▃', '▄', '▅', '▆', '▇', '█'] as const

/**
 * A sparkline scaled from 0 to the largest value; all zero is a flat "▁" row.
 * With `width`, only the last `width` values are drawn.
 */
export const sparkline = (values: readonly number[], width?: number): string => {
  const list = width === undefined ? values : values.slice(-Math.max(0, width))
  const max = Math.max(0, ...list.map(v => (Number.isFinite(v) ? v : 0)))

  return list
    .map(v => {
      if (max <= 0 || !Number.isFinite(v) || v <= 0) {
        return SPARK_CHARS[0]
      }
      const index = Math.round((v / max) * (SPARK_CHARS.length - 1))

      return SPARK_CHARS[clamp(index, 0, SPARK_CHARS.length - 1)]
    })
    .join('')
}

/** At most `n` characters (code points), the last one "…" when cut. */
export const truncate = (text: string, n: number): string => {
  const chars = Array.from(text)
  if (chars.length <= n) {
    return text
  }
  if (n <= 0) {
    return ''
  }

  return `${chars.slice(0, n - 1).join('')}…`
}

/** The first non-empty line, trimmed; '' when none. */
export const firstLine = (text: string): string =>
  text
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(line => line.length > 0) ?? ''

/** Every run of whitespace (newlines too) as one space, trimmed. */
export const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()

/**
 * How long ago `then` was, seen from `now` (both epoch ms): "just now" under
 * 5 s, then "18s ago", "3m ago", "2h ago", "3d ago". A future time reads
 * "in 42s", "in 3m".
 */
export const relativeTime = (then: number, now: number): string => {
  const delta = now - then
  const abs = Math.abs(delta)
  if (abs < 5000) {
    return 'just now'
  }
  const s = Math.floor(abs / 1000)
  const unit =
    s < 60
      ? `${s}s`
      : s < 3600
        ? `${Math.floor(s / 60)}m`
        : s < 86_400
          ? `${Math.floor(s / 3600)}h`
          : `${Math.floor(s / 86_400)}d`

  return delta >= 0 ? `${unit} ago` : `in ${unit}`
}
