// Park / resume a debugging context. bugbear decides how:
// - The probes are always saved as a probe set first, so they survive on
//   their own whatever happens next.
// - If rabbit-warren (`wrn`) is installed, the whole working state (fix in
//   progress, probes, node_modules edits, linked packages) is stashed into the
//   wrn session `bugbear-<name>`, and any probes it can't see (in linked
//   repos) are stripped.
// - Without wrn, probes are stripped and the rest of the working tree is left
//   for git, which the result says explicitly.
const process = require('process')
const { spawnSync } = require('child_process')
const probes = require('./probes')

function wrnCommand() {
  const custom = process.env.BUGBEAR_WRN
  if (custom) {
    const parts = custom.split(' ').filter(Boolean)
    return { file: parts[0], args: parts.slice(1) }
  }
  return { file: 'wrn', args: [] }
}

function wrn(args, cwd) {
  const cmd = wrnCommand()
  let res
  try {
    res = spawnSync(cmd.file, [...cmd.args, ...args], { cwd, maxBuffer: 64 * 1024 * 1024 })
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

// True when a wrn new enough to speak --json is on PATH (or $BUGBEAR_WRN)
function wrnAvailable(cwd) {
  const res = wrn(['session', '--json'], cwd)
  return res.ok && res.json && 'session' in res.json
}

const sessionName = (name) => 'bugbear-' + name

function park(root, name) {
  const found = probes.scan(root)
  const own = found.probes.filter((p) => !p.committed)
  const saved = own.length ? probes.save(root, name) : null

  if (wrnAvailable(root)) {
    const res = wrn(['stash', sessionName(name), '--json'], root)
    if (!res.ok) {
      return { parked: false, via: 'rabbit-warren', error: res.error, probeSet: saved && name }
    }
    // wrn only snapshots this repo; probes in linked repos are still on disk
    const leftover = probes.strip(root)
    return {
      parked: true,
      via: 'rabbit-warren',
      session: sessionName(name),
      probeSet: saved && name,
      stash: res.json,
      strippedOutsideRepo: leftover.stripped
    }
  }

  const stripped = saved ? probes.strip(root) : { stripped: 0 }
  return {
    parked: false,
    via: 'probe-set',
    probeSet: saved && name,
    stripped: stripped.stripped,
    note:
      'rabbit-warren (wrn) is not installed, so only the probes were parked (saved as a probe ' +
      'set and removed). Any other changes are still in the working tree: commit them or ' +
      '`git stash -u` them yourself. Install rabbit-warren (npm i -g rabbit-warren) to park ' +
      'everything, including node_modules edits and linked packages.'
  }
}

function resume(root, name) {
  const out = { name }
  if (wrnAvailable(root)) {
    const list = wrn(['list', '--json'], root)
    const exists = list.ok && list.json.some((s) => s.name === sessionName(name))
    if (exists) {
      const res = wrn(['pop', sessionName(name), '--json'], root)
      out.rabbitWarren = res.ok ? res.json : { error: res.error, ...(res.json || {}) }
      if (!res.ok) return { resumed: false, ...out }
    }
  }
  let hasSet = true
  try {
    probes.readSet(name)
  } catch {
    hasSet = false
  }
  if (hasSet) out.probes = probes.apply(root, name)
  if (!out.rabbitWarren && !hasSet) {
    throw new Error(`Nothing parked under "${name}" (no wrn session or probe set)`)
  }
  return { resumed: true, ...out }
}

module.exports = { park, resume, wrnAvailable }
