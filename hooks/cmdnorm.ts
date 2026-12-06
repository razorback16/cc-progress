// Pure command-text helpers shared by cmdbars.ts and patterns.ts: ANSI
// stripping, output lines, and the command normalization behind history and
// pattern keys. No `$` here.
import { oneLine } from './format'

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g

export const stripAnsi = (text: string): string => text.replace(ANSI, '')

/** The non-empty lines of `tail`, `\r` and `\n` both ending a line, oldest first. */
export const linesOf = (tail: string): string[] =>
  stripAnsi(tail)
    .split(/[\r\n]+/)
    .map(line => line.trim())
    .filter(line => line.length > 0)

/** The last non-empty output line (ANSI removed, `\r` progress redraws split), trimmed. */
export const lastLine = (tail: string): string => linesOf(tail).at(-1) ?? ''

const WRAPPERS = new Set(['sudo', 'env', 'rtk', 'nohup', 'time', 'command', 'exec', 'nice'])

const OPENERS = new Set(['for', 'while', 'until', 'if', 'case', 'select'])
/** After these keywords a command follows (so `done`/`fi` can close). */
const CMD_AFTER = new Set(['while', 'until', 'if', 'elif', 'do', 'then', 'else'])
const CLOSERS: Record<string, string> = { done: 'k', fi: 'k', esac: 'k' }
/** First words of a shell compound command (history keys are not pooled for them). */
const COMPOUND_START = new Set([...OPENERS, '{', '(', 'function'])

/**
 * Splits at the unquoted `&&`, `||`, `;`, newline (or `|` when `pipes`), but
 * only at nesting depth 0: a `for/while/until/if/case/select ... done/fi/esac`
 * block, a `{ ...; }` group and a `( ... )` or `$( ... )` stay in one piece.
 */
const splitTop = (cmd: string, pipes: boolean): string[] => {
  const parts: string[] = []
  let cur = ''
  let quote: string | null = null
  // k = keyword block, b = brace group, p = parenthesis
  const stack: string[] = []
  let expectCmd = true
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] as string
    if (quote !== null) {
      cur += c
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"') cur += cmd[++i] ?? ''
      continue
    }
    if (c === '"' || c === "'") {
      quote = c
      cur += c
      expectCmd = false
      continue
    }
    if (c === '\\') {
      cur += c + (cmd[++i] ?? '')
      expectCmd = false
      continue
    }
    if (/\s/.test(c) && c !== '\n') {
      cur += c
      continue
    }
    const two = cmd.slice(i, i + 2)
    const isSep = two === '&&' || two === '||' || c === ';' || c === '\n' || (pipes && c === '|')
    if (isSep || c === '|') {
      const len = two === '&&' || two === '||' ? 2 : 1
      if (isSep && stack.length === 0) {
        parts.push(cur)
        cur = ''
      } else {
        cur += cmd.slice(i, i + len)
      }
      i += len - 1
      expectCmd = true
      continue
    }
    if (c === '(') {
      stack.push('p')
      cur += c
      expectCmd = true
      continue
    }
    if (c === ')') {
      if (stack.at(-1) === 'p') stack.pop()
      cur += c
      expectCmd = false
      continue
    }
    const atWordStart = i === 0 || /[\s;&|(){}]/.test(cmd[i - 1] as string)
    if (atWordStart) {
      const m = /^([A-Za-z_]+|[{}])(?=[\s;&|()]|$)/.exec(cmd.slice(i))
      if (m !== null) {
        const word = m[1] as string
        if (expectCmd && OPENERS.has(word)) {
          stack.push('k')
          expectCmd = CMD_AFTER.has(word)
        } else if (expectCmd && word === '{') {
          stack.push('b')
        } else if (word === '}' && expectCmd && stack.at(-1) === 'b') {
          stack.pop()
          expectCmd = false
        } else if (expectCmd && word in CLOSERS && stack.at(-1) === 'k') {
          stack.pop()
          expectCmd = false
        } else {
          expectCmd = expectCmd && CMD_AFTER.has(word)
        }
        cur += word
        i += word.length - 1
        continue
      }
      expectCmd = false
    }
    cur += c
  }
  parts.push(cur)

  return parts.map(p => p.trim()).filter(p => p.length > 0)
}

/**
 * The command that decides the run, for history keys and labels: the last
 * command of a `&&` / `;` chain (so `cd x && npm test` is `npm test`), its
 * first pipe stage, with leading `VAR=x`, `sudo`, `env`, `rtk`, `nohup`,
 * `time` and `timeout N` removed. Whitespace is collapsed.
 */
export function normalizeCommand(cmd: string): string {
  const chain = splitTop(cmd, false)
  const last = chain.at(-1) ?? ''
  const stage = splitTop(last, true)[0] ?? ''
  const words = oneLine(stage).split(' ').filter(w => w.length > 0)
  let i = 0
  while (i < words.length) {
    const w = words[i] as string
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++
    } else if (WRAPPERS.has(w)) {
      i++
      // sudo -u root / env -i : drop the flags that follow
      while (i < words.length && /^-/.test(words[i] as string)) i++
    } else if (w === 'timeout') {
      i++
      // flags (-k 5 -s KILL) and the duration, which are all numbers or flags
      while (
        i < words.length &&
        (/^-/.test(words[i] as string) || /^\d+(\.\d+)?[smhd]?$/.test(words[i] as string))
      ) {
        i++
      }
    } else {
      break
    }
  }

  return words.slice(i).join(' ')
}

/** The words of one pipe stage with leading `VAR=x`, wrappers and `timeout N` removed. */
const commandWords = (stage: string): string[] => {
  const words = oneLine(stage).split(' ').filter(w => w.length > 0)
  let i = 0
  while (i < words.length) {
    const w = words[i] as string
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++
    } else if (WRAPPERS.has(w)) {
      i++
      while (i < words.length && /^-/.test(words[i] as string)) i++
    } else if (w === 'timeout') {
      i++
      while (
        i < words.length &&
        (/^-/.test(words[i] as string) || /^\d+(\.\d+)?[smhd]?$/.test(words[i] as string))
      ) {
        i++
      }
    } else {
      break
    }
  }

  return words.slice(i)
}

/**
 * `cmd` without the bodies of its here-documents: the lines after a
 * `<<WORD` (or `<<'WORD'`, `<<-WORD`) up to the line that is WORD. The
 * `<<WORD` itself stays on its line.
 */
export function stripHeredocs(cmd: string): string {
  const out: string[] = []
  let end: string | null = null
  for (const line of cmd.split('\n')) {
    if (end !== null) {
      if (line.trim() === end) end = null
      continue
    }
    out.push(line)
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line.replace(/'[^']*'|"[^"]*"/g, q => (q.includes('<<') ? '' : q)))
    if (m !== null) end = m[2] as string
  }

  return out.join('\n')
}

/** A redirection word: `>`, `2>&1`, `>/dev/null`, `<in`, `&>log`. */
const REDIRECT = /^(\d*[<>]|&>)/

/**
 * The words with the leading redirections left out (`exec > log 2>&1` is
 * nothing after commandWords drops `exec`). A bare operator takes the next
 * word as its target.
 */
const dropRedirects = (words: string[]): string[] => {
  let i = 0
  while (i < words.length && REDIRECT.test(words[i] as string)) {
    const bare = /^(\d*[<>]+|&>>?)$/.test(words[i] as string)
    i += bare ? 2 : 1
  }

  return words.slice(i)
}

/** First words that only set up the run (a folder, a variable, a message, a test). */
const SETUP = new Set([
  'cd',
  'pushd',
  'popd',
  'export',
  'set',
  'unset',
  'source',
  '.',
  'echo',
  'printf',
  'true',
  'false',
  ':',
  'mkdir',
  'trap',
  'umask',
  'ulimit',
  'shopt',
  '[',
  '[[',
  'test',
])

/** Words before the real program (a name never starts with them). */
const NAME_WRAPPERS = new Set(['sudo', 'env', 'rtk', 'nohup', 'time', 'command', 'builtin', 'exec', 'nice', 'timeout', 'xargs'])

/** The flags of a wrapper that take the next word as their value. */
const FLAG_VALUES: Record<string, ReadonlySet<string>> = {
  sudo: new Set(['-u', '-g', '-C', '-D', '-h', '-p', '-U', '-r', '-t']),
  env: new Set(['-u', '-C', '-S']),
  nice: new Set(['-n']),
  timeout: new Set(['-k', '-s']),
  xargs: new Set(['-n', '-P', '-I', '-L', '-s', '-d', '-E', '-a']),
}

/** Tools whose first word after them says what they do (`npm test`, `git push`). */
const SUBCOMMAND_TOOLS = new Set([
  'npm',
  'yarn',
  'pnpm',
  'bun',
  'deno',
  'git',
  'cargo',
  'go',
  'docker',
  'kubectl',
  'make',
  'pip',
  'pip3',
  'uv',
  'poetry',
  'gradle',
  'gradlew',
  'mvn',
  'dotnet',
  'swift',
  'brew',
  'terraform',
  'helm',
  'bundle',
  'rake',
  'mix',
  'flutter',
  'gh',
  'playwright',
  'prisma',
  'nx',
  'turbo',
  'wrangler',
  'vercel',
  'firebase',
  'expo',
  'eas',
  'claude',
])

/** Tools that run another program: the name is that program (`npx playwright test`). */
const RUNNERS = new Set(['npx', 'bunx', 'pnpx', 'uvx'])

/** Words that say nothing about a loop's work (keywords, messages, waits, numbers). */
const LOOP_NOISE = new Set([
  'do',
  'done',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'while',
  'until',
  'in',
  'case',
  'esac',
  'select',
  'function',
  'return',
  'break',
  'continue',
  'echo',
  'printf',
  'sleep',
  'true',
  'false',
  'seq',
  'test',
  'read',
  'local',
  'let',
  'shift',
  'wait',
  'exit',
  'cd',
  'export',
  'set',
  'unset',
  'eval',
  'dev',
  'null',
])

const MAX_FALLBACK_NAME = 20
const MAX_FALLBACK_WHAT = 48
const MAX_LOOP_WORDS = 3
const MAX_DEPTH = 4

/** The words of one stage with leading `VAR=x` and wrappers (with their flags and values) left out. */
const nameWords = (stage: string): string[] => {
  const words = oneLine(stage).split(' ').filter(w => w.length > 0)
  let i = 0
  while (i < words.length) {
    const w = words[i] as string
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) {
      i++
      continue
    }
    if (!NAME_WRAPPERS.has(w)) break
    i++
    const values = FLAG_VALUES[w]
    while (i < words.length) {
      const next = words[i] as string
      if (/^-/.test(next)) {
        i += values?.has(next) === true ? 2 : 1
      } else if (w === 'env' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(next)) {
        i++
      } else if (w === 'timeout' && /^\d+(\.\d+)?[smhd]?$/.test(next)) {
        // the duration
        i++
        break
      } else {
        break
      }
    }
  }

  return words.slice(i)
}

/** A plain word that can join a name (`test`, `build:prod`), not a path, flag or value. */
const isPlainWord = (w: string | undefined): w is string => w !== undefined && /^[A-Za-z][A-Za-z0-9:_-]*$/.test(w)

/** One or two words, at most 20 chars: the second word goes first, then the name is cut. */
const fitName = (program: string, sub?: string): string => {
  const two = sub === undefined ? program : `${program} ${sub}`
  if (two.length <= MAX_FALLBACK_NAME) return two

  return program.slice(0, MAX_FALLBACK_NAME)
}

/** The name of one simple command from its words (no setup check here). */
const simpleName = (words: string[]): string => {
  const head = words[0] as string
  const program = head.split('/').filter(w => w !== '').at(-1) ?? head
  const args = words.slice(1)
  // `python3 -m pytest` runs pytest.
  if (/^python[0-9.]*$/.test(program) && args[0] === '-m' && isPlainWord(args[1]?.split('.')[0])) {
    return fitName(args[1]?.split('.')[0] as string)
  }
  if (RUNNERS.has(program) && args.length > 0) return simpleName(args.filter((w, i) => i > 0 || !/^-/.test(w)))
  if (SUBCOMMAND_TOOLS.has(program)) {
    // `npm run build` says `npm build`; `uv run pytest` runs pytest.
    const isRun = args[0] === 'run' || args[0] === 'run-script'
    if (isRun && (program === 'uv' || program === 'poetry') && args.length > 1) return simpleName(args.slice(1))
    const sub = isRun ? args[1] : args[0]

    return fitName(program, isPlainWord(sub) ? sub : undefined)
  }

  return fitName(program)
}

/**
 * Up to 3 short words from a loop body that say what it works on: `$vars`,
 * quotes, numbers, paths, flags and shell words (`echo`, `sleep`, `do`) are
 * left out. `echo "stripe $i step"; sleep 1` gives `stripe step`.
 */
export function loopWords(body: string): string {
  const text = stripHeredocs(body).replace(
    /\$\{[^}]*\}|\$\([^)]*\)|`[^`]*`|\$[A-Za-z_][A-Za-z0-9_]*|\$[0-9@#?*!$-]/g,
    ' ',
  )
  const seen = new Set<string>()
  const out: string[] = []
  for (const token of text.split(/[\s;&|()<>{}"'=,]+/)) {
    const key = token.toLowerCase()
    if (!/^[A-Za-z][A-Za-z0-9_-]+$/.test(token) || LOOP_NOISE.has(key) || seen.has(key)) continue
    seen.add(key)
    out.push(token)
    if (out.length >= MAX_LOOP_WORDS) break
  }

  return out.join(' ').slice(0, MAX_FALLBACK_WHAT).trim()
}

/** A name found in a command: `setup` when it only prepares the run. */
type Found = { name: string; what: string; setup: boolean }

/** The text inside a `if … fi`: its keywords become separators. */
const ifInner = (t: string): string => {
  const end = t.search(/\bfi\b(?![\s\S]*\bfi\b)/)
  const body = t.slice(2, end < 0 ? t.length : end)

  return body.replace(/(^|[;\n&|]\s*)(then|else|elif)(?=\s)/g, '$1;')
}

/** The name of one pipe stage: a loop, an `if`, a group, or a simple command. */
function stageName(stage: string, depth: number): Found | null {
  const t = stage.trim()
  if (depth < MAX_DEPTH) {
    if (/^(for|while|until|select)\b/.test(t)) {
      const body = /[;\n]\s*do\b([\s\S]*)\bdone\b/.exec(t)?.[1] ?? ''

      return { name: 'loop', what: loopWords(body), setup: false }
    }
    if (/^if\b/.test(t)) return chainName(ifInner(t), depth + 1) ?? { name: 'if', what: '', setup: true }
    const group = t.startsWith('{') ? t.lastIndexOf('}') : t.startsWith('(') && !t.startsWith('((') ? t.lastIndexOf(')') : -1
    if (group > 0) return chainName(t.slice(1, group), depth + 1)
  }
  const words = dropRedirects(nameWords(t))
  if (words.length === 0) return null
  const program = (words[0] as string).split('/').filter(w => w !== '').at(-1) ?? (words[0] as string)
  const writesFile = (program === 'cat' || program === 'tee') && /<<|>/.test(t)

  return { name: simpleName(words), what: '', setup: SETUP.has(program) || writesFile }
}

/** The first stage of the chain that is not setup; else the first one. */
function chainName(text: string, depth: number): Found | null {
  let first: Found | null = null
  for (const stage of splitTop(text, true)) {
    const found = stageName(stage, depth)
    if (found === null) continue
    first ??= found
    if (!found.setup) return found
  }

  return first
}

/**
 * A row's name before (or without) its recipe, 1 or 2 words of at most 20
 * chars, and a short what (only a loop has one):
 * - setup (`cd`, `export`, `VAR=x`, `source`, `set`, `mkdir`, `echo`, a
 *   `cat` or `tee` that writes a file) and wrappers (`env`, `sudo`, `time`,
 *   `nohup`, `nice`, `timeout N`, `xargs`, `exec`, `command`, `builtin`)
 *   are skipped: `cd app && npm test` is `npm test`;
 * - a `for/while/until` loop is `loop`, its what a few words of its body;
 * - an `if`, `{ … }` or `( … )` is the first real command inside;
 * - a tool with subcommands keeps one (`git push`), `python -m X` and
 *   `npx X` are X, a path is its last part.
 * Here-document bodies are skipped, so a word inside a script is never the
 * name. A chain of setup alone gives its first program.
 */
export function commandName(cmd: string): { name: string; what: string } {
  const found = chainName(stripHeredocs(cmd), 0)

  return { name: found?.name ?? '', what: found?.what ?? '' }
}

/** The history key of a command: its normalized form, at most 120 characters. */
export const commandKey = (cmd: string): string => normalizeCommand(cmd).slice(0, 120)

/** The first two words of a key (the family a look-alike command shares). */
export const firstTwoWords = (key: string): string => key.split(' ').slice(0, 2).join(' ')

/** True when the key starts a shell compound (for/while/if, `{`, `(`, function). */
export const isCompoundKey = (key: string): boolean => COMPOUND_START.has(key.split(' ')[0] as string)
