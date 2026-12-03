// Probes: temporary `__bugbear(...)` statements added while debugging.
//
// A probe is a whole-line statement starting with `__bugbear(` or
// `require('bugbear')(` that is not committed to git. Committed calls are
// permanent instrumentation and are left alone. Probes are found in the
// project, in edited files inside node_modules and in linked (symlinked)
// packages, so they can be listed, stripped, and saved as reusable probe sets
// that are re-placed by matching the surrounding code.
const fs = require('fs')
const path = require('path')
const os = require('os')
const process = require('process')
const { spawnSync } = require('child_process')

const EXTS = new Set(['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts', '.jsx', '.tsx'])
const SKIP_DIRS = new Set(['.git', 'node_modules', 'prebuilds', 'build', 'dist', 'coverage'])
const START = /^(\s*)(?:__bugbear\s*\(|require\(\s*['"]bugbear['"]\s*\)\s*\()/
const REQUIRE_LINE = /^\s*require\(\s*['"]bugbear['"]\s*\)\s*;?\s*(\/\/.*)?$/
const ANCHOR_BEFORE = 3
const ANCHOR_AFTER = 2

function homeDir() {
  return process.env.BUGBEAR_HOME || path.join(os.homedir(), '.bugbear')
}

function setsDir() {
  return path.join(homeDir(), 'probes')
}

function git(args, cwd) {
  try {
    const res = spawnSync('git', args, { cwd, maxBuffer: 64 * 1024 * 1024 })
    return res.status === 0 ? res.stdout.toString() : null
  } catch {
    return null
  }
}

// ---------------------------------------------------------------------------
// Parsing

// From the `(` at `pos`, returns the index just past its matching `)`, or -1.
// Skips strings, template literals (including ${} nesting) and comments.
function matchParen(src, pos) {
  let depth = 0
  for (let i = pos; i < src.length; i++) {
    const c = src[i]
    if (c === '"' || c === "'") {
      i = skipString(src, i, c)
      if (i < 0) return -1
    } else if (c === '`') {
      i = skipTemplate(src, i)
      if (i < 0) return -1
    } else if (c === '/' && src[i + 1] === '/') {
      const nl = src.indexOf('\n', i)
      if (nl < 0) return -1
      i = nl
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2)
      if (end < 0) return -1
      i = end + 1
    } else if (c === '(' || c === '[' || c === '{') {
      depth++
    } else if (c === ')' || c === ']' || c === '}') {
      depth--
      if (depth === 0) return c === ')' ? i + 1 : -1
    }
  }
  return -1
}

function skipString(src, i, quote) {
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') j++
    else if (src[j] === quote) return j
    else if (src[j] === '\n') return -1
  }
  return -1
}

function skipTemplate(src, i) {
  for (let j = i + 1; j < src.length; j++) {
    if (src[j] === '\\') j++
    else if (src[j] === '`') return j
    else if (src[j] === '$' && src[j + 1] === '{') {
      const end = matchBrace(src, j + 1)
      if (end < 0) return -1
      j = end - 1
    }
  }
  return -1
}

function matchBrace(src, pos) {
  let depth = 0
  for (let i = pos; i < src.length; i++) {
    const c = src[i]
    if (c === '"' || c === "'") {
      i = skipString(src, i, c)
      if (i < 0) return -1
    } else if (c === '`') {
      i = skipTemplate(src, i)
      if (i < 0) return -1
    } else if (c === '{') depth++
    else if (c === '}' && --depth === 0) return i + 1
  }
  return -1
}

// Finds probe statements in source text. Returns
// [{ start, end, lines: [...] }] with 0-based inclusive line indexes, plus
// `inline` entries for calls that share a line with other code (not
// strippable) and `requires` for standalone `require('bugbear')` lines.
function parse(src) {
  const lines = src.split('\n')
  const offsets = []
  let off = 0
  for (const l of lines) {
    offsets.push(off)
    off += l.length + 1
  }

  const probes = []
  const inline = []
  const requires = []
  for (let n = 0; n < lines.length; n++) {
    const line = lines[n]
    if (REQUIRE_LINE.test(line)) {
      requires.push(n)
      continue
    }
    const m = START.exec(line)
    if (!m) {
      if (line.includes('__bugbear(')) inline.push(n)
      continue
    }
    // Walk the chained call groups: __bugbear(...)(...)
    let i = offsets[n] + line.indexOf('(', m[1].length)
    let end = -1
    while (true) {
      const close = matchParen(src, i)
      if (close < 0) break
      end = close
      let k = close
      while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k++
      if (src[k] === '(') i = k
      else break
    }
    if (end < 0) {
      inline.push(n)
      continue
    }
    if (src[end] === ';') end++
    const eol = src.indexOf('\n', end)
    const rest = src.slice(end, eol < 0 ? src.length : eol).trim()
    if (rest && !rest.startsWith('//')) {
      inline.push(n)
      continue
    }
    let last = n
    while (last + 1 < lines.length && offsets[last + 1] <= end - 1) last++
    probes.push({ start: n, end: last, lines: lines.slice(n, last + 1) })
    n = last
  }
  return { lines, probes, inline, requires }
}

// ---------------------------------------------------------------------------
// Finding files

function isSource(file) {
  return EXTS.has(path.extname(file)) && !file.endsWith('.d.ts')
}

// Sorted so results are the same on every runtime and filesystem
function readdir(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))
}

function walk(dir, out, skip = SKIP_DIRS) {
  let entries
  try {
    entries = readdir(dir)
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (!skip.has(e.name) && !e.name.startsWith('.')) walk(full, out, skip)
    } else if (e.isFile() && isSource(e.name)) out.push(full)
  }
  return out
}

function repoRoot(dir) {
  const out = git(['rev-parse', '--show-toplevel'], dir)
  return out ? out.trim() : null
}

// Project source files: git's view when available (respects .gitignore),
// otherwise a directory walk.
function projectFiles(root) {
  const out = git(['ls-files', '-co', '--exclude-standard', '-z'], root)
  if (out === null) return walk(root, [])
  return out
    .split('\0')
    .filter((f) => f && isSource(f) && !f.split('/').includes('node_modules'))
    .map((f) => path.join(root, f))
    .filter((f) => fs.existsSync(f))
}

// Packages under node_modules (recursing into nested node_modules).
// Yields { name, dir, linked }.
function packages(nodeModules, out = [], seen = new Set()) {
  let entries
  try {
    entries = readdir(nodeModules)
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const full = path.join(nodeModules, e.name)
    if (e.name.startsWith('@') && e.isDirectory()) {
      for (const s of readdir(full)) {
        addPackage(`${e.name}/${s.name}`, path.join(full, s.name), s.isSymbolicLink())
      }
    } else if (e.isDirectory() || e.isSymbolicLink()) {
      addPackage(e.name, full, e.isSymbolicLink())
    }
  }
  return out

  function addPackage(name, dir, linked) {
    let real
    try {
      real = fs.realpathSync(dir)
    } catch {
      return
    }
    if (seen.has(real)) return
    seen.add(real)
    out.push({ name, dir, real, linked })
    if (!linked) packages(path.join(dir, 'node_modules'), out, seen)
  }
}

// Files in an installed package that were edited after install: npm/pnpm/bun
// leave unedited files with an mtime at or before package.json's ctime.
function editedFiles(pkgDir) {
  let installed
  try {
    installed = fs.statSync(path.join(pkgDir, 'package.json')).ctimeMs
  } catch {
    return []
  }
  const out = []
  const visit = (dir) => {
    let entries
    try {
      entries = readdir(dir)
    } catch {
      return
    }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) {
        if (e.name !== 'node_modules') visit(full)
      } else if (e.isFile() && isSource(e.name)) {
        if (fs.statSync(full).mtimeMs > installed + 1000) out.push(full)
      }
    }
  }
  visit(pkgDir)
  return out
}

// All files that may contain probes, each with a portable location:
// { file, location: { kind: 'project', path } | { kind: 'package', package, path, linked } }
function candidateFiles(root, { modules = true } = {}) {
  const files = projectFiles(root).map((file) => ({
    file,
    location: { kind: 'project', path: path.relative(root, file) }
  }))
  if (!modules) return files
  for (const pkg of packages(path.join(root, 'node_modules'))) {
    const list = pkg.linked ? linkedFiles(pkg.real) : editedFiles(pkg.real)
    for (const file of list) {
      files.push({
        file,
        location: {
          kind: 'package',
          package: pkg.name,
          path: path.relative(pkg.real, file),
          linked: pkg.linked
        }
      })
    }
  }
  return files
}

function linkedFiles(dir) {
  const root = repoRoot(dir)
  if (root === dir) return projectFiles(dir)
  return walk(dir, [])
}

// ---------------------------------------------------------------------------
// Committed check

const headCache = new Map()

function headContent(file) {
  const dir = path.dirname(file)
  let root = headCache.get(dir)
  if (root === undefined) {
    root = repoRoot(dir)
    headCache.set(dir, root)
  }
  if (!root) return null
  const rel = path.relative(root, file).split(path.sep).join('/')
  if (rel.startsWith('..') || rel.split('/').includes('node_modules')) return null
  return git(['show', `HEAD:${rel}`], root)
}

const squash = (s) => s.replace(/\s+/g, '')

// ---------------------------------------------------------------------------
// Public API

// Lists probes under `root`. With `all`, committed bugbear calls are included
// (marked committed: true).
function scan(root, { modules = true, all = false } = {}) {
  root = path.resolve(root)
  headCache.clear()
  const probes = []
  const inline = []
  const requires = []
  for (const { file, location } of candidateFiles(root, { modules })) {
    let src
    try {
      src = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!src.includes('bugbear')) continue
    const parsed = parse(src)
    if (!parsed.probes.length && !parsed.inline.length && !parsed.requires.length) continue
    const head = headContent(file)
    const committed = (text) => head !== null && squash(head).includes(squash(text))

    for (const p of parsed.probes) {
      const code = p.lines.join('\n')
      const isCommitted = committed(code)
      if (isCommitted && !all) continue
      probes.push({
        file,
        location,
        line: p.start + 1,
        endLine: p.end + 1,
        code,
        committed: isCommitted
      })
    }
    for (const n of parsed.inline) {
      if (committed(parsed.lines[n])) continue
      inline.push({ file, location, line: n + 1, code: parsed.lines[n].trim() })
    }
    for (const n of parsed.requires) {
      if (committed(parsed.lines[n])) continue
      requires.push({ file, location, line: n + 1, code: parsed.lines[n].trim() })
    }
  }
  return { root, probes, inline, requires }
}

// Removes probes (and uncommitted `require('bugbear')` lines) from disk.
function strip(root, opts = {}) {
  const found = scan(root, opts)
  const byFile = new Map()
  const add = (file, start, end) => {
    if (!byFile.has(file)) byFile.set(file, [])
    byFile.get(file).push([start, end])
  }
  for (const p of found.probes) if (!p.committed) add(p.file, p.line - 1, p.endLine - 1)
  // Named loggers (`const log = __bugbear(...)`) can't be stripped safely and
  // still need the require, so leave requires alone while any remain
  const keepRequires = found.inline.length > 0
  if (!keepRequires) for (const r of found.requires) add(r.file, r.line - 1, r.line - 1)

  for (const [file, ranges] of byFile) {
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    ranges.sort((a, b) => b[0] - a[0])
    for (const [start, end] of ranges) lines.splice(start, end - start + 1)
    fs.writeFileSync(file, lines.join('\n'))
  }
  return {
    stripped: found.probes.filter((p) => !p.committed).length,
    requires: keepRequires ? 0 : found.requires.length,
    files: [...byFile.keys()],
    inline: found.inline
  }
}

const indentOf = (s) => /^\s*/.exec(s)[0]

// Anchors: the nearest non-blank, non-probe lines around a probe.
function anchors(lines, probeLines, start, end) {
  const usable = (n) => lines[n].trim() !== '' && !probeLines.has(n)
  const before = []
  for (let n = start - 1; n >= 0 && before.length < ANCHOR_BEFORE; n--) {
    if (usable(n)) before.push({ text: lines[n].trim(), indent: indentOf(lines[n]) })
  }
  const after = []
  for (let n = end + 1; n < lines.length && after.length < ANCHOR_AFTER; n++) {
    if (usable(n)) after.push({ text: lines[n].trim(), indent: indentOf(lines[n]) })
  }
  return { before, after }
}

function save(root, name, opts = {}) {
  validName(name)
  const found = scan(root, opts)
  const parsedByFile = new Map()
  const entries = []
  for (const p of found.probes) {
    if (p.committed) continue
    if (!parsedByFile.has(p.file)) parsedByFile.set(p.file, parse(fs.readFileSync(p.file, 'utf8')))
    const parsed = parsedByFile.get(p.file)
    const probeLines = new Set()
    for (const q of parsed.probes) for (let n = q.start; n <= q.end; n++) probeLines.add(n)
    entries.push({
      location: p.location,
      line: p.line,
      code: p.code.split('\n'),
      ...anchors(parsed.lines, probeLines, p.line - 1, p.endLine - 1)
    })
  }
  if (entries.length === 0) throw new Error('No probes to save')
  const set = {
    name,
    created: new Date().toISOString(),
    project: projectName(found.root),
    probes: entries
  }
  fs.mkdirSync(setsDir(), { recursive: true })
  fs.writeFileSync(path.join(setsDir(), name + '.json'), JSON.stringify(set, null, 2) + '\n')
  return { name, saved: entries.length, file: path.join(setsDir(), name + '.json') }
}

function projectName(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).name || null
  } catch {
    return null
  }
}

function validName(name) {
  if (!name || !/^[\w.-]+$/.test(name)) {
    throw new Error('Probe set names may only contain letters, numbers, ".", "_" and "-"')
  }
}

function readSet(name) {
  validName(name)
  const file = path.join(setsDir(), name + '.json')
  if (!fs.existsSync(file)) throw new Error(`No probe set named "${name}"`)
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function resolveLocation(root, loc) {
  if (loc.kind === 'project') return path.join(root, loc.path)
  try {
    return path.join(fs.realpathSync(path.join(root, 'node_modules', loc.package)), loc.path)
  } catch {
    return null
  }
}

// Finds where a probe belongs in `lines`: the position that best matches its
// anchors, preferring the one nearest the original line. Returns the index to
// insert at and the indentation delta, or null.
function locate(lines, probe, probeLines) {
  const content = []
  for (let n = 0; n < lines.length; n++) {
    if (lines[n].trim() !== '' && !probeLines.has(n)) content.push(n)
  }
  const target = probe.line - 1
  let best = null

  const consider = (score, insertAt, anchorLine, anchorIndent) => {
    const dist = Math.abs(insertAt - target)
    if (!best || score > best.score || (score === best.score && dist < best.dist)) {
      best = { score, dist, insertAt, delta: [anchorIndent, indentOf(lines[anchorLine])] }
    }
  }

  for (let c = 0; c < content.length; c++) {
    const n = content[c]
    const text = lines[n].trim()
    if (probe.before.length && text === probe.before[0].text) {
      let score = 2
      for (let k = 1; k < probe.before.length; k++) {
        if (c - k >= 0 && lines[content[c - k]].trim() === probe.before[k].text) score++
        else break
      }
      for (let k = 0; k < probe.after.length; k++) {
        if (
          c + 1 + k < content.length &&
          lines[content[c + 1 + k]].trim() === probe.after[k].text
        ) {
          score++
        } else break
      }
      consider(score, n + 1, n, probe.before[0].indent)
    } else if (!probe.before.length && probe.after.length && text === probe.after[0].text) {
      let score = 2
      for (let k = 1; k < probe.after.length; k++) {
        if (c + k < content.length && lines[content[c + k]].trim() === probe.after[k].text) score++
        else break
      }
      consider(score, n, n, probe.after[0].indent)
    }
  }
  return best
}

function reindent(code, [from, to]) {
  if (from === to) return code
  return code.map((l) => (l.startsWith(from) ? to + l.slice(from.length) : l))
}

// Re-inserts a probe set. Probes whose anchors can't be found are reported in
// `unplaced`; probes already present are skipped.
function apply(root, name) {
  root = path.resolve(root)
  const set = readSet(name)
  const placed = []
  const present = []
  const unplaced = []
  const byFile = new Map()

  for (const probe of set.probes) {
    const file = resolveLocation(root, probe.location)
    if (!file || !fs.existsSync(file)) {
      unplaced.push({
        location: probe.location,
        code: probe.code.join('\n'),
        reason: 'file not found'
      })
      continue
    }
    if (!byFile.has(file)) byFile.set(file, [])
    byFile.get(file).push(probe)
  }

  for (const [file, probes] of byFile) {
    let lines = fs.readFileSync(file, 'utf8').split('\n')
    for (const probe of probes) {
      const src = lines.join('\n')
      const parsed = parse(src)
      const probeLines = new Set()
      for (const q of parsed.probes) for (let n = q.start; n <= q.end; n++) probeLines.add(n)
      if (parsed.probes.some((q) => squash(q.lines.join('\n')) === squash(probe.code.join('\n')))) {
        present.push({ file, code: probe.code.join('\n') })
        continue
      }
      const spot = locate(lines, probe, probeLines)
      if (!spot) {
        unplaced.push({ file, code: probe.code.join('\n'), reason: 'surrounding code not found' })
        continue
      }
      // Keep the saved order of probes that share an anchor
      let at = spot.insertAt
      while (at < lines.length && probeLines.has(at)) at++
      const code = reindent(probe.code, spot.delta)
      lines = [...lines.slice(0, at), ...code, ...lines.slice(at)]
      placed.push({ file, line: at + 1, code: code.join('\n') })
    }
    fs.writeFileSync(file, lines.join('\n'))
  }

  const warning =
    set.project && set.project !== projectName(root)
      ? `Probe set was saved in "${set.project}", applying to "${projectName(root)}"`
      : undefined
  return { name, placed, present, unplaced, warning }
}

function sets() {
  let files
  try {
    files = fs.readdirSync(setsDir()).filter((f) => f.endsWith('.json'))
  } catch {
    return []
  }
  return files.map((f) => {
    const set = JSON.parse(fs.readFileSync(path.join(setsDir(), f), 'utf8'))
    const files = new Set(
      set.probes.map((p) =>
        p.location.kind === 'project' ? p.location.path : `${p.location.package}/${p.location.path}`
      )
    )
    return {
      name: set.name,
      created: set.created,
      project: set.project,
      probes: set.probes.length,
      files: [...files]
    }
  })
}

function drop(name) {
  validName(name)
  const file = path.join(setsDir(), name + '.json')
  if (!fs.existsSync(file)) throw new Error(`No probe set named "${name}"`)
  fs.unlinkSync(file)
  return { dropped: name }
}

module.exports = { parse, scan, strip, save, apply, sets, drop, readSet, setsDir }
