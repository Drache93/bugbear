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

  function addEntry(entry) {
    const scopes = Array.isArray(entry.scope) ? entry.scope : [entry.scope]
    const tags = entry.tags || []

    let list = root
    let pathKey = ''
    for (const segment of [...scopes, ...tags]) {
      pathKey = pathKey ? pathKey + '\x00' + segment : segment
      if (!scopeMap.has(pathKey)) {
        const scopeList = new LabeledList()
        scopeMap.set(pathKey, scopeList)
        list.push(segment, scopeList)
      }
      list = scopeMap.get(pathKey)
    }

    list.push('[log]', {
      ...entry,
      data: decode(entry.data),
      tags: entry.tags ? entry.tags.map(decode) : undefined
    })
  }

  function loadNew() {
    reader.update()
    const added = reader.entries.length > shown
    while (shown < reader.entries.length) addEntry(reader.entries[shown++])
    return added
  }

  loadNew()
  const nav = navigate(root, clearFileOnClose, file)

  try {
    fs.watch(file, () => {
      if (loadNew()) nav.rerender()
    })
  } catch {}
}
