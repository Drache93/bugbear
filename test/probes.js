const { test } = require('brittle')
const fs = require('fs')
const path = require('path')
const os = require('os')
const process = require('process')
const { spawnSync } = require('child_process')
const probes = require('../lib/probes')
const { park, resume } = require('../lib/park')

// Never touch a real rabbit-warren install from tests
const NO_WRN = 'bugbear-no-such-wrn-binary'
process.env.BUGBEAR_WRN = NO_WRN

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
  git(linked, 'init', '-q', '-b', 'main')
  git(linked, 'config', 'user.email', 't@t')
  git(linked, 'config', 'user.name', 't')
  write(path.join(linked, 'package.json'), '{ "name": "my-lib" }\n')
  write(path.join(linked, 'index.js'), 'module.exports = function lib(x) {\n  return x * 2\n}\n')
  git(linked, 'add', '.')
  git(linked, 'commit', '-q', '-m', 'init')
  fs.symlinkSync(linked, path.join(root, 'node_modules/my-lib'))
  return { root, pkg, linked }
}

// Commit a file as it is now
function commit(root, file) {
  git(root, 'add', file)
  git(root, 'commit', '-q', '-m', 'add ' + path.basename(file))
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
  t.alike(
    p.loads.map((l) => l.line),
    [8]
  )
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
  t.alike(
    res.probes.map((p) => p.strippable),
    [true, false, true],
    'node_modules edit without a saved original is manual'
  )
  t.ok(/no saved original/.test(res.probes[1].reason))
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
  write(entry, 'main()\n')
  commit(root, entry)
  write(entry, "require('bugbear')\n__bugbear('e')({ a: 1 })\nmain()\n")
  probes.track(path.join(pkg, 'index.js'))
  edit(
    path.join(pkg, 'index.js'),
    "function append(batch) {\n  __bugbear('core')({})\n  return 1\n}\n"
  )

  const res = probes.strip(root)
  t.is(res.stripped, 2)
  t.is(res.loads, 1)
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
  write(f, '')
  commit(root, f)
  write(f, "require('bugbear')\nconst log = __bugbear('n')\nlog({})\n__bugbear('p')({})\n")
  const res = probes.strip(root)
  t.is(res.stripped, 1)
  t.is(res.loads, 0)
  t.is(res.manual.length, 1)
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
  probes.track(path.join(pkg, 'index.js'))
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
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  const original = read(swarm)
  write(swarm, original.replace('  replicate(conn)', "  __bugbear('r')({})\n  replicate(conn)"))
  write(path.join(root, 'src/fix.js'), 'fix()\n')

  const res = park(root, 'ctx')
  t.is(res.parked, false)
  t.is(res.via, 'probe-set')
  t.is(res.probeSet, 'park.ctx')
  t.ok(/not installed/.test(res.note))
  t.is(read(swarm), original)
  t.ok(fs.existsSync(path.join(root, 'src/fix.js')), 'other changes left for git')

  const back = resume(root, 'ctx')
  t.is(back.resumed, true)
  t.is(back.probes.placed.length, 1)
  process.env.BUGBEAR_WRN = NO_WRN
})

test('a committed bugbear call that was moved is not stripped', (t) => {
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  const original = read(swarm)
  const moved = original
    .replace("__bugbear('kept')({ committed: true })\n", '')
    .replace('  replicate(conn)', "  __bugbear('kept')({ committed: true })\n  replicate(conn)")
  write(swarm, moved)
  const res = probes.strip(root)
  t.is(res.stripped, 0)
  t.ok(
    res.manual.some((m) => /moved/.test(m.reason)),
    JSON.stringify(res.manual)
  )
  t.is(read(swarm), moved)
})

test('track refuses a file that already has probes', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const f = path.join(root, 'src/new.js')
  write(f, "__bugbear('n')({})\nwork()\n")
  const res = probes.track(f)
  t.is(res.tracked.length, 0)
  t.ok(/already contains bugbear calls/.test(res.refused[0].reason))
  t.is(probes.strip(root).stripped, 0, 'still reported, not hidden')
  t.is(probes.scan(root).probes.length, 1)
})

test('a probe with one distinctive anchor needs every anchor to match', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const f = path.join(root, 'src/one.js')
  // Anchors: go() is the only distinctive one, the braces are weak
  const base = '{\n{\ngo()\n}\n}\n'
  write(f, base)
  commit(root, f)
  write(f, "{\n{\ngo()\n__bugbear('g')({})\n}\n}\n")
  probes.save(root, 'one')
  probes.strip(root)
  t.is(read(f), base)
  // go() and one brace still line up, but the rest of the context is gone
  write(f, 'go()\n}\n')
  commit(root, f)
  const res = probes.apply(root, 'one')
  t.is(res.placed.length, 0, JSON.stringify(res.placed))
  t.is(res.unplaced.length, 1)
  // With the full context back it is placed
  write(f, base)
  commit(root, f)
  t.is(probes.apply(root, 'one').placed.length, 1)
})

test('strip can be limited to a path and previewed', (t) => {
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  const other = path.join(root, 'src/other.js')
  write(other, 'run()\n')
  commit(root, other)
  const original = read(swarm)
  write(swarm, original.replace('  replicate(conn)', "  __bugbear('r')({})\n  replicate(conn)"))
  write(other, "__bugbear('o')({})\nrun()\n")

  const dry = probes.strip(root, { dryRun: true })
  t.is(dry.wouldStrip.length, 2)
  t.ok(read(other).includes('__bugbear'), 'dry run changes nothing')

  const res = probes.strip(root, { path: 'src/other.js' })
  t.is(res.stripped, 1)
  t.is(read(other), 'run()\n')
  t.ok(read(swarm).includes("__bugbear('r')"), 'other files untouched')
})

test('a moved committed call is kept even when its head spans lines or was reformatted', (t) => {
  const { root } = project()
  const f = path.join(root, 'src/moved.js')
  const base = [
    'function a() {',
    '  __bugbear(',
    "    'keep'",
    '  )({ x: 1 })',
    '}',
    'function b() {',
    '  go()',
    '}',
    ''
  ].join('\n')
  write(f, base)
  commit(root, f)
  const moved = [
    'function a() {',
    '}',
    'function b() {',
    '  __bugbear("keep")({ x: 1 })',
    '  go()',
    '}',
    ''
  ].join('\n')
  write(f, moved)
  const res = probes.strip(root)
  t.is(res.stripped, 0)
  t.is(read(f), moved)
})

test('apply does not split a statement that now continues on the next line', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const f = path.join(root, 'src/chain.js')
  const base = 'function load(a) {\n  const b = parse(a)\n  return b\n}\n'
  write(f, base)
  commit(root, f)
  write(
    f,
    base.replace('  const b = parse(a)\n', "  const b = parse(a)\n  __bugbear('b')({ b })\n")
  )
  probes.save(root, 'chain', { replace: true })
  probes.strip(root)
  const changed = 'function load(a) {\n  const b = parse(a)\n    .then(normalize)\n  return b\n}\n'
  write(f, changed)
  commit(root, f)
  const res = probes.apply(root, 'chain')
  t.is(res.placed.length, 0)
  t.is(read(f), changed)
})

test('a call followed by a continuation line is not a probe', (t) => {
  const src = "x = 1\n__bugbear('a')({})\n  .then(f)\n__bugbear('b')({})\ny()\n"
  t.alike(
    probes.parse(src).probes.map((p) => p.start),
    [3]
  )
})

test('probes in a file whose name has a space are found and stripped', (t) => {
  const { root } = project()
  const f = path.join(root, 'src/my file.js')
  write(f, 'run()\n')
  commit(root, f)
  write(f, "__bugbear('s')({})\nrun()\n")
  t.is(probes.scan(root).probes.length, 1)
  t.is(probes.strip(root).stripped, 1)
  t.is(read(f), 'run()\n')
})

test('a CRLF bugbear load line with a comment is recognised', (t) => {
  const parsed = probes.parse("require('bugbear') // debug\r\nrun()\r\n")
  t.is(parsed.loads.length, 1)
})

test('save --strip then apply brings back the require it removed', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const f = path.join(root, 'src/app.js')
  const base = 'function start() {\n  boot()\n}\n'
  write(f, base)
  commit(root, f)
  write(f, "require('bugbear')\nfunction start() {\n  __bugbear('s')({})\n  boot()\n}\n")
  const saved = probes.save(root, 'withload', { replace: true })
  t.is(saved.saved, 1)
  t.is(saved.loads, 1, 'the require is counted apart from the probes')
  probes.strip(root)
  t.is(read(f), base)
  const res = probes.apply(root, 'withload')
  t.is(res.placed.length, 2, JSON.stringify(res))
  t.is(res.placed.filter((p) => p.load).length, 1)
  t.is(read(f), "require('bugbear')\nfunction start() {\n  __bugbear('s')({})\n  boot()\n}\n")
})

test("a filtered strip leaves other files' bugbear loads alone", (t) => {
  const { root } = project()
  const a = path.join(root, 'src/a.js')
  const b = path.join(root, 'src/b.js')
  write(a, 'a()\n')
  write(b, 'b()\n')
  commit(root, path.join(root, 'src'))
  write(a, "require('bugbear')\na()\n")
  write(b, "__bugbear('b')({})\nb()\n")
  const res = probes.strip(root, { filter: (p) => p.file === b })
  t.is(res.stripped, 1)
  t.is(read(a), "require('bugbear')\na()\n", 'load in an unfiltered file kept')
})

test('identical probes in different places are both re-applied', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const f = path.join(root, 'src/twins.js')
  const base = 'function one(v) {\n  first(v)\n}\nfunction two(v) {\n  second(v)\n}\n'
  write(f, base)
  commit(root, f)
  const withProbes = base
    .replace('  first(v)', "  __bugbear('v')(v)\n  first(v)")
    .replace('  second(v)', "  __bugbear('v')(v)\n  second(v)")
  write(f, withProbes)
  probes.save(root, 'twins', { replace: true })
  probes.strip(root)
  const res = probes.apply(root, 'twins')
  t.is(res.placed.length, 2)
  t.is(read(f), withProbes)
  t.is(probes.apply(root, 'twins').present.length, 2, 'second apply finds both present')
})

test('a committed call moved out of a deleted file is not stripped', (t) => {
  const { root } = project()
  const helper = path.join(root, 'src/helper.js')
  const main = path.join(root, 'src/main.js')
  write(helper, "function h(x) {\n  __bugbear('keep')(x)\n  return x\n}\n")
  write(main, 'run()\n')
  commit(root, path.join(root, 'src'))
  fs.rmSync(helper)
  write(main, "function h(x) {\n  __bugbear('keep')(x)\n  return x\n}\nrun()\n")
  t.is(probes.strip(root).stripped, 0)
  t.ok(read(main).includes("__bugbear('keep')"))
})

test('a probe that is the body of a multi-line if header is not a probe', (t) => {
  const src = "if (\n  a &&\n  b\n)\n  __bugbear('x')({})\nnext()\n"
  t.alike(probes.parse(src).probes, [])
  t.alike(probes.parse("const t = typeof\n__bugbear('x')(1)\n").probes, [])
  t.alike(probes.parse("await\n__bugbear('x')(1)\n").probes, [])
  // a "(" inside a string in the header
  t.alike(probes.parse("if (a === '(' ||\n    b)\n  __bugbear('x')(a)\ng()\n").probes, [])
  // a plain call ending in ) is still followed by a real probe
  t.is(probes.parse("foo(\n  a\n)\n__bugbear('x')(1)\n").probes.length, 1)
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
    t.is(res.strippedLinked, 1, 'probe in the linked repo stripped')

    const back = resume(root, 'full')
    t.is(back.resumed, true, JSON.stringify(back))
    t.is(back.rabbitWarren.removed, true)
    t.ok(read(swarm).includes("__bugbear('r')"))
    t.ok(fs.existsSync(path.join(root, 'src/fix.js')))
    t.ok(
      read(path.join(linked, 'index.js')).includes("__bugbear('lib')"),
      'linked probe re-applied'
    )
    process.env.BUGBEAR_WRN = NO_WRN
  }
)

test(
  'rabbit-warren is detected while other sessions exist, in a fresh process',
  { skip: !wrnCmd },
  (t) => {
    process.env.BUGBEAR_HOME = tmp('home')
    process.env.WRN_HOME = tmp('wrn-home')
    const other = project().root
    write(path.join(other, 'src/x.js'), 'x\n')
    const [file, ...args] = wrnCmd.split(' ')
    t.is(spawnSync(file, [...args, 'stash', 'someone-else', '--json'], { cwd: other }).status, 0)

    const { root } = project()
    write(path.join(root, 'src/fix.js'), 'fix()\n')
    const script = `
      process.env.BUGBEAR_WRN = ${JSON.stringify(wrnCmd)}
      const { park, resume } = require(${JSON.stringify(path.join(__dirname, '../lib/park'))})
      const p = park(${JSON.stringify(root)}, 'two')
      const r = resume(${JSON.stringify(root)}, 'two')
      console.log(JSON.stringify({ p, r }))`
    const out = spawnSync('node', ['-e', script], { env: process.env })
    const { p, r } = JSON.parse(out.stdout.toString())
    t.is(p.via, 'rabbit-warren', JSON.stringify(p))
    t.is(p.parked, true)
    t.is(r.resumed, true, JSON.stringify(r))
    t.ok(fs.existsSync(path.join(root, 'src/fix.js')))
  }
)

test('an old or broken wrn makes park and resume refuse instead of skipping it', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  process.env.BUGBEAR_WRN = JSON.stringify(['node', '-e', 'console.log("{}"); process.exit(1)'])
  const { root } = project()
  t.exception(() => park(root, 'old'), /does not support/)
  t.exception(() => resume(root, 'old'), /does not support/)
  process.env.BUGBEAR_WRN = NO_WRN
})

// Review regressions: strip must never remove code it can't prove was added

test('regex literals inside a probe do not swallow following code', (t) => {
  const { root } = project()
  const f = path.join(root, 'src/paths.js')
  const base =
    "app.on('ready', () => {\n  startServer()\n  connectPeers()\n})\nmodule.exports = app\n"
  write(f, base)
  commit(root, f)
  write(
    f,
    base.replace(
      '  startServer()',
      "  __bugbear('path')(p.replace(/\\/\\//g, '/'), /^\\/*x/.test(p), a / b)\n  startServer()"
    )
  )
  const res = probes.strip(root)
  t.is(res.stripped, 1)
  t.is(read(f), base)
})

test('lines inside template literals and comments are not probes', (t) => {
  const src = [
    'const HELP = `',
    "__bugbear('not')({ a })",
    '`',
    '/*',
    "__bugbear('also not')({})",
    '*/',
    "__bugbear('real')({})"
  ].join('\n')
  t.alike(
    probes.parse(src).probes.map((p) => p.start),
    [6]
  )
})

test('workspace packages linked into node_modules are stripped once', (t) => {
  const { root } = project()
  const core = path.join(root, 'packages/core/index.js')
  write(path.join(root, 'packages/core/package.json'), '{ "name": "@me/core" }\n')
  write(core, 'function connect(peer) {\n  open(peer)\n  ready()\n}\n')
  commit(root, path.join(root, 'packages'))
  fs.mkdirSync(path.join(root, 'node_modules/@me'), { recursive: true })
  fs.symlinkSync('../../packages/core', path.join(root, 'node_modules/@me/core'))
  write(core, "function connect(peer) {\n  __bugbear('c')({ peer })\n  open(peer)\n  ready()\n}\n")

  t.is(probes.scan(root).probes.length, 1, 'listed once')
  const res = probes.strip(root)
  t.is(res.stripped, 1)
  t.is(read(core), 'function connect(peer) {\n  open(peer)\n  ready()\n}\n')
})

test('edited and renamed committed calls are left alone', (t) => {
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  const original = read(swarm)
  // Edit the committed call
  write(swarm, original.replace('({ committed: true })', '({ committed: true, peers: n })'))
  let res = probes.strip(root)
  t.is(res.stripped, 0)
  t.is(res.manual[0].reason, 'edits an existing bugbear call')
  t.ok(read(swarm).includes('peers: n'))

  // Rename the file
  write(swarm, original)
  git(root, 'mv', 'src/swarm.js', 'src/renamed.js')
  res = probes.strip(root)
  t.is(res.stripped, 0)
  t.ok(read(path.join(root, 'src/renamed.js')).includes("__bugbear('kept')"))
})

test('a new probe identical to a committed one is still stripped', (t) => {
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  const original = read(swarm)
  write(
    swarm,
    original.replace(
      '  replicate(conn)',
      "  __bugbear('kept')({ committed: true })\n  replicate(conn)"
    )
  )
  t.is(probes.strip(root).stripped, 1)
  t.is(read(swarm), original)
})

test('probes in untracked files are reported, not stripped', (t) => {
  const { root } = project()
  const f = path.join(root, 'src/new.js')
  write(f, "__bugbear('n')({})\nwork()\n")
  const res = probes.strip(root)
  t.is(res.stripped, 0)
  t.ok(/new file/.test(res.manual[0].reason))
  t.is(read(f), "__bugbear('n')({})\nwork()\n")

  // ...unless their original was saved before the probe went in
  write(f, 'work()\n')
  probes.track(f)
  write(f, "__bugbear('n')({})\nwork()\n")
  t.is(probes.strip(root).stripped, 1)
  t.is(read(f), 'work()\n')
})

test('apply does not place a probe on a lone weak anchor', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const f = path.join(root, 'src/hs.js')
  const base =
    'function handshake(keyPair) {\n  if (!keyPair) {\n    return null\n  }\n  return send(keyPair)\n}\n'
  write(f, base)
  commit(root, f)
  write(f, base.replace('  }\n  return send', "  }\n  __bugbear('hs')({ keyPair })\n  return send"))
  probes.save(root, 'hs')
  probes.strip(root)
  write(f, 'function other(x) {\n  if (x) {\n    a()\n  }\n  else b()\n}\n')
  const res = probes.apply(root, 'hs')
  t.is(res.placed.length, 0)
  t.is(res.unplaced.length, 1)
})

test('pnpm: store symlinks are not linked packages, writes leave the store intact', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const store = path.join(root, 'node_modules/.pnpm/dep@1.0.0/node_modules/dep')
  write(path.join(store, 'package.json'), '{ "name": "dep", "version": "1.0.0" }\n')
  write(path.join(store, 'index.js'), "__bugbear('shipped')({})\nmodule.exports = 1\n")
  const old = new Date('1985-10-26T08:15:00Z')
  fs.utimesSync(path.join(store, 'index.js'), old, old)
  fs.symlinkSync('.pnpm/dep@1.0.0/node_modules/dep', path.join(root, 'node_modules/dep'))
  // A hard link standing in for pnpm's global content store
  const global = path.join(tmp('global-store'), 'index.js')
  fs.linkSync(path.join(store, 'index.js'), global)

  t.is(probes.scan(root).probes.length, 0, 'shipped call in an unedited package is ignored')

  probes.track(path.join(store, 'index.js'))
  edit(
    path.join(store, 'index.js'),
    "__bugbear('shipped')({})\n__bugbear('p')({})\nmodule.exports = 1\n"
  )
  const res = probes.strip(root)
  t.is(res.stripped, 1)
  t.is(read(path.join(store, 'index.js')), "__bugbear('shipped')({})\nmodule.exports = 1\n")
  t.is(fs.statSync(path.join(store, 'index.js')).nlink, 1, 'rewritten as a new file, not in place')
})

test('save refuses to overwrite an existing set', (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  write(swarm, read(swarm).replace('  replicate(conn)', "  __bugbear('r')({})\n  replicate(conn)"))
  probes.save(root, 'dup')
  t.exception(() => probes.save(root, 'dup'), /already exists/)
  t.execution(() => probes.save(root, 'dup', { replace: true }))
})

test('resume with rabbit-warren conflicts still re-applies the probes', { skip: !wrnCmd }, (t) => {
  process.env.BUGBEAR_HOME = tmp('home')
  process.env.BUGBEAR_WRN = wrnCmd
  process.env.WRN_HOME = tmp('wrn-home')
  const { root } = project()
  const swarm = path.join(root, 'src/swarm.js')
  const original = read(swarm)
  write(
    swarm,
    original
      .replace('  replicate(conn)', "  __bugbear('r')({})\n  replicate(conn)")
      .replace('if (peers > 10)', 'if (peers > 20)')
  )
  t.is(park(root, 'clash').parked, true)

  // Meanwhile the same line changes upstream
  write(swarm, original.replace('if (peers > 10)', 'if (peers > 5)'))
  git(root, 'commit', '-q', '-am', 'upstream')

  const back = resume(root, 'clash')
  t.is(back.resumed, true, JSON.stringify(back))
  t.alike(back.conflicts, ['src/swarm.js'])
  t.ok(back.note)
  process.env.BUGBEAR_WRN = NO_WRN
})

test('calls that are part of a larger statement are not probes', (t) => {
  const cases = [
    ['if (fail)', "  __bugbear('fail')({})", 'process.exit(1)'],
    ['} else', "  __bugbear('e')({})", 'next()'],
    ['const total =', "  __bugbear('t')({ a })", 'compute()'],
    ['const f = () =>', "  __bugbear('f')({})"],
    ['call(a,', "  __bugbear('arg')({})", ')']
  ]
  for (const lines of cases) {
    const p = probes.parse(lines.join('\n'))
    t.is(p.probes.length, 0, lines[0])
    t.alike(p.inline, [1])
  }
  const ok = probes.parse(
    [
      'foo()',
      '// note',
      "__bugbear('ok')({})",
      'if (x) {',
      "  __bugbear('in')({})",
      '}',
      "case 'c':",
      "  __bugbear('case')({})"
    ].join('\n')
  )
  t.alike(
    ok.probes.map((p) => p.start),
    [2, 4, 7]
  )
})

test(
  'with rabbit-warren: applying into node_modules saves wrn originals, park keeps the active session',
  { skip: !wrnCmd },
  (t) => {
    process.env.BUGBEAR_HOME = tmp('home')
    process.env.BUGBEAR_WRN = wrnCmd
    const wrnHome = tmp('wrn-home')
    process.env.WRN_HOME = wrnHome
    const { root, pkg } = project()
    const file = path.join(pkg, 'index.js')
    const original = read(file)
    probes.track(file)
    edit(file, original.replace('  return', "  __bugbear('core')({})\n  return"))
    probes.save(root, 'core-set', { replace: true })
    probes.strip(root)
    t.is(read(file), original)
    fs.rmSync(path.join(wrnHome, 'baselines'), { recursive: true, force: true })

    probes.apply(root, 'core-set')
    const index = path.join(wrnHome, 'baselines')
    t.ok(fs.existsSync(index), 'wrn baseline saved before the probe was written')
    const saved = fs
      .readdirSync(index, { recursive: true })
      .map((f) => path.join(index, String(f)))
      .filter((f) => f.endsWith('index.js') && fs.statSync(f).isFile())
    t.is(saved.length, 1)
    t.is(read(saved[0]), original, 'the baseline is the file without the probe')

    const wrnArgs = wrnCmd.split(' ')
    const run = (...a) =>
      JSON.parse(
        spawnSync(wrnArgs[0], [...wrnArgs.slice(1), ...a, '--json'], {
          cwd: root
        }).stdout.toString()
      )
    write(path.join(root, 'other.txt'), 'x')
    run('stash', 'mine')
    run('session', 'mine')
    write(path.join(root, 'src/fix.js'), 'fix()\n')
    t.is(park(root, 'p').parked, true)
    t.is(run('session').session, 'mine', 'active session put back')
    process.env.BUGBEAR_WRN = NO_WRN
  }
)
