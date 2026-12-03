// Encodes logged values into JSON-safe data that keeps what matters when
// debugging: Errors (message, code, stack, cause), class names, getter values
// on class instances (e.g. hypercore's `length`, `key`), Buffers and typed
// arrays, Maps/Sets, BigInt and undefined. Only true cycles are marked
// circular; an object referenced twice is encoded twice. Depth and width are
// capped so logging a large object graph stays cheap.
const MAX_DEPTH = 6
const MAX_KEYS = 100
const MAX_ITEMS = 1000
const GETTER_DEPTH = 2
const MAX_GETTERS = 40

function encode(val, ancestors = [], depth = 0) {
  if (val === undefined) return { __type: 'undefined' }
  if (val === null) return null
  const type = typeof val
  if (type === 'bigint') return { __type: 'BigInt', value: val.toString() }
  if (type === 'function') return { __type: 'Function', name: val.name || '' }
  if (type === 'symbol') return val.toString()
  if (type !== 'object') return val
  if (Buffer.isBuffer(val)) return { __type: 'Buffer', hex: val.toString('hex') }
  if (val instanceof Uint8Array) return { __type: 'Buffer', hex: Buffer.from(val).toString('hex') }
  if (val instanceof ArrayBuffer) return { __type: 'Buffer', hex: Buffer.from(val).toString('hex') }
  if (ArrayBuffer.isView(val)) {
    const values = Array.from(val.slice ? val.slice(0, MAX_ITEMS) : [], (v) =>
      typeof v === 'bigint' ? v.toString() : v
    )
    return { __type: 'TypedArray', kind: val.constructor.name, length: val.length, values }
  }
  if (val instanceof Date) {
    return { __type: 'Date', iso: isNaN(val) ? 'Invalid Date' : val.toISOString() }
  }
  if (val instanceof RegExp) return { __type: 'RegExp', source: String(val) }
  if (typeof val.then === 'function' && val instanceof Promise) return { __type: 'Promise' }

  if (ancestors.includes(val)) return { __type: 'Circular' }
  if (depth >= MAX_DEPTH) return { __type: 'Truncated', class: className(val) }
  ancestors.push(val)
  try {
    const sub = (v) => encode(v, ancestors, depth + 1)
    if (val instanceof Error) return encodeError(val, sub)
    if (val instanceof Map) {
      return {
        __type: 'Map',
        size: val.size,
        entries: [...val].slice(0, MAX_ITEMS).map(([k, v]) => [sub(k), sub(v)])
      }
    }
    if (val instanceof Set) {
      return { __type: 'Set', size: val.size, values: [...val].slice(0, MAX_ITEMS).map(sub) }
    }
    if (Array.isArray(val)) {
      const out = val.slice(0, MAX_ITEMS).map(sub)
      if (val.length > MAX_ITEMS) out.push(`…(+${val.length - MAX_ITEMS} more)`)
      return out
    }
    const out = {}
    const cls = className(val)
    if (cls) out.__class = cls
    const keys = Object.keys(val)
    for (const k of keys.slice(0, MAX_KEYS)) out[k] = sub(safeGet(val, k))
    if (keys.length > MAX_KEYS) out['…'] = `+${keys.length - MAX_KEYS} more keys`
    if (cls && depth < GETTER_DEPTH) addGetters(val, out, sub)
    return out
  } finally {
    ancestors.pop()
  }
}

function encodeError(err, sub) {
  const out = { __type: 'Error', name: err.name || 'Error', message: String(err.message) }
  if (err.code !== undefined) out.code = err.code
  if (err.stack) out.stack = String(err.stack)
  if (err.cause !== undefined) out.cause = sub(err.cause)
  if (Array.isArray(err.errors)) out.errors = err.errors.map(sub)
  for (const k of Object.keys(err)) {
    if (!(k in out)) out[k] = sub(safeGet(err, k))
  }
  return out
}

function className(val) {
  const proto = Object.getPrototypeOf(val)
  if (proto === null || proto === Object.prototype) return null
  const name = proto.constructor && proto.constructor.name
  return name && name !== 'Object' ? name : null
}

function safeGet(obj, key) {
  try {
    return obj[key]
  } catch (err) {
    return { __type: 'Thrown', message: String(err && err.message) }
  }
}

// Getter values from the prototype chain: class instances often expose their
// state that way (core.length, core.key, stream.destroyed).
function addGetters(val, out, sub) {
  let count = 0
  for (
    let p = Object.getPrototypeOf(val);
    p && p !== Object.prototype;
    p = Object.getPrototypeOf(p)
  ) {
    for (const [k, d] of Object.entries(Object.getOwnPropertyDescriptors(p))) {
      if (!d.get || k in out || k.startsWith('_')) continue
      if (++count > MAX_GETTERS) return
      out[k] = sub(safeGet(val, k))
    }
  }
}

function decode(val) {
  if (val === null || val === undefined) return val
  if (Array.isArray(val)) return val.map(decode)
  if (typeof val === 'object') {
    switch (val.__type) {
      case 'undefined':
        return undefined
      case 'BigInt':
        return BigInt(val.value)
      case 'Buffer':
        return Buffer.from(val.hex, 'hex')
      case 'Map':
        return new Map(val.entries.map(([k, v]) => [decode(k), decode(v)]))
      case 'Set':
        return new Set(val.values.map(decode))
      case 'Date':
        return new Date(val.iso)
      case 'Error': {
        const err = new Error(val.message)
        err.name = val.name
        if (val.stack) err.stack = val.stack
        if (val.code !== undefined) err.code = val.code
        if (val.cause !== undefined) err.cause = decode(val.cause)
        return err
      }
      case 'Function':
        return `[Function ${val.name || 'anonymous'}]`
      case 'Circular':
        return '[Circular]'
      case 'Truncated':
        return `[${val.class || 'Object'} …]`
      case 'Promise':
        return '[Promise]'
      case 'RegExp':
        return val.source
      case 'TypedArray':
        return `[${val.kind} ${val.length}]`
      case 'Thrown':
        return `[getter threw: ${val.message}]`
    }
    const out = {}
    for (const k of Object.keys(val)) out[k] = decode(val[k])
    return out
  }
  return val
}

module.exports = { encode, decode }
