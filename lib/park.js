// Park / resume a debugging context. bugbear decides how:
// - The probes are always saved first, as the probe set `park.<name>`, so
//   they survive on their own whatever happens next.
// - If rabbit-warren (`wrn`) is installed, the whole working state (fix in
//   progress, probes, node_modules edits) is stashed into the wrn session
//   `bugbear-<name>`. wrn only snapshots this repo, so probes in linked repos
//   are stripped first (they're in the probe set).
// - Without wrn, probes are stripped and the rest of the working tree is left
//   for git, which the result says explicitly.
const process = require('process')
const { spawnSync } = require('child_process')
const probes = require('./probes')

function wrnCommand() {
  const custom = process.env.BUGBEAR_WRN
  if (!custom) return { file: 'wrn', args: [] }
  // A JSON array allows paths with spaces: ["node", "/path to/rabbit-warren.js"]
  const parts = custom.trim().startsWith('[')
    ? JSON.parse(custom)
    : custom.split(' ').filter(Boolean)
  return { file: parts[0], args: parts.slice(1) }
}

function wrn(args, cwd) {
  const cmd = wrnCommand()
  let res
  try {
    res = spawnSync(cmd.file, [...cmd.args, ...args], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (err) {
    return { ok: false, error: err.message }
  }
  if (res.status === null || res.status === undefined) {
    return { ok: false, missing: true, error: 'wrn not found' }
  }
  let json = null
  try {
    json = JSON.parse(res.stdout.toString())
  } catch {}
  if (res.status !== 0 || !json) {
    return {
      ok: false,
      json,
      error: (json && json.error) || res.stderr.toString().trim() || 'wrn failed'
    }
  }
  return { ok: true, json }
}

const available = new Map()

// True when a wrn new enough to report error codes is on PATH (or $BUGBEAR_WRN)
function wrnAvailable(cwd) {
  const key = process.env.BUGBEAR_WRN || 'wrn'
  if (!available.has(key)) {
    const res = wrn(['show', '--json', '__bugbear_probe__'], cwd)
    available.set(key, !!(res.json && res.json.code === 'SESSION_NOT_FOUND'))
  }
  return available.get(key)
}

const sessionName = (name) => 'bugbear-' + name
const setName = (name) => 'park.' + name

function hasSet(name) {
  try {
    probes.readSet(name)
    return true
  } catch {
    return false
  }
}

function wrnSessionExists(name, cwd) {
  const res = wrn(['show', sessionName(name), '--json'], cwd)
  return res.ok
}

function park(root, name) {
  const useWrn = wrnAvailable(root)
  if (hasSet(setName(name)) || (useWrn && wrnSessionExists(name, root))) {
    throw new Error(
      `Something is already parked as "${name}". Resume it first, or pick another name.`
    )
  }

  const found = probes.scan(root)
  const own = found.probes.filter(
    (p) => !p.committed && p.reason !== 'edits an existing bugbear call'
  )
  const saved = own.length ? probes.save(root, setName(name)) : null
  const probeSet = saved && setName(name)

  if (useWrn) {
    // Before wrn runs: it only snapshots this repo, and may reinstall
    // node_modules, which removes the links to the linked repos
    const linked = probes.strip(root, {
      filter: (p) => p.location.kind === 'package' && p.location.linked
    })
    // wrn makes the stashed session the active one; put the user's back after
    const before = wrn(['session', '--json'], root)
    const previous = before.ok ? before.json.session : null
    const res = wrn(['stash', sessionName(name), '--json'], root)
    if (res.ok || (res.json && res.json.code !== 'USAGE')) {
      wrn(previous ? ['session', previous, '--json'] : ['session', '--clear', '--json'], root)
    }
    if (!res.ok) {
      return {
        parked: false,
        via: 'rabbit-warren',
        error: res.error,
        code: res.json && res.json.code,
        probeSet,
        strippedLinked: linked.stripped,
        note: linked.stripped
          ? 'Probes in linked repos were removed; they are saved in the probe set.'
          : undefined
      }
    }
    return {
      parked: true,
      via: 'rabbit-warren',
      session: sessionName(name),
      probeSet,
      stash: res.json,
      strippedLinked: linked.stripped
    }
  }

  const stripped = probes.strip(root)
  return {
    parked: false,
    via: 'probe-set',
    probeSet,
    stripped: stripped.stripped,
    manual: stripped.manual,
    note:
      'rabbit-warren (wrn) is not installed, so only the probes were parked (saved as a probe ' +
      'set and removed). Any other changes are still in the working tree: commit them or ' +
      '`git stash -u` them yourself. Install rabbit-warren (npm i -g rabbit-warren) to park ' +
      'everything, including node_modules edits.'
  }
}

function resume(root, name) {
  const out = { name }
  if (wrnAvailable(root) && wrnSessionExists(name, root)) {
    const res = wrn(['pop', sessionName(name), '--json'], root)
    const json = res.json || {}
    const results = json.results || []
    const failed = results.filter((r) => !r.ok)
    if (!json.results || failed.length) {
      return {
        resumed: false,
        ...out,
        error: failed.length
          ? failed.map((r) => `${r.repoPath}: ${r.error}`).join('; ')
          : res.error,
        rabbitWarren: res.json
      }
    }
    out.rabbitWarren = json
    const conflicts = results.flatMap((r) => r.conflicts || [])
    if (conflicts.length) {
      out.conflicts = conflicts
      out.note =
        'The code moved on since parking: these files have merge conflicts to resolve. ' +
        `The original snapshot is kept in wrn session ${sessionName(name)} until dropped.`
    }
  }
  if (hasSet(setName(name))) {
    out.probes = probes.apply(root, setName(name))
    // One-shot: drop the set once every probe is back
    if (!out.probes.unplaced.length) probes.drop(setName(name))
  }
  if (!out.rabbitWarren && !out.probes) {
    throw new Error(`Nothing parked under "${name}" (no wrn session or probe set)`)
  }
  return { resumed: true, ...out }
}

// Saves wrn originals for node_modules files about to be edited, so a later
// stash stores just the diff. Best effort: without wrn, nothing to do.
function wrnTrack(files, cwd) {
  if (!wrnAvailable(cwd)) return []
  const done = []
  for (const f of files) {
    const res = wrn(['track', f, '--json'], cwd)
    if (res.ok) done.push(f)
  }
  return done
}

module.exports = { park, resume, wrnAvailable, wrnTrack }
