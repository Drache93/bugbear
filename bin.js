#!/usr/bin/env bare
'use strict'

const path = require('path')
const process = require('process')
const { command, flag, arg, rest: rest_, argv } = require('paparam')

const DEFAULT_FILE = process.env.BUGBEAR_FILE || path.join('.', 'bugbear.jsonl')

const filterFlags = () => [
  flag('--file|-f [path]', 'jsonl log file (default: $BUGBEAR_FILE or ./bugbear.jsonl)'),
  flag('--scope|-s [scope]', 'scope prefix, "/"-separated, e.g. hyperswarm/peers'),
  flag('--tag|-t [tag]', 'only entries with this tag'),
  flag('--grep|-g [regex]', 'case-insensitive regex over the entry data'),
  flag('--since [duration]', 'only entries newer than e.g. 30s, 5m, 2h or an ISO date'),
  flag('--run|-r [run]', 'latest, all (default) or a run id'),
  flag('--after [seq]', 'only entries with seq greater than this'),
  flag('--map|-m [path]', 'dot-path into data, e.g. peers.*.latency'),
  flag('--limit|-n [n]', 'max entries, most recent kept (default 50, 0 = all)'),
  flag('--json', 'print JSON instead of one line per entry')
]

const commands = {
  query() {
    const cmd = command(
      'query',
      arg('[file]', 'jsonl log file'),
      ...filterFlags(),
      flag('--head', 'keep the earliest matches instead of the most recent'),
      flag('--full', 'no truncation, include full stack traces')
    )
    const p = cmd.parse(argv().slice(1))
    if (!p) return
    const { read, query } = require('./lib/query')
    const opts = queryOpts(p)
    const res = query(read(opts.file), opts)
    if (p.flags.json) return printJSON(res)
    for (const e of res.entries) console.log(line(e))
    if (res.matched > res.returned) {
      console.error(`(${res.returned} of ${res.matched} matches shown, use --limit 0 for all)`)
    }
  },

  // bugbear run [--file f] [--json] -- <cmd...>: runs the command with the
  // log file set, then summarises only what that command logged
  async run() {
    const args = argv().slice(1)
    const sep = args.indexOf('--')
    const own = sep === -1 ? [] : args.slice(0, sep)
    const cmdArgs = sep === -1 ? args : args.slice(sep + 1)
    const cmd = command(
      'run',
      flag('--file|-f [path]', 'jsonl log file (default: $BUGBEAR_FILE or ./bugbear.jsonl)'),
      flag('--json', 'print the summary as JSON (to stderr)')
    )
    const p = cmd.parse(own)
    if (!p) return
    if (!cmdArgs.length) throw new Error('Usage: bugbear run [--file f] [--json] -- <command...>')
    const fs = require('fs')
    const { LogReader, summarize } = require('./lib/query')
    const file = path.resolve(p.flags.file || DEFAULT_FILE)
    const reader = new LogReader(file)
    reader.update()
    const before = reader.entries.length
    const started = Date.now()
    const group = 'g-' + started.toString(36) + '-' + process.pid

    const { spawn } = require('child_process')
    const child = spawn(cmdArgs[0], cmdArgs.slice(1), {
      stdio: 'inherit',
      env: { ...process.env, BUGBEAR_FILE: file, BUGBEAR_RUN_GROUP: group }
    })
    const code = await new Promise((resolve) => {
      child.on('exit', (status, signal) => resolve(status === null ? signal || 1 : status))
      child.on('error', (err) => {
        console.error(err.message)
        resolve(127)
      })
    })

    reader.update()
    const fresh = reader.resets ? reader.entries : reader.entries.slice(before)
    const sum = {
      command: cmdArgs.join(' '),
      exitCode: code,
      group,
      ms: Date.now() - started,
      file,
      ...summarize(fresh)
    }
    if (fs.existsSync(file) || fresh.length) {
      if (p.flags.json) console.error(JSON.stringify(sum, null, 2))
      else printSummary(sum)
    }
    process.exitCode = typeof code === 'number' ? code : 1
  },

  async wait() {
    const cmd = command(
      'wait',
      arg('[file]', 'jsonl log file'),
      ...filterFlags(),
      flag('--timeout [ms]', 'give up after this many ms (default 10000)')
    )
    const p = cmd.parse(argv().slice(1))
    if (!p) return
    const { wait } = require('./lib/query')
    const opts = queryOpts(p)
    if (p.flags.timeout) opts.timeout = Number(p.flags.timeout)
    const res = await wait(opts.file, opts)
    if (p.flags.json) printJSON(res)
    else for (const e of res.entries) console.log(line(e))
    if (res.timedOut) process.exit(1)
  },

  overview() {
    const cmd = command(
      'overview',
      arg('[file]', 'jsonl log file'),
      flag('--file|-f [path]', 'jsonl log file'),
      flag('--json', 'print JSON')
    )
    const p = cmd.parse(argv().slice(1))
    if (!p) return
    const { read, overview } = require('./lib/query')
    const res = overview(read(p.flags.file || p.args.file || DEFAULT_FILE))
    if (p.flags.json) return printJSON(res)
    console.log(`${res.total} entries, ${res.runs.length} run(s), latest: ${res.latestRun}`)
    console.log('\nruns:')
    for (const r of res.runs) console.log(`  ${r.run}  ${r.count}  ${r.first} → ${r.last}`)
    console.log('\nscopes:')
    for (const s of res.scopes) {
      const depth = s.scope.split('/').length - 1
      const name = s.scope.split('/').pop()
      const tags = s.tags ? `  [${s.tags.join(', ')}]` : ''
      console.log(`  ${'  '.repeat(depth)}${name}  ${s.count}${tags}`)
    }
  },

  clear() {
    const cmd = command(
      'clear',
      arg('[file]', 'jsonl log file'),
      flag('--file|-f [path]', 'jsonl log file')
    )
    const p = cmd.parse(argv().slice(1))
    if (!p) return
    const fs = require('fs')
    try {
      fs.writeFileSync(p.flags.file || p.args.file || DEFAULT_FILE, '')
    } catch (err) {
      if (err.code !== 'ENOENT') throw err
    }
  },

  mcp() {
    const cmd = command('mcp', flag('--file|-f [path]', 'default log file for tools'))
    const p = cmd.parse(argv().slice(1))
    if (!p) return
    require('./lib/mcp').serve({ file: p.flags.file || DEFAULT_FILE })
  },

  init() {
    const cmd = command(
      'init',
      flag('--dir [path]', 'project root to install the Claude Code skill into (default: cwd)')
    )
    const p = cmd.parse(argv().slice(1))
    if (!p) return
    console.log('installed skill to ' + require('./lib/init')(p.flags.dir || '.'))
    console.log('add the MCP server with: claude mcp add bugbear -- npx -y -p bugbear bugbear-mcp')
  },

  probes() {
    const actions = ['list', 'strip', 'track', 'save', 'apply', 'sets', 'drop']
    // The action may come after flags: `bugbear probes --root x strip`
    const args = argv().slice(1)
    const at = args.findIndex((a, i) => actions.includes(a) && args[i - 1] !== '--root')
    const action = at === -1 ? 'list' : args[at]
    const rest = at === -1 ? args : [...args.slice(0, at), ...args.slice(at + 1)]
    const needsName = action === 'save' || action === 'apply' || action === 'drop'
    const cmd = command(
      'probes ' + action,
      ...(needsName ? [arg('<name>', 'probe set name')] : []),
      ...(action === 'track' ? [rest_('<files...>', 'files to save the original of')] : []),
      ...(action === 'strip' ? [arg('[path]', 'only probes in this file or directory')] : []),
      flag('--dry-run', 'strip: show what would be removed without changing files'),
      flag('--root [path]', 'project root (default: cwd)'),
      flag('--no-modules', 'skip node_modules and linked packages'),
      flag('--all', 'list: include committed bugbear calls'),
      flag('--strip', 'save: also remove the probes after saving'),
      flag('--replace', 'save: overwrite an existing probe set'),
      flag('--json', 'print JSON')
    )
    const p = cmd.parse(rest)
    if (!p) return
    const probes = require('./lib/probes')
    const root = p.flags.root || '.'
    const opts = { modules: p.flags.modules !== false, all: !!p.flags.all }
    let res
    if (action === 'list') res = probes.scan(root, opts)
    else if (action === 'strip') {
      res = probes.strip(root, { ...opts, path: p.args.path, dryRun: !!p.flags.dryRun })
    } else if (action === 'track') res = probes.track(p.rest || [])
    else if (action === 'save') {
      res = probes.save(root, p.args.name, { ...opts, replace: !!p.flags.replace })
      if (p.flags.strip) res.strip = probes.strip(root, opts)
    } else if (action === 'apply') res = probes.apply(root, p.args.name)
    else if (action === 'sets') res = probes.sets()
    else res = probes.drop(p.args.name)
    if (p.flags.json) return printJSON(res)
    printProbes(action, res)
  },

  park() {
    const cmd = command(
      'park',
      arg('<name>', 'name for the parked context'),
      flag('--root [path]', 'project root (default: cwd)'),
      flag('--json', 'print JSON')
    )
    const p = cmd.parse(argv().slice(1))
    if (!p) return
    const res = require('./lib/park').park(p.flags.root || '.', p.args.name)
    if (p.flags.json) printJSON(res)
    else if (res.cleanFailed) {
      console.error(`parked in rabbit-warren session ${res.session}, but: ${res.note}`)
    } else if (res.error) console.error('park failed: ' + res.error)
    else if (res.parked) console.log(`parked in rabbit-warren session ${res.session}`)
    else console.log(res.note)
    if (res.error && !res.cleanFailed) process.exit(1)
  },

  resume() {
    const cmd = command(
      'resume',
      arg('<name>', 'name of the parked context'),
      flag('--root [path]', 'project root (default: cwd)'),
      flag('--json', 'print JSON')
    )
    const p = cmd.parse(argv().slice(1))
    if (!p) return
    const res = require('./lib/park').resume(p.flags.root || '.', p.args.name)
    if (p.flags.json) printJSON(res)
    else {
      if (res.rabbitWarren) console.log(`restored rabbit-warren session bugbear-${p.args.name}`)
      if (res.probes) printProbes('apply', res.probes)
    }
    if (!res.resumed) process.exit(1)
  },

  tui() {
    const cmd = command(
      'bugbear',
      arg('[file]', 'jsonl log file to browse'),
      flag('--file|-f [path]', 'jsonl log file to browse'),
      flag('--clear', 'clear the log file on close')
    )
    const p = cmd.parse(argv()[0] === 'tui' ? argv().slice(1) : argv())
    if (!p) return
    require('./lib/tui')(p.flags.file || p.args.file || DEFAULT_FILE, p.flags.clear)
  }
}

function queryOpts(p) {
  const f = p.flags
  const opts = {
    file: f.file || p.args.file || DEFAULT_FILE,
    scope: f.scope,
    tag: f.tag,
    grep: f.grep,
    since: f.since,
    run: f.run || 'all',
    map: f.map,
    head: f.head,
    full: f.full
  }
  if (f.after !== undefined) opts.after = Number(f.after)
  if (f.limit !== undefined) opts.limit = Number(f.limit)
  return opts
}

function line(e) {
  const tags = e.tags ? ` [${e.tags.join(',')}]` : ''
  return `#${e.seq} ${e.time} ${e.scope}${tags} ${JSON.stringify(e.data)}  (${e.at})`
}

function where(p) {
  const l = p.location
  const rel =
    l.kind === 'project' ? l.path : `${l.linked ? 'link' : 'node_modules'}:${l.package}/${l.path}`
  return p.line ? `${rel}:${p.line}` : rel
}

function printProbes(action, res) {
  if (action === 'list') {
    for (const p of [...res.probes, ...res.inline]) {
      const note = p.committed ? ' (committed)' : p.strippable ? '' : ` (manual: ${p.reason})`
      console.log(`${where(p)}  ${p.code.split('\n')[0].trim()}${note}`)
    }
    for (const p of res.loads) console.log(`${where(p)}  ${p.code}`)
    if (!res.probes.length && !res.inline.length) console.log('no probes')
  } else if (action === 'strip' && res.dryRun) {
    for (const p of res.wouldStrip) {
      console.log(`would strip ${where(p)}  ${p.code.split('\n')[0].trim()}`)
    }
    for (const p of res.manual) {
      console.log(`left for you (${p.reason}): ${where(p)}  ${p.code.split('\n')[0].trim()}`)
    }
  } else if (action === 'strip') {
    console.log(
      `stripped ${res.stripped} probe(s) and ${res.loads} bugbear load(s) from ${res.files.length} file(s)`
    )
    for (const p of res.manual) {
      console.log(
        `left for you to remove (${p.reason}): ${where(p)}  ${p.code.split('\n')[0].trim()}`
      )
    }
  } else if (action === 'track') {
    for (const f of res.tracked) console.log(`saved original of ${f}`)
    for (const f of res.already) console.log(`original already saved: ${f}`)
    for (const r of res.refused || []) console.log(`not tracked: ${r.file}: ${r.reason}`)
  } else if (action === 'save') {
    console.log(`saved ${res.saved} probe(s)${loadsNote(res.loads)} as "${res.name}"`)
    if (res.strip) console.log(`stripped ${res.strip.stripped} probe(s)`)
  } else if (action === 'apply') {
    if (res.warning) console.log('warning: ' + res.warning)
    const loads = res.placed.filter((p) => p.load).length
    console.log(
      `placed ${res.placed.length - loads} probe(s)${loadsNote(loads)}, already present ${res.present.length}, unplaced ${res.unplaced.length}`
    )
    for (const u of res.unplaced) {
      console.log(`  unplaced (${u.reason}): ${u.code.split('\n')[0].trim()}`)
    }
  } else if (action === 'sets') {
    for (const s of res) {
      console.log(`${s.name}  ${s.probes} probe(s)  ${s.project || ''}  ${s.created}`)
    }
    if (!res.length) console.log('no probe sets')
  } else console.log(`dropped ${res.dropped}`)
}

// The require('bugbear') lines saved and placed with the probes, counted apart from them
function loadsNote(n) {
  return n ? ` and ${n} bugbear load(s)` : ''
}

function printSummary(s) {
  const out = (l) => console.error(l)
  out('')
  out(
    `bugbear: ${s.entries} entries from ${s.runs} run(s), exit ${s.exitCode}, ${s.ms}ms (${s.file})`
  )
  for (const sc of s.scopes) out(`  ${sc.scope}  ${sc.count}`)
  if (s.errors.length) {
    out('errors:')
    for (const e of s.errors) out('  ' + line(e))
  }
  if (s.last.length) {
    out('last:')
    for (const e of s.last) out('  ' + line(e))
  }
  if (!s.entries) out('  (nothing logged: is bugbear required, and BUGBEAR_FILE honoured?)')
}

function printJSON(v) {
  console.log(JSON.stringify(v, null, 2))
}

const sub = argv()[0]
if (sub === '--help' || sub === '-h' || sub === 'help') {
  console.log(`bugbear — debug event log for Bare/Node

  bugbear [file]        browse a log in the TUI (also: bugbear tui [file])
  bugbear query         filter entries (--scope --tag --grep --since --run --map --json)
  bugbear overview      runs and scope tree with counts
  bugbear run -- <cmd>  run a command, then summarise what it logged
  bugbear wait          block until a matching entry is logged
  bugbear clear         empty the log file
  bugbear mcp           run the MCP server on stdio (or: bugbear-mcp under node)
  bugbear probes        list probes (temporary __bugbear calls), incl. node_modules + links
  bugbear probes strip  remove them
  bugbear probes save <name> [--strip] / apply <name> / sets / drop <name>
  bugbear park <name>   save probes and park the debug context (uses rabbit-warren if installed)
  bugbear resume <name> bring a parked context back
  bugbear init          install the Claude Code skill into ./.claude/skills

Run "bugbear <command> --help" for flags.`)
} else if (sub && !commands[sub] && !sub.startsWith('-') && !require('fs').existsSync(sub)) {
  console.error(`Unknown command or file: ${sub}. Run "bugbear --help".`)
  process.exit(1)
} else {
  Promise.resolve((commands[sub] || commands.tui)()).catch((err) => {
    console.error(err.message || err)
    process.exit(1)
  })
}
