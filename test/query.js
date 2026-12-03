const { test } = require('brittle')
const fs = require('fs')
const path = require('path')
const bugbear = require('../index.js')
const { LogReader, read, query, overview, wait, pluck, parseSince } = require('../lib/query')
const { createServer } = require('../lib/mcp')

let _counter = 0
function tmpFile() {
  return path.join(__dirname, `_tmp-q-${Date.now()}-${_counter++}.jsonl`)
}

function entry(o) {
  return JSON.stringify({
    scope: ['a'],
    data: {},
    ts: Date.now(),
    stack: '    at x (f.js:1:1)',
    ...o
  })
}

test('entries carry the run id of this process', (t) => {
  const file = tmpFile()
  bugbear('s', { file })({ x: 1 })
  const [e] = read(file)
  t.is(e.run, bugbear.run)
  t.is(e.seq, 0)
  fs.unlinkSync(file)
})

test('reader holds back partial lines and resets on truncate', (t) => {
  const file = tmpFile()
  fs.writeFileSync(file, entry({ data: { i: 0 } }) + '\n' + '{"scope":["a"],"da')
  const r = new LogReader(file)
  r.update()
  t.is(r.entries.length, 1)
  fs.appendFileSync(file, 'ta":{"i":1},"ts":1}\n')
  r.update()
  t.is(r.entries.length, 2)
  t.is(r.entries[1].data.i, 1)
  fs.writeFileSync(file, '')
  r.update()
  t.is(r.entries.length, 0)
  fs.unlinkSync(file)
})

test('query filters by scope prefix, tag, grep and run', (t) => {
  const file = tmpFile()
  fs.writeFileSync(
    file,
    [
      entry({ run: 'r1', ts: 1, scope: ['swarm', 'peers'], data: { event: 'connected' } }),
      entry({ run: 'r1', ts: 2, scope: ['swarm'], data: { event: 'refused' }, tags: ['err'] }),
      entry({ run: 'r2', scope: ['swarm', 'peers'], data: { event: 'connected' } }),
      entry({ run: 'r2', scope: ['core'], data: { length: 3 } })
    ].join('\n') + '\n'
  )
  const entries = read(file)
  t.is(query(entries, { scope: 'swarm' }).matched, 3)
  t.is(query(entries, { scope: 'swarm/peers' }).matched, 2)
  t.is(query(entries, { scope: 'swarm/peer' }).matched, 0, 'segment match, not string prefix')
  t.is(query(entries, { tag: 'err' }).matched, 1)
  t.is(query(entries, { grep: 'REFUSED' }).matched, 1)
  t.is(query(entries, { run: 'latest' }).matched, 2)
  t.is(query(entries, { run: 'r1' }).matched, 2)
  t.is(query(entries, { after: 1 }).matched, 2)
  fs.unlinkSync(file)
})

test('query keeps most recent by default, earliest with head', (t) => {
  const file = tmpFile()
  fs.writeFileSync(file, [0, 1, 2, 3].map((i) => entry({ data: { i } })).join('\n') + '\n')
  const entries = read(file)
  const tail = query(entries, { limit: 2 })
  t.alike(
    tail.entries.map((e) => e.data.i),
    [2, 3]
  )
  t.is(tail.matched, 4)
  t.is(tail.cursor, 3)
  const head = query(entries, { limit: 2, head: true })
  t.alike(
    head.entries.map((e) => e.data.i),
    [0, 1]
  )
  fs.unlinkSync(file)
})

test('since filters by time', (t) => {
  const now = Date.now()
  t.is(parseSince('30s', now), now - 30000)
  t.is(parseSince('5m', now), now - 300000)
  const entries = [
    { seq: 0, scope: ['a'], data: {}, ts: now - 120000 },
    { seq: 1, scope: ['a'], data: {}, ts: now - 1000 }
  ]
  t.is(query(entries, { since: '1m' }).matched, 1)
})

test('map plucks paths with wildcards over arrays and Maps', (t) => {
  const file = tmpFile()
  const m = new Map([
    ['p1', { latency: 10 }],
    ['p2', { latency: 20 }]
  ])
  bugbear('s', { file })({ peers: [{ latency: 1 }, { latency: 2 }], byKey: m })
  const entries = read(file)
  t.alike(query(entries, { map: 'peers.*.latency' }).entries[0].data, [1, 2])
  t.alike(query(entries, { map: 'peers.1.latency' }).entries[0].data, 2)
  t.alike(query(entries, { map: 'byKey.p2.latency' }).entries[0].data, 20)
  t.alike(query(entries, { map: 'byKey.*.latency' }).entries[0].data, {
    '<Map>': [
      ['p1', 10],
      ['p2', 20]
    ]
  })
  t.is(query(entries, { map: 'nope.deeper' }).entries[0].data, '<undefined>')
  t.alike(pluck({ a: { b: 1 } }, 'a.b'), 1)
  fs.unlinkSync(file)
})

test('output is plain JSON and compact by default', (t) => {
  const file = tmpFile()
  bugbear('s', { file })({
    small: Buffer.from('hi'),
    big: Buffer.alloc(100),
    n: 10n,
    u: undefined,
    long: 'x'.repeat(1000),
    set: new Set([1])
  })
  const entries = read(file)
  const [e] = query(entries).entries
  t.is(e.data.small, '<Buffer 2b 6869>')
  t.ok(e.data.big.startsWith('<Buffer 100b 0000'))
  t.ok(e.data.big.endsWith('…>'))
  t.is(e.data.n, '10n')
  t.is(e.data.u, '<undefined>')
  t.ok(e.data.long.length < 500)
  t.alike(e.data.set, { '<Set>': [1] })
  t.ok(e.at.includes('query.js'), 'call site points at the logging line')
  t.absent(e.stack)

  const [full] = query(entries, { full: true }).entries
  t.is(full.data.long.length, 1000)
  t.ok(full.stack)
  fs.unlinkSync(file)
})

test('overview summarises runs and scope tree', (t) => {
  const file = tmpFile()
  fs.writeFileSync(
    file,
    [
      entry({ run: 'r1', scope: ['swarm', 'peers'], tags: ['x'] }),
      entry({ run: 'r2', scope: ['swarm'] }),
      entry({ run: 'r2', scope: ['core'] })
    ].join('\n') + '\n'
  )
  const o = overview(read(file))
  t.is(o.total, 3)
  t.is(o.latestRun, 'r2')
  t.alike(
    o.runs.map((r) => [r.run, r.count]),
    [
      ['r1', 1],
      ['r2', 2]
    ]
  )
  t.alike(
    o.scopes.map((s) => [s.scope, s.count]),
    [
      ['core', 1],
      ['swarm', 2],
      ['swarm/peers', 1]
    ]
  )
  t.alike(o.scopes[2].tags, ['x'])
  fs.unlinkSync(file)
})

test('wait resolves on a new matching entry', async (t) => {
  const file = tmpFile()
  fs.writeFileSync(file, entry({ scope: ['swarm'], data: { event: 'old' } }) + '\n')
  const log = bugbear('swarm', { file })
  setTimeout(() => log({ event: 'noise' }), 50)
  setTimeout(() => log({ event: 'connected' }), 100)
  const res = await wait(file, { grep: 'connected', timeout: 2000, interval: 20 })
  t.is(res.timedOut, false)
  t.is(res.entries.length, 1)
  t.is(res.entries[0].data.event, 'connected')
  fs.unlinkSync(file)
})

test('wait times out', async (t) => {
  const file = tmpFile()
  const res = await wait(file, { grep: 'never', timeout: 100, interval: 20 })
  t.is(res.timedOut, true)
  t.is(res.entries.length, 0)
})

test('mcp: initialize, list and call tools', async (t) => {
  const file = tmpFile()
  fs.writeFileSync(
    file,
    [
      entry({ run: 'r1', ts: 1, data: { v: 1 } }),
      entry({ run: 'r2', ts: 10, data: { v: 2 } })
    ].join('\n') + '\n'
  )
  const out = []
  const server = createServer({ file, write: (m) => out.push(m) })

  await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18' }
  })
  t.is(out[0].result.serverInfo.name, 'bugbear')
  t.ok(out[0].result.instructions.includes('__bugbear'))

  await server.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })
  t.is(out.length, 1, 'notifications get no response')

  await server.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  t.alike(
    out[1].result.tools.map((x) => x.name),
    [
      'bugbear_overview',
      'bugbear_query',
      'bugbear_wait',
      'bugbear_probes',
      'bugbear_park',
      'bugbear_resume',
      'bugbear_clear',
      'bugbear_run'
    ]
  )

  await server.handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'bugbear_query', arguments: {} }
  })
  const res = JSON.parse(out[2].result.content[0].text)
  t.is(res.matched, 1, 'defaults to latest run')
  t.is(res.entries[0].data.v, 2)

  await server.handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'bugbear_query', arguments: { grep: '(' } }
  })
  t.is(out[3].result.isError, true, 'tool errors are reported as isError results')

  await server.handle({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'bugbear_clear', arguments: {} }
  })
  t.is(fs.readFileSync(file, 'utf8'), '')

  await server.handle({ jsonrpc: '2.0', id: 6, method: 'nope' })
  t.is(out[5].error.code, -32601)
  fs.unlinkSync(file)
})

test('latest run includes other processes logging at the same time', (t) => {
  const entries = [
    { seq: 0, run: 'old', scope: ['a'], data: {}, ts: 100 },
    { seq: 1, run: 'old', scope: ['a'], data: {}, ts: 200 },
    { seq: 2, run: 'peerA', scope: ['peer', 'a'], data: {}, ts: 1000 },
    { seq: 3, run: 'peerB', scope: ['peer', 'b'], data: {}, ts: 1001 },
    { seq: 4, run: 'peerA', scope: ['peer', 'a'], data: {}, ts: 1005 },
    { seq: 5, run: 'peerB', scope: ['peer', 'b'], data: {}, ts: 1006 }
  ]
  const res = query(entries, { run: 'latest' })
  t.is(res.matched, 4, 'both peers, not the old run')
  t.alike(overview(entries).latestRuns.sort(), ['peerA', 'peerB'])
})

test('reader decodes multi-byte characters split across reads', (t) => {
  const file = tmpFile()
  const line = Buffer.from(entry({ data: { s: 'héllo 🐻' } }) + '\n')
  const cut = line.indexOf(Buffer.from('🐻')) + 2
  fs.writeFileSync(file, line.subarray(0, cut))
  const r = new LogReader(file)
  r.update()
  fs.appendFileSync(file, line.subarray(cut))
  r.update()
  t.is(r.entries[0].data.s, 'héllo 🐻')
  fs.unlinkSync(file)
})

test('wait still sees new entries after the log is cleared', async (t) => {
  const file = tmpFile()
  fs.writeFileSync(file, [0, 1, 2].map((i) => entry({ data: { i } })).join('\n') + '\n')
  setTimeout(() => fs.writeFileSync(file, ''), 40)
  setTimeout(() => fs.appendFileSync(file, entry({ data: { event: 'fresh' } }) + '\n'), 80)
  const res = await wait(file, { grep: 'fresh', timeout: 2000, interval: 20 })
  t.is(res.timedOut, false)
  fs.unlinkSync(file)
})

test('mcp: invalid messages get an error instead of crashing', async (t) => {
  const out = []
  const server = createServer({ file: tmpFile(), write: (m) => out.push(m) })
  await server.handle(null)
  await server.handle(42)
  t.is(out.length, 2)
  t.is(out[0].error.code, -32600)
  await server.handle({ jsonrpc: '2.0', id: 1, method: 'ping' })
  t.alike(out[2].result, {})
})

test('capture keeps errors, class getters, typed arrays and shared refs', (t) => {
  function onData() {}
  const file = tmpFile()
  class Core {
    constructor() {
      this._length = 3
      this.key = Buffer.from('ab', 'hex')
    }

    get length() {
      return this._length
    }

    get broken() {
      throw new Error('nope')
    }
  }
  const shared = { id: 1 }
  const cycle = { name: 'loop' }
  cycle.self = cycle
  const err = new Error('boom', { cause: new TypeError('inner') })
  err.code = 'E_BOOM'
  bugbear('s', { file })({
    err,
    core: new Core(),
    u8: new Uint8Array([1, 2, 255]),
    u16: new Uint16Array([7]),
    a: shared,
    b: shared,
    cycle,
    when: new Date(0),
    fn: onData
  })
  const [e] = query(read(file)).entries
  t.is(e.data.err['<Error>'], 'Error: boom')
  t.is(e.data.err.code, 'E_BOOM')
  t.is(e.data.err.cause['<Error>'], 'TypeError: inner')
  t.ok(e.data.err.stack.split('\n').length <= 5, 'stack trimmed when compact')
  t.is(e.data.core['<class>'], 'Core')
  t.is(e.data.core.length, 3, 'getter captured')
  t.ok(/threw: /.test(e.data.core.broken))
  t.is(e.data.u8, '<Buffer 3b 0102ff>')
  t.alike(e.data.u16, { '<Uint16Array 1>': [7] })
  t.alike(e.data.a, { id: 1 })
  t.alike(e.data.b, { id: 1 }, 'shared reference is not circular')
  t.is(e.data.cycle.self, '<Circular>')
  t.is(e.data.when, '1970-01-01T00:00:00.000Z')
  t.is(e.data.fn, '<Function onData>')
  t.is(query(read(file), { map: 'core.length' }).entries[0].data, 3)
  fs.unlinkSync(file)
})

test('capture caps depth', (t) => {
  const file = tmpFile()
  let deep = { v: 'bottom' }
  for (let i = 0; i < 20; i++) deep = { next: deep }
  bugbear('s', { file })(deep)
  const text = JSON.stringify(query(read(file)).entries[0].data)
  t.ok(text.includes('nested too deep'))
  t.absent(text.includes('bottom'))
  fs.unlinkSync(file)
})

test('bugbear run summarises what the command logged', (t) => {
  const { spawnSync } = require('child_process')
  const dir = path.join(__dirname, `_tmp-run-${Date.now()}`)
  fs.mkdirSync(dir)
  const script = path.join(dir, 't.js')
  fs.writeFileSync(
    script,
    `require(${JSON.stringify(path.join(__dirname, '..'))})\n__bugbear('a')({ x: 1 })\n__bugbear('b')({ e: new Error('bad') })\nprocess.exitCode = 2\n`
  )
  const file = path.join(dir, 'log.jsonl')
  fs.writeFileSync(file, entry({ scope: ['old'] }) + '\n')
  const runtime = typeof Bare !== 'undefined' ? 'bare' : 'node'
  const r = spawnSync(
    runtime,
    [path.join(__dirname, '..', 'bin.js'), 'run', '--json', '--file', file, '--', 'node', script],
    { cwd: dir }
  )
  t.is(r.status, 2, 'exit code passed through')
  const sum = JSON.parse(r.stderr.toString())
  t.is(sum.entries, 2, 'only entries from this run')
  t.is(sum.errors.length, 1)
  t.alike(
    sum.scopes.map((s) => s.scope),
    ['a', 'b']
  )
  const logged = fs.readFileSync(file, 'utf8').trim().split('\n').slice(1).map(JSON.parse)
  t.ok(sum.group && logged.every((e) => e.group === sum.group), 'entries carry the run group')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('latest is exactly the processes of the newest bugbear run group', (t) => {
  const entries = [
    { seq: 0, run: 'other', scope: ['a'], data: {}, ts: 1000 },
    { seq: 1, run: 'peerA', group: 'g1', scope: ['a'], data: {}, ts: 1001 },
    { seq: 2, run: 'other', scope: ['a'], data: {}, ts: 1500 },
    { seq: 3, run: 'peerB', group: 'g1', scope: ['b'], data: {}, ts: 1600 },
    { seq: 4, run: 'peerA', group: 'g1', scope: ['a'], data: {}, ts: 1700 }
  ]
  const res = query(entries, { run: 'latest' })
  t.is(res.matched, 3, 'the overlapping process outside the group is left out')
  t.is(query(entries, { run: 'g1' }).matched, 3, 'a group id works as --run')
  t.is(res.entries[0].group, 'g1')
})

test('capture: NaN, Infinity, DataView and large buffers', (t) => {
  const { encode } = require('../lib/serialize')
  const { plain } = require('../lib/query')
  const enc = encode({
    n: NaN,
    i: -Infinity,
    dv: new DataView(new Uint8Array([1, 2, 3]).buffer, 1, 2),
    big: Buffer.alloc(10000, 1)
  })
  const out = JSON.parse(JSON.stringify(enc))
  t.alike(out.n, { __type: 'Number', value: 'NaN' })
  t.alike(out.dv, { __type: 'Buffer', hex: '0203' })
  t.is(out.big.length, 10000)
  t.is(out.big.hex.length, 4096 * 2, 'hex capped')
  if (plain) {
    const p = plain(out)
    t.is(p.i, '-Infinity')
    t.ok(/<Buffer 10000b/.test(p.big))
  }
})

test('mcp: bugbear_run runs a command, groups its processes and summarises', async (t) => {
  const dir = path.join(__dirname, `_tmp-mcprun-${Date.now()}`)
  fs.mkdirSync(dir)
  const file = path.join(dir, 'log.jsonl')
  const script = path.join(dir, 't.js')
  fs.writeFileSync(
    script,
    `require(${JSON.stringify(path.join(__dirname, '..'))})\n__bugbear('x')({ n: 1 })\nconsole.log('hello out')\n`
  )
  const out = []
  const server = createServer({ file, write: (m) => out.push(m) })
  await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'bugbear_run', arguments: { command: ['node', script], cwd: dir } }
  })
  const res = JSON.parse(out[0].result.content[0].text)
  t.is(res.exitCode, 0, JSON.stringify(res))
  t.is(res.entries, 1)
  t.ok(res.stdout.includes('hello out'))
  t.is(query(read(file), { run: 'latest' }).entries[0].group, res.group)

  await server.handle({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: {
      name: 'bugbear_run',
      arguments: { command: ['node', '-e', 'setTimeout(() => {}, 60000)'], timeout: 300 }
    }
  })
  const slow = JSON.parse(out[1].result.content[0].text)
  t.is(slow.timedOut, true)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('mcp: bugbear_run timeout kills the whole process tree and returns', async (t) => {
  const out = []
  const server = createServer({ file: tmpFile(), write: (m) => out.push(m) })
  const started = Date.now()
  await server.handle({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'bugbear_run',
      arguments: { command: ['sh', '-c', 'sleep 30; echo hi'], timeout: 500 }
    }
  })
  const res = JSON.parse(out[0].result.content[0].text)
  t.is(res.timedOut, true)
  t.ok(Date.now() - started < 5000, 'did not wait for the grandchild')
})

test('mcp server: a UTF-8 character split across stdin chunks survives', async (t) => {
  const { spawn } = require('child_process')
  const runtime = typeof Bare !== 'undefined' ? 'bare' : 'node'
  const child = spawn(runtime, [path.join(__dirname, '..', 'bin-mcp.js')], {
    stdio: ['pipe', 'pipe', 'ignore']
  })
  let got = ''
  child.stdout.on('data', (d) => (got += d.toString()))
  const msg = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 'é€', method: 'ping' }) + '\n')
  const cut = msg.indexOf(Buffer.from('€')) + 1
  child.stdin.write(msg.subarray(0, cut))
  await new Promise((resolve) => setTimeout(resolve, 200))
  child.stdin.write(msg.subarray(cut))
  await new Promise((resolve) => setTimeout(resolve, 500))
  child.stdin.end()
  await new Promise((resolve) => child.on('exit', resolve))
  t.is(JSON.parse(got.trim().split('\n')[0]).id, 'é€')
})
