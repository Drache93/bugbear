const fs = require('fs')
const path = require('path')
const process = require('process')
const { encode } = require('./lib/serialize')

const DEFAULT_FILE = process.env.BUGBEAR_FILE || path.join('.', 'bugbear.jsonl')
// One id per process start, so readers can tell runs apart in an appended file
const RUN = Date.now().toString(36) + '-' + process.pid
// Set by `bugbear run` and inherited by every process it starts, so the
// peers of one test run are read back together
const GROUP = process.env.BUGBEAR_RUN_GROUP || null
// A line bigger than this is replaced by a note: one huge value must not
// bloat the log or slow down every later read
const MAX_LINE = 1024 * 1024
const _fds = new Map()

function _fd(file) {
  if (!_fds.has(file)) _fds.set(file, fs.openSync(file, 'a'))
  return _fds.get(file)
}

function encodeTag(tag) {
  try {
    if (Buffer.isBuffer(tag)) return tag.toString('hex')
    return String(tag)
  } catch {
    return '[unprintable tag]'
  }
}

function bugbear(scopes, ...rest) {
  if (!Array.isArray(scopes)) scopes = [scopes]

  let file = DEFAULT_FILE
  if (rest.length > 0) {
    const last = rest[rest.length - 1]
    if (
      last !== null &&
      typeof last === 'object' &&
      !Array.isArray(last) &&
      !Buffer.isBuffer(last) &&
      typeof last.file === 'string'
    ) {
      file = rest.pop().file
    }
  }

  // lunte-disable-next-line
  const log = function log(data, ...tags) {
    write(scopes, file, data, tags)
  }
  Object.defineProperty(log, '__target', { value: { scopes, file } })
  return log
}

// Never throws: a debugging probe must not change what the program does.
// Always called from exactly one wrapper, so the caller is frame 3.
function write(scopes, file, data, tags) {
  try {
    const entry = {
      run: RUN,
      scope: scopes,
      data: encode(data),
      ts: Date.now(),
      stack: new Error().stack.split('\n').slice(3).join('\n')
    }
    if (GROUP) entry.group = GROUP
    if (tags.length) entry.tags = tags.map(encodeTag)
    let line = JSON.stringify(entry)
    if (line.length > MAX_LINE) {
      entry.data = { __type: 'Truncated', bytes: line.length, class: 'entry too large' }
      line = JSON.stringify(entry)
    }
    fs.writeSync(_fd(file), line + '\n')
  } catch (err) {
    try {
      const note = { run: RUN, scope: scopes.map(String), ts: Date.now() }
      note.data = { __type: 'Thrown', message: 'bugbear could not log: ' + err.message }
      fs.writeSync(_fd(file), JSON.stringify(note) + '\n')
    } catch {}
  }
}

// lunte-disable-next-line
bugbear.log = function log(scope, data, ...tags) {
  const { scopes, file } = bugbear(scope).__target
  write(scopes, file, data, tags)
}

bugbear.run = RUN
bugbear.group = GROUP

if (!globalThis.__bugbear) globalThis.__bugbear = bugbear
module.exports = globalThis.__bugbear
