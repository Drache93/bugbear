---
name: bugbear
description: Observe what a Bare or Node program actually does at runtime instead of guessing. Use whenever you are about to reason about runtime state you have not seen — a test fails and the cause is not obvious from the code, values/order of async events are unclear (Hypercore, Hyperswarm, Autobase, Corestore, streams, RPC, timers), a fix "should work" but doesn't, behaviour differs between runs, or you would otherwise add console.log. Instrument with __bugbear, run, then read the log with the bugbear MCP tools or `bugbear query --json`.
---

# bugbear: look before you guess

bugbear writes structured debug events to a JSONL file. You add log calls, run the
code, then query exactly what happened: values, order, timing and the call site of
every event. Prefer this over console.log: output is scoped, survives noisy
stdout, and can be filtered per run.

## When to reach for it

- You are forming a hypothesis about runtime state ("peer probably isn't
  connected yet", "length should be 3 here"). Check it instead.
- A test fails or hangs and the code alone doesn't explain it.
- Async / P2P ordering matters: replication, swarm connections, stream events,
  update/append races.
- You've made a fix and want evidence it changed behaviour, not just that the
  test passes.

Skip it for pure logic you can read straight from the code, or when an existing
error message already points to the cause.

## Loop

1. **Instrument.** First check `bugbear_probes` with `action: "sets"`: if a saved
   probe set covers this subsystem, `apply` it instead of writing new probes.
   Otherwise `require('bugbear')` once (entry point or test file), then anywhere.
   If bugbear isn't a dependency yet, install it as a dev dependency
   (`npm i -D bugbear`) and tell the user, since that changes `package.json`:

   ```js
   __bugbear('swarm')({
     event: 'connection',
     remote: conn.remotePublicKey,
     peers: swarm.connections.size
   })
   __bugbear(['autobase', 'apply'])({ nodes: nodes.length, view: view.length })
   ```

   - Scope = subsystem, nested with arrays. Pick scopes you can filter on.
   - Whole objects are fine: class getters (`core.length`, `core.key`) are
     captured two levels deep, Errors keep message, code, stack and cause.
     For deep or huge objects, pull out the fields you need.
   - Log at both sides of a suspected gap (before await / after await, sender / receiver).
   - Optional tags as extra args: `__bugbear('s')(data, 'retry')`.
   - Write probes as single statements starting with `__bugbear(`, on their own
     lines, never as the body of a brace-less `if`/`else` or arrow function.
     That is what lets bugbear find, strip and re-place them. Avoid
     `const log = __bugbear(...)` for temporary probes, because that can't be
     stripped automatically.
   - **Before adding probes to a file git doesn't track** (anything in
     `node_modules`, or a file that isn't committed yet), call `bugbear_probes`
     with `action: "track"` and `files: [...]`. That saves the original so the
     probes can be stripped later. It has to come first: tracking a file that
     already has probes is refused. Without it they are reported as `manual`
     and you must remove them by hand. Linked packages that are git checkouts
     need nothing extra.

2. **Run.** Use `bugbear_run` with the command (e.g. `["node", "test/swarm.js"]`).
   It returns the exit code, the output tail and a summary of what was logged,
   and groups every process it started, so queries for the `latest` run return
   exactly that run. (From a shell: `bugbear run -- <cmd>`.) Logs go to
   `./bugbear.jsonl` in the process's working directory unless `BUGBEAR_FILE`
   is set; `bugbear_run` sets it for you.

3. **Read.**
   - `bugbear_overview`: which scopes fired and how often. Missing scopes are
     findings too (the code path never ran).
   - `bugbear_query` with `scope`, `grep`, `since`, `map` (e.g. `map: "peers.*.latency"`)
     to pull exactly the fields you need. Check `at` for the call site.
   - `bugbear_wait` to block until an async event shows up in an app that is
     already running. Take a cursor first (from `bugbear_clear` or
     `bugbear_query`), trigger the event, then wait with `after: cursor`, or an
     event that happens before the call is missed.

4. **Conclude from evidence**, state what the log showed, then fix.

5. **Clean up.** Before calling the work done, run `bugbear_probes` with
   `action: "list"`, then:
   - **Done with this area:** `action: "strip"`. This removes every probe there
     is evidence was added (a git diff, or a tracked original), including in
     `node_modules` and linked packages, plus the `require('bugbear')` added for
     them. It never touches a committed bugbear call, even one you edited or
     moved. `path` limits it to a file or directory; `dry_run: true` previews.
     Anything in `manual` in the result is left for you: remove those by hand,
     then check `git diff` to confirm only your real changes remain.
   - **Likely to debug this area again** (a subsystem with tricky async
     behaviour, or the user asks to keep them): `action: "save"`, `name: "<subsystem>"`,
     `strip: true`. The set is re-placed later by matching surrounding code, so it
     survives refactors and works in other worktrees.

## A failing proof rule

When a [proof](https://github.com/Drache93/proof) rule fails, its seed is a run you can replay exactly: proof says what broke, bugbear shows why. Probe around the event proof's check named (`proof step`, `proof events`), then (with `require('bugbear')` once in the code or the scenario, as in the loop above) run that same seed under bugbear: `bugbear run -- proof replay <case> <scenario> <seed>`. Rerun as often as you like; it's the same run every time. Fix the code, not the check.

## Switching away mid-investigation

If the user asks for something else before the bug is solved, call
`bugbear_park` with a short name instead of stripping or leaving things
half-done. bugbear always saves the probes. If rabbit-warren is installed, it
also stashes the whole working state (the in-progress fix, untracked files,
`node_modules` edits) and resets the repo, reinstalling `node_modules` if
files in it were edited. Tell the user before parking, since that resets their
working tree (it is all saved). Without rabbit-warren, it says what is left for
git. If the result has `cleanFailed`, everything is saved but the repo is still
dirty: tell the user. `bugbear_resume` brings it back. If it reports
`conflicts`, the code moved on meanwhile: resolve them with the user. Check
`probes.unplaced` too: those probes' surrounding code changed too much to
re-insert them safely.

Don't park as routine cleanup. Parking is only for unfinished work you will
come back to.

## Without the MCP server

Same queries from the shell (add `--json` for structured output). `bugbear`
runs on Bare; without Bare, use `bugbear-node` (or `npx -y -p bugbear bugbear-node`):

```sh
bugbear overview
bugbear query --scope swarm --run latest --json
bugbear query --grep 'error|refused' --since 1m
bugbear query --scope autobase/apply --map view --limit 0
bugbear wait --scope swarm --grep connection --timeout 15000
bugbear clear
bugbear probes                      # list probes (add --json)
bugbear probes strip
bugbear probes track node_modules/hypercore/index.js   # before editing it
bugbear probes save swarm --strip   # keep for later
bugbear probes apply swarm
bugbear park replication-stall      # switch away mid-investigation
bugbear resume replication-stall
```

The log file is `./bugbear.jsonl` relative to the process cwd, or `$BUGBEAR_FILE`.
If the app runs from a different directory, set `BUGBEAR_FILE` to an absolute path
for both the app and the queries.
