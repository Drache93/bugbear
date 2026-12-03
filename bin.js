#!/usr/bin/env bare
'use strict'

const path = require('path')
const process = require('process')
const { command, flag, arg, argv } = require('paparam')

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
    const fs = require('fs')
    const dest = path.join(p.flags.dir || '.', '.claude', 'skills', 'bugbear')
    fs.mkdirSync(dest, { recursive: true })
    fs.copyFileSync(path.join(__dirname, 'skill', 'SKILL.md'), path.join(dest, 'SKILL.md'))
    console.log('installed skill to ' + path.join(dest, 'SKILL.md'))
    console.log('add the MCP server with: claude mcp add bugbear -- npx -y bugbear-mcp')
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

function printJSON(v) {
  console.log(JSON.stringify(v, null, 2))
}

const sub = argv()[0]
if (sub === '--help' || sub === '-h' || sub === 'help') {
  console.log(`bugbear — debug event log for Bare/Node

  bugbear [file]        browse a log in the TUI (also: bugbear tui [file])
  bugbear query         filter entries (--scope --tag --grep --since --run --map --json)
  bugbear overview      runs and scope tree with counts
  bugbear wait          block until a matching entry is logged
  bugbear clear         empty the log file
  bugbear mcp           run the MCP server on stdio (or: bugbear-mcp under node)
  bugbear init          install the Claude Code skill into ./.claude/skills

Run "bugbear <command> --help" for flags.`)
} else {
  Promise.resolve((commands[sub] || commands.tui)()).catch((err) => {
    console.error(err.message || err)
    process.exit(1)
  })
}
