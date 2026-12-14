const z32 = require('z32')
const process = require('process')
const fs = require('fs')
const KeyDecoder = require('bare-ansi-escapes/key-decoder')
const LabeledList = require('./list')

// The bugbear palette: honey on dark brown, from docs/logo.svg. Value colours
// are muted so the amber accent stays the loudest thing on screen.
const PALETTE = {
  amber: '#f5a524',
  honey: '#d98e0b',
  cream: '#ffd88a',
  bark: '#3b2405',
  bar: '#24180b',
  rowSel: '#4a3109',
  border: '#5c4526',
  dim: '#8a7a66',
  faint: '#5f5446',
  text: '#e8dfd0',
  key: '#e8c37e',
  str: '#a6d189',
  num: '#8caaee',
  bool: '#ca9ee6',
  nil: '#7f7a72',
  buf: '#ef9f76',
  err: '#e78284',
  filter: '#81c8be',
  map: '#ca9ee6',
  visual: '#a6d189'
}

const BEAR = 'ʕ•ᴥ•ʔ'
const TRUECOLOR = /truecolor|24bit/i.test(process.env.COLORTERM || '')
const TIME_LABEL = /^(\d\d:\d\d:\d\d\.\d{3})( {2})?(.*)$/s

function _rgb(hex) {
  const n = parseInt(hex.slice(1), 16)
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
}

function _to256([r, g, b]) {
  const q = (v) => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40))
  return 16 + 36 * q(r) + 6 * q(g) + q(b)
}

function _color(hex, bg) {
  const c = _rgb(hex)
  if (TRUECOLOR) return `\x1b[${bg ? 48 : 38};2;${c[0]};${c[1]};${c[2]}m`
  return `\x1b[${bg ? 48 : 38};5;${_to256(c)}m`
}

const _styles = new Map()
// sty('amber'), sty('bark', 'amber', 'b'): fg, bg, then flags b(old) d(im) i(talic) u(nderline)
function sty(fg, bg, flags = '') {
  const id = fg + '|' + bg + '|' + flags
  let s = _styles.get(id)
  if (s === undefined) {
    s = '\x1b[0m'
    if (fg) s += _color(PALETTE[fg] || fg, false)
    if (bg) s += _color(PALETTE[bg] || bg, true)
    if (flags.includes('b')) s += '\x1b[1m'
    if (flags.includes('d')) s += '\x1b[2m'
    if (flags.includes('i')) s += '\x1b[3m'
    if (flags.includes('u')) s += '\x1b[4m'
    _styles.set(id, s)
  }
  return s
}

// Terminal cell width of one code point: 0 for combining marks, 2 for wide
// East Asian characters and emoji, else 1
function _cpWidth(cp) {
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0
  if ((cp >= 0x300 && cp <= 0x36f) || cp === 0x200d || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

// One display line: control characters (newlines in logged strings) would
// break the layout, so they are shown as visible marks
function _clean(s) {
  return String(s)
    .replace(/\r?\n/g, '⏎')
    .replace(/\t/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '·')
}

function _width(s) {
  let w = 0
  for (const ch of s) w += _cpWidth(ch.codePointAt(0))
  return w
}

// Cut s to at most w cells, ending in … when cut
function _fit(s, w) {
  s = _clean(s)
  if (w <= 0) return ''
  if (_width(s) <= w) return s
  let out = ''
  let used = 0
  for (const ch of s) {
    const cw = _cpWidth(ch.codePointAt(0))
    if (used + cw > w - 1) break
    out += ch
    used += cw
  }
  return out + '…'
}

// Cut s to at most w cells from the left, keeping its end (file:line)
function _fitLeft(s, w) {
  s = _clean(s)
  if (_width(s) <= w) return s
  const chars = [...s]
  let out = ''
  let used = 1
  for (let i = chars.length - 1; i >= 0; i--) {
    const cw = _cpWidth(chars[i].codePointAt(0))
    if (used + cw > w) break
    out = chars[i] + out
    used += cw
  }
  return '…' + out
}

// A line of styled segments with a fixed width, never wider
class Line {
  constructor(width) {
    this.width = width
    this.used = 0
    this.out = ''
  }

  get left() {
    return this.width - this.used
  }

  add(text, style = '', max = Infinity) {
    const t = _fit(text, Math.min(this.left, max))
    if (!t) return this
    this.out += style + t
    this.used += _width(t)
    return this
  }

  pad(n, style = '') {
    n = Math.max(0, Math.min(n, this.left))
    if (n) this.out += style + ' '.repeat(n)
    this.used += n
    return this
  }

  // Put another line's content flush right, padding the gap with style
  right(line, style = '') {
    if (line.used > this.left) return this
    this.pad(this.left - line.used, style)
    this.out += line.out
    this.used += line.used
    return this
  }

  toString(fill = '') {
    return this.out + (this.left > 0 ? fill + ' '.repeat(this.left) : '') + '\x1b[0m'
  }
}

const BUILTIN_PROTOS = new Set(
  [
    Object,
    Array,
    Map,
    Set,
    Date,
    Error,
    RegExp,
    Promise,
    Function,
    Uint8Array,
    Object.getPrototypeOf(Uint8Array)
  ].map((C) => C.prototype)
)

function _isEntry(v) {
  return (
    v !== null &&
    typeof v === 'object' &&
    !(v instanceof LabeledList) &&
    'ts' in v &&
    'scope' in v &&
    'data' in v
  )
}

function _pad2(n, w = 2) {
  return String(n).padStart(w, '0')
}

function clock(ts) {
  const d = new Date(ts)
  return (
    _pad2(d.getHours()) +
    ':' +
    _pad2(d.getMinutes()) +
    ':' +
    _pad2(d.getSeconds()) +
    '.' +
    _pad2(d.getMilliseconds(), 3)
  )
}

// The first stack frame outside bugbear: "fn  file:line:col", the file relative to cwd
function callSite(stack) {
  if (typeof stack !== 'string') return null
  let cwd = ''
  try {
    cwd = process.cwd() + '/'
  } catch {}
  for (const raw of stack.split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('at ')) continue
    const m = line.match(/^at (?:(.*?) \()?(.*?):(\d+):(\d+)\)?$/)
    if (!m) continue
    let file = m[2].replace(/^file:\/\//, '')
    if (cwd && file.startsWith(cwd)) file = file.slice(cwd.length)
    return { fn: m[1] || '', where: `${file}:${m[3]}` }
  }
  return null
}

function navigate(root, clearFileOnClose, filePath, info = {}) {
  let cur = root
  const stack = []
  let sel = 0
  let top = 0
  let _filter = ''
  let _filterMode = false
  let _mapPath = ''
  let _mapMode = false
  let _pagerMode = false
  let _pagerLines = []
  let _pagerScroll = 0
  let _helpMode = false
  const _selections = new Map()
  let _visualMode = false
  let _visualAnchor = 0
  let _visualPrevKeys = new Set()
  let _active = false
  let _decoder = null
  let _rawHandler = null
  let _liveUntil = 0
  let _liveAdded = 0
  let _liveTimer = null
  let xMode = 0
  const _BUF_MODES = ['hex', 'z32', 'utf8']
  const _TS_MODES = ['ms', 'utc', 'local']

  function rerender() {
    if (!_active) return
    if (_pagerMode) return
    _render()
  }

  // New entries arrived: light the live dot for a moment
  function pulse(added) {
    _liveAdded = Date.now() < _liveUntil ? _liveAdded + added : added
    _liveUntil = Date.now() + 1500
    if (_liveTimer) clearTimeout(_liveTimer)
    _liveTimer = setTimeout(() => {
      _liveTimer = null
      rerender()
    }, 1600)
    if (_liveTimer.unref) _liveTimer.unref()
    rerender()
  }

  // --- the tree --------------------------------------------------------------

  function _ll(obj) {
    return obj instanceof LabeledList
  }

  // Containers to drill into; Buffers and Dates are values, not folders
  function _drillable(v) {
    return v !== null && typeof v === 'object' && !Buffer.isBuffer(v) && !(v instanceof Date)
  }

  function _getVal(obj, key) {
    if (_ll(obj)) return obj._items[parseInt(key)]?.value
    if (obj instanceof Map) return [...obj.values()][parseInt(key)]
    if (obj instanceof Set) return [...obj][parseInt(key)]
    const v = obj[key]
    return typeof v === 'function' ? v.bind(obj) : v
  }

  function _getLabel(obj, key) {
    if (_ll(obj)) return obj._items[parseInt(key)]?.label ?? key
    if (obj instanceof Map) {
      const k = [...obj.keys()][parseInt(key)]
      return typeof k === 'string' ? k : _shortVal(k)
    }
    return key
  }

  function _keys(obj) {
    if (_ll(obj)) return obj._items.map((_, i) => String(i))
    if (!_drillable(obj)) return []
    if (obj instanceof Map || obj instanceof Set) return [...Array(obj.size).keys()].map(String)
    if (Array.isArray(obj)) return Object.keys(obj)
    if (obj instanceof Error) {
      return ['name', 'message', 'code', 'cause', 'stack'].filter((k) => obj[k] !== undefined)
    }
    if (_isEntry(obj)) {
      const order = ['data', 'ts', 'scope', 'tags', 'stack', 'run', 'group']
      return order.filter((k) => obj[k] !== undefined)
    }
    const keys = new Set(Object.keys(obj))
    let proto = Object.getPrototypeOf(obj)
    while (proto && !BUILTIN_PROTOS.has(proto)) {
      for (const k of Object.getOwnPropertyNames(proto)) {
        if (k !== 'constructor' && !k.startsWith('_')) keys.add(k)
      }
      proto = Object.getPrototypeOf(proto)
    }
    return [...keys]
  }

  function _visibleKeys() {
    const all = _keys(cur)
    if (!_filter) return all
    let re
    try {
      re = new RegExp(_filter, 'i')
    } catch {
      return all
    }
    return all.filter((k) => re.test(_getLabel(cur, k)))
  }

  function _resolvePath(val, path) {
    for (const p of path.split('.')) {
      if (val === null || val === undefined || typeof val !== 'object' || _ll(val)) {
        return undefined
      }
      val = val[p]
    }
    return val
  }

  function _isSelected(key) {
    return _selections.get(cur)?.has(key) ?? false
  }
  function _toggleSelect(key) {
    if (!_selections.has(cur)) _selections.set(cur, new Set())
    const s = _selections.get(cur)
    s.has(key) ? s.delete(key) : s.add(key)
  }
  function _applyVisualSelection() {
    const ks = _visibleKeys()
    const lo = Math.min(_visualAnchor, sel)
    const hi = Math.max(_visualAnchor, sel)
    const newKeys = new Set()
    for (let i = lo; i <= hi; i++) if (ks[i] !== undefined) newKeys.add(ks[i])
    if (!_selections.has(cur)) _selections.set(cur, new Set())
    const s = _selections.get(cur)
    for (const k of _visualPrevKeys) if (!newKeys.has(k)) s.delete(k)
    for (const k of newKeys) s.add(k)
    _visualPrevKeys = newKeys
  }

  function _selCount() {
    let n = 0
    for (const s of _selections.values()) n += s.size
    return n
  }

  function _selKey() {
    return _visibleKeys()[sel] ?? null
  }
  function _selVal() {
    const k = _selKey()
    return k === null ? undefined : _getVal(cur, k)
  }

  function _exitVisual() {
    _visualMode = false
    _visualPrevKeys = new Set()
  }

  function _drill() {
    const k = _selKey()
    if (k === null) return
    const val = _getVal(cur, k)
    if (!_drillable(val)) return
    stack.push({ obj: cur, k, key: _getLabel(cur, k), top })
    cur = val
    sel = 0
    top = 0
    _filter = ''
    _filterMode = false
    _exitVisual()
  }

  function _goUp() {
    if (!stack.length) return
    const prev = stack.pop()
    cur = prev.obj
    sel = Math.max(0, _keys(cur).indexOf(prev.k))
    top = prev.top
    _filter = ''
    _filterMode = false
    _exitVisual()
  }

  // --- values ----------------------------------------------------------------

  function _isTs(n) {
    return typeof n === 'number' && Number.isInteger(n) && n >= 946684800000 && n <= 4102444800000
  }

  function _fmtTs(n) {
    if (xMode === 1) return new Date(n).toISOString()
    if (xMode === 2) return new Date(n).toLocaleString()
    return String(n)
  }

  function _renderBuf(buf) {
    if (xMode === 1) return z32.encode(buf)
    if (xMode === 2) {
      try {
        return buf.toString('utf8')
      } catch {
        return '<invalid utf8>'
      }
    }
    return buf.toString('hex')
  }

  function _valStyle(val, bg = null) {
    if (val === null || val === undefined) return sty('nil', bg, 'i')
    if (val instanceof Error) return sty('err', bg)
    if (Buffer.isBuffer(val)) return sty('buf', bg)
    if (val instanceof Date) return sty('num', bg)
    if (typeof val === 'string') {
      if (/^\[(Function|Circular|Promise|threw)/.test(val)) return sty('bool', bg, 'i')
      return sty('str', bg)
    }
    if (typeof val === 'number' || typeof val === 'bigint') return sty('num', bg)
    if (typeof val === 'boolean' || typeof val === 'function') return sty('bool', bg)
    return sty('dim', bg)
  }

  function _typeName(val) {
    if (_ll(val)) return `scope · ${val.length}`
    if (val === null) return 'null'
    if (val === undefined) return 'undefined'
    if (Buffer.isBuffer(val)) return `Buffer ${val.length}b · ${_BUF_MODES[xMode]}`
    if (val instanceof Date) return 'Date'
    if (val instanceof Error) return val.name || 'Error'
    if (val instanceof Map) return `Map · ${val.size}`
    if (val instanceof Set) return `Set · ${val.size}`
    if (Array.isArray(val)) return `Array · ${val.length}`
    if (typeof val === 'function') return 'function'
    if (_isEntry(val)) return 'entry'
    if (typeof val === 'object') return `Object · ${Object.keys(val).length}`
    if (_isTs(val)) return `timestamp · ${_TS_MODES[xMode]}`
    return typeof val
  }

  function _shortVal(val) {
    if (_ll(val)) return `${val.length} items`
    if (val === null) return 'null'
    if (val === undefined) return 'undefined'
    if (Buffer.isBuffer(val)) return `<${val.length}b> ${_renderBuf(val)}`
    if (val instanceof Date) return isNaN(val) ? 'Invalid Date' : val.toISOString()
    if (val instanceof Error) return `${val.name}: ${val.message}`
    if (typeof val === 'string') {
      return /^\[(Function|Circular|Promise|threw)/.test(val) ? val : `"${val}"`
    }
    if (typeof val === 'number') return _isTs(val) ? _fmtTs(val) : String(val)
    if (typeof val === 'bigint') return `${val}n`
    if (typeof val === 'boolean') return String(val)
    if (typeof val === 'function') return val.name ? `ƒ ${val.name}` : 'ƒ'
    if (val instanceof Map) return `Map(${val.size})`
    if (val instanceof Set) return `Set(${val.size})`
    if (Array.isArray(val)) return `[ ${val.length} ]`
    if (_isEntry(val)) return clock(val.ts)
    return `{ ${Object.keys(val).length} }`
  }

  function _childCount(val) {
    if (_ll(val)) return val.length
    if (val instanceof Map || val instanceof Set) return val.size
    if (Array.isArray(val)) return val.length
    return _keys(val).length
  }

  // --- rows --------------------------------------------------------------------

  // One row of a column. mode: 'cursor' (the selected row of the focused
  // column), 'trail' (the row we came from, in the parent column), 'dim'
  // (parent column) or '' (normal)
  function _row(obj, key, width, mode, marked) {
    const line = new Line(width)
    const val = _getVal(obj, key)
    const label = _getLabel(obj, key)
    const bg = mode === 'cursor' ? 'rowSel' : null
    const fill = bg ? sty(null, bg) : ''

    if (mode === 'cursor') line.add('▌', sty('amber', bg))
    else if (mode === 'trail') line.add('▸', sty('amber'))
    else line.pad(1)
    line.add(marked ? '● ' : ' ', sty('amber', bg, 'b'))

    const right = new Line(Math.max(0, Math.floor(width * 0.45)))
    const strong = mode === 'cursor' ? 'b' : mode === 'dim' ? 'd' : ''

    if (_ll(obj)) {
      const m = typeof label === 'string' ? label.match(TIME_LABEL) : null
      if (m && _isEntry(val)) {
        // A log entry: dim time, then its one-line summary
        line.add(m[1], sty(mode === 'cursor' ? 'cream' : 'faint', bg))
        line.pad(2, fill)
        line.add(m[3] || '', sty('text', bg, strong))
        return line.toString(fill)
      }
      // A scope: name, then how much is in it
      const count = sty(mode === 'cursor' ? 'cream' : 'faint', bg)
      if (_ll(val)) right.add(`${val.entries || val.length} ›`, count)
      line.add(label, sty(mode === 'dim' ? 'dim' : 'amber', bg, mode === 'dim' ? '' : 'b'))
      return line.right(right, fill).pad(1, fill).toString(fill)
    }

    // A key of a value: key, then the value (or its size if it opens)
    const keyW = Math.max(4, Math.floor(width * 0.42))
    line.add(label, sty(mode === 'dim' ? 'dim' : 'key', bg, strong), keyW)
    if (_drillable(val)) {
      right.add(`${_shortVal(val)} ›`, sty(mode === 'cursor' ? 'cream' : 'faint', bg))
      return line.right(right, fill).pad(1, fill).toString(fill)
    }
    line.pad(Math.max(2, keyW + 3 - line.used), fill)
    line.add(_shortVal(val), mode === 'dim' ? sty('faint', bg) : _valStyle(val, bg))
    return line.toString(fill)
  }

  // --- preview -------------------------------------------------------------------

  function _previewLines(val, width, maxH) {
    const out = []
    const push = (line) => {
      if (out.length < maxH) out.push(line)
    }
    const text = (s, style) => push(new Line(width).add(s, style).toString())
    const heading = (title, sub) => {
      const l = new Line(width).add(title, sty('amber', null, 'b'))
      if (sub) l.pad(2).add(sub, sty('faint'))
      push(l.toString())
    }

    if (_ll(val)) {
      if (!val.length) return [new Line(width).add('(empty)', sty('faint', null, 'i')).toString()]
      for (let i = 0; i < val.length && out.length < maxH; i++) {
        push(_row(val, String(i), width, ''))
      }
      return out
    }

    if (_isEntry(val)) {
      const scope = []
        .concat(val.scope, val.tags || [])
        .map(String)
        .join(' › ')
      push(new Line(width).add(scope, sty('amber', null, 'b')).toString())
      const meta = new Line(width).add(clock(val.ts), sty('cream'))
      if (val.run) meta.add('  run ', sty('faint')).add(String(val.run), sty('dim'))
      push(meta.toString())
      const site = callSite(val.stack)
      if (site) {
        const l = new Line(width).add('at ', sty('faint'))
        const roomy = _width(site.fn) + _width(site.where) + 5 <= width
        if (site.fn && roomy) l.add(site.fn + '  ', sty('dim'))
        push(l.add(_fitLeft(site.where, l.left), sty('dim', null, 'u')).toString())
      }
      push(new Line(width).add('─'.repeat(width), sty('border')).toString())
      _tree(val.data, width, maxH, out)
      return out
    }

    if (val instanceof Error) {
      heading(val.name || 'Error', val.code ? String(val.code) : '')
      text(String(val.message), sty('err'))
      if (val.stack) {
        push('')
        for (const l of String(val.stack).split('\n').slice(1)) text(l.trim(), sty('faint'))
      }
      return out
    }

    if (Buffer.isBuffer(val) && xMode !== 2) {
      heading('Buffer', `${val.length} bytes · ${_BUF_MODES[xMode]} · x to switch`)
      _wrap(_renderBuf(val), width, sty('buf'), push)
      return out
    }

    if (!_drillable(val)) {
      heading(_typeName(val), _isTs(val) ? 'x to switch' : '')
      const s = Buffer.isBuffer(val)
        ? _renderBuf(val)
        : _isTs(val)
          ? _fmtTs(val)
          : val instanceof Date
            ? _shortVal(val)
            : String(val)
      for (const part of s.split('\n')) _wrap(part, width, _valStyle(val), push)
      return out
    }

    heading(_typeName(val))
    _tree(val, width, maxH, out)
    return out
  }

  // Wrap a long value across lines instead of cutting it
  function _wrap(s, width, style, push) {
    s = _clean(s)
    if (!s) return push('')
    let buf = ''
    let used = 0
    for (const ch of s) {
      const cw = _cpWidth(ch.codePointAt(0))
      if (used + cw > width) {
        push(style + buf + '\x1b[0m')
        buf = ''
        used = 0
      }
      buf += ch
      used += cw
    }
    if (buf) push(style + buf + '\x1b[0m')
  }

  // A value as an indented key/value tree, down to row limit of out
  function _tree(val, width, limit, out, depth = 0) {
    const leaf = (text, style) => {
      if (out.length >= limit) return
      out.push(
        new Line(width)
          .pad(depth * 2)
          .add(text, style)
          .toString()
      )
    }
    if (!_drillable(val)) return leaf(_shortVal(val), _valStyle(val))
    const ks = _keys(val)
    if (!ks.length) return leaf('(empty)', sty('faint', null, 'i'))
    const keyW = Math.min(
      Math.max(...ks.map((k) => _width(_clean(_getLabel(val, k))))),
      Math.floor(width * 0.4)
    )
    for (const k of ks) {
      if (out.length >= limit) return
      const v = _getVal(val, k)
      const l = new Line(width).pad(depth * 2)
      l.add(_getLabel(val, k), sty('key'), keyW)
      if (_drillable(v) && !(v instanceof Error) && depth < 4 && _childCount(v) > 0) {
        if (Array.isArray(v) || v instanceof Map || v instanceof Set) {
          l.pad(1).add(_shortVal(v), sty('faint'))
        }
        out.push(l.toString())
        _tree(v, width, limit, out, depth + 1)
      } else {
        l.pad(keyW + depth * 2 + 2 - l.used)
        l.add(_shortVal(v), _valStyle(v))
        if (_isTs(v) && xMode === 0) l.add('  ' + clock(v), sty('faint'))
        out.push(l.toString())
      }
    }
  }

  // --- pager ---------------------------------------------------------------------

  function _buildPagerLines() {
    const cols = Math.max(20, (process.stdout.columns || 80) - 2)
    const lines = []

    const globalSel = []
    for (const [obj, keys] of _selections) {
      for (const k of keys) globalSel.push({ obj, k })
    }

    const entries = globalSel.length
      ? globalSel.map(({ obj, k }) => ({ label: _getLabel(obj, k), val: _getVal(obj, k) }))
      : _visibleKeys().map((k) => ({ label: _getLabel(cur, k), val: _getVal(cur, k) }))

    for (const { label, val } of entries) {
      const head = new Line(cols)
        .add('── ', sty('border'))
        .add(String(label), sty('amber', null, 'b'))
        .add(' ', '')
      head.add('─'.repeat(head.left), sty('border'))
      lines.push(head.toString())
      const body = _previewLines(val, cols - 2, 100000)
      for (const l of body) lines.push(' ' + l)
      lines.push('')
    }
    return lines
  }

  function _renderPager() {
    const cols = process.stdout.columns || 80
    const rows = process.stdout.rows || 24
    const contentH = rows - 2
    const frame = []

    frame.push(_header(cols, 'pager'))
    for (let row = 0; row < contentH; row++) {
      const l = _pagerLines[_pagerScroll + row]
      frame.push(l === undefined ? '' : l)
    }
    const total = _pagerLines.length
    const pos = total
      ? `${_pagerScroll + 1}–${Math.min(_pagerScroll + contentH, total)} of ${total}`
      : 'empty'
    frame.push(
      _status(cols, 'PAGER', 'honey', pos, [
        ['j/k', 'scroll'],
        ['g/G', 'top/end'],
        ['c', 'clear sel'],
        ['q', 'back']
      ])
    )
    _paint(frame, cols)
  }

  // --- chrome --------------------------------------------------------------------

  function _header(cols, where) {
    const bg = 'bar'
    const fill = sty(null, bg)
    const l = new Line(cols)
    l.add(` ${BEAR} `, sty('bark', 'amber', 'b'))
    l.add(' bugbear ', sty('amber', bg, 'b'))

    const right = new Line(Math.floor(cols * 0.5))
    const total = info.total ? info.total() : null
    const live = Date.now() < _liveUntil
    if (live) right.add(`+${_liveAdded} `, sty('cream', bg, 'b'))
    right.add(live ? '● ' : '○ ', sty(live ? 'amber' : 'faint', bg, 'b'))
    if (total !== null) right.add(`${total} entries`, sty('dim', bg)).add('  ', fill)
    right.add(_fileName(), sty('faint', bg)).add(' ', fill)

    const crumbs = stack.map((f) => String(f.key))
    const crumb = new Line(Math.max(0, cols - l.used - right.used - 2))
    if (where === 'pager') {
      crumb.add('pager', sty('cream', bg, 'b'))
    } else if (!crumbs.length) {
      crumb.add('all scopes', sty('dim', bg))
    } else {
      // Keep the end of a deep path: it's the part that says where you are
      let start = 0
      const cost = (i) => crumbs.slice(i).reduce((n, c) => n + _width(_clean(c)) + 3, 0)
      while (start < crumbs.length - 1 && cost(start) > crumb.width) start++
      if (start > 0) crumb.add('… › ', sty('faint', bg))
      crumbs.slice(start).forEach((c, i, a) => {
        const last = i === a.length - 1
        crumb.add(c, sty(last ? 'cream' : 'dim', bg, last ? 'b' : ''))
        if (!last) crumb.add(' › ', sty('faint', bg))
      })
    }
    l.pad(1, fill)
    l.out += crumb.toString(fill).replace(/\x1b\[0m$/, '')
    l.used += crumb.width
    return l.right(right, fill).toString(fill)
  }

  function _fileName() {
    const f = String(filePath || '')
    const i = f.lastIndexOf('/')
    return i >= 0 ? f.slice(i + 1) : f
  }

  // mode pill, position, badges, then key hints flush right while they fit
  function _status(cols, mode, modeColor, pos, hints, badges = []) {
    const bg = 'bar'
    const fill = sty(null, bg)
    const l = new Line(cols)
    l.add(` ${mode} `, sty('bark', modeColor, 'b'))
    l.pad(1, fill)
    for (const [text, color] of badges) {
      l.add(` ${text} `, sty('bark', color, 'b')).pad(1, fill)
    }
    if (pos) l.add(pos, sty('cream', bg))

    const right = new Line(Math.max(0, cols - l.used - 2))
    const parts = hints.map(([k, d]) => _width(k) + _width(d) + 3)
    let budget = right.width
    for (let i = 0; i < hints.length; i++) {
      if (parts[i] > budget) break
      budget -= parts[i]
      right
        .add(hints[i][0], sty('amber', bg, 'b'))
        .add(' ' + hints[i][1], sty('dim', bg))
        .add('  ', fill)
    }
    return l.right(right, fill).toString(fill)
  }

  function _paint(frame, cols) {
    let out = '\x1b[?2026h\x1b[H'
    for (let i = 0; i < frame.length; i++) {
      out += frame[i] + '\x1b[0m\x1b[K'
      if (i < frame.length - 1) out += '\r\n'
    }
    out += '\x1b[?2026l'
    _w(out)
  }

  function _scrollFor(selIdx, topIdx, count, h) {
    const margin = Math.min(3, Math.floor(h / 4))
    if (selIdx < topIdx + margin) topIdx = selIdx - margin
    if (selIdx > topIdx + h - 1 - margin) topIdx = selIdx - h + 1 + margin
    return Math.max(0, Math.min(topIdx, count - h))
  }

  function _render() {
    if (_pagerMode) return _renderPager()
    const cols = process.stdout.columns || 80
    const rows = process.stdout.rows || 24
    const contentH = Math.max(1, rows - 3)
    const frame = []

    frame.push(_header(cols))

    if (!root.length) {
      _empty(frame, cols, rows - 2)
      frame.push(_status(cols, 'NORMAL', 'amber', '', [['q', 'quit']]))
      return _paint(frame, cols)
    }

    const w1 = Math.max(10, Math.floor(cols * 0.2))
    const w2 = Math.max(16, Math.floor(cols * 0.38))
    const w3 = Math.max(0, cols - w1 - w2 - 3)

    const parent = stack.length ? stack[stack.length - 1] : null
    const parentKeys = parent ? _keys(parent.obj) : []
    const curKeys = _visibleKeys()
    if (sel >= curKeys.length) sel = Math.max(0, curKeys.length - 1)

    top = _scrollFor(sel, top, curKeys.length, contentH)
    const pSel = parent ? Math.max(0, parentKeys.indexOf(parent.k)) : 0
    const topLeft = parent ? _scrollFor(pSel, parent.top ?? 0, parentKeys.length, contentH) : 0

    const selVal = _selVal()
    const previewVal = _mapPath ? _resolvePath(selVal, _mapPath) : selVal
    const preview = curKeys.length ? _previewLines(previewVal, w3 - 1, contentH) : []

    // Column titles
    const sep = sty('border') + '│'
    const t1 = new Line(w1).pad(1).add(parent ? 'up' : 'overview', sty('faint'))
    const overview = parent ? [] : _overview(w1)
    const t2 = new Line(w2).pad(1)
    t2.add(stack.length ? String(stack[stack.length - 1].key) : 'scopes', sty('cream', null, 'b'))
    t2.add(`  ${curKeys.length}${_filter ? ' matching' : ''}`, sty('faint'))
    const selKey = _selKey()
    const t3 = new Line(w3).pad(1)
    if (selKey !== null) {
      t3.add(_mapPath ? `→ ${_mapPath}` : _typeName(previewVal), sty(_mapPath ? 'map' : 'faint'))
    }
    frame.push(t1.toString() + sep + t2.toString() + sep + t3.toString())

    for (let row = 0; row < contentH; row++) {
      let c1 = overview[row] ?? ' '.repeat(w1)
      const pi = row + topLeft
      if (parent && parentKeys[pi] !== undefined) {
        const here = parentKeys[pi] === parent.k
        c1 = _row(parent.obj, parentKeys[pi], w1, here ? 'trail' : 'dim')
      }

      let c2 = ' '.repeat(w2)
      const ci = row + top
      if (curKeys[ci] !== undefined) {
        c2 = _row(cur, curKeys[ci], w2, ci === sel ? 'cursor' : '', _isSelected(curKeys[ci]))
      } else if (row === 0 && !curKeys.length) {
        c2 = new Line(w2)
          .pad(2)
          .add(_filter ? 'no matches' : '(empty)', sty('faint', null, 'i'))
          .toString()
      }

      // A scrollbar on the middle column when it overflows
      let bar = sep
      if (curKeys.length > contentH) {
        const thumb = Math.max(1, Math.round((contentH * contentH) / curKeys.length))
        const at = Math.round((top / (curKeys.length - contentH)) * (contentH - thumb))
        bar = row >= at && row < at + thumb ? sty('honey') + '┃' : sep
      }

      const c3 = preview[row] ?? ''
      frame.push(c1 + sep + c2 + bar + ' ' + c3)
    }

    frame.push(_statusLine(cols, curKeys))
    _paint(frame, cols)
    if (_helpMode) _drawHelp(cols, rows)
  }

  // The root's left column: what this log holds
  function _overview(w) {
    const st = info.stats ? info.stats() : null
    if (!st) return []
    const rows = []
    const kv = (k, v, style = sty('cream')) => {
      rows.push(new Line(w).pad(1).add(k.padEnd(9), sty('faint')).add(String(v), style).toString())
    }
    kv('entries', st.entries)
    kv('runs', st.runs)
    if (st.first !== null) {
      kv('first', clock(st.first), sty('dim'))
      kv('last', clock(st.last), sty('dim'))
      const ms = st.last - st.first
      kv(
        'span',
        ms < 1000
          ? `${ms}ms`
          : ms < 60000
            ? `${(ms / 1000).toFixed(1)}s`
            : `${(ms / 60000).toFixed(1)}m`
      )
    }
    rows.push(' '.repeat(w))
    rows.push(new Line(w).pad(1).add(BEAR, sty('honey')).toString())
    return rows
  }

  function _statusLine(cols, curKeys) {
    const count = curKeys.length ? `${sel + 1}/${curKeys.length}` : '0/0'
    const n = _selCount()
    const badges = []
    if (n) badges.push([`${n} selected`, 'cream'])
    if (_mapPath && !_mapMode) badges.push([`→ ${_mapPath}`, 'map'])
    if (_filter && !_filterMode) badges.push([`/ ${_filter}`, 'filter'])

    if (_mapMode) {
      return _prompt(cols, 'MAP', 'map', '→ ', _mapPath, 'field path, e.g. data.peer.id')
    }
    if (_filterMode) {
      return _prompt(cols, 'FILTER', 'filter', '/', _filter, 'regex over labels')
    }
    const mode = _visualMode ? 'VISUAL' : 'NORMAL'
    const color = _visualMode ? 'visual' : 'amber'
    return _status(
      cols,
      mode,
      color,
      count,
      [
        ['hjkl', 'move'],
        ['/', 'filter'],
        ['m', 'map'],
        ['s', 'select'],
        ['p', 'page'],
        ['?', 'help'],
        ['q', 'quit']
      ],
      badges
    )
  }

  function _prompt(cols, mode, color, prefix, value, hint) {
    const fill = sty(null, 'bar')
    const l = new Line(cols)
    l.add(` ${mode} `, sty('bark', color, 'b')).pad(1, fill)
    l.add(prefix, sty(color, 'bar', 'b')).add(value, sty('text', 'bar'))
    l.add('▏', sty('amber', 'bar', 'b'))
    if (!value) l.add(' ' + hint, sty('faint', 'bar', 'i'))
    const right = new Line(Math.max(0, cols - l.used - 1))
    right.add('enter', sty('amber', 'bar', 'b')).add(' keep  ', sty('dim', 'bar'))
    right.add('esc', sty('amber', 'bar', 'b')).add(' clear ', sty('dim', 'bar'))
    return l.right(right, fill).toString(fill)
  }

  function _empty(frame, cols, h) {
    const art = [
      [`${BEAR}`, sty('amber', null, 'b')],
      ['', ''],
      ['no probes have fired yet', sty('cream', null, 'b')],
      ['', ''],
      [`watching ${_fileName()} — entries appear here as they're written`, sty('dim')],
      ["add one with  __bugbear('scope')({ ...data })", sty('faint')],
      ['then run with  bugbear run -- <cmd>', sty('faint')]
    ]
    const startRow = Math.max(0, Math.floor((h - art.length) / 2))
    for (let r = 0; r < h; r++) {
      const a = art[r - startRow]
      if (!a || !a[0]) {
        frame.push('')
        continue
      }
      const w = _width(a[0])
      frame.push(
        new Line(cols)
          .pad(Math.floor((cols - w) / 2))
          .add(a[0], a[1])
          .toString()
      )
    }
  }

  const HELP = [
    [
      'move',
      [
        ['j k ↑ ↓', 'down / up'],
        ['l → enter', 'open'],
        ['h ← esc', 'back'],
        ['g G', 'first / last'],
        ['ctrl-d ctrl-u', 'half page']
      ]
    ],
    [
      'find',
      [
        ['/', 'filter by regex'],
        ['m', 'map: preview one field, e.g. data.peer'],
        ['x', 'cycle hex·z32·utf8 / ms·utc·local']
      ]
    ],
    [
      'collect',
      [
        ['s', 'select row'],
        ['v', 'visual range select'],
        ['c', 'clear selection'],
        ['p', 'page through selection (or all rows)']
      ]
    ],
    [
      '',
      [
        ['?', 'close this'],
        ['q', 'quit']
      ]
    ]
  ]

  function _drawHelp(cols, rows) {
    const lines = []
    for (const [title, items] of HELP) {
      if (title) lines.push([title, null])
      for (const it of items) lines.push(it)
      lines.push(null)
    }
    lines.pop()
    // A short terminal shows as much as fits, and says so
    if (lines.length + 2 > rows) {
      lines.length = Math.max(1, rows - 3)
      lines.push(['…', 'make the terminal taller to see all keys'])
    }
    const keyW = 15
    const w = Math.min(cols - 4, 60)
    const h = lines.length + 2
    const x = Math.max(1, Math.floor((cols - w) / 2) + 1)
    const y = Math.max(1, Math.floor((rows - h) / 2) + 1)
    const b = sty('amber')
    const bg = sty(null, 'bar')
    let out = '\x1b[?2026h'
    const title = ` ${BEAR} keys `
    out +=
      `\x1b[${y};${x}H` +
      b +
      '╭─' +
      sty('bark', 'amber', 'b') +
      title +
      b +
      '─'.repeat(Math.max(0, w - 3 - _width(title))) +
      '╮'
    lines.forEach((ln, i) => {
      const l = new Line(w - 4)
      if (ln && ln[1] === null) {
        l.add(ln[0], sty('cream', 'bar', 'b'))
      } else if (ln) {
        l.pad(2, bg).add(ln[0], sty('amber', 'bar', 'b'), keyW)
        l.pad(keyW + 2 - l.used, bg).add(ln[1], sty('text', 'bar'))
      }
      out += `\x1b[${y + 1 + i};${x}H` + b + '│' + bg + ' ' + l.toString(bg) + bg + ' ' + b + '│'
    })
    out += `\x1b[${y + h - 1};${x}H` + b + '╰' + '─'.repeat(w - 2) + '╯' + '\x1b[0m'
    out += '\x1b[?2026l'
    _w(out)
  }

  // --- lifecycle -------------------------------------------------------------------

  function _onResize() {
    _render()
  }

  function _enter() {
    if (_active) return
    _active = true
    process.stdin.setRawMode(true)
    _decoder = new KeyDecoder()
    _rawHandler = (chunk) => _decoder.write(chunk)
    _decoder.on('data', _onKey)
    process.stdin.on('data', _rawHandler)
    process.stdout.on('resize', _onResize)
    // Alternate screen, so quitting gives the shell back as it was
    _w('\x1b[?1049h\x1b[?25l\x1b[2J')
    _render()
  }

  function _exit() {
    _active = false
    if (_liveTimer) clearTimeout(_liveTimer)
    process.stdout.off('resize', _onResize)
    process.stdin.off('data', _rawHandler)
    _decoder.destroy()
    _decoder = null
    _rawHandler = null
    process.stdin.setRawMode(false)
    _w('\x1b[0m\x1b[?25h\x1b[?1049l')

    if (clearFileOnClose) {
      fs.rmSync(filePath)
    }

    process.exit(0)
  }

  function _onKey(key) {
    if (_helpMode) {
      _helpMode = false
      if (key.ctrl && key.name === 'c') return _exit()
      _render()
      return
    }

    if (_pagerMode) {
      const contentH = (process.stdout.rows || 24) - 2
      const max = Math.max(0, _pagerLines.length - contentH)
      const half = Math.max(1, Math.floor(contentH / 2))
      let to = _pagerScroll
      if (key.name === 'j' || key.name === 'down') to++
      else if (key.name === 'k' || key.name === 'up') to--
      else if ((key.ctrl && key.name === 'd') || key.name === 'pagedown') to += half
      else if ((key.ctrl && key.name === 'u') || key.name === 'pageup') to -= half
      else if (key.name === 'g' && !key.shift) to = 0
      else if (key.name === 'G' || (key.name === 'g' && key.shift)) to = max
      else if (key.name === 'c') {
        _selections.clear()
        _exitVisual()
        _pagerMode = false
        _render()
        return
      } else if (key.name === 'q' || key.name === 'escape' || (key.ctrl && key.name === 'c')) {
        _pagerMode = false
        _render()
        return
      }
      to = Math.max(0, Math.min(to, max))
      if (to !== _pagerScroll) {
        _pagerScroll = to
        _renderPager()
      }
      return
    }

    if (_mapMode) {
      if (key.name === 'escape') {
        _mapPath = ''
        _mapMode = false
        _render()
      } else if (key.name === 'return') {
        _mapMode = false
        _render()
      } else if (key.name === 'backspace') {
        _mapPath = _mapPath.slice(0, -1)
        _render()
      } else if (key.sequence && key.sequence.length === 1 && key.sequence.charCodeAt(0) >= 32) {
        _mapPath += key.sequence
        _render()
      }
      return
    }

    if (_filterMode) {
      if (key.name === 'escape') {
        _filter = ''
        _filterMode = false
        sel = 0
        _render()
      } else if (key.name === 'return') {
        _filterMode = false
        _render()
      } else if (key.name === 'backspace') {
        _filter = _filter.slice(0, -1)
        sel = 0
        _render()
      } else if (key.sequence && key.sequence.length === 1 && key.sequence.charCodeAt(0) >= 32) {
        _filter += key.sequence
        sel = 0
        _render()
      }
      return
    }

    const ks = _visibleKeys()
    const move = (to) => {
      to = Math.max(0, Math.min(to, ks.length - 1))
      if (to === sel) return
      sel = to
      if (_visualMode) _applyVisualSelection()
      _render()
    }
    const half = Math.max(1, Math.floor(((process.stdout.rows || 24) - 3) / 2))

    if (key.ctrl && key.name === 'c') {
      _exit()
    } else if (key.ctrl && key.name === 'd') {
      move(sel + half)
    } else if (key.ctrl && key.name === 'u') {
      move(sel - half)
    } else if (key.name === 'pagedown') {
      move(sel + half * 2)
    } else if (key.name === 'pageup') {
      move(sel - half * 2)
    } else if (key.name === 'j' || key.name === 'down') {
      move(sel + 1)
    } else if (key.name === 'k' || key.name === 'up') {
      move(sel - 1)
    } else if (key.name === 'l' || key.name === 'right' || key.name === 'return') {
      _drill()
      _render()
    } else if (key.name === 'h' || key.name === 'left' || key.name === 'escape') {
      if (_visualMode) {
        _exitVisual()
        _render()
        return
      }
      _goUp()
      _render()
    } else if (key.name === 'G' || (key.name === 'g' && key.shift)) {
      move(ks.length - 1)
    } else if (key.name === 'g') {
      move(0)
    } else if (key.name === 'x') {
      xMode = (xMode + 1) % 3
      _render()
    } else if (key.name === 'c') {
      _selections.clear()
      _exitVisual()
      _render()
    } else if (key.name === 's') {
      const k = _selKey()
      if (k !== null) {
        _toggleSelect(k)
        if (sel < _visibleKeys().length - 1) sel++
        _render()
      }
    } else if (key.name === 'v') {
      if (_visualMode) {
        _exitVisual()
      } else {
        _visualMode = true
        _visualAnchor = sel
        _visualPrevKeys = new Set()
        _applyVisualSelection()
      }
      _render()
    } else if (key.name === 'm') {
      _mapMode = true
      _render()
    } else if (key.sequence === '/') {
      _filterMode = true
      _render()
    } else if (key.sequence === '?') {
      _helpMode = true
      _render()
    } else if (key.name === 'p') {
      _pagerLines = _buildPagerLines()
      _pagerScroll = 0
      _pagerMode = true
      _renderPager()
    } else if (key.name === 'q') {
      _exit()
    }
  }

  function _w(s) {
    process.stdout.write(s)
  }

  _enter()
  return { rerender, pulse }
}

navigate.clock = clock
navigate.callSite = callSite

module.exports = navigate
