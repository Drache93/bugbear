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
  if (res.signal) return { ok: false, error: `wrn was killed (${res.signal})` }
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

const status = new Map()

// { available, installed, error }. available: a wrn that supports what
// bugbear needs (`wrn capabilities` exists from rabbit-warren 2). installed but
// not available means wrn is there but too old or broken: park/resume refuse
// then, rather than silently skipping a parked session.
function wrnStatus(cwd) {
  const key = process.env.BUGBEAR_WRN || 'wrn'
  if (!status.has(key)) {
    const res = wrn(['capabilities', '--json'], cwd)
    if (res.ok && res.json && res.json.name === 'rabbit-warren') {
      status.set(key, { available: true, installed: true, version: res.json.version })
    } else {
      status.set(key, {
        available: false,
        installed: !res.missing,
        error: res.missing
          ? 'wrn not found'
          : `wrn is installed but does not support \`wrn capabilities\` (${res.error}); ` +
            'update it: npm i -g rabbit-warren'
      })
    }
  }
  return status.get(key)
}

function wrnAvailable(cwd) {
  return wrnStatus(cwd).available
}

function requireUsableWrn(cwd) {
  const st = wrnStatus(cwd)
  if (st.installed && !st.available) throw new Error(st.error)
  return st.available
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
  const useWrn = requireUsableWrn(root)
  if (hasSet(setName(name)) || (useWrn && wrnSessionExists(name, root))) {
    throw new Error(
      `Something is already parked as "${name}". Resume it first (bugbear resume ${name}; ` +
        'this also puts back the probes of a park that failed part-way), or pick another name.'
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
    if (!res.ok && res.json && res.json.code === 'CLEAN_FAILED') {
      // Everything is saved in the session; only the reinstall/clean failed
      return {
        parked: true,
        via: 'rabbit-warren',
        session: sessionName(name),
        probeSet,
        cleanFailed: true,
        error: res.error,
        strippedLinked: linked.stripped,
        note:
          'Parked, but cleaning the working directory failed, so it is still dirty. ' +
          'Nothing is lost (it is all in the wrn session); finish cleaning by hand, e.g. reinstall node_modules.'
      }
    }
    if (!res.ok) {
      return {
        parked: false,
        via: 'rabbit-warren',
        error: res.error,
        code: res.json && res.json.code,
        probeSet,
        strippedLinked: linked.stripped,
        note:
          (linked.stripped
            ? 'Probes in linked repos were removed; they are saved in the probe set. '
            : '') +
          (probeSet ? `Run \`bugbear resume ${name}\` to put the probes back before retrying.` : '')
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
  if (requireUsableWrn(root) && wrnSessionExists(name, root)) {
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
    if (json.extrasError) {
      out.error = `extra files could not be restored: ${json.extrasError}`
      out.note =
        `The repos were restored; the extra files are still in wrn session ${sessionName(name)}. ` +
        'Fix the problem, then run `wrn pop ' +
        sessionName(name) +
        '`.'
    }
    const conflicts = results.flatMap((r) => r.conflicts || [])
    if (conflicts.length) {
      out.conflicts = conflicts
      out.note =
        (out.note ? out.note + ' ' : '') +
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
  return { resumed: !out.error, ...out }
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

module.exports = { park, resume, wrnAvailable, wrnStatus, wrnTrack }
