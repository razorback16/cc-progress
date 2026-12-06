import { describe, expect, test } from 'claude-code/testing'

import {
  bar,
  clamp,
  firstLine,
  formatDuration,
  formatPercent,
  formatTokens,
  formatUsd,
  oneLine,
  relativeTime,
  sparkline,
  truncate,
} from '../hooks/format'

describe('formatDuration', () => {
  test('short form', () => {
    expect(formatDuration(0)).toBe('0s')
    expect(formatDuration(42_000)).toBe('42s')
    expect(formatDuration(59_999)).toBe('59s')
    expect(formatDuration(9 * 60_000 + 30_000)).toBe('9m')
    expect(formatDuration(65 * 60_000)).toBe('1h05m')
    expect(formatDuration(-5)).toBe('0s')
    expect(formatDuration(Number.NaN)).toBe('0s')
  })

  test('clock form', () => {
    expect(formatDuration(14 * 60_000 + 32_000, 'clock')).toBe('14:32')
    expect(formatDuration(5_000, 'clock')).toBe('0:05')
    expect(formatDuration(3_909_000, 'clock')).toBe('1:05:09')
  })
})

test('formatTokens', () => {
  expect(formatTokens(0)).toBe('0')
  expect(formatTokens(999)).toBe('999')
  expect(formatTokens(1000)).toBe('1k')
  expect(formatTokens(1234)).toBe('1.2k')
  expect(formatTokens(412_345)).toBe('412k')
  expect(formatTokens(999_600)).toBe('1M')
  expect(formatTokens(1_234_567)).toBe('1.2M')
  expect(formatTokens(12_345_678)).toBe('12M')
})

test('formatUsd', () => {
  expect(formatUsd(0)).toBe('$0.00')
  expect(formatUsd(0.004)).toBe('<$0.01')
  expect(formatUsd(1.234)).toBe('$1.23')
  expect(formatUsd(12.345)).toBe('$12.35')
  expect(formatUsd(123.4)).toBe('$123')
})

test('formatPercent and clamp', () => {
  expect(formatPercent(41.6)).toBe('42%')
  expect(formatPercent(140)).toBe('100%')
  expect(clamp(5, 0, 3)).toBe(3)
  expect(clamp(-1, 0, 3)).toBe(0)
  expect(clamp(Number.NaN, 1, 3)).toBe(1)
})

test('bar', () => {
  expect(bar(0, 10)).toBe('░░░░░░░░░░')
  expect(bar(50, 10)).toBe('▓▓▓▓▓░░░░░')
  expect(bar(100, 4)).toBe('▓▓▓▓')
  expect(bar(250, 4)).toBe('▓▓▓▓')
  expect(bar(-10, 4)).toBe('░░░░')
  expect(bar(50, 4, { full: '#', empty: '.' })).toBe('##..')
  expect(bar(50, 0)).toBe('')
})

test('sparkline', () => {
  expect(sparkline([])).toBe('')
  expect(sparkline([0, 0, 0])).toBe('▁▁▁')
  expect(sparkline([0, 1, 2, 3, 4, 5, 6, 7])).toBe('▁▂▃▄▅▆▇█')
  expect(sparkline([1, 8], 1)).toBe('█')
  expect(sparkline([4, 8])).toBe('▅█')
})

test('truncate, firstLine, oneLine', () => {
  expect(truncate('hello', 10)).toBe('hello')
  expect(truncate('hello world', 6)).toBe('hello…')
  expect(truncate('hello', 0)).toBe('')
  expect(truncate('héllo wörld', 4)).toBe('hél…')
  expect(firstLine('\n  first  \nsecond')).toBe('first')
  expect(firstLine('   ')).toBe('')
  expect(oneLine(' a\n b\t c ')).toBe('a b c')
})

test('relativeTime', () => {
  const now = 1_000_000_000
  expect(relativeTime(now - 1000, now)).toBe('just now')
  expect(relativeTime(now - 18_000, now)).toBe('18s ago')
  expect(relativeTime(now - 3 * 60_000, now)).toBe('3m ago')
  expect(relativeTime(now - 2 * 3_600_000, now)).toBe('2h ago')
  expect(relativeTime(now - 3 * 86_400_000, now)).toBe('3d ago')
  expect(relativeTime(now + 42_000, now)).toBe('in 42s')
})
