const fs = require('fs')

// Incrementally reads a bugbear JSONL file. Safe to call update() repeatedly
// while a writer is appending: partial trailing lines are held back, and a
// truncated/cleared file resets the reader.
class LogReader {
  constructor(file) {
    this.file = file
    this.entries = []
    this.offset = 0
    this.resets = 0
    this._partial = Buffer.alloc(0)
  }

  update() {
    let fd
    try {
      fd = fs.openSync(this.file, 'r')
    } catch {
      this._reset()
      return 0
    }
    try {
      const size = fs.fstatSync(fd).size
      if (size < this.offset) this._reset()
      if (size === this.offset) return 0
      const buf = Buffer.alloc(size - this.offset)
      fs.readSync(fd, buf, 0, buf.length, this.offset)
      this.offset = size
      // Split on the last newline in bytes, so a multi-byte character cut off
      // at the end of a read is decoded once it is complete
      const data = this._partial.length ? Buffer.concat([this._partial, buf]) : buf
      const nl = data.lastIndexOf(10)
      this._partial = data.subarray(nl + 1)
      if (nl < 0) return 0
      const lines = data.subarray(0, nl).toString().split('\n')
      let added = 0
      for (const line of lines) {
        if (!line) continue
        let entry
        try {
          entry = JSON.parse(line)
        } catch {
          continue
        }
        entry.seq = this.entries.length
        this.entries.push(entry)
        added++
      }
      return added
    } finally {
      fs.closeSync(fd)
    }
  }

  _reset() {
    if (this.offset > 0) this.resets++
    this.entries = []
    this.offset = 0
    this._partial = Buffer.alloc(0)
  }
}

function read(file) {
  const reader = new LogReader(file)
  reader.update()
  return reader.entries
}

// '30s', '5m', '2h', '1d', a bare number of ms, or an ISO date. Returns a cutoff timestamp.
function parseSince(since, now = Date.now()) {
  if (since === undefined || since === null || since === '') return null
  if (typeof since === 'number') return now - since
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/.exec(String(since).trim())
  if (m) {
    const unit = { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] || 'ms']
    return now - Number(m[1]) * unit
  }
  const t = Date.parse(since)
  if (Number.isNaN(t)) throw new Error('Invalid since: ' + since)
  return t
}

function toScopeArray(scope) {
  if (scope === undefined || scope === null || scope === '') return null
  if (Array.isArray(scope)) return scope.map(String)
  return String(scope).split('/').filter(Boolean)
}

function latestRun(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].run) return entries[i].run
  }
  return null
}

// The newest run plus every run that was still logging when it started:
// a test that spawns several peer processes produces one run per process,
// and all of them belong to the latest reproduction.
function latestRuns(entries) {
  const newest = latestRun(entries)
  if (!newest) return []
  // Started by `bugbear run`: exactly the processes of that run
  let group = null
  for (let i = entries.length - 1; i >= 0 && !group; i--) {
    if (entries[i].run === newest) group = entries[i].group || false
  }
  if (group) {
    return [...new Set(entries.filter((e) => e.group === group).map((e) => e.run))]
  }
  const spans = new Map()
  for (const e of entries) {
    if (!e.run) continue
    const s = spans.get(e.run)
    if (!s) spans.set(e.run, { first: e.ts, last: e.ts })
    else {
      if (e.ts < s.first) s.first = e.ts
      if (e.ts > s.last) s.last = e.ts
    }
  }
  const start = spans.get(newest).first
  return [...spans].filter(([, s]) => s.last >= start).map(([run]) => run)
}

// Builds a predicate from query options. `run` is resolved against `entries`
// ('latest' -> the run id of the newest entry).
function matcher(opts = {}, entries = []) {
  const scope = toScopeArray(opts.scope)
  const tag = opts.tag ? String(opts.tag) : null
  const grep = opts.grep ? new RegExp(opts.grep, 'i') : null
  const cutoff = parseSince(opts.since)
  const after = opts.after === undefined || opts.after === null ? null : Number(opts.after)
  const runOpt = opts.run && opts.run !== 'all' ? opts.run : null
  const runs =
    runOpt === 'latest' ? new Set(latestRuns(entries)) : runOpt ? new Set([runOpt]) : null
  // A run id or a `bugbear run` group id
  const inRuns = (e) => runs.has(e.run) || (e.group !== undefined && runs.has(e.group))

  return function match(e) {
    if (after !== null && e.seq <= after) return false
    if (runs && !inRuns(e)) return false
    if (cutoff !== null && e.ts < cutoff) return false
    if (scope) {
      const es = Array.isArray(e.scope) ? e.scope : [e.scope]
      for (let i = 0; i < scope.length; i++) if (es[i] !== scope[i]) return false
    }
    if (tag && !(e.tags || []).includes(tag)) return false
    if (grep && !grep.test(JSON.stringify(e.data))) return false
    return true
  }
}

// Resolve a dot-path against encoded data. `*` fans out over arrays, objects,
// Maps and Sets; the result keeps the fanned-out keys so values stay labelled.
function pluck(val, path) {
  const parts = typeof path === 'string' ? path.split('.').filter(Boolean) : path
  if (parts.length === 0) return val
  if (val === null || typeof val !== 'object') return { __type: 'undefined' }
  const [head, ...rest] = parts

  if (val.__type === 'Map') {
    if (head === '*') {
      return { __type: 'Map', entries: val.entries.map(([k, v]) => [k, pluck(v, rest)]) }
    }
    const hit = val.entries.find(([k]) => String(k) === head)
    return hit ? pluck(hit[1], rest) : { __type: 'undefined' }
  }
  if (val.__type === 'Set') {
    if (head === '*') return val.values.map((v) => pluck(v, rest))
    return pluck(val.values[Number(head)], rest)
  }
  if (head === '*') {
    if (Array.isArray(val)) return val.map((v) => pluck(v, rest))
    const out = {}
    for (const k of Object.keys(val)) out[k] = pluck(val[k], rest)
    return out
  }
  if (!(head in val)) return { __type: 'undefined' }
  return pluck(val[head], rest)
}

// Converts encoded data into plain JSON that reads well in a terminal or an
// LLM context: special types become short descriptive strings, and with
// `compact` long buffers/strings/arrays are truncated.
function plain(val, opts = {}) {
  const maxBytes = opts.compact ? 32 : Infinity
  const maxString = opts.compact ? 400 : Infinity
  const maxItems = opts.compact ? 50 : Infinity

  function walk(v) {
    if (v === null || typeof v !== 'object') {
      if (typeof v === 'string' && v.length > maxString) {
        return v.slice(0, maxString) + `…(+${v.length - maxString} chars)`
      }
      return v
    }
    if (Array.isArray(v)) return list(v)
    switch (v.__type) {
      case 'undefined':
        return '<undefined>'
      case 'Circular':
        return '<Circular>'
      case 'BigInt':
        return v.value + 'n'
      case 'Buffer': {
        const bytes = v.length || v.hex.length / 2
        const shown = bytes > maxBytes ? v.hex.slice(0, maxBytes * 2) + '…' : v.hex
        return `<Buffer ${bytes}b ${shown}>`
      }
      case 'Map':
        return { '<Map>': list(v.entries) }
      case 'Set':
        return { '<Set>': list(v.values) }
      case 'Error': {
        const out = { '<Error>': `${v.name}: ${v.message}` }
        for (const k of Object.keys(v)) {
          if (k === '__type' || k === 'name' || k === 'message') continue
          // Compact: the stack trimmed to the first few frames
          out[k] = k === 'stack' && opts.compact ? trimStack(v.stack) : walk(v[k])
        }
        return out
      }
      case 'Function':
        return `<Function ${v.name || 'anonymous'}>`
      case 'Truncated':
        return `<${v.class || 'Object'} … (${v.reason === 'size' ? 'log size limit' : 'nested too deep'})>`
      case 'Date':
        return v.iso
      case 'RegExp':
        return v.source
      case 'Promise':
        return '<Promise>'
      case 'TypedArray':
        return { [`<${v.kind} ${v.length}>`]: list(v.values) }
      case 'Thrown':
        return `<threw: ${v.message}>`
      case 'Number':
        return v.value
    }
    const out = {}
    for (const k of Object.keys(v)) out[k === '__class' ? '<class>' : k] = walk(v[k])
    return out
  }

  function list(arr) {
    const out = arr.slice(0, maxItems).map(walk)
    if (arr.length > maxItems) out.push(`…(+${arr.length - maxItems} more)`)
    return out
  }

  return walk(val)
}

function trimStack(stack) {
  const lines = String(stack).split('\n')
  const frames = lines.filter((l) => /^\s+at /.test(l))
  const head = lines.filter((l) => !/^\s+at /.test(l)).join('\n')
  const kept = frames.slice(0, 3).map((l) => l.trim())
  if (frames.length > 3) kept.push(`…(+${frames.length - 3} frames)`)
  return [head, ...kept].join('\n')
}

// First stack frame, i.e. the line that called the logger.
function callsite(stack) {
  if (!stack) return null
  const line = stack.split('\n').find((l) => l.trim())
  return line ? line.trim().replace(/^at\s+/, '') : null
}

function format(e, opts = {}) {
  const compact = opts.full ? false : opts.compact !== false
  let data = e.data
  if (opts.map) data = pluck(data, opts.map)
  const out = {
    seq: e.seq,
    time: new Date(e.ts).toISOString(),
    run: e.run || null,
    ...(e.group && { group: e.group }),
    scope: Array.isArray(e.scope) ? e.scope.join('/') : e.scope
  }
  if (e.tags && e.tags.length) out.tags = e.tags
  out.at = callsite(e.stack)
  out.data = plain(data, { compact })
  if (opts.full) out.stack = e.stack
  return out
}

// Returns { total, matched, returned, entries, cursor }. `limit` keeps the most
// recent matches (pass `head: true` to keep the earliest instead).
function query(entries, opts = {}) {
  const match = matcher(opts, entries)
  const hits = entries.filter(match)
  const limit = opts.limit === undefined ? 50 : Number(opts.limit)
  const picked = limit > 0 ? (opts.head ? hits.slice(0, limit) : hits.slice(-limit)) : hits
  return {
    total: entries.length,
    matched: hits.length,
    returned: picked.length,
    cursor: entries.length ? entries[entries.length - 1].seq : -1,
    entries: picked.map((e) => format(e, opts))
  }
}

// Summary of what is in the log: runs and the scope tree with counts.
function overview(entries) {
  const runs = new Map()
  const scopes = new Map()
  for (const e of entries) {
    const runId = e.run || '(none)'
    let r = runs.get(runId)
    if (!r) runs.set(runId, (r = { run: runId, count: 0, first: e.ts, last: e.ts }))
    r.count++
    r.last = e.ts

    const parts = Array.isArray(e.scope) ? e.scope : [e.scope]
    for (let i = 1; i <= parts.length; i++) {
      const key = parts.slice(0, i).join('/')
      let s = scopes.get(key)
      if (!s) scopes.set(key, (s = { scope: key, count: 0, last: e.ts, tags: new Set() }))
      s.count++
      s.last = e.ts
      if (i === parts.length) for (const t of e.tags || []) s.tags.add(t)
    }
  }
  const iso = (t) => new Date(t).toISOString()
  return {
    total: entries.length,
    cursor: entries.length ? entries[entries.length - 1].seq : -1,
    latestRun: latestRun(entries),
    latestRuns: latestRuns(entries),
    runs: [...runs.values()].map((r) => ({ ...r, first: iso(r.first), last: iso(r.last) })),
    scopes: [...scopes.values()]
      .sort((a, b) => (a.scope < b.scope ? -1 : 1))
      .map((s) => {
        const o = { scope: s.scope, count: s.count, last: iso(s.last) }
        if (s.tags.size) o.tags = [...s.tags]
        return o
      })
  }
}

// Resolves when entries matching `opts` arrive after `opts.after` (default:
// the current end of the file), or when `timeout` ms pass.
function wait(file, opts = {}) {
  const reader = new LogReader(file)
  reader.update()
  const after =
    opts.after === undefined || opts.after === null
      ? reader.entries.length
        ? reader.entries[reader.entries.length - 1].seq
        : -1
      : Number(opts.after)
  const timeout = opts.timeout === undefined ? 10000 : Number(opts.timeout)
  const interval = opts.interval || 100
  const q = { ...opts, after, run: opts.run || 'all' }
  delete q.timeout

  return new Promise((resolve) => {
    const started = Date.now()
    let resets = reader.resets
    const tick = () => {
      reader.update()
      // Log cleared while waiting: seq restarted, so every new entry counts
      if (reader.resets !== resets) {
        resets = reader.resets
        q.after = -1
      }
      const res = query(reader.entries, q)
      if (res.matched > 0) return done({ timedOut: false, ...res })
      if (Date.now() - started >= timeout) return done({ timedOut: true, ...res })
    }
    const timer = setInterval(tick, interval)
    function done(res) {
      clearInterval(timer)
      resolve(res)
    }
    tick()
  })
}

// What a run produced: counts per scope, entries that carry an Error, and
// the last few entries. Used by `bugbear run`.
function summarize(entries, { last = 5 } = {}) {
  const errors = []
  const hasError = (v, depth = 0) => {
    if (!v || typeof v !== 'object' || depth > 4) return false
    if (v.__type === 'Error') return true
    return Object.values(v).some((x) => hasError(x, depth + 1))
  }
  for (const e of entries) {
    if (hasError(e.data) || (e.tags || []).some((t) => /err/i.test(t))) errors.push(format(e))
  }
  const o = overview(entries)
  return {
    entries: entries.length,
    runs: o.runs.length,
    scopes: o.scopes,
    errors: errors.slice(-10),
    last: entries.slice(-last).map((e) => format(e))
  }
}

module.exports = {
  LogReader,
  read,
  query,
  overview,
  summarize,
  wait,
  pluck,
  plain,
  parseSince,
  callsite
}
