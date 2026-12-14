const fs = require('fs')
const LabeledList = require('./list')
const { decode } = require('./serialize')
const { LogReader } = require('./query')
const navigate = require('./navigator')

module.exports = function tui(file, clearFileOnClose) {
  const reader = new LogReader(file)
  const root = new LabeledList()
  const scopeMap = new Map()
  let shown = 0
  const runs = new Set()
  let first = null
  let last = null

  function addEntry(entry) {
    const scopes = Array.isArray(entry.scope) ? entry.scope : [entry.scope]
    const tags = entry.tags || []

    let list = root
    list.entries++
    let pathKey = ''
    for (const segment of [...scopes, ...tags]) {
      pathKey = pathKey ? pathKey + '\x00' + segment : segment
      if (!scopeMap.has(pathKey)) {
        const scopeList = new LabeledList()
        scopeMap.set(pathKey, scopeList)
        list.push(segment, scopeList)
      }
      list = scopeMap.get(pathKey)
      list.entries++
    }
    runs.add(entry.run)
    if (first === null || entry.ts < first) first = entry.ts
    if (last === null || entry.ts > last) last = entry.ts

    const data = decode(entry.data)
    list.push(`${navigate.clock(entry.ts)}  ${summary(data)}`, {
      ...entry,
      data,
      tags: entry.tags ? entry.tags.map(decode) : undefined
    })
  }

  function loadNew() {
    reader.update()
    const before = shown
    while (shown < reader.entries.length) addEntry(reader.entries[shown++])
    return shown - before
  }

  loadNew()
  const nav = navigate(root, clearFileOnClose, file, {
    total: () => shown,
    stats: () => ({ entries: shown, runs: runs.size, first, last })
  })

  try {
    fs.watch(file, () => {
      const added = loadNew()
      if (added) nav.pulse(added)
    })
  } catch {}
}

// One line saying what an entry logged: key=value pairs for an object,
// the value itself otherwise
function summary(data) {
  if (data === null || data === undefined) return String(data)
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return `<Buffer ${data.length}b>`
  if (data instanceof Error) return `${data.name}: ${data.message}`
  if (Array.isArray(data)) return `[${data.map(short).join(', ')}]`
  if (typeof data !== 'object') return String(data)
  const keys = Object.keys(data)
  if (!keys.length) return '{}'
  return keys.map((k) => `${k}=${short(data[k])}`).join(' ')
}

function short(v) {
  if (v === null || v === undefined) return String(v)
  if (typeof v === 'string') return v.length > 40 ? v.slice(0, 39) + '…' : v
  if (Buffer.isBuffer(v)) return `<${v.length}b>`
  if (v instanceof Error) return v.name
  if (Array.isArray(v)) return `[${v.length}]`
  if (v instanceof Map || v instanceof Set) return `${v.constructor.name}(${v.size})`
  if (typeof v === 'object') return '{…}'
  return String(v)
}
