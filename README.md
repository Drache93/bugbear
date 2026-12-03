# bugbear

> a persistent source of annoyance — now useful

Debug event logger and live navigator for [Bare](https://github.com/holepunchto/bare). Log structured events to a JSONL file from anywhere in your app, then browse them in a ranger-style TUI — drill into objects, filter, select, and page through data.

Designed for debugging and inspecting, not for production use.

## Usage

1. Install bugbear:

```
npm install bugbear
```

2. Add `bugbear` to your project globally:

```js
require('bugbear')
```

3. Log events:

```js
__bugbear('hyperswarm')({ event: 'peer-added', peers: 4 })
__bugbear('hyperswarm')({ level: 'error', msg: 'connection refused', code: 111 })

// re-usable logger
const logs = __bugbear('hyperswarm')
logs({ event: 'peer-added', peers: 4 })
logs({ level: 'error', msg: 'connection refused', code: 111 })
```

4. Run your app and open the resulting JSONL file in the TUI.

```
node ./app.js && bugbear
```

![navigator showing three-column layout while browsing sample/peers](example.png)

This will append the log file to `./bugbear.jsonl`, and open it in the TUI.

`bugbear(scope)` (or `__bugbear(scope)` once loaded) returns a scoped logger. Every call captures a stack trace. `level` is optional — include it as a key if you want it.

Buffers, Maps, Sets, and BigInts are serialized safely and restored when browsing.

### Nested scopes

```js
const bugbear = require('bugbear')
const log = bugbear(['hyperswarm', 'peers'])
log({ event: 'connected', id })
```

Nested scopes appear as drillable nodes in the navigator.

### Custom log file

```js
const bugbear = require('bugbear')
const log = bugbear('hyperswarm', { file: './debug.jsonl' })
```

The default file is `$BUGBEAR_FILE` if set, otherwise `./bugbear.jsonl`.

### Runs

Every entry is stamped with a `run` id, one per process start, so you can separate the latest run from older ones in the same appended file. `bugbear.run` is the current process's id.

`bugbear run -- <command>` runs a command with logging set up, then prints a summary of what it logged. Every process the command starts (test runners, spawned peers) is stamped with the same `group`, so `--run latest` afterwards selects exactly that run. Logging never throws: a value that can't be captured is recorded as such, and an entry over 1 MB is replaced by a note.

### Global

`__bugbear` is available everywhere without passing it around:

```js
require('bugbear')

const log = __bugbear('hyperswarm')
log({ event: 'peer-added', peers: 4 })

// or

__bugbear('hyperswarm')({ event: 'peer-added', peers: 4 })
```

bugbear registers itself at `globalThis.__bugbear` — one instance shared across every module, no matter how many times it's required.

## Navigator

Run the CLI to browse your logs:

```sh
bugbear                          # open ./bugbear.jsonl
bugbear ./debug.jsonl            # open a specific file
bugbear --file ./debug.jsonl
```

The navigator watches the file for new entries and updates live. It works with any JSONL file — bugbear's own format is just regular JSONL with special-type encoding.

The three-column layout shows **parent | current | preview**. The current path is shown at the top.

### Keys

| key                 | action                                                          |
| ------------------- | --------------------------------------------------------------- |
| `j` / `↓`           | down                                                            |
| `k` / `↑`           | up                                                              |
| `l` / `→` / `enter` | drill in                                                        |
| `h` / `←` / `esc`   | go up                                                           |
| `g`                 | top                                                             |
| `G`                 | bottom                                                          |
| `s`                 | toggle selection on current item                                |
| `v`                 | visual mode — range select                                      |
| `c`                 | clear all selections                                            |
| `/`                 | filter — type regex, `enter` to confirm, `esc` to clear         |
| `m`                 | map — type a dot-path to preview a sub-field across all items   |
| `p`                 | pager — scrollable expanded view of selected (or current) items |
| `x`                 | cycle buffer and timestamp encoding: hex → z32 → raw            |
| `q` / `ctrl+c`      | exit                                                            |

Filter and map compose: `/\d` to narrow to numeric keys, then `m` + `latency` to show just that field across every item in the preview column.

![filter and map active together: /\d narrows to peers, →latency maps the preview to the latency field](example-filtering.png)

## Querying

Read the log without the TUI, for scripts and AI agents:

```sh
bugbear overview                                  # runs + scope tree with counts
bugbear query --scope hyperswarm/peers --run latest
bugbear query --grep 'refused|error' --since 2m
bugbear query --scope hyperswarm --map 'peers.*.latency' --json
bugbear wait --scope hyperswarm --grep connected --timeout 15000
bugbear clear
```

| flag           | meaning                                                        |
| -------------- | -------------------------------------------------------------- |
| `--scope / -s` | scope prefix, `/`-separated                                    |
| `--tag / -t`   | only entries with this tag                                     |
| `--grep / -g`  | case-insensitive regex over the entry data                     |
| `--since`      | `30s`, `5m`, `2h` or an ISO date                               |
| `--run / -r`   | `latest`, `all` (default) or a run id                          |
| `--after`      | only entries with `seq` greater than this (page with `cursor`) |
| `--map / -m`   | dot-path into data, `*` fans out over arrays, objects and Maps |
| `--limit / -n` | max entries, most recent kept (default 50, `0` = all)          |
| `--json`       | structured output                                              |
| `--full`       | no truncation, full stack traces (`query` only)                |

Output is compact by default: long buffers, strings and arrays are truncated, and the stack is reduced to the calling line (`at`).

## AI agents (MCP + skill)

The quickest way in Claude Code is the plugin, which installs the MCP server and the skill together:

```
/plugin install bugbear --marketplace Drache93/bugbear
```

(On older Claude Code: `/plugin marketplace add Drache93/bugbear`, then `/plugin install bugbear@bugbear`.) Or set it up by hand:

bugbear ships an MCP server so agents can query what your code actually did instead of guessing. It runs on Node, so no Bare install is needed:

```sh
claude mcp add bugbear -- npx -y -p bugbear bugbear-mcp
# or, with Bare installed: claude mcp add bugbear -- bugbear mcp
```

Tools: `bugbear_overview`, `bugbear_query` (defaults to the latest run), `bugbear_run` (runs a command and summarises what it logged), `bugbear_wait`, `bugbear_clear`, `bugbear_probes`, `bugbear_park` and `bugbear_resume`.

The server's instructions already tell Claude when to reach for bugbear and how to clean up, so the MCP server alone is enough. If you installed the plugin, the skill is already included. Without the plugin, you can optionally install the longer skill into a project:

```sh
npx -y -p bugbear bugbear-mcp init   # writes .claude/skills/bugbear/SKILL.md
# or, with Bare installed: bugbear init
```

## Probes and probe sets

A probe is a temporary `__bugbear(...)` statement on its own line. bugbear finds probes in your project, in files you edited inside `node_modules`, and in linked (symlinked) packages, including workspaces and pnpm layouts:

```sh
bugbear probes                    # list them
bugbear probes strip              # remove them, plus the require('bugbear') added for them
bugbear probes strip --dry-run src/ # preview, limited to a path
bugbear probes track <files...>   # save originals before adding probes to node_modules / new files
bugbear probes save swarm --strip # keep them as a named probe set
bugbear probes apply swarm        # put them back later
bugbear probes sets               # list saved sets (stored in ~/.bugbear/probes or $BUGBEAR_HOME)
```

`strip` only removes what it has evidence was added, and lists everything else for you to handle:

- **Files tracked by git:** lines `git diff HEAD` shows as added. A committed bugbear call you edited, reformatted, moved within or between files, or moved to a renamed file is left alone.
- **Other files** (`node_modules`, untracked files, projects outside git): only if their original was saved before the probe went in. `bugbear probes track` does that, and `apply` does it automatically. Tracking a file that already has probes is refused, since it would record them as original. Originals live in `~/.bugbear/originals`, are used only for the same package version, and are deleted once the file is back to its original.
- A call that's part of a larger statement (`if (x)` on the line before, `const a =`, a trailing operator) or shares its line with other code is never a probe.

Files are rewritten through a temp file and rename, so a package hard-linked from pnpm's store is never changed in place.

Probe sets also record the `require('bugbear')` lines added for the probes, so `save --strip` followed by `apply` (or park and resume) puts those back too. Probe sets record each probe's location relative to the project or package, plus the surrounding lines. That lets them be re-placed after the code has changed (re-indented if needed), in another worktree, or in any project that uses the same package. A probe is only placed where at least two distinctive surrounding lines match (or, when it has fewer than two, where every surrounding line matches). Otherwise it's reported as unplaced, not guessed. `save` won't overwrite an existing set without `--replace`.

## Park and resume

When you have to switch away mid-investigation:

```sh
bugbear park replication-stall
bugbear resume replication-stall
```

The probes are always saved first, as the probe set `park.<name>`. If [rabbit-warren](https://github.com/Drache93/rabbit-warren) (`wrn`) is installed, bugbear also stashes the whole working state into the `wrn` session `bugbear-<name>`: the fix in progress, untracked files and `node_modules` edits. `wrn` then resets the repo (and reinstalls `node_modules` if any files in it were edited). Probes in linked repos are removed first, since `wrn` only snapshots this repo. Without `wrn`, only the probes are parked, and you're told what's left for git.

`resume` restores the `wrn` session and re-applies the probe set. If the code moved on meanwhile, files can come back with merge conflicts, which are listed. Set `BUGBEAR_WRN` to use a specific `wrn` command (a JSON array if the path has spaces). This needs rabbit-warren 2 or newer (bugbear checks with `wrn capabilities`). An older or broken `wrn` makes `park` and `resume` stop with an error rather than skip it.

## License

Apache-2.0
