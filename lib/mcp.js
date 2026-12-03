// Minimal MCP server (JSON-RPC 2.0 over newline-delimited stdio). No SDK so it
// runs unchanged on Bare and Node.
const path = require('path')
const process = require('process')
const fs = require('fs')
const { read, query, overview, wait } = require('./query')
const { version } = require('../package.json')

const INSTRUCTIONS = `bugbear shows what a Bare/Node program actually did at runtime, so you check
instead of guessing.

WHEN: use it whenever you are about to reason about runtime state you have not
seen: a test fails or hangs and the code doesn't explain why, the order or values
of async events matter (Hypercore, Hyperswarm, Autobase, Corestore, streams, RPC,
timers), a fix "should work" but doesn't, behaviour differs between runs, or you
would otherwise add console.log. Skip it for logic you can read from the code.

HOW:
1. Check bugbear_probes action "sets": re-apply a saved probe set for this
   subsystem if one exists. Otherwise require('bugbear') once (entry point or
   test; npm i -D bugbear if missing, and tell the user), then add probes:
   __bugbear('scope')({ ...data }) or __bugbear(['parent', 'child'])({ ... }).
   One statement per line, never as the body of a brace-less if/else. Before
   adding probes to a file git doesn't track (node_modules, uncommitted new
   files), call bugbear_probes action "track" with that file so it can be
   stripped later. Whole objects are fine: class getters (core.length,
   core.key) and Errors are captured.
2. Run the test or app (\`bugbear run -- <cmd>\` prints a summary of what was
   logged). Every process start is a new run.
3. bugbear_overview (missing scopes mean the code never ran), then bugbear_query
   (defaults to the latest run plus any other processes logging at the same
   time, e.g. spawned peers; use map to pull fields). bugbear_wait blocks until
   an async event is logged.
4. State what the log showed, then fix.
5. Clean up before calling the work done: bugbear_probes strip (check its
   "manual" list and git diff afterwards), or save with strip=true to keep the
   probes for a tricky subsystem. If the user switches to something else before
   the bug is solved, bugbear_park (tell them first: it resets the working tree,
   all saved), and bugbear_resume later.`

const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05']

const FILE_PROP = {
  type: 'string',
  description:
    'Log file path (default: --file passed to the server, $BUGBEAR_FILE, or ./bugbear.jsonl)'
}

const FILTER_PROPS = {
  scope: { type: 'string', description: 'Scope prefix, "/"-separated, e.g. "hyperswarm/peers"' },
  tag: { type: 'string', description: 'Only entries with this tag' },
  grep: {
    type: 'string',
    description: 'Case-insensitive regex matched against the entry data JSON'
  },
  since: {
    type: 'string',
    description: 'Only entries newer than this: "30s", "5m", "2h" or an ISO date'
  },
  run: {
    type: 'string',
    description:
      '"latest" (default: the newest run plus any other processes logging at the same time, e.g. spawned peers), "all", or a run id from bugbear_overview'
  },
  after: {
    type: 'number',
    description:
      "Only entries with seq greater than this (use a previous result's cursor to page forward)"
  }
}

const ROOT_PROP = {
  type: 'string',
  description: "Project root (default: the server's working directory)"
}

const TOOLS = [
  {
    name: 'bugbear_overview',
    description:
      'Summarise a bugbear log: total entries, runs (one per process start) and the scope tree with counts. Call this first to see what was logged.',
    inputSchema: { type: 'object', properties: { file: FILE_PROP } }
  },
  {
    name: 'bugbear_query',
    description:
      'Read bugbear log entries, filtered by scope/tag/regex/time/run. Returns the most recent matches (limit) with call site and data. Long buffers, strings and arrays are truncated unless full=true.',
    inputSchema: {
      type: 'object',
      properties: {
        file: FILE_PROP,
        ...FILTER_PROPS,
        map: {
          type: 'string',
          description:
            'Dot-path into each entry\'s data to return just that field, e.g. "peers.*.latency" ("*" fans out over arrays/objects/Maps)'
        },
        limit: {
          type: 'number',
          description: 'Max entries to return, most recent kept (default 50, 0 = all)'
        },
        head: {
          type: 'boolean',
          description: 'Keep the earliest matches instead of the most recent'
        },
        full: { type: 'boolean', description: 'No truncation and include the full stack trace' }
      }
    }
  },
  {
    name: 'bugbear_wait',
    description:
      'Block until a new entry matching the filters is logged (after the current end of the file, or after `after`), or until timeout. Use while an app/test runs to catch async events.',
    inputSchema: {
      type: 'object',
      properties: {
        file: FILE_PROP,
        ...FILTER_PROPS,
        run: { type: 'string', description: '"all" (default) or a run id' },
        map: { type: 'string', description: 'Dot-path into data, as in bugbear_query' },
        limit: { type: 'number', description: 'Max entries to return (default 50)' },
        timeout: { type: 'number', description: 'Milliseconds to wait (default 10000, max 120000)' }
      }
    }
  },
  {
    name: 'bugbear_probes',
    description:
      'Manage probes: __bugbear(...) statements added while debugging, found in the project, in edited node_modules files and in linked packages. ' +
      "list: show them. `probes` can be stripped; `manual` ones can't (each has a reason) and must be removed by hand. " +
      'strip: remove every probe there is evidence was added (git diff, or a saved original) plus the bugbear require added for them; the normal cleanup when done. Check `manual` in the result and `git diff` afterwards. ' +
      'track: save the original of files before you add probes to files git does not track (node_modules, new files), so strip can remove them later. ' +
      'save: store probes as a named probe set to reuse later (strip=true also removes them, replace=true overwrites a set). apply: re-insert a saved set (matched by surrounding code, so it survives code changes and works in other worktrees). ' +
      'sets: list saved sets. drop: delete a set. Prefer re-applying an existing set for a subsystem over writing new probes.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'strip', 'track', 'save', 'apply', 'sets', 'drop']
        },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'track: files to save the original of'
        },
        replace: { type: 'boolean', description: 'save: overwrite an existing set' },
        name: {
          type: 'string',
          description: 'Probe set name (save/apply/drop), e.g. "swarm-handshake"'
        },
        strip: { type: 'boolean', description: 'save: also remove the probes after saving' },
        root: ROOT_PROP,
        modules: {
          type: 'boolean',
          description: 'Include node_modules and linked packages (default true)'
        }
      },
      required: ['action']
    }
  },
  {
    name: 'bugbear_park',
    description:
      'Park the current debugging context when switching away from it mid-investigation (the user asks for something else, another branch, an urgent fix). ' +
      'Always saves the probes as the probe set park.<name>. If rabbit-warren is installed it also stashes the whole working state (in-progress fix, untracked files, node_modules edits) ' +
      'and then cleans the repo with git reset --hard and git clean -fd; when node_modules files were edited it also deletes node_modules and runs npm i, which is slow and needs the network. ' +
      'Probes in linked repos are removed (they are in the probe set). Without rabbit-warren it only removes the probes and tells you what is left for git. ' +
      'Tell the user before parking. Do not use for normal cleanup: use bugbear_probes strip.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name for the context, e.g. "replication-stall"' },
        root: ROOT_PROP
      },
      required: ['name']
    }
  },
  {
    name: 'bugbear_resume',
    description:
      'Bring back a context parked with bugbear_park: restores the rabbit-warren session if there is one, and re-applies the probe set. ' +
      'If the code moved on, files may come back with merge conflicts (listed in `conflicts`) to resolve.',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, root: ROOT_PROP },
      required: ['name']
    }
  },
  {
    name: 'bugbear_clear',
    description: 'Empty the log file, e.g. before reproducing a bug so only fresh entries remain.',
    inputSchema: { type: 'object', properties: { file: FILE_PROP } }
  }
]

function createServer({ file: defaultFile, write }) {
  const resolveFile = (f) => path.resolve(f || defaultFile)

  const handlers = {
    bugbear_overview(args) {
      return overview(read(resolveFile(args.file)))
    },
    bugbear_query(args) {
      return query(read(resolveFile(args.file)), { run: 'latest', ...args })
    },
    bugbear_wait(args) {
      const timeout = Math.min(Number(args.timeout) || 10000, 120000)
      return wait(resolveFile(args.file), { ...args, timeout })
    },
    bugbear_probes(args) {
      const probes = require('./probes')
      const root = args.root || '.'
      const opts = { modules: args.modules !== false }
      switch (args.action) {
        case 'list': {
          const res = probes.scan(root, opts)
          return {
            probes: res.probes.filter((p) => p.strippable),
            manual: [...res.probes.filter((p) => !p.strippable), ...res.inline],
            loads: res.loads,
            rabbitWarren: require('./park').wrnAvailable(root)
          }
        }
        case 'track':
          return probes.track(args.files || [])
        case 'strip':
          return probes.strip(root, opts)
        case 'save': {
          const res = probes.save(root, args.name, { ...opts, replace: !!args.replace })
          if (args.strip) res.strip = probes.strip(root, opts)
          return res
        }
        case 'apply':
          return probes.apply(root, args.name)
        case 'sets':
          return probes.sets()
        case 'drop':
          return probes.drop(args.name)
      }
      throw new Error('Unknown action: ' + args.action)
    },
    bugbear_park(args) {
      return require('./park').park(args.root || '.', args.name)
    },
    bugbear_resume(args) {
      return require('./park').resume(args.root || '.', args.name)
    },
    bugbear_clear(args) {
      const file = resolveFile(args.file)
      try {
        fs.writeFileSync(file, '')
      } catch (err) {
        if (err.code !== 'ENOENT') throw err
      }
      return { cleared: file }
    }
  }

  async function handle(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      write({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } })
      return
    }
    const { id, method } = msg
    const params = msg.params || {}
    const isRequest = id !== undefined && id !== null
    try {
      let result
      switch (method) {
        case 'initialize':
          result = {
            protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion)
              ? params.protocolVersion
              : PROTOCOL_VERSIONS[0],
            capabilities: { tools: {} },
            serverInfo: { name: 'bugbear', version },
            instructions: INSTRUCTIONS
          }
          break
        case 'ping':
          result = {}
          break
        case 'tools/list':
          result = { tools: TOOLS }
          break
        case 'tools/call': {
          const fn = handlers[params.name]
          if (!fn) throw rpcError(-32602, 'Unknown tool: ' + params.name)
          try {
            const out = await fn(params.arguments || {})
            result = { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] }
          } catch (err) {
            result = {
              content: [{ type: 'text', text: String(err.message || err) }],
              isError: true
            }
          }
          break
        }
        default:
          if (!isRequest) return // notifications we don't care about
          throw rpcError(-32601, 'Method not found: ' + method)
      }
      if (isRequest) write({ jsonrpc: '2.0', id, result })
    } catch (err) {
      if (isRequest) {
        write({
          jsonrpc: '2.0',
          id,
          error: { code: err.code || -32603, message: String(err.message || err) }
        })
      }
    }
  }

  return { handle }
}

function rpcError(code, message) {
  const err = new Error(message)
  err.code = code
  return err
}

function serve({ file }) {
  const write = (msg) => process.stdout.write(JSON.stringify(msg) + '\n')
  const server = createServer({ file, write })
  let buf = ''
  process.stdin.on('data', (chunk) => {
    buf += chunk.toString()
    let nl
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
        continue
      }
      server.handle(msg).catch(() => {})
    }
  })
  process.stdin.on('end', () => process.exit(0))
}

module.exports = { serve, createServer, TOOLS }
