const { test } = require('brittle')
const fs = require('fs')
const path = require('path')
const os = require('os')
const process = require('process')
const { spawnSync } = require('child_process')
const probes = require('../lib/probes')
const { park, resume } = require('../lib/park')

let counter = 0
function tmp(name) {
  const dir = path.join(os.tmpdir(), `bugbear-probes-${Date.now()}-${counter++}-${name}`)
  fs.mkdirSync(dir, { recursive: true })
  return fs.realpathSync(dir)
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd })
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr.toString())
  return r.stdout.toString().trim()
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, content)
}

const read = (file) => fs.readFileSync(file, 'utf8')

// A git project with a committed file, an installed package and a linked one
function project() {
  const root = tmp('proj')
  git(root, 'init', '-q', '-b', 'main')
  git(root, 'config', 'user.email', 't@t')
  git(root, 'config', 'user.name', 't')
  write(path.join(root, 'package.json'), '{ "name": "proj" }\n')
  write(path.join(root, '.gitignore'), 'node_modules\n')
  write(
    path.join(root, 'src/swarm.js'),
    [
      "require('bugbear')",
      "__bugbear('kept')({ committed: true })",
      'function onConnection(conn) {',
      '  const peers = swarm.connections.size',
      '  if (peers > 10) return',
      '  replicate(conn)',
      '}',
      ''
    ].join('\n')
  )
  git(root, 'add', '.')
  git(root, 'commit', '-q', '-m', 'init')

  const pkg = path.join(root, 'node_modules/hypercore')
  write(path.join(pkg, 'package.json'), '{ "name": "hypercore" }\n')
  write(
    path.join(pkg, 'index.js'),
    'function append(batch) {\n  return this.core.append(batch)\n}\n'
  )
  write(path.join(pkg, 'lib/untouched.js'), "__bugbear('vendor')({})\n")
  const old = new Date('1985-10-26T08:15:00Z')
  fs.utimesSync(path.join(pkg, 'index.js'), old, old)
  fs.utimesSync(path.join(pkg, 'lib/untouched.js'), old, old)

  const linked = tmp('linked')
  write(path.join(linked, 'package.json'), '{ "name": "my-lib" }\n')
  write(path.join(linked, 'index.js'), 'module.exports = function lib(x) {\n  return x * 2\n}\n')
  fs.symlinkSync(linked, path.join(root, 'node_modules/my-lib'))
  return { root, pkg, linked }
}

// Simulate an edit made after install
function edit(file, content) {
  fs.writeFileSync(file, content)
  const later = new Date(Date.now() + 5000)
  fs.utimesSync(file, later, later)
}

test('parse: statement forms', (t) => {
  const src = [
    "__bugbear('a')({ x: 1 })",
    '  __bugbear(["a", "b"])({',
    "    s: ')(',",
    '    t: `${fn({ y: 1 })} )`',
    '  });',
    "require('bugbear')('c')({ z: 2 }) // why",
    "const log = __bugbear('named')",
    "foo(); __bugbear('x')({})",
    "require('bugbear')",
    "__bugbear('a')({ x: 1 }) + 1"
  ].join('\n')
  const p = probes.parse(src)
  t.alike(
    p.probes.map((x) => [x.start, x.end]),
    [
      [0, 0],
      [1, 4],
      [5, 5]
    ]
  )
  t.alike(p.inline, [6, 7, 9], 'named logger, shared line and trailing code are not strippable')
  t.alike(p.requires, [8])
})

test('scan finds uncommitted probes in project, edited node_modules and linked packages', (t) => {
  const { root, pkg, linked } = project()
  const swarm = path.join(root, 'src/swarm.js')
  write(
    swarm,
    read(swarm).replace(
      '  if (peers > 10) return',
      "  __bugbear('swarm')({ peers })\n  if (peers > 10) return"
    )
  )
  edit(
    path.join(pkg, 'index.js'),
    "function append(batch) {\n  __bugbear('core')({ n: batch.length })\n  return this.core.append(batch)\n}\n"
  )
  write(
    path.join(linked, 'index.js'),
    "module.exports = function lib(x) {\n  __bugbear('lib')({ x })\n  return x * 2\n}\n"
  )

  const res = probes.scan(root)
  const where = res.probes.map((p) => [
    p.location.kind,
    p.location.package || p.location.path,
    p.line
  ])
  t.alike(where, [
    ['project', 'src/swarm.js', 5],
    ['package', 'hypercore', 2],
    ['package', 'my-lib', 2]
  ])
  t.is(res.probes[1].location.linked, false)
  t.is(res.probes[2].location.linked, true)
  t.absent(
    res.probes.some((p) => p.code.includes('vendor')),
    'unedited node_modules files are skipped'
  )
  t.absent(
    res.probes.some((p) => p.code.includes('kept')),
    'committed calls are not probes'
  )
  t.ok(probes.scan(root, { all: true }).probes.some((p) => p.committed))
  t.is(probes.scan(root, { modules: false }).probes.length, 1)
})

test('strip removes probes and added requires, keeps committed code', (t) => {
  const { root, pkg } = project()
  const entry = path.join(root, 'src/entry.js')
  write(entry, "require('bugbear')\n__bugbear('e')({ a: 1 })\nmain()\n")
  edit(
    path.join(pkg, 'index.js'),
    "function append(batch) {\n  __bugbear('core')({})\n  return 1\n}\n"
  )

  const res = probes.strip(root)
  t.is(res.stripped, 2)
  t.is(res.requires, 1)
  t.is(read(entry), 'main()\n')
  t.is(read(path.join(pkg, 'index.js')), 'function append(batch) {\n  return 1\n}\n')
  t.ok(read(path.join(root, 'src/swarm.js')).includes("__bugbear('kept')"), 'committed call kept')
  t.ok(
    read(path.join(root, 'src/swarm.js')).startsWith("require('bugbear')"),
    'committed require kept'
  )
})

test('strip leaves requires while a named logger remains', (t) => {
  const { root } = project()
  const f = path.join(root, 'src/named.js')
  write(f, "require('bugbear')\nconst log = __bugbear('n')\nlog({})\n__bugbear('p')({})\n")
  const res = probes.strip(root)
  t.is(res.stripped, 1)
  t.is(res.requires, 0)
  t.is(res.inline.length, 1)
  t.is(read(f), "require('bugbear')\nconst log = __bugbear('n')\nlog({})\n")
})

test('probe set survives code changes and re-applies idempotently', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root, pkg } = project()
  const swarm = path.join(root, 'src/swarm.js')
  const original = read(swarm)
  write(
    swarm,
    original.replace(
      '  if (peers > 10) return',
      "  __bugbear('swarm')({\n    peers\n  })\n  if (peers > 10) return"
    )
  )
  edit(
    path.join(pkg, 'index.js'),
    "function append(batch) {\n  __bugbear('core')({ n: batch.length })\n  return this.core.append(batch)\n}\n"
  )

  const saved = probes.save(root, 'swarm-set')
  t.is(saved.saved, 2)
  probes.strip(root)
  t.is(read(swarm), original)

  // Code moves on: new lines above, and the function gets nested one level deeper
  write(
    swarm,
    original
      .replace('function onConnection(conn) {', '// new header\n\nfunction onConnection(conn) {')
      .replace(/\n {2}/g, '\n    ')
  )
  const res = probes.apply(root, 'swarm-set')
  t.is(res.placed.length, 2, JSON.stringify(res.unplaced))
  t.is(res.unplaced.length, 0)
  t.ok(
    read(swarm).includes(
      "    const peers = swarm.connections.size\n    __bugbear('swarm')({\n      peers\n    })\n    if (peers > 10) return"
    ),
    'placed after its anchor with the new indentation'
  )
  t.ok(read(path.join(pkg, 'index.js')).includes("  __bugbear('core')({ n: batch.length })"))

  const again = probes.apply(root, 'swarm-set')
  t.is(again.placed.length, 0)
  t.is(again.present.length, 2)

  t.alike(
    probes.sets().map((s) => [s.name, s.probes]),
    [['swarm-set', 2]]
  )
  probes.drop('swarm-set')
  t.is(probes.sets().length, 0)
})

test('probe set reports probes whose surrounding code is gone', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  const original = read(swarm)
  write(swarm, original.replace('  replicate(conn)', "  __bugbear('r')({})\n  replicate(conn)"))
  probes.save(root, 'gone')
  write(path.join(root, 'src/swarm.js'), 'module.exports = 1\n')
  const res = probes.apply(root, 'gone')
  t.is(res.placed.length, 0)
  t.is(res.unplaced.length, 1)
  t.is(res.unplaced[0].reason, 'surrounding code not found')
})

test('probe set applies in another worktree of the same repo', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  write(
    swarm,
    read(swarm).replace('  replicate(conn)', "  __bugbear('r')({ conn })\n  replicate(conn)")
  )
  probes.save(root, 'wt', { modules: false })
  probes.strip(root)

  const wt = path.join(tmp('wt-parent'), 'wt')
  git(root, 'worktree', 'add', '-q', wt)
  const res = probes.apply(wt, 'wt')
  t.is(res.placed.length, 1)
  t.ok(
    read(path.join(wt, 'src/swarm.js')).includes("  __bugbear('r')({ conn })\n  replicate(conn)")
  )
})

test('park without rabbit-warren saves and strips probes only', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  process.env.BUGBEAR_WRN = 'bugbear-no-such-wrn-binary'
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  const original = read(swarm)
  write(swarm, original.replace('  replicate(conn)', "  __bugbear('r')({})\n  replicate(conn)"))
  write(path.join(root, 'src/fix.js'), 'fix()\n')

  const res = park(root, 'ctx')
  t.is(res.parked, false)
  t.is(res.via, 'probe-set')
  t.is(res.probeSet, 'ctx')
  t.ok(/not installed/.test(res.note))
  t.is(read(swarm), original)
  t.ok(fs.existsSync(path.join(root, 'src/fix.js')), 'other changes left for git')

  const back = resume(root, 'ctx')
  t.is(back.resumed, true)
  t.is(back.probes.placed.length, 1)
  delete process.env.BUGBEAR_WRN
})

// Needs rabbit-warren with --json (>= the worktrees/json release). Set
// BUGBEAR_TEST_WRN to its command, e.g. "node /path/to/rabbit-warren/bin/rabbit-warren.js"
const wrnCmd = process.env.BUGBEAR_TEST_WRN
test(
  'park with rabbit-warren stashes everything, resume brings it back',
  { skip: !wrnCmd },
  (t) => {
    process.env.BUGBEAR_HOME = tmp('home')
    process.env.BUGBEAR_WRN = wrnCmd
    process.env.WRN_HOME = tmp('wrn-home')
    const { root, linked } = project()
    const swarm = path.join(root, 'src/swarm.js')
    const original = read(swarm)
    write(swarm, original.replace('  replicate(conn)', "  __bugbear('r')({})\n  replicate(conn)"))
    write(path.join(root, 'src/fix.js'), 'fix()\n')
    write(
      path.join(linked, 'index.js'),
      "module.exports = function lib(x) {\n  __bugbear('lib')({ x })\n  return x * 2\n}\n"
    )

    const res = park(root, 'full')
    t.is(res.parked, true, res.error)
    t.is(res.session, 'bugbear-full')
    t.is(read(swarm), original, 'probe stashed')
    t.absent(fs.existsSync(path.join(root, 'src/fix.js')), 'fix stashed too')
    t.is(res.strippedOutsideRepo, 1, 'probe in the linked repo stripped')

    const back = resume(root, 'full')
    t.is(back.resumed, true, JSON.stringify(back))
    t.is(back.rabbitWarren.removed, true)
    t.ok(read(swarm).includes("__bugbear('r')"))
    t.ok(fs.existsSync(path.join(root, 'src/fix.js')))
    t.ok(
      read(path.join(linked, 'index.js')).includes("__bugbear('lib')"),
      'linked probe re-applied'
    )
    delete process.env.BUGBEAR_WRN
  }
)
