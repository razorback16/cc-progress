# cc-progress

A live progress dashboard for long Claude Code tasks. The mod adds a pane beside the chat that shows what each agent does, what is complete, how much time and usage remain, and when the task will finish.

- **Live stats** update every second from engine data. They cost nothing.
- **A progress view** updates at a cadence. A small model call (haiku, sonnet or opus) reads a snapshot of the session and writes typed widgets (headline, phase, percent, checklist, timeline, callouts). The pane draws them.
- **Command rows** show each running Bash command: a short name, what it does, and its time (percent, time left, elapsed).

<!-- Screenshot placeholders: add docs/screenshot-dock.png (the pane docked on the right in the fullscreen layout) and docs/screenshot-final.png (the final summary), then link them here. -->

## Features

**Each fact in one card.** The pane never shows the same fact twice. The Session card has the goal, the headline, elapsed time, ETA, cost, context, limits, tokens, files and the tool-call count. The Commands card has every shell command, its name, what it does and its time. The Team card has each agent's status, task, elapsed time and tokens. The model's widgets add only what these cards do not show.

**Session card (live, each second)**

- Goal, the model's headline (one line), and the progress percent bar with the phase on the same line. The phase is not shown while the Plan card shows an active step, or when it says the same as the meter label (`done`) or the headline. In a final view the title is `Complete`
- Elapsed time, and an ETA (a blend of the task-list completion rate and the model estimate)
- Session cost in USD, and the context window fill
- 5-hour and 7-day usage limits on one line, with the reset countdowns and a projection to the 5-hour limit
- Tokens: total, burn rate per minute and a sparkline
- Files changed, with added and removed lines, and the tracker's own cost (calls, USD) on the same line
- Tool-call activity and errors
- The card is kept tight (8 lines) and its height does not change during a run, so the generated cards get the most rows

**Team card** (always shown)

- One line per agent: `● <name>  <task>` and, dim on the right, its elapsed time and tokens (`0:42 · 41k`). The dot colour is the status. A done agent shows `✓ <name>  <task>  <run time>`, dim (`✗` when it failed). The `main` row has no elapsed time (the Session card has it), and shows its tokens only when subagents exist
- The task text says what the agent works on. It is never a shell command, a command's recipe name or what (the Commands card shows them), the agent's name again, or the headline. The source, in this order: the model's text for the agent; the Agent call's description, when it is more than the name; while the agent runs, its current tool when no other card shows it (`Edit hooks/render.tsx`, `Search for "token"`, `Fetch example.com`, `Start a subagent`; never Bash); its last finished job (a leading `Completed.` is dropped, and a done agent shows no last job in a final view with a summary, because the summary's done list has the results); else nothing
- The rows (which agents, and their status) always come from the live agent data, so the list matches what really runs. A new subagent shows at the next draw, not at the next model view. The order is: running, then waiting, then idle, then done or failed. `main` shows while it works, or when it is the only agent. A subagent whose name is not known yet shows its type, not its id
- The tracker model's `agents` widget only gives the text of each row. The mod matches a model item to a live agent by its id, else by a name that only one live agent has. When there is no match, or the model's status for the agent is not the live status, the row uses the next source in the list above. An agent that is not in the live data is not shown. With only `main`, the card is one line
- The card keeps one height during a run: one line for each known agent, at most 6 (more agents show as `+N more`). It is made shorter only when the pane is too short
- There is no separate live Agents card: the Team card is the agent list

**Generated widgets** (from the tracker model, at the cadence)

- `agents` (the text of the Team card rows), `checklist`, `progress`, `timeline`, `callout` (info, win, warn, risk), `kv` and `summary`
- Before it draws them, the mod removes what another card shows: a `kv` item for elapsed time, tokens, cost, files, tool calls or agents (the Session and Team cards have them), and a callout that says the headline, the phase or a checklist step again. In a final view, the summary's done list replaces the checklist, the summary card is titled `Summary`, and its one-line text is not shown (the headline is the verdict)
- The pane gives all the rows below the Session, Commands and Team cards to these widgets, in the model's order. The model's `agents` widget goes into the Team card, so it is not shown a second time. A widget that does not fit is made shorter when it is a list (`agents`, `checklist`, `timeline`): it keeps its title and the items that fit, then a `+N more` line. A checklist keeps its active step in view, a timeline its newest items. A widget that cannot be made shorter is left out, and the widgets after it still get the rows that are left
- Each card the model wrote shows a small dim refresh timer on the right of its title line: a pie that fills as the cadence goes by (`○ ◔ ◑ ◕`) and the time to the next view, for example `◔ 42s`. It shows `↻` while a model call runs and `● due` when the next view is due. It shows nothing when the tracker is stopped or the view is final. When the title line is too narrow, the timer is not shown. The Team card shows the timer only when a row that it shows has the model's text. The Session card and the Commands card have no timer. The footer says `next in …` only when no card shows a timer, and it does not say `final` (the Session card's title says `Complete`)
- The mod validates the reply: it drops unknown widgets and clamps lists and text. A bad reply keeps the last good view

**Commands card** (live, each second, always shown)

- One line for each running Bash command, from any agent. There is no bar. The row shows a short name and what the command does (from its recipe, see below), not the raw command text. The time text is at the right edge, dim (the percent is in color): `▸ pytest  Run auth unit tests      42% · ~1m left · 0:31`
- The time text:
  - progress known (from the recipe or the output): the percent, the time left, the elapsed time. The time left comes from the rate so far, elapsed × (100 − p) / p, and shows only when p is 5% or more and 3 s have passed; else `42% · 0:31`
  - only a history estimate: `~17s left · 0:01`. Past the estimate, only the elapsed time shows
  - nothing known: the elapsed time only, `0:31`
- Before the recipe arrives, or with `commandModel` set to `off`, the name (1 or 2 words, at most 20 characters) comes from the command text:
  - The first command of a chain or pipe that is not setup is used. Setup is `cd`, `VAR=x`, `export`, `source`, `set`, `pushd`, `true`, `mkdir`, `echo`, a test (`[ … ]`), and a `cat` or `tee` that writes a file. Wrappers are skipped: `env`, `sudo`, `time`, `nohup`, `nice`, `timeout N`, `xargs`, `exec`, `command`, `builtin`. So `cd app && npm test` is `npm test`
  - A tool with subcommands keeps its subcommand (`git push`, `npm build` for `npm run build`). `python3 -m pytest`, `npx playwright test` and `uv run pytest` give the program they run. A path gives its last part
  - A `for`, `while` or `until` loop is `loop`. Its what is up to 3 words from the loop body, without `$vars`, quotes, numbers, paths and shell words: `for i in 1 2 3; do echo "stripe $i step"; sleep 1; done` is `loop · stripe step`
  - An `if … fi`, `{ … }` or `( … )` gives the first real command inside it
  - Here-document bodies are skipped, so a word in a script is never the name. For example `node` for `cat > a.mjs <<'EOF' … EOF; node a.mjs`
- Each row is one line. `what` gets all the free width and is cut with `…` only at the real edge (it is dropped under 3 columns), then the name is cut. On a narrow line the time text gets shorter: first without the time left, then only the percent (or the elapsed time)
- Rows show no agent names or ids
- A row that printed nothing for 30 s is dim
- When fewer than `maxCommandRows` commands run, the free lines show the most recent finished commands of this run (newest first, dim): `✓` done or `✗` failed (with the exit code when it is known), name, what, the duration and the time since the end, for example `✓ pytest  Run auth unit tests · 42s · 3m ago`. `◦ … ended` is a command that stopped before the mod saw its result. Before the first command, the card shows `No commands yet`
- A fast command is logged too: when its recipe arrives after the command ended, the finished line gets the name and what
- The card always has the same height: its title line and `maxCommandRows` lines. Free lines stay blank at the end. When more commands run than the card shows, the title says so (`5 running · +2`)
- Progress source, in this order: the command's recipe (see below); a parsed `NN%`, `n/m` or `n of m` in the output; an estimate from the history of the same command (the median of its last 7 runs); else the elapsed time only
- A row leaves the running list when its command ends. The mod also removes a row that lost its end, and logs it as `◦ … ended`:
  - when the shell that runs its command has stopped. The mod finds the shell's pid by its `eval '<command>'` argument: from the process that has the row's output file open for writing (`lsof`, any fd), else from `ps -A`. It keeps the pid on the row and checks it with `ps -p` each 10 s. The row ends 3 s after the pid is gone. A command that sends its own output to a different file stays while its shell runs
  - when no shell was ever found for it, no process has its output file open for writing, it printed nothing for 20 s, and it is 2 min old or more. This check is used only after `lsof` has shown a writer once on this machine (store key `cmdLsofOk`). A process that only reads the file is not a writer
  - a foreground row: when it passed the engine's time limit for the command (its `timeout`, else `BASH_DEFAULT_TIMEOUT_MS` or 2 min, at most `BASH_MAX_TIMEOUT_MS` or 10 min) by 1 min, unless a process was seen running it in the last 20 s
  - a background row that printed nothing for 10 min, unless a process still runs it
- After a reload of the mod, rows that have no recipe yet get their recipe call again (or the cached recipe)
- The title count (`N running`) counts the rows in the running list
- Output source: Claude Code writes the output of each foreground command to a file in the session's tasks folder. Commands from the main agent and from subagents write to the same folder. When more than one command runs, the mod finds the file of each command from the process that writes it (`lsof` and `ps`, at most once each 2 s): the shell's arguments contain the command text. Where `lsof` is not available, the mod pairs commands and files by their start times

### Command recipes

When a command starts, the mod asks a small model (`commandModel`, default `haiku`, at low effort) for a recipe for that exact command text. The call does not block the command. A recipe is JSON data that the mod checks and applies itself. The mod never runs it.

```json
{
  "name": "pytest",
  "what": "Run auth unit tests",
  "progress": { "kind": "percent", "regex": "\\[\\s*(\\d{1,3})%\\]" }
}
```

- `name`: 1 or 2 words, 20 characters or less. `what`: 6 words or less, 48 characters or less. A longer text is cut to these limits at a word end, then at its last comma when that leaves 2 words or more. A cut text never ends on a short joining word (of, per, to, the, a, and, in, for, with, on, by, and some more) or on `+` or `&`. For example, "Process shard 2 rows, one per second" becomes "Process shard 2 rows". An empty `name` or `what` makes the reply invalid
- `progress.kind`: `fraction` (a regex with two groups, `n/m`), `percent` (one group, 0 to 100), `counter` (lines that match the regex, divided by `total` or by a number that `totalRegex` reads), `phases` (2 to 8 steps of `{match, label}`, labels of 3 words or less; the furthest step seen gives the percent and the label) or `none`
- The mod never uses a progress rule that does not obey these rules. Each regex must be 200 characters or less, compile, have no nested quantifier, and use only the `i` and `m` flags. In a first reply, a bad rule becomes `none`, so the row still gets its name and what. In a refine reply, a bad rule makes the reply invalid. At run time the mod reads only the last 4 KB of output, one line at a time, with each line cut to 500 characters
- The system prompt is the `RECIPE_PROMPT` constant in `hooks/recipes.ts`. The call uses `$.model.complete` like the tracker, with at most 500 output tokens. Its cost is part of the tracker cost

Cache and limits:

- Recipes are kept in the plugin store (key `cmdRecipes`) for all your projects. A test copy of the mod uses its own keys (`test:cmdRecipes`, `test:cmdRecipeCalls`), so it does not use your cache or your daily calls. A copy is a test copy when its folder is in a temp folder (`/tmp`, `/private/tmp`, `/var/folders`, `$TMPDIR`), or when the `CC_PROGRESS_STORE_NS` variable is set (its value is the prefix) The key is the exact command text (trimmed; a text longer than 1000 characters is cut and gets a hash). The store keeps 500 recipes at most and removes the least recently used first
- The same command text does not get a second call. A text is asked once in each session at most, with 3 calls in flight at most. The calls each day depend on your plan: Max 20x 20000, Max 5x 10000, Team, Enterprise and API key 10000, Pro 1000, and 1000 when the plan is not known. The mod reads only the plan fields (`organizationRateLimitTier`, `organizationType`, `billingType`) of `oauthAccount` in your `.claude.json` (in `CLAUDE_CONFIG_DIR`, else your home folder). It does not keep, log or show any other field. It reads the plan again at most once an hour. The `recipeDailyLimit` option, when above 0, is used instead
- A reply that is not a valid recipe is kept as a failure: the mod tries again after 1 day, and stops after 3 failures. A call with no answer (an api error or a timeout) keeps nothing, so a later session asks again
- Refine: when a running command's recipe reads nothing (or the generic parser shows the same value for 20 s while the output grows), after 8 s and 3 output lines, the mod makes one refine call with the last 40 output lines. The new rule must read that output. It keeps the recipe's name and what. One refine call in flight, at most one each 20 s and 30 each day, one for each run, and one for each recipe. A recipe whose rule then misses during 3 runs can get one more refine
- Earlier versions kept learned patterns in `cmdPatterns`. The mod deletes that key; it does not use it

## Install

In Claude Code:

```
/plugin install cc-progress --marketplace razorback16/cc-progress
```

From a shell:

```sh
claude plugin install cc-progress --marketplace razorback16/cc-progress
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `razorback16/cc-progress`, then Add plugin.

For development, load the folder directly:

```sh
claude --plugin-dir /path/to/cc-progress
```

## Configuration

Set these values in `/plugin` (the plugin's options) or with `claude plugin install --config key=value`.

| Option | Default | Values | What it does |
|---|---|---|---|
| `model` | `sonnet` | `haiku`, `sonnet`, `opus` | The model that writes the progress view |
| `cadenceSeconds` | `60` | 15 or more | Seconds between tracker updates. An update is skipped when nothing changed |
| `trigger` | `tool` | `tool`, `auto`, `both` | How the tracker starts (see Usage) |
| `paneColumns` | `56` | 24 to 120 | The pane width in compact mode |
| `maxCommandRows` | `3` | 1 to 10 | The number of command lines in the Commands card (its fixed height); more running commands show as `+N` in its title |
| `progressHint` | `true` | `true`, `false` | Adds a prompt section that asks the model to keep command progress visible |
| `commandModel` | `haiku` | `haiku`, `sonnet`, `opus`, `off` | The model that writes the name, what and progress rule of each new command (see Command recipes). `off` makes no calls: rows show the program the command runs and the generic progress parser |
| `recipeDailyLimit` | `0` | `0` or more | The most command recipe calls each day. `0`: by your plan (see Command recipes). A number above 0 is used instead |

## Usage

### Tools for the model

The mod gives the model three tools. A prompt section tells the model when to use them (when `trigger` is `tool` or `both`).

| Tool | What it does |
|---|---|
| `start_tracker({ goal, plan?, cadenceSeconds?, model? })` | Opens the pane and starts the timers. The model calls it at the start of a multi-step task that takes more than about 3 minutes or uses subagents. If the tracker runs, it changes the goal, plan, cadence and model, and opens the pane again. Only the main loop can start the tracker: a call from a subagent gets a refusal and changes nothing |
| `update_tracker({ goal?, cadenceSeconds?, model?, note? })` | Changes the settings, or adds a note for the tracker |
| `stop_tracker({ summary? })` | Writes one final summary (unless `summary` is `false`), then stops the timers. The pane stays open |

The model calls them as `mcp__cc-progress__start_tracker` and so on.

A new run keeps the open tasks of the task list and removes the completed ones, so the ETA and the task percent count only the work of this run.

### Trigger modes

- `tool` (default): the model starts the tracker with `start_tracker`.
- `auto`: the tracker starts at the first `Agent` call, or when the task list has 3 or more open items. The goal is your latest prompt. An auto run stops by itself (with the final summary) when the main loop answers and no subagent or background command still runs. After a stop, auto mode waits for your next prompt before it can start again. Engine messages (for example a background task's notification) do not count as a prompt.
- `both`: either one. Only a run that auto mode started stops by itself. A run that the model or `/progress` started stops with `stop_tracker` or `/progress stop`.

### The `/progress` command

| Command | What it does |
|---|---|
| `/progress start` | Starts a new run (after a stop, the values start from zero). If the tracker runs, it opens the pane |
| `/progress` or `/progress open` | Opens the pane. The first open of a session also starts the tracker. After a stop, it only shows the final view |
| `/progress stop` | Writes the final summary and stops the tracker |
| `/progress refresh` | Asks the tracker for a new view now. It does nothing when the tracker is not running (a refresh is a model call) |
| `/progress wide` | Sets the pane to 45% of the terminal width |
| `/progress compact` | Sets the pane to `paneColumns` |

`/progress` runs at once, also while a turn runs: you do not wait for the turn to end.

The pane also has a `[ wide ]` / `[ compact ]` button (hotkey `w`). The mod saves your choice for the next session.

A `/clear` ends the run and resets the pane values. Type `/progress start` to start a new run.

## Layout

- In the **fullscreen layout**, the pane docks on the right of the transcript. The engine limits a docked pane to 45% of the terminal width; `wide` uses all of that.
- The cards are stacked with no blank line between them (their borders keep them apart): Session, Commands and Team first, each at a fixed height for the run, then the generated cards in the rows that are left.
- On the **main screen** (the normal layout), the pane shows inline above the prompt, in a compact form: a short Session card, the Commands card and the Team card (made shorter when it does not fit) come first, then the generated cards that fit. The mod shows a one-time hint about the fullscreen layout. To get it, start Claude Code with `CLAUDE_CODE_NO_FLICKER=1` (tmux uses the main screen by default).
- When the mod opens the pane by itself, the engine places it only on a wide terminal (144 columns, or 110 after you opened it once). If the pane waits, type `/progress open`.
- The engine has no left dock and no full-screen pane, so the mod cannot show the dashboard there.

## Cost

- The live stats cost nothing: they come from engine data.
- The tracker makes one model call at each cadence tick (default 60 s), and one final call at the stop. A tick is skipped when the session snapshot did not change, and while a call is in flight. A snapshot is at most about 6k tokens, and the system prompt is cached.
- haiku, sonnet and opus run at low effort.
- A command recipe costs one small call for each new command text (at most the daily number for your plan, see Command recipes), and a refine call costs one more (at most 30 each day). Both use `haiku` by default and are part of the tracker cost. The same command text uses the cached recipe and costs nothing.
- The pane shows what the tracker spent (calls, tokens, USD), in the Session card.

## Credits

Command progress rows inspired by [mvrozanti/claude-progressbar](https://github.com/mvrozanti/claude-progressbar) (MIT). The code here is a new implementation.

## License

MIT. See [LICENSE](LICENSE).
