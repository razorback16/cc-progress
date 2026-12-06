import { describe, expect, test } from 'claude-code/testing'

import { parseGenReply, validateGen, validateWidget } from '../hooks/widgets'

const GOOD = {
  headline: 'Auth refactor half done',
  phase: 'implementation',
  percent: 48,
  etaMinutes: 12,
  confidence: 'med',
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
      confidence: 'low',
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
      { name: '' },
      'nonsense',
      ...Array.from({ length: 10 }, (_, i) => ({ name: `a${i}`, doing: 'x', status: 'running' })),
    ]
    const w = validateWidget({ type: 'agents', items })
    expect(w?.type).toBe('agents')
    if (w?.type === 'agents') {
      expect(w.items).toHaveLength(8)
      expect(w.items[0]).toEqual({ name: 'a0', doing: 'x', status: 'running' })
    }
  })

  test('falls back on unknown enum values', () => {
    expect(
      validateWidget({ type: 'agents', items: [{ name: 'a', status: 'sleeping' }] }),
    ).toEqual({ type: 'agents', items: [{ name: 'a', doing: '', status: 'idle' }] })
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
    expect(validateWidget({ type: 'agents', items: [] })).toBeNull()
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

test('an agents item keeps the id the model gave; an empty id is left out', () => {
  const w = validateWidget({
    type: 'agents',
    items: [
      { id: 'ab12', name: 'Build', doing: 'x', status: 'running' },
      { id: '', name: 'Test', doing: 'y', status: 'done' },
    ],
  })
  expect(w).toEqual({
    type: 'agents',
    items: [
      { id: 'ab12', name: 'Build', doing: 'x', status: 'running' },
      { name: 'Test', doing: 'y', status: 'done' },
    ],
  })
})
