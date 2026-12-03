const fs = require('fs')
const path = require('path')
const process = require('process')
const { encode } = require('./lib/serialize')

const DEFAULT_FILE = process.env.BUGBEAR_FILE || path.join('.', 'bugbear.jsonl')
// One id per process start, so readers can tell runs apart in an appended file
const RUN = Date.now().toString(36) + '-' + process.pid
const _fds = new Map()

function _fd(file) {
  if (!_fds.has(file)) _fds.set(file, fs.openSync(file, 'a'))
  return _fds.get(file)
}

function encodeTag(tag) {
  if (Buffer.isBuffer(tag)) return tag.toString('hex')
  return tag.toString()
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
  return function log(data, ...tags) {
    const entry = {
      run: RUN,
      scope: scopes,
      data: encode(data),
      ts: Date.now(),
      stack: new Error().stack.split('\n').slice(2).join('\n')
    }
    if (tags.length) entry.tags = tags.map(encodeTag)
    fs.writeSync(_fd(file), JSON.stringify(entry) + '\n')
  }
}

// lunte-disable-next-line
bugbear.log = function log(scope, data, ...tags) {
  bugbear(scope)(data, ...tags)
}

bugbear.run = RUN

if (!globalThis.__bugbear) globalThis.__bugbear = bugbear
module.exports = globalThis.__bugbear
