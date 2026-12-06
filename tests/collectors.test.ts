import { expect, test } from 'claude-code/testing'

import {
  addToBuckets,
  displayPath,
  setCwd,
  applyAgentResult,
  collectStepUsage,
  collectToolResult,
  collectToolStart,
  collectTurnComplete,
  collectTurnStart,
  countLineDelta,
  countLines,
  mergeTasks,
  shouldAutoStart,
  toolLabel,
} from '../hooks/collectors'
import {
  flushThrottled,
  readActivity,
  readAgents,
  readFiles,
  readTasks,
  readTokens,
  resetThrottle,
} from '../hooks/state'
import type { ThrottleDollar } from '../hooks/state'

const fakeDollar = (nowMs: number) => {
  const cells = new Map<string, { value: unknown; version: number }>()
  const keyOf = (ref: { plugin: string; key: string; id?: string }) =>
    `${ref.plugin}/${ref.key}/${ref.id ?? ''}`
  const $ = {
    state: {
      get: async (ref: { plugin: string; key: string; id?: string }) =>
        cells.get(keyOf(ref)) ?? { value: undefined, version: 0 },
      set: async (
        ref: { plugin: string; key: string; id?: string },
        value: unknown,
        options?: { ifVersion?: number },
      ) => {
        const held = cells.get(keyOf(ref)) ?? { value: undefined, version: 0 }
        if (options?.ifVersion !== undefined && options.ifVersion !== held.version) {
          return { isSet: false, version: held.version }
        }
        const next = { value, version: held.version + 1 }
        cells.set(keyOf(ref), next)

        return { isSet: true, version: next.version }
      },
    },
    clock: {
      now: async () => nowMs,
      after: (_ms: number, _fn: () => void) => ({ cancel: () => {} }),
    },
  }

  return $ as unknown as ThrottleDollar
}

test('toolLabel', () => {
  setCwd('')
  expect(toolLabel('Edit', { file_path: '/p/hooks/auth.ts' })).toBe('Edit …/hooks/auth.ts')
  expect(toolLabel('Read', { file_path: 'x.ts' })).toBe('Read x.ts')
  expect(toolLabel('Bash', { command: 'npm test\n  --watch' })).toBe('Bash: npm test --watch')
  expect(toolLabel('Grep', { pattern: 'foo' })).toBe('Grep "foo"')
  expect(toolLabel('Agent', { description: 'Build collectors' })).toBe('Agent: Build collectors')
  expect(toolLabel('NotebookEdit', { notebook_path: '/a/b/c.ipynb' })).toBe('NotebookEdit …/b/c.ipynb')
  expect(toolLabel('Mystery', {})).toBe('Mystery')
  expect(toolLabel('Bash', { command: 'x'.repeat(200) }).length).toBeLessThan(60)
})

test('countLines and countLineDelta', () => {
  expect(countLines('')).toBe(0)
  expect(countLines('a')).toBe(1)
  expect(countLines('a\nb\n')).toBe(2)
  expect(countLineDelta('Edit', { old_string: 'a\nb', new_string: 'c\nd\ne' })).toEqual({ added: 3, removed: 2 })
  expect(countLineDelta('Write', { content: 'x\ny\n' })).toEqual({ added: 2, removed: 0 })
  expect(
    countLineDelta('MultiEdit', {
      edits: [
        { old_string: 'a', new_string: 'b\nc' },
        { old_string: 'd\ne', new_string: '' },
      ],
    }),
  ).toEqual({ added: 2, removed: 3 })
  expect(countLineDelta('NotebookEdit', { new_source: 'a\nb', edit_mode: 'replace' })).toEqual({ added: 2, removed: 0 })
  expect(countLineDelta('NotebookEdit', { new_source: 'a', edit_mode: 'delete' })).toEqual({ added: 0, removed: 0 })
  expect(countLineDelta('Read', {})).toEqual({ added: 0, removed: 0 })
})

test('shouldAutoStart', () => {
  expect(shouldAutoStart(0, false)).toBe(false)
  expect(shouldAutoStart(2, false)).toBe(false)
  expect(shouldAutoStart(3, false)).toBe(true)
  expect(shouldAutoStart(0, true)).toBe(true)
})

test('addToBuckets keeps a ring of 60', () => {
  let b = addToBuckets([], 10, 1)
  b = addToBuckets(b, 10, 2)
  expect(b).toEqual([{ minute: 10, count: 3 }])
  for (let m = 11; m < 80; m++) b = addToBuckets(b, m, 1)
  expect(b).toHaveLength(60)
  expect(b[0]?.minute).toBe(20)
  expect(b[59]?.minute).toBe(79)
})

test('mergeTasks: create, update, delete, TodoWrite', () => {
  let tasks = mergeTasks([], 'TaskCreate', { subject: 'A', activeForm: 'Doing A' }, { task: { id: '1', subject: 'A' } }, '')
  tasks = mergeTasks(tasks, 'TaskCreate', { subject: 'B' }, undefined, 'Task #2 created successfully')
  expect(tasks.map(t => t.id)).toEqual(['1', '2'])
  expect(tasks[0]).toEqual({ id: '1', subject: 'A', status: 'pending', activeForm: 'Doing A' })
  tasks = mergeTasks(tasks, 'TaskUpdate', { taskId: '1', status: 'in_progress' }, {}, '')
  expect(tasks[0]?.status).toBe('in_progress')
  tasks = mergeTasks(tasks, 'TaskUpdate', { taskId: '2', subject: 'B2', status: 'deleted' }, {}, '')
  expect(tasks.map(t => t.id)).toEqual(['1'])
  const todos = mergeTasks(
    tasks,
    'TodoWrite',
    { todos: [{ content: 'X', status: 'completed', activeForm: 'Xing' }, { content: 'Y', status: 'pending', activeForm: 'Ying' }] },
    {},
    '',
  )
  expect(todos).toHaveLength(2)
  expect(todos[0]).toMatchObject({ subject: 'X', status: 'completed' })
})

test('applyAgentResult names the spawned agent', () => {
  const table = applyAgentResult(
    {},
    { description: 'Build state', subagent_type: 'general-purpose' },
    { agentId: 'a1', status: 'async_launched' },
    5,
  )
  expect(table.a1).toMatchObject({ name: 'Build state', type: 'general-purpose', status: 'running' })
  expect(applyAgentResult(table, {}, {}, 6)).toBe(table)
  // A name and a description: the description is what the agent works on.
  const named = applyAgentResult(
    {},
    { name: 'Stripe 1', description: 'Count the stripe 1 steps', subagent_type: 'general-purpose' },
    { agentId: 'a2', status: 'async_launched' },
    7,
  )
  expect(named.a2).toMatchObject({ name: 'Stripe 1', description: 'Count the stripe 1 steps' })
  expect(table.a1?.description).toBeUndefined()
})

test('tool, step, and turn collectors write state', async () => {
  resetThrottle()
  const $ = fakeDollar(120_000 * 7 + 5)
  const edit = { tool: 'Edit', file_path: '/p/hooks/a.ts', old_string: 'a', new_string: 'b\nc', tool_use_id: 't1' } as never
  await collectToolStart($, edit)
  const out = await collectToolResult($, edit, { result: {}, text: 'ok' } as never)
  expect(out.agentCall).toBe(false)
  const bad = { tool: 'Bash', command: 'false', agentId: 'sub1' } as never
  await collectToolResult($, bad, { result: {}, text: '', isError: true } as never)
  await collectToolResult(
    $,
    { tool: 'TaskCreate', subject: 'Do it' } as never,
    { result: { task: { id: '1', subject: 'Do it' } }, text: '' } as never,
  )
  await collectToolResult(
    $,
    { tool: 'Agent', description: 'Sub', subagent_type: 'Explore' } as never,
    { result: { agentId: 'sub1', status: 'async_launched' }, text: '' } as never,
  )
  await collectStepUsage($, undefined, { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 2, model: 'm' } as never)
  await collectStepUsage($, 'sub1', null)
  expect(await collectTurnStart($, { text: '  build it ', turnId: 'x' })).toBe('build it')
  expect(await collectTurnStart($, { text: 'sub prompt', turnId: 'y', agentId: 'sub1' })).toBeUndefined()
  await collectTurnComplete($, { answer: '\nDone: ok\nmore', reason: 'answer', agentId: 'sub1', durationMs: 1, isAborted: false, turnId: 'y' } as never)
  await flushThrottled()

  const act = await readActivity($)
  expect(act.toolCalls).toBe(4)
  expect(act.errors).toBe(1)
  expect(act.recent).toHaveLength(4)
  expect(act.buckets).toEqual([{ minute: 14, count: 4 }])
  expect((await readFiles($)).byPath['/p/hooks/a.ts']).toEqual({ added: 2, removed: 1, edits: 1 })
  expect((await readTasks($)).map(t => t.id)).toEqual(['1'])
  const tokens = await readTokens($)
  expect(tokens.total).toEqual({ input: 10, output: 5, cacheRead: 100, cacheWrite: 2 })
  expect(tokens.buckets[0]?.count).toBe(17)
  const agents = await readAgents($)
  expect(agents.main?.toolCalls).toBe(3)
  expect(agents.main?.tokens.output).toBe(5)
  expect(agents.sub1).toMatchObject({ status: 'completed', lastJob: 'Done: ok', toolCalls: 0, listed: true })
})

test('toolLabel shortens paths against the session cwd (L3)', () => {
  setCwd('/Users/me/proj/')
  expect(toolLabel('Edit', { file_path: '/Users/me/proj/hooks/a.ts' })).toBe('Edit hooks/a.ts')
  expect(toolLabel('Read', { file_path: '/tmp/claude-501/deep/scratch/x.md' })).toBe('Read …/scratch/x.md')
  expect(toolLabel('Read', { file_path: '/Users/me/projother/a/b.ts' })).toBe('Read …/a/b.ts')
  expect(displayPath('rel/dir/a.ts')).toBe('rel/dir/a.ts')
  expect(displayPath('/a.ts')).toBe('/a.ts')
  setCwd('')
})

test('mergeTasks: a reused id replaces the old item; a failed update is ignored', () => {
  let tasks = mergeTasks([], 'TaskCreate', { subject: 'Old' }, { task: { id: '1' } }, '')
  tasks = mergeTasks(tasks, 'TaskUpdate', { taskId: '1', status: 'completed' }, { success: true }, '')
  expect(tasks[0]?.status).toBe('completed')
  tasks = mergeTasks(tasks, 'TaskCreate', { subject: 'New' }, { task: { id: '1' } }, '')
  expect(tasks).toEqual([{ id: '1', subject: 'New', status: 'pending' }])
  const same = mergeTasks(tasks, 'TaskUpdate', { taskId: '1', status: 'completed' }, { success: false }, '')
  expect(same).toBe(tasks)
})

test('unknown agent ids create no row; Agent results and tickUsage rows are listed', async () => {
  resetThrottle()
  const $ = fakeDollar(1000)
  const phantom = { tool: 'Read', file_path: 'x', agentId: 'fork1' } as never
  await collectToolStart($, phantom)
  await collectToolResult($, phantom, { result: {}, text: '' } as never)
  await collectStepUsage($, 'fork1', { input_tokens: 1, output_tokens: 1 } as never)
  await collectTurnStart($, { text: 'x', turnId: 'x', agentId: 'fork1' })
  await collectTurnComplete($, { answer: 'a', reason: 'answer', agentId: 'fork1', durationMs: 1, isAborted: false, turnId: 'x' } as never)
  await flushThrottled()
  let agents = await readAgents($)
  expect(agents.fork1).toBeUndefined()
  // an Agent result creates a listed row
  await collectToolResult(
    $,
    { tool: 'Agent', description: 'Build', subagent_type: 'Explore' } as never,
    { result: { agentId: 'real1', status: 'async_launched' }, text: '' } as never,
  )
  await flushThrottled()
  agents = await readAgents($)
  expect(agents.real1).toMatchObject({ listed: true, status: 'running', type: 'Explore' })
  // now its tool calls count
  await collectToolResult($, { tool: 'Read', file_path: 'x', agentId: 'real1' } as never, { result: {}, text: '' } as never)
  await flushThrottled()
  expect((await readAgents($)).real1?.toolCalls).toBe(1)
})

test('collectToolStart does not wait for the throttled write', async () => {
  resetThrottle()
  const $ = fakeDollar(1000)
  await collectToolStart($, { tool: 'Read', file_path: 'x' } as never)
  await flushThrottled()
  expect((await readAgents($)).main?.activity).toBe('Read x')
})
