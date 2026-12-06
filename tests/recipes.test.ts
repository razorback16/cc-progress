import { expect, test } from 'claude-code/testing'

import {
  CAP_RECHECK_MS,
  FAIL_RETRY_MS,
  MAX_FAILS,
  MAX_RECIPES,
  RECIPE_PROMPT,
  cachedRecipe,
  capForPlan,
  cleanCache,
  compileSafe,
  configureRecipes,
  describeCap,
  describePrompt,
  detailOf,
  fallbackLabel,
  hasNestedQuantifier,
  learnRecipe,
  measureProgress,
  parseRecipe,
  planFieldsOf,
  pruneCache,
  recipeKey,
  recipeNamespace,
  refinePrompt,
  resetRecipes,
  settleEntry,
  storeFailure,
  storeNamespace,
  storeRecipe,
  validateProgress,
  validateRecipe,
} from '../hooks/recipes'
import type { Recipe, RecipeCache } from '../hooks/recipes'

// The recipe of a command: a name, what it does, and a checked progress
// rule the mod applies itself.

const GOOD: Recipe = {
  name: 'pytest',
  what: 'Run auth unit tests',
  progress: { kind: 'percent', regex: '\\[\\s*(\\d{1,3})%\\]' },
}

test('regex safety: nested quantifiers, length and flags are refused', () => {
  expect(hasNestedQuantifier('(a+)+')).toBe(true)
  expect(hasNestedQuantifier('(\\w+\\s?)+')).toBe(true)
  expect(hasNestedQuantifier('^step (\\d+)/(\\d+)')).toBe(false)
  expect(compileSafe('x'.repeat(201), '')).toBeNull()
  expect(compileSafe('a', 'g')).toBeNull()
  expect(compileSafe('(', '')).toBeNull()
  expect(compileSafe('a', 'i')).not.toBeNull()
})

test('validateRecipe: text cut to the limits; a bad rule keeps the name with `none`, except in a refine', () => {
  expect(validateRecipe(GOOD)).toEqual(GOOD)
  // Trailing punctuation goes; one line.
  expect(validateRecipe({ ...GOOD, what: 'Run auth unit tests.' })?.what).toBe('Run auth unit tests')
  // name: cut to 2 words, 20 chars; what: cut to 6 words, 48 chars (at a word end).
  expect(validateRecipe({ ...GOOD, name: 'run the tests' })?.name).toBe('run')
  expect(validateRecipe({ ...GOOD, name: 'x'.repeat(25) })?.name).toBe('x'.repeat(20))
  expect(validateRecipe({ ...GOOD, what: 'Print 45 chunk pieces, one per second' })?.what).toBe('Print 45 chunk pieces')
  // The live case: 7 words cut to 6 would end "one per"; the comma cut gives "Process shard 2 rows".
  expect(validateRecipe({ ...GOOD, what: 'Process shard 2 rows, one per second' })?.what).toBe('Process shard 2 rows')
  // A comma that leaves 1 word is not used: a word-end cut, then no stop word at the end.
  expect(validateRecipe({ ...GOOD, what: 'Build, then run all of the tests' })?.what).toBe('Build, then run all')
  expect(validateRecipe({ ...GOOD, what: 'Count the rows one at a time now' })?.what).toBe('Count the rows one')
  expect(validateRecipe({ ...GOOD, what: 'Print the numbers from one to ten slowly' })?.what).toBe('Print the numbers from one')
  // A text within the limits is kept as given, even when it ends on a short word.
  expect(validateRecipe({ ...GOOD, what: 'Log in' })?.what).toBe('Log in')
  expect(validateRecipe({ ...GOOD, name: 'lint + unit tests' })?.name).toBe('lint')
  expect(validateRecipe({ ...GOOD, name: 'c++' })?.name).toBe('c++')
  expect(validateRecipe({ ...GOOD, what: 'Typecheck everything everywhere across all monorepo packages' })?.what).toBe(
    'Typecheck everything everywhere across all',
  )
  // Empty or not text: no recipe.
  expect(validateRecipe({ ...GOOD, what: '' })).toBeNull()
  expect(validateRecipe({ ...GOOD, name: 3 })).toBeNull()
  // A rule that fails the checks is never used: `none`, but the row is still named.
  expect(validateRecipe({ ...GOOD, progress: { kind: 'magic' } })?.progress).toEqual({ kind: 'none' })
  expect(validateRecipe({ ...GOOD, progress: { kind: 'percent', regex: '(a+)+' } })?.progress).toEqual({ kind: 'none' })
  // In a refine (with the output as sample) it must pass.
  expect(validateRecipe({ ...GOOD, progress: { kind: 'percent', regex: '(a+)+' } }, 'x 5%')).toBeNull()
  expect(validateRecipe({ ...GOOD, progress: { kind: 'none', regex: 'x' } })?.progress).toEqual({ kind: 'none' })
  expect(validateRecipe([])).toBeNull()
})

test('validateProgress: each kind needs its parts; regexes must be safe', () => {
  expect(validateProgress({ kind: 'fraction', regex: '(\\d+)/(\\d+)' })).toEqual({ kind: 'fraction', regex: '(\\d+)/(\\d+)' })
  expect(validateProgress({ kind: 'fraction' })).toBeNull()
  expect(validateProgress({ kind: 'percent', regex: '(a+)+' })).toBeNull()
  // counter: a whole total 1..10M, or a safe totalRegex.
  expect(validateProgress({ kind: 'counter', regex: '^ok', total: 120 })).toEqual({ kind: 'counter', regex: '^ok', total: 120 })
  expect(validateProgress({ kind: 'counter', regex: '^ok', total: 1.5 })).toBeNull()
  expect(validateProgress({ kind: 'counter', regex: '^ok', total: 0 })).toBeNull()
  expect(validateProgress({ kind: 'counter', regex: '^ok', totalRegex: '^running (\\d+)' })?.totalRegex).toBe('^running (\\d+)')
  expect(validateProgress({ kind: 'counter', regex: '^ok' })).toBeNull()
  // phases: 2..8 steps, labels of at most 3 words.
  const step = (n: number) => ({ match: `^step${n}`, label: `step ${n}` })
  expect(validateProgress({ kind: 'phases', phases: [step(1), step(2)] })?.phases).toHaveLength(2)
  expect(validateProgress({ kind: 'phases', phases: [step(1)] })).toBeNull()
  expect(validateProgress({ kind: 'phases', phases: Array.from({ length: 9 }, (_, i) => step(i)) })).toBeNull()
  expect(validateProgress({ kind: 'phases', phases: [step(1), { match: '^x', label: 'one two three four' }] })?.phases?.[1]?.label).toBe(
    'one two three',
  )
  expect(validateProgress({ kind: 'phases', phases: [step(1), { match: '(a*)*', label: 'x' }] })).toBeNull()
  // With a sample, the rule must read it.
  expect(validateProgress({ kind: 'fraction', regex: '(\\d+)/(\\d+)' }, 'no numbers here')).toBeNull()
  expect(validateProgress({ kind: 'fraction', regex: '(\\d+)/(\\d+)' }, 'did 3/4')).not.toBeNull()
  expect(validateProgress({ kind: 'fraction', regex: '(\\d+)/(\\d+)' }, 'did 5/4')).toBeNull()
})

test('measureProgress: fraction, percent, counter, phases', () => {
  const tail = 'start\nstep 3/12\nstep 4/12\n'
  const frac = measureProgress({ kind: 'fraction', regex: 'step (\\d+)/(\\d+)' }, tail)!
  expect(Math.round(frac.percent)).toBe(33)
  expect(detailOf(frac)).toBe('4/12')
  expect(measureProgress({ kind: 'percent', regex: '(\\d+)%' }, 'a 10%\nb 35%\n')?.percent).toBe(35)
  const count = measureProgress({ kind: 'counter', regex: '^item', total: 120 }, 'item 1\nitem 2\nitem 3\n')!
  expect(detailOf(count)).toBe('3/120')
  expect(count.percent).toBe(2.5)
  const phases = { kind: 'phases' as const, phases: [{ match: '^> build', label: 'build' }, { match: '^> test', label: 'test' }] }
  const seen = measureProgress(phases, '> build\nok\n> test\n')!
  expect(seen.percent).toBe(100)
  expect(detailOf(seen)).toBe('test')
  expect(measureProgress(phases, '> build\n')?.percent).toBe(50)
  expect(measureProgress(phases, 'nothing yet\n')).toBeNull()
  expect(measureProgress({ kind: 'none' }, 'step 3/12')).toBeNull()
})

test('recipeKey is the exact text; a long text gets a hash; fallbackLabel is the program', () => {
  expect(recipeKey('  make  units ')).toBe('make  units')
  expect(recipeKey('make units')).not.toBe(recipeKey('make  units'))
  const long = `echo ${'x'.repeat(1200)}`
  expect(recipeKey(long)).toMatch(/^echo x+#[0-9a-f]{8}$/)
  expect(recipeKey(long).length).toBe(1009)
  expect(recipeKey(`${long}y`)).not.toBe(recipeKey(long))
  expect(fallbackLabel('cd /x && /usr/bin/python3 -m pytest -q')).toEqual({ name: 'pytest', what: '' })
  expect(fallbackLabel('ls')).toEqual({ name: 'ls', what: '' })
  // A bare `exec` redirection is setup, never the name `>`.
  expect(fallbackLabel('exec > /dev/null 2>&1; sleep 45; echo finished')).toEqual({ name: 'sleep', what: '' })
  expect(fallbackLabel('>/tmp/log 2>&1 make all').name).toBe('make all')
  // The first command that is not setup, not the last one of the chain.
  expect(fallbackLabel('pgrep -fl app; echo "---"; cat brief.md; ls /tmp').name).toBe('pgrep')
  expect(fallbackLabel('S=/x; cd $S && FOO=1 timeout 60 npx playwright test').name).toBe('playwright test')
  // A word inside a script is never the name.
  expect(fallbackLabel("node -e \"const x = 1;\nconsole.log(x)\"").name).toBe('node')
  expect(fallbackLabel("python3 - <<'EOF'\nconst = 3\nprint(1)\nEOF").name).toBe('python3')
  expect(fallbackLabel("S=/t; cat > $S/a.mjs <<'EOF'\nconst d = 1;\nEOF\ncd $S && node a.mjs 2>&1 | tail -1").name).toBe('node')
  // Setup alone: its first program.
  expect(fallbackLabel("cat > a.txt <<'EOF'\nconst x\nEOF").name).toBe('cat')
  expect(fallbackLabel('cd /x').name).toBe('cd')
  expect(fallbackLabel('for i in 1 2; do echo $i; done')).toEqual({ name: 'loop', what: '' })
})

test('cache: store, LRU cap, failures wait a day, settle frees a refine after 3 misses', () => {
  let c: RecipeCache = storeRecipe({}, 'pytest -q', GOOD, { model: 'haiku', now: 10, refined: false })
  expect(c['pytest -q']).toMatchObject({ recipe: GOOD, refined: false, fails: 0, lastUsedAt: 10 })
  // A failure for a new command waits a day.
  c = storeFailure(c, 'deploy', { model: 'haiku', now: 20 })
  expect(c.deploy).toMatchObject({ recipe: null, fails: 1, retryAt: 20 + FAIL_RETRY_MS })
  // A failed refine of a held recipe keeps it and marks it refined.
  c = storeFailure(c, 'pytest -q', { model: 'haiku', now: 30 })
  expect(c['pytest -q']).toMatchObject({ recipe: GOOD, refined: true })
  // Runs whose output the rule never read: the third frees one more refine.
  for (let i = 0; i < MAX_FAILS - 1; i++) c = settleEntry(c, 'pytest -q', false, 40)
  expect(c['pytest -q']).toMatchObject({ fails: MAX_FAILS - 1, refined: true })
  c = settleEntry(c, 'pytest -q', false, 50)
  expect(c['pytest -q']).toMatchObject({ fails: 0, refined: false, recipe: GOOD })
  // The cap drops the least recently used.
  const big: RecipeCache = {}
  for (let i = 0; i < MAX_RECIPES + 5; i++) big[`cmd ${i}`] = { recipe: GOOD, model: 'haiku', learnedAt: 0, lastUsedAt: i, refined: false, fails: 0 }
  const pruned = pruneCache(big)
  expect(Object.keys(pruned)).toHaveLength(MAX_RECIPES)
  expect(pruned['cmd 0']).toBeUndefined()
  expect(pruned[`cmd ${MAX_RECIPES + 4}`]).toBeDefined()
})

test('cleanCache drops malformed entries; an unsafe rule is never kept', () => {
  const c = cleanCache({
    good: { recipe: GOOD, model: 'haiku', learnedAt: 1, lastUsedAt: 2, refined: true, fails: 0 },
    failed: { recipe: null, model: 'haiku', learnedAt: 1, lastUsedAt: 2, refined: false, fails: 2, retryAt: 9 },
    unsafe: { recipe: { ...GOOD, progress: { kind: 'percent', regex: '(a+)+' } } },
    nameless: { recipe: { ...GOOD, name: '' } },
    junk: 'x',
  })
  expect(Object.keys(c).sort()).toEqual(['failed', 'good', 'unsafe'])
  expect(c.unsafe?.recipe?.progress).toEqual({ kind: 'none' })
  expect(cleanCache(null)).toEqual({})
})

test('parseRecipe: fences and prose; a refine keeps the held name and what and must read the output', () => {
  expect(parseRecipe(`Here:\n\`\`\`json\n${JSON.stringify(GOOD)}\n\`\`\``)).toEqual(GOOD)
  expect(parseRecipe('no json')).toBeNull()
  const reply = JSON.stringify({ name: 'other', what: 'Other words', progress: { kind: 'fraction', regex: 'ok (\\d+)/(\\d+)' } })
  const refined = parseRecipe(reply, { recipe: GOOD, tail: 'ok 2/4\n' })
  expect(refined).toEqual({ name: 'pytest', what: 'Run auth unit tests', progress: { kind: 'fraction', regex: 'ok (\\d+)/(\\d+)' } })
  expect(parseRecipe(reply, { recipe: GOOD, tail: 'nothing\n' })).toBeNull()
  // No held recipe: the whole reply is taken.
  expect(parseRecipe(reply, { recipe: null, tail: 'ok 2/4\n' })?.name).toBe('other')
})

test('prompts: the command and folder; a refine adds the recipe and the last 40 lines', () => {
  expect(describePrompt('pytest -q', 'proj')).toBe('Command: pytest -q\nFolder: proj\nReply:')
  expect(describePrompt('ls', '')).toBe('Command: ls\nReply:')
  const tail = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n')
  const p = refinePrompt('pytest -q', 'proj', GOOD, tail)
  expect(p).toContain(`Current recipe: ${JSON.stringify(GOOD)}`)
  expect(p).toContain('Output:\nline 10\n')
  expect(p).not.toContain('line 9\n')
  expect(p.endsWith('line 49\nReply:')).toBe(true)
  expect(RECIPE_PROMPT).toContain('"kind": "fraction" | "percent" | "counter" | "phases" | "none"')
})

test('RECIPE_PROMPT states the what limit near its end, with good and bad examples', () => {
  const tail = RECIPE_PROMPT.slice(-400)
  expect(tail).toContain('6 words or fewer')
  expect(tail).toMatch(/Good: .*Bad: /s)
  // No example reply teaches a long what with a comma.
  expect(RECIPE_PROMPT).not.toMatch(/"what":"[^"]*,/)
})

test('fallback names: a loop is `loop` with words from its body', () => {
  expect(fallbackLabel('for i in 1 2 3; do echo "stripe $i step"; sleep 1; done')).toEqual({ name: 'loop', what: 'stripe step' })
  expect(fallbackLabel('for i in $(seq 1 60); do echo "stripe 2 step $i/60"; sleep 1; done')).toEqual({ name: 'loop', what: 'stripe step' })
  expect(fallbackLabel('while true; do curl -s "$URL"; sleep 5; done')).toEqual({ name: 'loop', what: 'curl' })
  expect(fallbackLabel('until [ -f ready ]; do sleep 1; done')).toEqual({ name: 'loop', what: '' })
  expect(fallbackLabel('for f in *.py; do python3 $f > /dev/null; done 2>&1 | tail -3')).toEqual({ name: 'loop', what: 'python3' })
  // A loop after setup is still the loop.
  expect(fallbackLabel('cd app && for t in a b; do npm test -- $t; done').name).toBe('loop')
})

test('fallback names: if, groups, chains, pipes and wrappers', () => {
  expect(fallbackLabel('if [ -f Makefile ]; then make build; else echo none; fi').name).toBe('make build')
  expect(fallbackLabel('{ cd app; cargo test --all; } 2>&1 | tee log').name).toBe('cargo test')
  expect(fallbackLabel('(cd web && npm run build)').name).toBe('npm build')
  expect(fallbackLabel('cd app && npm test')).toEqual({ name: 'npm test', what: '' })
  expect(fallbackLabel('export A=1; source .venv/bin/activate; set -e; pushd x; mkdir -p out && pytest -q').name).toBe('pytest')
  expect(fallbackLabel('echo start | python3 run.py').name).toBe('python3')
  expect(fallbackLabel('env FOO=1 BAR=2 sudo -u root nice -n 10 time nohup ./build.sh').name).toBe('build.sh')
  expect(fallbackLabel('timeout -k 5 60 xargs -n 1 -P 4 gzip').name).toBe('gzip')
  expect(fallbackLabel('VAR=1 exec command builtin git push origin main').name).toBe('git push')
  expect(fallbackLabel('uv run pytest tests').name).toBe('pytest')
  expect(fallbackLabel('mkdir -p out').name).toBe('mkdir')
  // A name is 1 or 2 words and at most 20 chars.
  expect(fallbackLabel('docker compose-with-a-long-name up').name).toBe('docker')
  expect(fallbackLabel('a-very-long-program-name-here --x').name).toBe('a-very-long-program-')
  for (const cmd of ['for i in 1 2; do make target-$i; done', 'cd a && b c d e', 'git log --oneline']) {
    const { name } = fallbackLabel(cmd)
    expect(name.length).toBeLessThanOrEqual(20)
    expect(name.split(' ').length).toBeLessThanOrEqual(2)
  }
})

test('capForPlan: the describe calls a day by plan', () => {
  const plan = (tier: string, type = '', billing = '') => ({ tier, type, billing })
  expect(capForPlan(plan('default_claude_max_20x', 'claude_max', 'stripe_subscription'))).toBe(20_000)
  expect(capForPlan(plan('default_claude_max_5x', 'claude_max'))).toBe(10_000)
  expect(capForPlan(plan('', 'claude_pro'))).toBe(1000)
  expect(capForPlan(plan('default_pro'))).toBe(1000)
  expect(capForPlan(plan('', 'claude_team'))).toBe(10_000)
  expect(capForPlan(plan('', 'claude_enterprise'))).toBe(10_000)
  expect(capForPlan(null)).toBe(10_000)
  expect(capForPlan(plan('', '', 'console_api'))).toBe(10_000)
  // `pro` is a whole segment, never a part of a word.
  expect(capForPlan(plan('default_production', 'claude_max'))).toBe(1000)
  expect(capForPlan(plan('promo_tier', 'claude_prototype'))).toBe(1000)
  expect(capForPlan(plan('', 'claude_something'))).toBe(1000)
})

test('planFieldsOf reads only the 3 plan fields; no oauthAccount is an API key', () => {
  const text = JSON.stringify({
    oauthAccount: { emailAddress: 'a@b.c', displayName: 'A', organizationRateLimitTier: 'default_claude_max_20x', organizationType: 'claude_max', billingType: 'stripe_subscription' },
    projects: { '/x': {} },
  })
  expect(planFieldsOf(text)).toEqual({ tier: 'default_claude_max_20x', type: 'claude_max', billing: 'stripe_subscription' })
  expect(planFieldsOf('{"projects":{}}')).toBeNull()
  expect(() => planFieldsOf('{bad')).toThrow()
})

test('storeNamespace: the env value, else test for a temp folder, else the user keys', () => {
  expect(storeNamespace({ root: '/Users/me/apps/cc-progress' })).toBe('')
  expect(storeNamespace({ root: '/private/tmp/claude-501/x/scratchpad/ccp' })).toBe('test')
  expect(storeNamespace({ root: '/tmp/ccp' })).toBe('test')
  expect(storeNamespace({ root: '/var/folders/ab/T/ccp' })).toBe('test')
  expect(storeNamespace({ root: '/scratch/ccp', tmpDir: '/scratch' })).toBe('test')
  expect(storeNamespace({ root: '/Users/me/apps/cc-progress', envNs: 'dev 1!' })).toBe('dev1')
  expect(storeNamespace({ root: '/Users/me/apps/cc-progress', envNs: '!!' })).toBe('test')
  expect(storeNamespace({ root: '/tmp/ccp', envNs: '  ' })).toBe('test')
})

const configDollar = (files: Record<string, string>, env: Record<string, string>, root = '/Users/me/cc-progress') => {
  let reads = 0
  const store = new Map<string, unknown>()
  const $ = {
    plugin: { name: 'cc-progress', root },
    env: { get: async (name: string) => env[name] },
    fs: {
      read: async (path: string) => {
        reads += 1
        const text = files[path]
        if (text === undefined) throw new Error('ENOENT')

        return text
      },
    },
    store: {
      get: async (k: string) => store.get(k),
      set: async (k: string, v: unknown) => void store.set(k, v),
      delete: async (k: string) => void store.delete(k),
      keys: async () => [...store.keys()],
    },
  }

  return { $: $ as never, store, reads: () => reads }
}

const MAX20 = JSON.stringify({ oauthAccount: { organizationRateLimitTier: 'default_claude_max_20x', organizationType: 'claude_max' } })

test('configureRecipes: the plan from CLAUDE_CONFIG_DIR or HOME, once an hour; the option wins; errors give 1000', async () => {
  resetRecipes()
  const home = configDollar({ '/h/.claude.json': MAX20 }, { HOME: '/h' })
  await configureRecipes(home.$, { dailyLimit: 0, now: 0 })
  expect(describeCap()).toBe(20_000)
  await configureRecipes(home.$, { dailyLimit: 0, now: 60_000 })
  expect(home.reads()).toBe(1)
  // The hour passed: read again; a failed read keeps the last good plan.
  const gone = configDollar({}, { HOME: '/h' })
  await configureRecipes(gone.$, { dailyLimit: 0, now: CAP_RECHECK_MS })
  expect(gone.reads()).toBe(1)
  expect(describeCap()).toBe(20_000)
  // The option overrides the plan, and the file is not read.
  await configureRecipes(gone.$, { dailyLimit: 50, now: 2 * CAP_RECHECK_MS })
  expect(describeCap()).toBe(50)
  expect(gone.reads()).toBe(1)

  resetRecipes()
  const dir = configDollar({ '/cfg/.claude.json': '{"projects":{}}', '/h/.claude.json': MAX20 }, { CLAUDE_CONFIG_DIR: '/cfg/', HOME: '/h' })
  await configureRecipes(dir.$, { dailyLimit: 0, now: 0 })
  expect(describeCap()).toBe(10_000)

  resetRecipes()
  const bad = configDollar({ '/h/.claude.json': '{oops' }, { HOME: '/h' })
  await expect(configureRecipes(bad.$, { dailyLimit: 0, now: 0 })).resolves.toBeUndefined()
  expect(describeCap()).toBe(1000)
  resetRecipes()
})

test('configureRecipes: a test copy uses its own store keys; the user copy keeps cmdRecipes', async () => {
  resetRecipes()
  const t = configDollar({}, { HOME: '/h' }, '/private/tmp/x/ccp')
  t.store.set('cmdRecipes', { 'make all': { recipe: GOOD, model: 'haiku', learnedAt: 1, lastUsedAt: 1, refined: false, fails: 0 } })
  t.store.set('cmdRecipeCalls', { day: 0, describe: 999, refine: 0 })
  await configureRecipes(t.$, { dailyLimit: 0, now: 0 })
  expect(recipeNamespace()).toBe('test')
  // The user's cached recipe is not seen, and a learned one goes to the test keys.
  expect(await cachedRecipe(t.$, 'make all', 0)).toBeNull()
  const model = { complete: async () => ({ isAnswered: true, text: JSON.stringify(GOOD), usage: null }) }
  const state = { get: async () => undefined, set: async () => undefined, update: async () => undefined }
  const learned = await learnRecipe({ ...(t.$ as object), model, state } as never, 'npm test', { model: 'haiku', folder: 'x', now: 0 })
  expect(learned.outcome).toBe('stored')
  expect(Object.keys((t.store.get('test:cmdRecipes') ?? {}) as object)).toEqual(['npm test'])
  expect(t.store.get('test:cmdRecipeCalls')).toMatchObject({ describe: 1 })
  expect(t.store.get('cmdRecipeCalls')).toEqual({ day: 0, describe: 999, refine: 0 })
  expect(Object.keys(t.store.get('cmdRecipes') as object)).toEqual(['make all'])

  resetRecipes()
  const u = configDollar({}, { HOME: '/h' })
  await configureRecipes(u.$, { dailyLimit: 0, now: 0 })
  expect(recipeNamespace()).toBe('')
  resetRecipes()
})
