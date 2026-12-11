import { describe, expect, test } from 'claude-code/testing'

import { parseGenReply, validateGen, validateWidget } from '../hooks/widgets'

const GOOD = {
  headline: 'Auth refactor half done',
  phase: 'implementation',
  percent: 48,
  etaMinutes: 12,
  confidence: { level: 'medium', reason: 'two tests fail' },
  decisions: ['chose SQLite over Postgres'],
  widgets: [
    { type: 'progress', label: 'Tests', percent: 30 },
    { type: 'callout', tone: 'warn', text: 'Two tests fail' },
  ],
}

describe('validateGen', () => {
  test('keeps a valid gen as given', () => {
    expect(validateGen(GOOD)).toEqual(GOOD)
  })

  test('declines what is not an object', () => {
    expect(validateGen(null)).toBeNull()
    expect(validateGen('text')).toBeNull()
    expect(validateGen([GOOD])).toBeNull()
  })

  test('fills defaults and clamps the header fields', () => {
    const gen = validateGen({ percent: 140, etaMinutes: -3, confidence: 'sure' })
    expect(gen).toEqual({
      headline: '',
      phase: '',
      percent: 100,
      etaMinutes: null,
      confidence: null,
      decisions: [],
      widgets: [],
    })
    expect(validateGen({ percent: '42%', etaMinutes: '7' })?.percent).toBe(42)
    expect(validateGen({ etaMinutes: '7' })?.etaMinutes).toBe(7)
    expect(validateGen({ percent: -5 })?.percent).toBe(0)
  })

  test('drops unknown widget types and keeps at most 8 widgets', () => {
    const widgets = [
      { type: 'chart', data: [1, 2] },
      ...Array.from({ length: 12 }, (_, i) => ({ type: 'progress', label: `p${i}`, percent: i })),
    ]
    const gen = validateGen({ widgets })
    expect(gen?.widgets).toHaveLength(8)
    expect(gen?.widgets[0]).toEqual({ type: 'progress', label: 'p0', percent: 0 })
  })

  test('cuts strings to 120 chars on one line', () => {
    const gen = validateGen({ headline: `line one\nline two ${'x'.repeat(200)}` })
    expect(gen?.headline).toHaveLength(120)
    expect(gen?.headline).toStartWith('line one line two')
    expect(gen?.headline).toEndWith('…')
  })
})

describe('validateWidget', () => {
  test('clamps lists to 8 items and drops bad items', () => {
    const items = [
      { text: '' },
      'nonsense',
      ...Array.from({ length: 10 }, (_, i) => ({ text: `s${i}`, state: 'todo' })),
    ]
    const w = validateWidget({ type: 'checklist', title: 'Plan', items })
    expect(w?.type).toBe('checklist')
    if (w?.type === 'checklist') {
      expect(w.items).toHaveLength(8)
      expect(w.items[0]).toEqual({ text: 's0', state: 'todo' })
    }
  })

  test('falls back on unknown enum values', () => {
    expect(validateWidget({ type: 'callout', tone: 'loud', text: 'hi' })).toEqual({
      type: 'callout',
      tone: 'info',
      text: 'hi',
    })
  })

  test('checklist percent is optional and clamped', () => {
    expect(
      validateWidget({
        type: 'checklist',
        title: 'Plan',
        items: [
          { text: 'a', state: 'done' },
          { text: 'b', state: 'active', percent: 250 },
          { text: 'c', state: 'what' },
        ],
      }),
    ).toEqual({
      type: 'checklist',
      title: 'Plan',
      items: [
        { text: 'a', state: 'done' },
        { text: 'b', state: 'active', percent: 100 },
        { text: 'c', state: 'todo' },
      ],
    })
  })

  test('kv coerces values, summary and timeline keep content', () => {
    expect(validateWidget({ type: 'kv', items: [{ k: 'files', v: 12 }, { v: 'no key' }] })).toEqual({
      type: 'kv',
      items: [{ k: 'files', v: '12' }],
    })
    expect(validateWidget({ type: 'summary', done: ['x', 3, null], text: 'ok' })).toEqual({
      type: 'summary',
      done: ['x', '3'],
      next: [],
      text: 'ok',
    })
    expect(
      validateWidget({ type: 'timeline', items: [{ at: '10:02', text: 'started' }, { at: 'x' }] }),
    ).toEqual({ type: 'timeline', items: [{ at: '10:02', text: 'started' }] })
  })

  test('drops widgets with nothing to show', () => {
    expect(validateWidget({ type: 'checklist', items: [] })).toBeNull()
    expect(validateWidget({ type: 'callout', text: '' })).toBeNull()
    expect(validateWidget({ type: 'summary' })).toBeNull()
    expect(validateWidget({ type: 'kv' })).toBeNull()
    expect(validateWidget(null)).toBeNull()
  })
})

describe('parseGenReply', () => {
  test('reads a fenced reply', () => {
    const reply = `Here you go:\n\`\`\`json\n${JSON.stringify(GOOD, null, 2)}\n\`\`\`\nDone.`
    expect(parseGenReply(reply)).toEqual(GOOD)
  })

  test('reads a bare object with braces inside strings', () => {
    const raw = { ...GOOD, headline: 'uses {braces} and "quotes"' }
    expect(parseGenReply(`prefix ${JSON.stringify(raw)} suffix {`)?.headline).toBe(
      'uses {braces} and "quotes"',
    )
  })

  test('declines a reply with no valid object', () => {
    expect(parseGenReply('no json here')).toBeNull()
    expect(parseGenReply('{ "headline": ')).toBeNull()
    expect(parseGenReply('{ not json }')).toBeNull()
    expect(parseGenReply('')).toBeNull()
  })
})

test('an agents widget is dropped: Claude Code shows the subagents', () => {
  expect(validateWidget({ type: 'agents', items: [{ id: 'ab12', name: 'Build', doing: 'x', status: 'running' }] })).toBeNull()
  expect(validateGen({ widgets: [{ type: 'agents', items: [{ name: 'a' }] }, { type: 'callout', text: 'hi' }] })?.widgets).toEqual([
    { type: 'callout', tone: 'info', text: 'hi' },
  ])
})

test('confidence: a level and a reason of 8 words; a bare level counts; else null', () => {
  expect(validateGen({ confidence: { level: 'HIGH', reason: 'tests pass, steady pace' } })?.confidence).toEqual({
    level: 'high',
    reason: 'tests pass, steady pace',
  })
  expect(validateGen({ confidence: { level: 'low', reason: 'one two three four five six seven eight nine ten' } })?.confidence).toEqual({
    level: 'low',
    reason: 'one two three four five six seven eight',
  })
  expect(validateGen({ confidence: 'med' })?.confidence).toEqual({ level: 'medium', reason: '' })
  expect(validateGen({ confidence: { level: 'sure' } })?.confidence).toBeNull()
  expect(validateGen({})?.confidence).toBeNull()
})

test('decisions: at most 3, each cut to 8 words, empty ones dropped', () => {
  const gen = validateGen({
    decisions: ['chose SQLite over Postgres', '', 'skipped the flaky e2e test for now because it hangs often', 'a', 'b', 7],
  })
  expect(gen?.decisions).toEqual(['chose SQLite over Postgres', 'skipped the flaky e2e test for now because', 'a'])
  expect(validateGen({ decisions: 'not a list' })?.decisions).toEqual([])
})
