<p align="center">
  <img src="docs/logo.svg" alt="bugbear" width="320">
</p>

<p align="center">
  <b>See what your code actually did, instead of guessing.</b><br>
  Drop one-line probes into a Bare or Node program, run it, then browse or query exactly what happened.<br>
  Strip them when you're done, or save them for next time.
</p>

<p align="center">
  <img alt="license: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-f5a524">
  <img alt="runs on Bare and Node" src="https://img.shields.io/badge/runs%20on-Bare%20%C2%B7%20Node-d98e0b">
  <img alt="tests: brittle" src="https://img.shields.io/badge/tests-brittle-3b2405">
  <img alt="MCP server included" src="https://img.shields.io/badge/MCP-server-f5a524">
  <img alt="Claude Code plugin" src="https://img.shields.io/badge/Claude%20Code-plugin-d98e0b">
  <img alt="for debugging, not production" src="https://img.shields.io/badge/use-debugging%20only-7a4a06">
</p>

<p align="center">
  <img src="docs/demo-debug.svg" alt="A recorded terminal session: git diff shows two one-line __bugbear probes added to a toy replicator; bugbear run -- node app.js prints that bob has 8 blocks while the writer has 5, and summarises the scopes logged; bugbear query --scope replicate shows connection 1 and connection 2 both delivering every block after a reconnect; bugbear probes strip removes the probes and the require, leaving a clean working tree" width="900">
</p>

## Install

In Claude Code, the plugin installs the MCP server and the skill together. The server runs on Node, so no Bare install is needed:

```
/plugin install bugbear --marketplace Drache93/bugbear
```

(On older Claude Code: `/plugin marketplace add Drache93/bugbear`, then `/plugin install bugbear@bugbear`.) To add probes to your code, see [Quick start](#quick-start).

## Why bugbear

Debugging async code means forming a picture of runtime state you haven't seen: _"the peer isn't connected yet"_, _"length should be 3 here"_, _"this handler only fires once"_. The usual tool for checking is `console.log`, and it falls short:

- 🌊 **It drowns.** Test runners, spawned peers and chatty libraries all share stdout. The one line you need is somewhere in the scrollback, without its call site, and with objects flattened to `[Object]`.
- 🔁 **It doesn't survive the next run.** You can't filter it, page through it or ask "what did _this_ run log, across every process it started?"
- 🧹 **It gets left behind.** Logs added to `node_modules` or a linked package are easy to forget, and hard to find again when you need them back.
- 🤖 **Coding agents guess.** An agent reasoning about a failing test has no runtime evidence unless it can read some.

bugbear replaces it with **probes**: one-line, scoped `__bugbear(...)` calls that append structured entries (the whole value, its call site, its run) to a JSONL file. You read that file in a **ranger-style navigator**, with a **query CLI**, or through an **MCP server** that hands the same queries to a coding agent. When the bug is found, bugbear **strips every probe it has evidence you added**, or **saves them as a set** to put back later, even after the code has moved on.

It's the sibling of [proof](https://github.com/Drache93/proof): **proof says what broke, bugbear shows why.**

## How it works

```mermaid
flowchart LR
  P["🐻 probes<br/>__bugbear('scope')({ ... })"] -->|bugbear run| L["📄 bugbear.jsonl<br/>scope · value · call site · run"]
  L --> T{{"navigator<br/>browse, filter, map"}}
  L --> Q{{"query · overview · wait<br/>shell, --json"}}
  L --> M{{"MCP server<br/>for coding agents"}}
  P -.->|done| S["🧹 strip<br/>or 💾 save as a set"]
  S -.->|next time| P

  classDef bear fill:#f5a524,stroke:#d98e0b,color:#3b2405,font-weight:bold
  classDef file fill:#fff4e0,stroke:#d98e0b,color:#3b2405
  class T,Q,M bear
  class P,L,S file
```

1. **Probe.** `require('bugbear')` once, then add `__bugbear('scope')({ ...anything })` wherever you want to see state. No imports per file, no logger to pass around.
2. **Run.** `bugbear run -- <command>` runs your test or app, stamps every process it starts with the same group, and summarises what was logged.
3. **Read.** Browse it in the navigator, or query it by scope, regex, time, run or field path.
4. **Clean up.** `bugbear probes strip` removes what you added, and only that. Or `bugbear probes save <name> --strip` to keep the probes for the next time this subsystem misbehaves.

## Quick start

```sh
npm install --save-dev bugbear
```

```js
require('bugbear') // once, in your entry point or test file

// anywhere after that, in any module
__bugbear('swarm')({
  event: 'connection',
  remote: conn.remotePublicKey,
  peers: swarm.connections.size
})
__bugbear(['autobase', 'apply'])({ nodes: nodes.length, view: view.length })
```

```sh
bugbear run -- node test/swarm.js            # run it and summarise what was logged
bugbear                                       # browse ./bugbear.jsonl in the navigator
bugbear query --scope swarm --run latest      # or query it
bugbear probes strip                          # done: remove the probes
```

> **Bare or Node?** The `bugbear` command runs on [Bare](https://github.com/holepunchto/bare). Without Bare, use **`bugbear-node`**, the same CLI on Node (`npx bugbear-node query …`). The logger itself (`require('bugbear')`) works in both, and the MCP server runs on Node, so agents need no Bare install.

Try it on the toy in [examples/replication](examples/replication/app.js), the program from the recording above: a reader that reconnects ends up with more blocks than the writer has.

## Logging

```js
const bugbear = require('bugbear')

__bugbear('hyperswarm')({ event: 'peer-added', peers: 4 }) // the global, available everywhere
bugbear('hyperswarm')({ event: 'peer-added', peers: 4 }) // the same function, required
bugbear.log('hyperswarm', { event: 'peer-added', peers: 4 }) // one-shot form

__bugbear(['hyperswarm', 'peers'])({ event: 'connected', id }) // nested scope: hyperswarm/peers
__bugbear('hyperswarm')({ msg: 'connection refused', code: 111 }, 'retry', 'error') // extra args are tags

const log = bugbear('hyperswarm', { file: './debug.jsonl' }) // a reusable logger, its own file
```

- **Scopes** name a subsystem. Pass an array to nest them; they become drillable nodes in the navigator and `/`-separated prefixes in queries (`--scope hyperswarm/peers`).
- **Tags** are any extra arguments: strings, or Buffers (stored as hex). Filter on them with `--tag`.
- **One instance.** bugbear registers itself at `globalThis.__bugbear`, shared across every module however many times it's required.
- **Never throws.** A probe must not change what the program does: a value that can't be captured is recorded as such, and an entry over 1 MB is replaced by a note.

### What gets captured

Log whole objects. bugbear keeps what matters when debugging, and caps the rest so a probe in a hot path stays cheap:

| Value                                                      | Stored as                                                                                     |
| :--------------------------------------------------------- | :-------------------------------------------------------------------------------------------- |
| Class instances                                            | Own fields, the class name, and **getter values** two levels deep (`core.length`, `core.key`) |
| `Error`                                                    | Name, message, `code`, stack, `cause` and `AggregateError.errors`                             |
| `Buffer`, typed arrays, `ArrayBuffer`                      | Hex (first 4 KB, with the full length) or the values                                          |
| `Map`, `Set`                                               | Entries and size, browsable as collections                                                    |
| `BigInt`, `undefined`, `NaN`, `Infinity`, `Date`, `RegExp` | Kept as themselves, not turned into `null`                                                    |
| Cycles                                                     | Marked `Circular`; an object referenced twice is encoded twice                                |
| Big graphs                                                 | Capped at depth 6, 100 keys, 1000 items and 20 000 objects per entry, marked `Truncated`      |

Each entry is one JSON line:

<!-- prettier-ignore -->
```jsonc
{"run":"mxn5d37p-106635","scope":["replicate","bob"],"data":{"conn":1,"i":2,"block":"bob","have":2},"ts":1797245158054,"stack":"    at Reader.onblock (app.js:49:40)\n…"}
```

### Files, runs and groups

- The log goes to **`$BUGBEAR_FILE`** if set, else **`./bugbear.jsonl`** in the process's working directory. If the program runs from another directory, set `BUGBEAR_FILE` to an absolute path for both the program and the queries.
- Every entry carries a **`run`** id, one per process start (`bugbear.run`), so the latest run can be told apart from older ones in the same appended file.
- `bugbear run -- <command>` also stamps a **`group`** on every process the command starts (test runners, spawned peers), so `--run latest` afterwards selects exactly that run.

## Browse: the navigator

```sh
bugbear                       # open ./bugbear.jsonl
bugbear ./debug.jsonl         # a specific file (or --file)
bugbear --clear               # empty the file when you close the navigator
```

Three columns, **parent | current | preview**, drilling from scopes to tags to entries to any field inside them. The file is watched and new entries appear live. It reads any JSONL file; bugbear's own format is plain JSONL with special types encoded.

![the navigator in replicate › bob: entries listed by time and summary, the selected one (conn 2 delivering block bob again) shown as a card with its call site and data](docs/tui.png)

| Key                 | Action                                                                         |
| :------------------ | :----------------------------------------------------------------------------- |
| `j` `k` / `↓` `↑`   | down, up                                                                       |
| `l` / `→` / `enter` | drill in                                                                       |
| `h` / `←` / `esc`   | go up                                                                          |
| `g` / `G`           | top, bottom                                                                    |
| `ctrl+d` / `ctrl+u` | half a page down, up                                                           |
| `s` · `v` · `c`     | select the current item · visual (range) select · clear selections             |
| `/`                 | **filter**: type a regex, `enter` to keep it, `esc` to clear                   |
| `m`                 | **map**: type a dot-path to preview just that field of each item you move to   |
| `p`                 | **pager**: a scrollable expanded view of the selection (or the current item)   |
| `x`                 | cycle how buffers and timestamps are shown: hex → z32 → utf8, ms → utc → local |
| `?`                 | show every key                                                                 |
| `q` / `ctrl+c`      | quit                                                                           |

Filter and map compose: in `replicate › bob`, `/i=3` narrows to the entries for block 3, then `m` and `data.conn` shows just which connection delivered each one. Two rows, two connections: the same block arrived twice.

![filter and map together: /i=3 narrows replicate › bob to block 3, → data.conn maps the preview to the connection, and the two rows came from conn 1 and conn 2](docs/tui-filter-map.png)

## Query from the shell

The same log without the navigator, for scripts, CI and agents:

```sh
bugbear overview                                    # runs, and the scope tree with counts
bugbear query --scope hyperswarm/peers --run latest
bugbear query --grep 'refused|error' --since 2m
bugbear query --scope hyperswarm --map 'peers.*.latency' --json
bugbear wait --scope hyperswarm --grep connected --timeout 15000
bugbear clear
```

| Flag             | Meaning                                                                                      |
| :--------------- | :------------------------------------------------------------------------------------------- |
| `--scope` / `-s` | scope prefix, `/`-separated                                                                  |
| `--tag` / `-t`   | only entries with this tag                                                                   |
| `--grep` / `-g`  | case-insensitive regex over the entry's data                                                 |
| `--since`        | `30s`, `5m`, `2h` or an ISO date                                                             |
| `--run` / `-r`   | `latest`, `all` (the default) or a run id                                                    |
| `--after`        | only entries with a `seq` greater than this: page forward with a result's cursor             |
| `--map` / `-m`   | dot-path into the data; `*` fans out over arrays, objects and Maps                           |
| `--limit` / `-n` | max entries, most recent kept (default 50, `0` for all); `--head` keeps the earliest instead |
| `--json`         | structured output                                                                            |
| `--full`         | no truncation, full stack traces (`query` only)                                              |

Output is compact by default: long buffers, strings and arrays are truncated, and the stack is cut down to the calling line (`at`). `wait` blocks until a matching entry is logged (default 10 s) and exits 1 on a timeout: take a cursor first, trigger the event, then `wait --after <cursor>`, or an event logged before the call is missed.

## For coding agents

bugbear is built so an agent checks runtime state instead of reasoning about it. The [plugin](#install) installs the MCP server and the skill together. Or add just the MCP server:

```sh
claude mcp add bugbear -- npx -y -p bugbear bugbear-mcp
# with Bare installed: claude mcp add bugbear -- bugbear mcp
```

| Tool                              | Does                                                                                                        |
| :-------------------------------- | :---------------------------------------------------------------------------------------------------------- |
| `bugbear_run`                     | Run a command with logging on; return its exit code, the tail of its output and a summary of what it logged |
| `bugbear_overview`                | Runs and the scope tree with counts. A scope that's missing is a finding: that code never ran               |
| `bugbear_query`                   | Entries by scope, tag, regex, time, run or field path; **defaults to the latest run**                       |
| `bugbear_wait`                    | Block until an entry shows up in a program that's already running                                           |
| `bugbear_clear`                   | Empty the log, and return a cursor for `bugbear_wait`                                                       |
| `bugbear_probes`                  | List, strip, track, save, apply, list sets, drop a set                                                      |
| `bugbear_park` · `bugbear_resume` | Put an unfinished investigation aside, and bring it back                                                    |

The server's instructions tell the agent when to reach for bugbear (a test fails or hangs and the code doesn't say why, async ordering matters, a fix "should work" but doesn't, it would otherwise add `console.log`) and the loop to follow:

1. **Probe.** Re-apply a saved probe set for the subsystem if there is one; otherwise add probes, and `track` any file git doesn't know about first.
2. **Run** with `bugbear_run`, so "latest" is exactly that run.
3. **Read** the overview, then query for the fields that matter.
4. **Say what the log showed**, then fix.
5. **Clean up**: strip, or save with `strip` for a tricky subsystem. If you switch it to another task mid-investigation, it parks.

The MCP server alone is enough. Without the plugin, you can also install the longer skill into a project with `npx -y -p bugbear bugbear-mcp init` (or `bugbear init`), which writes `.claude/skills/bugbear/SKILL.md`.

## Probes: find, strip, save, apply

<img src="docs/demo-probes.svg" alt="A recorded terminal session: bugbear probes lists two probes and the require in app.js; bugbear probes save replication --strip saves them as a set and leaves a clean working tree; bugbear probes apply replication puts all three lines back" width="900">

A **probe** is a `__bugbear(...)` statement on its own line. bugbear finds them in your project, in files you edited inside `node_modules`, and in linked (symlinked) packages, including workspaces and pnpm layouts.

```sh
bugbear probes                        # list them (--all includes committed bugbear calls)
bugbear probes strip                  # remove them, and the require('bugbear') added for them
bugbear probes strip --dry-run src/   # preview, limited to a path
bugbear probes track <files...>       # BEFORE probing node_modules or new files: save the originals
bugbear probes save swarm --strip     # keep them as a named probe set
bugbear probes apply swarm            # put them back later
bugbear probes sets                   # list saved sets
bugbear probes drop swarm             # delete one
```

### Strip removes only what it can prove you added

| Where                                                 | Stripped when                                                                                                                                                                                           |
| :---------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Files tracked by git                                  | `git diff HEAD` shows the line as added. A committed bugbear call you edited, reformatted, or moved (within a file, between files, or into a renamed file) is left alone                                |
| `node_modules`, untracked files, projects outside git | Their original was saved before the probe went in, by `bugbear probes track` (and automatically by `apply`). Tracking a file that already has probes is refused, since it would record them as original |
| Anything else                                         | Never. A call that's part of a larger statement (`if (x)` on the line before, `const a =`, a trailing operator) or shares its line with other code isn't a probe: it's listed for you to remove         |

The `require('bugbear')` lines added for the probes go too, once nothing left needs them. Originals live in `~/.bugbear/originals`, are used only for the same package version, and are deleted once the file is back to its original. Files are rewritten through a temp file and a rename, so a package hard-linked from pnpm's store is never changed in place.

### Probe sets survive code changes

A probe set records each probe's location relative to its project or package, plus the lines around it, and the `require('bugbear')` lines added for it. `apply` re-places each probe by matching those lines, so a set works after the code has changed (re-indented if needed), in another worktree, or in any project that uses the same package. A probe is only placed where at least two distinctive surrounding lines match (or every line, when it has fewer than two); otherwise it's reported as **unplaced**, never guessed. Sets live in `~/.bugbear/probes` (or `$BUGBEAR_HOME`), and `save` won't overwrite one without `--replace`.

## Park and resume

When something urgent comes up mid-investigation:

```sh
bugbear park replication-stall
# … the other work …
bugbear resume replication-stall
```

|            | With [rabbit-warren](https://github.com/Drache93/rabbit-warren) (`wrn` 2+)                                                                                                                                                                                      | Without it                                                     |
| :--------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------- |
| **park**   | Saves the probes as the set `park.<name>`, stashes the whole working state (the fix in progress, untracked files, `node_modules` edits) as the `wrn` session `bugbear-<name>`, then resets the repo, reinstalling `node_modules` if any files in it were edited | Saves and strips the probes, and tells you what's left for git |
| **resume** | Restores the session and re-applies the probes. If the code moved on, conflicted files are listed                                                                                                                                                               | Re-applies the probes                                          |

Probes in linked repos are removed before parking, since `wrn` only snapshots this repo (they're in the probe set). Set `BUGBEAR_WRN` to use a specific `wrn` command (a JSON array if the path has spaces). An older or broken `wrn` makes `park` and `resume` stop with an error rather than skip it.

## Reference

<img src="docs/demo-help.svg" alt="A recorded terminal session: bugbear --help listing every command" width="900">

Every command takes `--help` for its flags.

| Environment variable | Does                                                                        |
| :------------------- | :-------------------------------------------------------------------------- |
| `BUGBEAR_FILE`       | The log file to write and read (default `./bugbear.jsonl`)                  |
| `BUGBEAR_HOME`       | Where probe sets and saved originals live (default `~/.bugbear`)            |
| `BUGBEAR_RUN_GROUP`  | Set by `bugbear run` for every process it starts; you don't set it yourself |
| `BUGBEAR_WRN`        | The rabbit-warren command for `park` and `resume` (default `wrn`)           |

## Development

```sh
npm install
npm test                  # brittle, on Bare
npm run lint              # prettier and lunte
node scripts/demo.js      # re-record docs/demo-*.svg from the real CLI after changing its output
```

## License

Apache-2.0
