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
   - Log plain data, not whole class instances: getters such as `core.length`
     or `core.key` are not captured from the instance, so pull them out explicitly.
   - Log at both sides of a suspected gap (before await / after await, sender / receiver).
   - Optional tags as extra args: `__bugbear('s')(data, 'retry')`.
   - Write probes as single statements starting with `__bugbear(`, on their own
     lines. That is what lets bugbear find, strip and re-place them. Avoid
     `const log = __bugbear(...)` for temporary probes, because that can't be
     stripped automatically. Probes inside `node_modules` and linked packages are
     fine: bugbear finds those too.

2. **Reset and run.** Call `bugbear_clear` (or rely on runs: every process start
   gets a new run id and queries default to the latest run). Run the test or app.

3. **Read.**
   - `bugbear_overview`: which scopes fired and how often. Missing scopes are
     findings too (the code path never ran).
   - `bugbear_query` with `scope`, `grep`, `since`, `map` (e.g. `map: "peers.*.latency"`)
     to pull exactly the fields you need. Check `at` for the call site.
   - `bugbear_wait` to block until an async event shows up while something runs
     in the background.

4. **Conclude from evidence**, state what the log showed, then fix.

5. **Clean up.** Before calling the work done, run `bugbear_probes` with
   `action: "list"`, then:
   - **Done with this area:** `action: "strip"`. This removes every probe you
     added, including in `node_modules` and linked packages, plus any
     `require('bugbear')` you added. Committed bugbear calls are left alone.
   - **Likely to debug this area again** (a subsystem with tricky async
     behaviour, or the user asks to keep them): `action: "save"`, `name: "<subsystem>"`,
     `strip: true`. The set is re-placed later by matching surrounding code, so it
     survives refactors and works in other worktrees.

## Switching away mid-investigation

If the user asks for something else before the bug is solved, call
`bugbear_park` with a short name instead of stripping or leaving things
half-done. bugbear always saves the probes. If rabbit-warren is installed, it
also stashes the whole working state (the in-progress fix, `node_modules`
edits, linked packages) and cleans the tree. If not, it says what is left for
git. Tell the user what was parked. `bugbear_resume` brings it back.

Don't park as routine cleanup. Parking is only for unfinished work you will
come back to.

## Without the MCP server

Same queries from the shell (add `--json` for structured output):

```sh
bugbear overview
bugbear query --scope swarm --run latest --json
bugbear query --grep 'error|refused' --since 1m
bugbear query --scope autobase/apply --map view --limit 0
bugbear wait --scope swarm --grep connection --timeout 15000
bugbear clear
bugbear probes                      # list probes (add --json)
bugbear probes strip
bugbear probes save swarm --strip   # keep for later
bugbear probes apply swarm
bugbear park replication-stall      # switch away mid-investigation
bugbear resume replication-stall
```

The log file is `./bugbear.jsonl` relative to the process cwd, or `$BUGBEAR_FILE`.
If the app runs from a different directory, set `BUGBEAR_FILE` to an absolute path
for both the app and the queries.
