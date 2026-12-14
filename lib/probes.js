// Probes: temporary `__bugbear(...)` statements added while debugging.
//
// A probe is a whole-line statement starting with `__bugbear(` or
// `require('bugbear')(`. Probes are found in the project, in edited files
// inside node_modules and in linked (symlinked) packages, so they can be
// listed, stripped, and saved as reusable probe sets that are re-placed by
// matching the surrounding code.
//
// Stripping only removes what there is evidence was added:
// - git-tracked files: lines `git diff HEAD` shows as added, in hunks that
//   don't replace an existing bugbear call (an edited committed call stays).
// - other files (node_modules, untracked): only when the original content was
//   saved before editing (`track`, which `apply` does automatically). The diff
//   against that original is the evidence.
// Anything else is reported as manual, with the reason, and never touched.
const fs = require('fs')
const path = require('path')
const os = require('os')
const process = require('process')
const { spawnSync } = require('child_process')

const EXTS = new Set(['.js', '.cjs', '.mjs', '.ts', '.cts', '.mts', '.jsx', '.tsx'])
const SKIP_DIRS = new Set(['.git', 'node_modules', 'prebuilds', 'build', 'dist', 'coverage'])
const START = /^(\s*)(?:__bugbear\s*\(|require\(\s*['"]bugbear['"]\s*\)\s*\()/
// Lines that load bugbear: require('bugbear'), const x = require('bugbear'),
// import 'bugbear', import x from 'bugbear'. Group 1/2 is the binding, if any.
const LOAD_LINE =
  /^\s*(?:(?:(?:const|let|var)\s+([\w$]+)\s*=\s*)?require\(\s*['"]bugbear['"]\s*\)|import\s+(?:([\w$]+)\s+from\s+)?['"]bugbear['"])\s*;?\s*(\/\/.*)?$/
const ANCHOR_BEFORE = 3
const ANCHOR_AFTER = 2
const SMALL = 1024 * 1024
const LARGE = 64 * 1024 * 1024

function homeDir() {
  return process.env.BUGBEAR_HOME || path.join(os.homedir(), '.bugbear')
}

function setsDir() {
  return path.join(homeDir(), 'probes')
}

function originalsDir() {
  return path.join(homeDir(), 'originals')
}

// stdin ignored and stderr dropped: on Bare every piped stream allocates
// maxBuffer up front, so only stdout is piped and sized per call.
function git(args, cwd, { maxBuffer = SMALL, ok = [0] } = {}) {
  try {
    const res = spawnSync('git', args, { cwd, maxBuffer, stdio: ['ignore', 'pipe', 'ignore'] })
    return ok.includes(res.status) ? res.stdout.toString() : null
  } catch {
    return null
  }
}

// Writes via a temp file + rename: never modifies the existing inode, which
// may be hard-linked into a package manager's shared store (pnpm).
function writeFile(file, content) {
  const tmp = `${file}.bugbear-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, content)
  try {
    fs.chmodSync(tmp, fs.statSync(file).mode)
  } catch {}
  fs.renameSync(tmp, file)
}

// ---------------------------------------------------------------------------
// Tokenizing: just enough JS lexing to skip strings, templates, comments and
// regex literals, so their contents are never mistaken for code.

const REGEX_AFTER = new Set([...'(,=:[!&|?{};+-*%<>~^'])
const REGEX_KEYWORD =
  /(?:^|[^\w$.])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/

function regexAllowed(src, i) {
  let j = i - 1
  while (j >= 0 && (src[j] === ' ' || src[j] === '\t' || src[j] === '\n' || src[j] === '\r')) j--
  if (j < 0) return true
  if (REGEX_AFTER.has(src[j])) return true
  return REGEX_KEYWORD.test(src.slice(Math.max(0, j - 12), j + 1))
}

function skipRegex(src, i) {
  let inClass = false
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j]
    if (c === '\\') j++
    else if (c === '\n') return -1
    else if (inClass) {
      if (c === ']') inClass = false
    } else if (c === '[') inClass = true
    else if (c === '/') {
      while (/[a-z]/i.test(src[j + 1] || '')) j++
      return j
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
      const end = matchBracket(src, j + 1)
      if (end < 0) return -1
      j = end - 1
    }
  }
  return -1
}

// If a string, template, comment or regex starts at `i`, the index of its last
// character. -1 when none starts here, -2 when one starts but never ends.
function skipToken(src, i) {
  const c = src[i]
  if (c === '"' || c === "'") return skipString(src, i, c)
  if (c === '`') {
    const end = skipTemplate(src, i)
    return end < 0 ? -2 : end
  }
  if (c === '/') {
    const next = src[i + 1]
    if (next === '/') {
      const nl = src.indexOf('\n', i)
      return nl < 0 ? src.length - 1 : nl - 1
    }
    if (next === '*') {
      const end = src.indexOf('*/', i + 2)
      return end < 0 ? -2 : end + 1
    }
    if (regexAllowed(src, i)) return skipRegex(src, i)
  }
  return -1
}

// From the bracket at `pos`, the index just past its match, or -1.
function matchBracket(src, pos) {
  let depth = 0
  for (let i = pos; i < src.length; i++) {
    const k = skipToken(src, i)
    if (k === -2) return -1
    if (k >= 0) {
      i = k
      continue
    }
    const c = src[i]
    if (c === '(' || c === '[' || c === '{') depth++
    else if (c === ')' || c === ']' || c === '}') {
      if (--depth === 0) return i + 1
    }
  }
  return -1
}

// For each line, whether it starts in code (not inside a template literal,
// block comment or other multi-line token).
function codeLines(src, offsets) {
  const code = new Array(offsets.length).fill(true)
  let line = 1
  for (let i = 0; i < src.length; i++) {
    const k = skipToken(src, i)
    if (k === -1) continue
    const end = k === -2 ? src.length : k
    while (line < offsets.length && offsets[line] <= end) {
      if (offsets[line] > i) code[line] = false
      line++
    }
    if (k === -2) break
    i = k
  }
  return code
}

// Whether the code before a line leaves a statement open, so a call on the
// next line is part of it: `if (x)` / `else` / `=>` bodies, `const a =`, a
// trailing operator or comma. Removing such a "probe" would change the code.
// Keywords that take the next line as their operand (`await`, `typeof`, ...)
const OPERAND_KEYWORD = /(?:^|[^\w$.])(?:typeof|void|delete|await|new|in|instanceof)$/
const OPEN_END = /(?:[=+\-*/%&|^!<>?:,.([]|=>)$/
const CONTROL = /^(?:\}\s*)?(?:if|for|while|else\s+if|with)\b.*\)$|^(?:\}\s*)?(?:else|do)$/

// The next code line carries on the expression (`.then(f)`, `+ x`, `(a)`):
// then the call is part of a larger statement too
const CONTINUES = /^(?:[.([`*/%&|^<>=,?:]|[+-](?![+-]))/
function nextContinues(lines, code, last) {
  for (let k = last + 1; k < lines.length; k++) {
    if (!code[k]) continue
    const next = lines[k].trim()
    if (!next || next.startsWith('//') || next.startsWith('/*')) continue
    return CONTINUES.test(next)
  }
  return false
}

function continuesStatement(lines, code, n, src, offsets) {
  for (let k = n - 1; k >= 0; k--) {
    if (!code[k]) return false
    const prev = lines[k].replace(/\/\/.*$/, '').trim()
    if (!prev || prev.startsWith('/*') || prev.startsWith('*')) continue
    if (/^(?:case\b.*|default\s*):$/.test(prev)) return false
    if (OPEN_END.test(prev) || CONTROL.test(prev) || OPERAND_KEYWORD.test(prev)) return true
    // `if (` ... `)` spread over several lines: find the opening bracket
    if (prev.endsWith(')') && src) return controlHeader(src, offsets[k] + lines[k].lastIndexOf(')'))
    return false
  }
  return false
}

// Is the `)` at `close` the end of an if/for/while/with header? Looks for a
// header opening before it whose bracket (matched forwards, so strings,
// templates, comments and regexes are skipped) closes exactly there.
const HEADER = /(?:^|[^\w$.])(?:if|for|while|with)\s*\(/g
function controlHeader(src, close) {
  const from = Math.max(0, close - 20000)
  HEADER.lastIndex = 0
  const head = src.slice(from, close)
  let m
  while ((m = HEADER.exec(head)) !== null) {
    if (matchBracket(src, from + m.index + m[0].length - 1) === close + 1) return true
  }
  return false
}

// Finds bugbear statements in source text. Returns 0-based inclusive line
// ranges for `probes`, plus `inline` lines (calls sharing a line with other
// code, not strippable) and `loads` (lines that load bugbear).
function parse(src) {
  const lines = src.split('\n')
  const offsets = []
  let off = 0
  for (const l of lines) {
    offsets.push(off)
    off += l.length + 1
  }
  const code = codeLines(src, offsets)

  const probes = []
  const inline = []
  const loads = []
  for (let n = 0; n < lines.length; n++) {
    if (!code[n]) continue
    const line = lines[n]
    const load = LOAD_LINE.exec(line.replace(/\r$/, ''))
    if (load) {
      loads.push({ line: n, binding: load[1] || load[2] || null })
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
      const close = matchBracket(src, i)
      if (close < 0 || src[close - 1] !== ')') break
      end = close
      let k = close
      while (k < src.length && (src[k] === ' ' || src[k] === '\t')) k++
      if (src[k] === '(') i = k
      else break
    }
    if (end < 0 || continuesStatement(lines, code, n, src, offsets)) {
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
    if (nextContinues(lines, code, last)) {
      inline.push(n)
      n = last
      continue
    }
    probes.push({ start: n, end: last, lines: lines.slice(n, last + 1) })
    n = last
  }
  return { lines, probes, inline, loads }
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

const repoRoots = new Map()

function repoRoot(dir) {
  if (!repoRoots.has(dir)) {
    const out = git(['rev-parse', '--show-toplevel'], dir)
    repoRoots.set(dir, out ? realpath(out.trim()) : null)
  }
  return repoRoots.get(dir)
}

function realpath(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return p
  }
}

const isInside = (child, parent) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

const inNodeModules = (p) => p.split(path.sep).includes('node_modules')

// Project source files: git's view when available (respects .gitignore),
// otherwise a directory walk.
function projectFiles(root) {
  const out = git(['ls-files', '-co', '--exclude-standard', '-z'], root, { maxBuffer: LARGE })
  if (out === null) return walk(root, [])
  return out
    .split('\0')
    .filter((f) => f && isSource(f) && !f.split('/').includes('node_modules'))
    .map((f) => path.join(root, f))
    .filter((f) => fs.existsSync(f))
}

// Packages under node_modules (recursing into nested node_modules and pnpm's
// .pnpm store). Yields { name, dir, real, linked }. `linked` means a symlink to
// a real checkout (npm link, workspaces), not a package manager's own symlink
// into node_modules (pnpm).
function packages(nodeModules, out = [], seen = new Set()) {
  let entries
  try {
    entries = readdir(nodeModules)
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(nodeModules, e.name)
    if (e.name === '.pnpm') {
      for (const s of readdir(full)) packages(path.join(full, s.name, 'node_modules'), out, seen)
      continue
    }
    if (e.name.startsWith('.')) continue
    if (e.name.startsWith('@') && e.isDirectory()) {
      for (const s of readdir(full)) addPackage(`${e.name}/${s.name}`, path.join(full, s.name))
    } else if (e.isDirectory() || e.isSymbolicLink()) {
      addPackage(e.name, full)
    }
  }
  return out

  function addPackage(name, dir) {
    let real
    let link
    try {
      real = fs.realpathSync(dir)
      link = fs.lstatSync(dir).isSymbolicLink()
    } catch {
      return
    }
    if (seen.has(real)) return
    seen.add(real)
    const linked = link && !inNodeModules(real)
    out.push({ name, dir, real, linked })
    if (!linked) packages(path.join(real, 'node_modules'), out, seen)
  }
}

// Files in an installed package that look edited after install (mtime after
// package.json's ctime). Only used to find probes to list: stripping needs a
// saved original.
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

// All files that may contain probes, each once, with a portable location:
// { file, location: { kind: 'project', path } | { kind: 'package', package, path, linked } }
function candidateFiles(root, { modules = true } = {}) {
  const files = []
  const seen = new Set()
  const add = (file, location) => {
    const real = realpath(file)
    if (seen.has(real)) return
    seen.add(real)
    files.push({ file: real, location })
  }
  for (const file of projectFiles(root)) {
    add(file, { kind: 'project', path: path.relative(root, file) })
  }
  if (!modules) return files
  const tracked = trackedFiles()
  for (const pkg of packages(path.join(root, 'node_modules'))) {
    // Workspace packages symlinked back into the project are project files
    if (isInside(pkg.real, root) && !inNodeModules(path.relative(root, pkg.real))) continue
    const list = pkg.linked
      ? linkedFiles(pkg.real)
      : [...editedFiles(pkg.real), ...tracked.filter((f) => isInside(f, pkg.real))]
    for (const file of list) {
      add(file, {
        kind: 'package',
        package: pkg.name,
        path: path.relative(pkg.real, file),
        linked: pkg.linked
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
// Saved originals: the content of a file before bugbear (or the agent) edited
// it, for files git can't vouch for.

function fnv(s) {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h.toString(16).padStart(8, '0')
}

function originalFile(real) {
  const base = path.basename(real).replace(/[^\w.-]/g, '_')
  return path.join(originalsDir(), `${fnv(real)}-${fnv(real + '#')}-${base}.json`)
}

// name@version of the package a file belongs to, so an original saved before
// an upgrade isn't used against the new version
function packageVersion(file) {
  let dir = path.dirname(file)
  while (true) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'))
      return `${pkg.name || ''}@${pkg.version || ''}`
    } catch {}
    const up = path.dirname(dir)
    if (up === dir || path.basename(dir) === 'node_modules') return null
    dir = up
  }
}

function readOriginal(real) {
  try {
    const rec = JSON.parse(fs.readFileSync(originalFile(real), 'utf8'))
    return rec.file === real ? rec : null
  } catch {
    return null
  }
}

function forgetOriginal(real) {
  try {
    fs.unlinkSync(originalFile(real))
  } catch {}
}

// Saves the current content of files as their originals, unless one is
// already saved (the earliest original is the one that matters).
function track(files, opts = {}) {
  const tracked = []
  const already = []
  const refused = []
  for (const f of [].concat(files)) {
    const real = realpath(path.resolve(f))
    if (!fs.existsSync(real)) throw new Error(`No such file: ${f}`)
    if (readOriginal(real)) {
      already.push(real)
      continue
    }
    const content = fs.readFileSync(real, 'utf8')
    // Saving a file that already has probes would record them as original,
    // and strip would then treat them as committed code and keep them
    if (!opts.force && hasUnprovenCalls(real, content)) {
      refused.push({
        file: real,
        reason:
          'already contains bugbear calls: saving it now would hide them from strip. ' +
          'Remove them first (or commit them if they are meant to stay), then track.'
      })
      continue
    }
    fs.mkdirSync(originalsDir(), { recursive: true })
    const rec = {
      file: real,
      version: packageVersion(real),
      saved: new Date().toISOString(),
      content
    }
    fs.writeFileSync(originalFile(real), JSON.stringify(rec))
    tracked.push(real)
  }
  const modules = [...tracked, ...already].filter(inNodeModules)
  if (modules.length && opts.wrn !== false) {
    require('./park').wrnTrack(modules, path.dirname(modules[0]))
  }
  return { tracked, already, ...(refused.length && { refused }) }
}

// An installed file not modified since its package was installed (same
// signal as editedFiles)
function unedited(file) {
  for (let dir = path.dirname(file); path.basename(dir) !== 'node_modules';) {
    try {
      const installed = fs.statSync(path.join(dir, 'package.json')).ctimeMs
      return fs.statSync(file).mtimeMs <= installed + 1000
    } catch {}
    const up = path.dirname(dir)
    if (up === dir) return false
    dir = up
  }
  return false
}

// Bugbear calls in the file that git can't vouch for as committed
function hasUnprovenCalls(real, content) {
  if (!content.includes('bugbear')) return false
  const parsed = parse(content)
  const calls = [...parsed.probes.map((p) => [p.start, p.end]), ...parsed.inline.map((n) => [n, n])]
  if (!calls.length) return false
  // A dependency that ships bugbear calls: unedited since install, so they're its own
  if (inNodeModules(real) && unedited(real)) return false
  const evidence = evidenceFor(real)
  if (evidence.kind !== 'git') return true
  return calls.some(([a, b]) => classify(evidence, a + 1, b + 1) !== 'committed')
}

function trackedFiles() {
  let names
  try {
    names = fs.readdirSync(originalsDir())
  } catch {
    return []
  }
  const out = []
  for (const n of names) {
    try {
      const rec = JSON.parse(fs.readFileSync(path.join(originalsDir(), n), 'utf8'))
      if (rec.file && fs.existsSync(rec.file)) out.push(rec.file)
    } catch {}
  }
  return out
}

// ---------------------------------------------------------------------------
// Evidence: which lines of a file were added, and safe to remove

// Parses `git diff -U0` output into Map(path -> { newFile, hunks }).
function parseDiff(out) {
  const files = new Map()
  let cur = null
  let hunk = null
  for (const line of out.split('\n')) {
    if (line.startsWith('diff --git ')) {
      cur = { newFile: false, hunks: [] }
      hunk = null
    } else if (!cur) continue
    else if (!hunk && line.startsWith('new file mode')) cur.newFile = true
    else if (!hunk && line.startsWith('--- ')) cur.oldPath = diffPath(line.slice(4))
    else if (!hunk && line.startsWith('+++ ')) {
      const p = diffPath(line.slice(4))
      // A deleted file: kept under a key no lookup matches, so its deleted
      // lines still count (a call moved out of it is not a new probe)
      if (p === '/dev/null') files.set('\0deleted\0' + cur.oldPath, cur)
      else files.set(p.replace(/^b\//, ''), cur)
    } else if (line.startsWith('@@ ')) {
      const m = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (!m) continue
      hunk = {
        deleted: [],
        delCount: m[1] === undefined ? 1 : Number(m[1]),
        addStart: Number(m[2]),
        addCount: m[3] === undefined ? 1 : Number(m[3])
      }
      cur.hunks.push(hunk)
    } else if (hunk && line.startsWith('-')) hunk.deleted.push(line.slice(1))
  }
  return files
}

// A path from a `+++` line: git appends a tab to names with spaces, and
// C-quotes names with quotes, backslashes or control characters
function diffPath(raw) {
  const p = raw.replace(/\t$/, '')
  if (!p.startsWith('"')) return p
  const bytes = []
  for (let i = 1; i < p.length - 1; i++) {
    if (p[i] !== '\\') {
      bytes.push(...Buffer.from(p[i]))
      continue
    }
    const c = p[++i]
    if (/[0-7]/.test(c)) {
      bytes.push(parseInt(p.slice(i, i + 3), 8))
      i += 2
    } else {
      bytes.push({ n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11 }[c] ?? c.charCodeAt(0))
    }
  }
  return Buffer.from(bytes).toString()
}

const DIFF_FLAGS = [
  '-U0',
  '--no-color',
  '--no-ext-diff',
  '--no-textconv',
  '--src-prefix=a/',
  '--dst-prefix=b/'
]

// Map(1-based line -> safe). Safe: added in a hunk that doesn't replace an
// existing bugbear call.
function addedLines(hunks) {
  const added = new Map()
  for (const h of hunks) {
    const safe = !h.deleted.some((l) => l.includes('bugbear'))
    for (let n = h.addStart; n < h.addStart + h.addCount; n++) added.set(n, safe)
  }
  return added
}

// The call head of a bugbear call, e.g. __bugbear('swarm/peer'), used to
// recognise a committed call that was moved (deleted here, added there)
// The head may span lines and be reformatted (quotes, spacing) when moved.
const CALL_HEAD = /(?:__bugbear|require\(\s*['"`]bugbear['"`]\s*\))\s*\(([^)]*)\)/g
const headKey = (m) => m.replace(/\s+/g, '').replace(/["`]/g, "'").replace(/,\)$/, ')')
function callKeys(text) {
  return [...text.matchAll(CALL_HEAD)].map((m) => headKey(m[0]))
}
function callKey(text) {
  return callKeys(text)[0] || null
}

function deletedCalls(changed) {
  const keys = new Set()
  for (const { hunks } of changed.values()) {
    // Joined, so a call whose head spans deleted lines is still recognised
    for (const h of hunks) for (const k of callKeys(h.deleted.join('\n'))) keys.add(k)
  }
  return keys
}

const MOVED = 'looks like a committed bugbear call that was moved'

const repoInfos = new Map()

function repoInfo(root) {
  if (!repoInfos.has(root)) {
    const diff = git(['-c', 'core.quotePath=false', 'diff', 'HEAD', '-M', ...DIFF_FLAGS], root, {
      maxBuffer: LARGE
    })
    const tracked = git(['ls-files', '-z'], root, { maxBuffer: LARGE })
    repoInfos.set(
      root,
      diff === null || tracked === null
        ? null
        : (() => {
            const changed = parseDiff(diff)
            return {
              changed,
              deleted: deletedCalls(changed),
              tracked: new Set(tracked.split('\0').filter(Boolean))
            }
          })()
    )
  }
  return repoInfos.get(root)
}

function originalEvidence(real) {
  const rec = readOriginal(real)
  if (!rec) return null
  if (rec.version !== packageVersion(real)) {
    return { kind: 'none', reason: 'package changed since its original was saved' }
  }
  const tmp = path.join(os.tmpdir(), `bugbear-original-${process.pid}-${Date.now()}`)
  fs.writeFileSync(tmp, rec.content)
  try {
    const out = git(['diff', '--no-index', ...DIFF_FLAGS, tmp, real], os.tmpdir(), {
      maxBuffer: LARGE,
      ok: [0, 1]
    })
    if (out === null) return { kind: 'none', reason: 'could not diff against the saved original' }
    const changed = parseDiff(out)
    const [entry] = changed.values()
    return {
      kind: 'original',
      added: addedLines(entry ? entry.hunks : []),
      deleted: deletedCalls(changed)
    }
  } finally {
    fs.unlinkSync(tmp)
  }
}

const NO_ORIGINAL =
  'no saved original to compare against, so remove it by hand. Next time, run ' +
  '`bugbear probes track <file>` before adding probes to a file like this'

// { kind: 'git' | 'original' | 'none', added?: Map, reason? }
function evidenceFor(real) {
  const root = repoRoot(path.dirname(real))
  if (root) {
    const rel = path.relative(root, real).split(path.sep).join('/')
    const info = !inNodeModules(rel) && repoInfo(root)
    if (info) {
      const change = info.changed.get(rel)
      if (change && !change.newFile) {
        return { kind: 'git', added: addedLines(change.hunks), deleted: info.deleted }
      }
      if (!change && info.tracked.has(rel)) {
        return { kind: 'git', added: new Map(), deleted: info.deleted }
      }
      return (
        originalEvidence(real) || {
          kind: 'none',
          reason: `new file: can't tell probes from intended calls; ${NO_ORIGINAL}`
        }
      )
    }
  }
  return originalEvidence(real) || { kind: 'none', reason: NO_ORIGINAL }
}

// 'strip' | 'committed' | reason it must be handled by hand
function classify(evidence, start, end) {
  if (evidence.kind === 'none') return evidence.reason
  let added = 0
  let unsafe = 0
  for (let n = start; n <= end; n++) {
    if (!evidence.added.has(n)) continue
    added++
    if (!evidence.added.get(n)) unsafe++
  }
  if (added === 0) return 'committed'
  if (unsafe) return 'edits an existing bugbear call'
  if (added < end - start + 1) return 'partly committed'
  return 'strip'
}

// ---------------------------------------------------------------------------
// Public API

function reset() {
  repoRoots.clear()
  repoInfos.clear()
}

// Lists bugbear statements under `root`:
// - probes: [{ file, location, line, endLine, code, strippable, reason? }]
//   (committed calls only with `all`, marked committed: true)
// - inline: calls that share a line with other code (never stripped)
// - loads: lines loading bugbear, with `strippable`
function scan(root, { modules = true, all = false } = {}) {
  root = realpath(path.resolve(root))
  reset()
  const probes = []
  const inline = []
  const loads = []
  for (const { file, location } of candidateFiles(root, { modules })) {
    let src
    try {
      src = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (!src.includes('bugbear')) continue
    const parsed = parse(src)
    if (!parsed.probes.length && !parsed.inline.length && !parsed.loads.length) continue
    const evidence = evidenceFor(file)
    const entry = (start, end, extra) => {
      const verdict = classify(evidence, start + 1, end + 1)
      return {
        file,
        location,
        line: start + 1,
        endLine: end + 1,
        code: parsed.lines
          .slice(start, end + 1)
          .map((l) => l.replace(/\r$/, ''))
          .join('\n'),
        strippable: verdict === 'strip',
        committed: verdict === 'committed',
        ...(verdict !== 'strip' && verdict !== 'committed' && { reason: verdict }),
        ...extra
      }
    }
    for (const p of parsed.probes) {
      const e = entry(p.start, p.end)
      // Added here, but the same call was deleted somewhere in the diff
      if (e.strippable && evidence.deleted && evidence.deleted.has(callKey(p.lines.join('\n')))) {
        e.strippable = false
        e.reason = MOVED
      }
      if (e.committed && !all) continue
      probes.push(e)
    }
    for (const n of parsed.inline) {
      const e = entry(n, n, { code: parsed.lines[n].trim() })
      if (e.committed) continue
      inline.push({ ...e, strippable: false, reason: 'shares its line with other code' })
    }
    for (const l of parsed.loads) {
      const e = entry(l.line, l.line, { binding: l.binding })
      if (e.committed) continue
      loads.push(e)
    }
  }
  return { root, probes, inline, loads }
}

// Removes the probes there is evidence were added, and the bugbear loads
// added with them once nothing left needs them. `filter` limits which probes,
// `path` limits them to a file or directory, and `dryRun` reports without writing.
function strip(root, opts = {}) {
  const found = scan(root, opts)
  const within = opts.path ? realpath(path.resolve(found.root, opts.path)) : null
  const filter = (p) => (!within || isInside(p.file, within)) && (!opts.filter || opts.filter(p))
  const remove = found.probes.filter((p) => p.strippable && filter(p))
  const manual = [
    ...found.probes.filter((p) => !p.strippable && !p.committed),
    ...found.inline
  ].filter((p) => !within || isInside(p.file, within))

  const byFile = new Map()
  const add = (file, start, end) => {
    if (!byFile.has(file)) byFile.set(file, new Map())
    byFile.get(file).set(`${start}:${end}`, [start, end])
  }
  for (const p of remove) add(p.file, p.line - 1, p.endLine - 1)

  // Loads go only when no probe remains that relies on the global, and a
  // named binding is no longer used in its file
  const remaining =
    found.probes.some((p) => !p.strippable && !p.committed) ||
    found.inline.length > 0 ||
    found.probes.some((p) => p.strippable && !filter(p))
  let loads = 0
  if (!remaining) {
    for (const l of found.loads) {
      if (!l.strippable || !filter(l)) continue
      if (l.binding) {
        const lines = fs.readFileSync(l.file, 'utf8').split('\n')
        const removed = byFile.get(l.file) || new Map()
        const rest = lines.filter(
          (_, n) => n !== l.line - 1 && ![...removed.values()].some(([s, e]) => n >= s && n <= e)
        )
        if (new RegExp(`(^|[^\\w$.])${l.binding.replace(/\$/g, '\\$')}\\b`).test(rest.join('\n'))) {
          continue
        }
      }
      add(l.file, l.line - 1, l.line - 1)
      loads++
    }
  }

  if (opts.dryRun) {
    return {
      dryRun: true,
      wouldStrip: remove.map((p) => ({
        file: p.file,
        location: p.location,
        line: p.line,
        code: p.code
      })),
      loads,
      files: [...byFile.keys()],
      manual
    }
  }

  for (const [file, ranges] of byFile) {
    const lines = fs.readFileSync(file, 'utf8').split('\n')
    for (const [start, end] of [...ranges.values()].sort((a, b) => b[0] - a[0])) {
      lines.splice(start, end - start + 1)
    }
    const content = lines.join('\n')
    writeFile(file, content)
    const rec = readOriginal(file)
    if (rec && rec.content === content) forgetOriginal(file)
  }
  return {
    stripped: remove.length,
    loads,
    files: [...byFile.keys()],
    manual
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

function setFile(name) {
  return path.join(setsDir(), name + '.json')
}

function save(root, name, opts = {}) {
  validName(name)
  if (fs.existsSync(setFile(name)) && !opts.replace) {
    const old = readSet(name)
    throw new Error(
      `Probe set "${name}" already exists (${old.probes.length} probe(s), saved ${old.created}` +
        `${old.project ? ' in ' + old.project : ''}). Pick another name or replace it.`
    )
  }
  const found = scan(root, opts)
  const parsedByFile = new Map()
  const entries = []
  for (const p of found.probes) {
    if (p.committed || p.reason === 'edits an existing bugbear call' || p.reason === MOVED) continue
    if (!parsedByFile.has(p.file)) parsedByFile.set(p.file, parse(fs.readFileSync(p.file, 'utf8')))
    const parsed = parsedByFile.get(p.file)
    const probeLines = new Set()
    for (const q of parsed.probes) for (let n = q.start; n <= q.end; n++) probeLines.add(n)
    const lines = parsed.lines.map((l) => l.replace(/\r$/, ''))
    entries.push({
      location: p.location,
      line: p.line,
      code: p.code.split('\n'),
      ...anchors(lines, probeLines, p.line - 1, p.endLine - 1)
    })
  }
  if (entries.length === 0) throw new Error('No probes to save')
  // The require('bugbear') lines added for them: strip removes those too, so
  // apply must put them back or the probes throw (__bugbear is not defined)
  const loads = []
  for (const l of found.loads) {
    if (!l.strippable || (opts.filter && !opts.filter(l))) continue
    const src = fs.readFileSync(l.file, 'utf8')
    const parsed = parse(src)
    const probeLines = new Set()
    for (const q of parsed.probes) for (let n = q.start; n <= q.end; n++) probeLines.add(n)
    probeLines.add(l.line - 1)
    const lines = parsed.lines.map((x) => x.replace(/\r$/, ''))
    loads.push({
      kind: 'load',
      location: l.location,
      line: l.line,
      code: [l.code],
      ...anchors(lines, probeLines, l.line - 1, l.line - 1)
    })
  }
  const set = {
    name,
    created: new Date().toISOString(),
    project: projectName(found.root),
    probes: entries,
    ...(loads.length && { loads })
  }
  fs.mkdirSync(setsDir(), { recursive: true })
  fs.writeFileSync(setFile(name), JSON.stringify(set, null, 2) + '\n')
  return { name, saved: entries.length, loads: loads.length, file: setFile(name) }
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
  if (!fs.existsSync(setFile(name))) throw new Error(`No probe set named "${name}"`)
  return JSON.parse(fs.readFileSync(setFile(name), 'utf8'))
}

function resolveLocation(root, loc) {
  if (loc.kind === 'project') return path.join(root, loc.path)
  try {
    return path.join(fs.realpathSync(path.join(root, 'node_modules', loc.package)), loc.path)
  } catch {
    return null
  }
}

// Lines like `}` or `});` match almost anywhere, so they don't count as
// evidence of the right spot on their own.
const WEAK = /^[\s()[\]{};,]*$/

// Finds where a probe belongs in `lines`: the position that best matches its
// anchors, preferring the one nearest the original line. Needs at least two
// distinctive anchors to agree (or every anchor, when it has fewer). Returns
// the index to insert at and the indentation delta, or null.
function locate(lines, probe, probeLines) {
  const content = []
  for (let n = 0; n < lines.length; n++) {
    if (lines[n].trim() !== '' && !probeLines.has(n)) content.push(n)
  }
  const all = [...probe.before, ...probe.after]
  const strongTotal = all.filter((a) => !WEAK.test(a.text)).length
  // Two distinctive lines agreeing is good evidence; with fewer than two,
  // every anchor (weak ones included) must match
  const needAll = strongTotal < 2
  const text = (c) => (c >= 0 && c < content.length ? lines[content[c]].trim() : null)
  const target = probe.line - 1
  let best = null

  for (let c = 0; c < content.length; c++) {
    // c is the content line just before the probe (or the first after it)
    const first = probe.before.length ? probe.before[0] : probe.after[0]
    if (!first || text(c) !== first.text) continue
    const matched = []
    if (probe.before.length) {
      for (let k = 0; k < probe.before.length && text(c - k) === probe.before[k].text; k++) {
        matched.push(probe.before[k])
      }
      for (let k = 0; k < probe.after.length && text(c + 1 + k) === probe.after[k].text; k++) {
        matched.push(probe.after[k])
      }
    } else {
      for (let k = 0; k < probe.after.length && text(c + k) === probe.after[k].text; k++) {
        matched.push(probe.after[k])
      }
    }
    const strong = matched.filter((a) => !WEAK.test(a.text)).length
    if (needAll ? matched.length < all.length : strong < 2) continue
    const n = content[c]
    const insertAt = probe.before.length ? n + 1 : n
    const dist = Math.abs(insertAt - target)
    const score = strong * 10 + matched.length
    if (!best || score > best.score || (score === best.score && dist < best.dist)) {
      best = { score, dist, insertAt, delta: [first.indent, indentOf(lines[n])] }
    }
  }
  return best
}

function reindent(code, [from, to]) {
  if (from === to) return code
  return code.map((l) => (l.startsWith(from) ? to + l.slice(from.length) : l))
}

// Re-inserts a probe set. Probes whose anchors can't be found are reported in
// `unplaced`; probes already present are skipped. Files git can't vouch for
// get their original saved first, so the probes can be stripped again.
function apply(root, name) {
  root = realpath(path.resolve(root))
  reset()
  const set = readSet(name)
  const placed = []
  const present = []
  const unplaced = []
  const byFile = new Map()
  // Files whose original couldn't be saved: strip will list these as manual
  const untracked = []

  // Loads first, so they land above the probes that need them
  for (const probe of [...(set.loads || []), ...set.probes]) {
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
    const original = fs.readFileSync(file, 'utf8')
    const crlf = original.includes('\r\n')
    let lines = original.split('\n')
    let changed = false
    // Existing probes already matched to a saved one: two identical probes in
    // different places must not both match the same existing line
    let claimed = new Set()
    for (const probe of probes) {
      const isLoad = probe.kind === 'load'
      const parsed = parse(lines.join('\n'))
      const probeLines = new Set()
      for (const q of parsed.probes) for (let n = q.start; n <= q.end; n++) probeLines.add(n)
      for (const l of parsed.loads) probeLines.add(l.line)
      const want = squash(probe.code.join('\n'))
      const bare = lines.map((l) => l.replace(/\r$/, ''))
      if (isLoad) {
        if (parsed.loads.length) {
          present.push({ file, code: probe.code.join('\n') })
          continue
        }
      } else {
        const same = parsed.probes.filter(
          (q) => !claimed.has(q.start) && squash(q.lines.join('\n')) === want
        )
        if (same.length) {
          const near = locate(bare, probe, probeLines)
          const block = new Set()
          for (let k = near ? near.insertAt : -1; k >= 0 && probeLines.has(k); k++) block.add(k)
          const hit = near ? same.find((q) => block.has(q.start)) : same[0]
          if (hit) {
            claimed.add(hit.start)
            present.push({ file, code: probe.code.join('\n') })
            continue
          }
        }
      }
      const spot = locate(bare, probe, probeLines)
      if (!spot) {
        unplaced.push({ file, code: probe.code.join('\n'), reason: 'surrounding code not found' })
        continue
      }
      // Keep the saved order of probes that share an anchor
      let at = spot.insertAt
      while (at < lines.length && probeLines.has(at)) at++
      const code = reindent(probe.code, spot.delta)
      const next = [
        ...lines.slice(0, at),
        ...code.map((l) => (crlf ? l + '\r' : l)),
        ...lines.slice(at)
      ]
      // Only where it parses as a standalone probe: not inside a template or
      // comment, and not splitting a statement that continues on the next line
      const check = parse(next.join('\n'))
      const fits = isLoad
        ? check.loads.some((l) => l.line === at)
        : check.probes.some((q) => q.start === at)
      if (!fits) {
        unplaced.push({
          file,
          code: probe.code.join('\n'),
          reason: 'the code at its place now continues across lines; inserting would change it'
        })
        continue
      }
      lines = next
      claimed = new Set([...claimed].map((n) => (n >= at ? n + code.length : n)))
      claimed.add(at)
      placed.push({ file, line: at + 1, code: code.join('\n'), ...(isLoad && { load: true }) })
      changed = true
    }
    if (!changed) continue
    if (evidenceFor(file).kind !== 'git') {
      const t = track([file], { wrn: false })
      if (t.refused) untracked.push({ file, reason: t.refused[0].reason })
      // rabbit-warren's original must be saved before the probes go in, or
      // its stored diff wouldn't apply to a reinstalled package
      if (inNodeModules(path.relative(root, file))) {
        require('./park').wrnTrack([file], root)
      }
    }
    writeFile(file, lines.join('\n'))
  }

  const warning =
    set.project && set.project !== projectName(root)
      ? `Probe set was saved in "${set.project}", applying to "${projectName(root)}"`
      : undefined
  return { name, placed, present, unplaced, ...(untracked.length && { untracked }), warning }
}

const squash = (s) => s.replace(/\s+/g, '')

function sets() {
  let files
  try {
    files = fs.readdirSync(setsDir()).filter((f) => f.endsWith('.json'))
  } catch {
    return []
  }
  const out = []
  for (const f of files.sort()) {
    let set
    try {
      set = JSON.parse(fs.readFileSync(path.join(setsDir(), f), 'utf8'))
    } catch {
      out.push({ name: f.slice(0, -5), error: 'unreadable probe set file' })
      continue
    }
    const where = new Set(
      set.probes.map((p) =>
        p.location.kind === 'project' ? p.location.path : `${p.location.package}/${p.location.path}`
      )
    )
    out.push({
      name: set.name,
      created: set.created,
      project: set.project,
      probes: set.probes.length,
      files: [...where]
    })
  }
  return out
}

function drop(name) {
  validName(name)
  if (!fs.existsSync(setFile(name))) throw new Error(`No probe set named "${name}"`)
  fs.unlinkSync(setFile(name))
  return { dropped: name }
}

module.exports = {
  parse,
  scan,
  strip,
  save,
  apply,
  track,
  sets,
  drop,
  readSet,
  setsDir,
  evidenceFor
}
