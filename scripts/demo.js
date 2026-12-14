#!/usr/bin/env node
// Records the README's terminal demos (docs/demo-*.svg) as animated SVGs, from bugbear's real
// output. No recorder and no dependencies: each demo copies examples/replication/app.js into a
// temporary git repo (committed clean, then probes added to the working tree, the way you'd debug),
// runs its commands there for real through /bin/sh with `bugbear` on the PATH, and replays the
// output line by line with CSS keyframes. Each scene has a caption saying what to look for, and
// may end in a callout. Rerun after a CLI change:
//
//   node scripts/demo.js          every demo
//   node scripts/demo.js debug    just docs/demo-debug.svg
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const DOCS = path.join(ROOT, 'docs')
const EXAMPLE = path.join(ROOT, 'examples', 'replication', 'app.js')

// The example ships with its probes. The demo repo's commit is the code without them, and the
// probes are added in the working tree, the way you'd debug
function unprobe(src) {
  return src
    .split('\n')
    .filter((l) => !/^\s*(require\('bugbear'\)|__bugbear\()/.test(l))
    .join('\n')
}

const DEMOS = {
  debug: {
    title: 'see what it did',
    scenes: [
      {
        caption: [
          "Bob should end up with the writer's 5 blocks. To see why he doesn't, two probes go in:",
          'one per connection, one per block received. Each is a single line.'
        ],
        note: 'the probes',
        cmd: 'git diff -U1',
        callout: 'Whole values, scoped: swarm/bob and replicate/bob.'
      },
      {
        caption: [
          'bugbear run runs the program with logging on, groups every process it starts,',
          'then summarises what was logged.'
        ],
        note: 'reproduce',
        cmd: 'bugbear run -- node app.js',
        callout: '8 blocks from a 5-block writer, and 2 connects. Read what replicate/bob saw.'
      },
      {
        caption: [
          'bugbear query filters the log by scope, regex, time or run. Each entry has its sequence',
          'number, time, scope, the value as logged, and the line that logged it.'
        ],
        note: 'what bob received, in order',
        cmd: 'bugbear query --scope replicate --run latest',
        callout:
          'From block 2 on, connection 1 and 2 both deliver every block: the old one never closed.'
      },
      {
        caption: [
          'Done: strip removes every probe there is evidence was added, and the require added for',
          'them. Committed bugbear calls are never touched.'
        ],
        note: 'clean up',
        cmd: 'bugbear probes strip && git status --short',
        callout: 'The working tree is clean again: only the fix will be in the diff.'
      }
    ]
  },

  probes: {
    title: 'keep probes for next time',
    scenes: [
      {
        caption: [
          'bugbear probes finds every probe: in the project, in edited node_modules files and',
          'in linked packages.'
        ],
        note: 'where are my probes',
        cmd: 'bugbear probes'
      },
      {
        caption: [
          'A tricky subsystem will need the same probes again. save keeps them as a named',
          'probe set, and --strip takes them out of the code.'
        ],
        note: 'save them as a set',
        cmd: 'bugbear probes save replication --strip && git status --short',
        callout: 'Saved outside the repo; the working tree is clean.'
      },
      {
        caption: [
          'Weeks later, in another worktree or after a refactor: apply puts them back,',
          'matched by the code around each one, never by line number.'
        ],
        note: 'put them back',
        cmd: 'bugbear probes apply replication && git diff --stat',
        callout: 'A probe whose surroundings changed too much is reported unplaced, not guessed.'
      }
    ]
  },

  help: {
    title: 'commands',
    scenes: [
      {
        caption: [
          'Log, browse, query, run, and clean up. The same queries are served to coding agents',
          'over MCP.'
        ],
        note: 'every command',
        cmd: 'bugbear --help'
      }
    ]
  }
}

// Palette: bugbear's amber on a warm dark background
const BG = '#14110d'
const FG = '#e6ded3'
const AMBER = '#f5a524'
const MUTED = '#8a8072'
const GREEN = '#7ee2a8'
const RED = '#ff8787'
const PURPLE = '#dab2ff'

const COLS = 120
const CHAR_W = 8.43
const LINE_H = 19
const PAD = 16
const BAR = 30
const CAP_LINE = 21
const W = Math.ceil(COLS * CHAR_W + PAD * 2)

// Pace: readable, not rushed
const TYPE = 0.08
const TYPE_MAX = 4
const TYPE_FRAMES = 30
const THINK = 1
const LINE = 0.14
const CALLOUT = 0.8
const HOLD = 6

const st = (fg, bold = false) => ({ fg, bold })

// bugbear's output is plain text: colour it the way a terminal theme would. Each rule is a
// pattern and the styled runs for its groups; the first that matches a line wins.
const RULES = [
  // a query entry: #seq time scope [tags] data  (call site)
  [
    /^(\s*)(#\d+) (\S+) (\S+)( \[[^\]]*\])? (.*?) {2}\((.*)\)$/,
    (m) => [
      { text: m[1], style: st(FG) },
      { text: m[2] + ' ', style: st(MUTED) },
      { text: m[3] + ' ', style: st(MUTED) },
      { text: m[4], style: st(AMBER, true) },
      { text: (m[5] || '') + ' ', style: st(PURPLE) },
      ...json(m[6]),
      { text: `  (${m[7]})`, style: st(MUTED) }
    ]
  ],
  [/^(diff --git|index |--- |\+\+\+ )/, (m) => [{ text: m.input, style: st(FG, true) }]],
  [/^@@/, (m) => [{ text: m.input, style: st(PURPLE) }]],
  [/^\+/, (m) => [{ text: m.input, style: st(GREEN) }]],
  [/^-/, (m) => [{ text: m.input, style: st(RED) }]],
  [
    /^(bugbear:)(.*)$/,
    (m) => [
      { text: m[1], style: st(AMBER, true) },
      { text: m[2], style: st(FG) }
    ]
  ],
  [/^[a-z]+:$/, (m) => [{ text: m.input, style: st(AMBER, true) }]],
  // a scope and its count
  [
    /^(\s+)([\w/.-]+)(\s+)(\d+)$/,
    (m) => [
      { text: m[1] + m[2], style: st(AMBER) },
      { text: m[3] + m[4], style: st(FG) }
    ]
  ],
  // a probe: file:line  code
  [
    /^(\S+:\d+)(\s+)(.*)$/,
    (m) => [
      { text: m[1], style: st(AMBER) },
      { text: m[2] + m[3], style: st(FG) }
    ]
  ],
  // a command in --help
  [
    /^(\s+bugbear )(\S.*?)(\s{2,})(.*)$/,
    (m) => [
      { text: m[1] + m[2], style: st(AMBER) },
      { text: m[3] + m[4], style: st(FG) }
    ]
  ]
]

function highlight(text) {
  return text
    .replace(/\n$/, '')
    .split('\n')
    .map((l) => {
      for (const [re, runs] of RULES) {
        const m = l.match(re)
        if (m) return runs(m)
      }
      return [{ text: l, style: st(FG) }]
    })
}

// A JSON value with its keys dimmed, so the values stand out
function json(s) {
  return s
    .split(/("[^"]*":)/)
    .filter(Boolean)
    .map((x) => ({ text: x, style: st(/^"[^"]*":$/.test(x) ? MUTED : FG) }))
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Wrap a line of runs at cols, at a space where there is one, continuing under its own indent
function wrap(runs, cols) {
  const chars = []
  for (const r of runs) for (const ch of r.text) chars.push({ ch, style: r.style })
  const indent = runs
    .map((r) => r.text)
    .join('')
    .match(/^ */)[0].length
  const spans = []
  let start = 0
  while (start < chars.length) {
    const room = spans.length ? cols - indent - 2 : cols
    let end = Math.min(chars.length, start + room)
    if (end < chars.length) {
      for (let i = end; i > start + room / 2; i--) {
        if (chars[i].ch === ' ') {
          end = i
          break
        }
      }
    }
    spans.push([start, end])
    start = end
    while (start < chars.length && chars[start].ch === ' ') start++
  }
  if (!spans.length) return [[]]
  return spans.map(([a, b], n) => {
    const line = n ? [{ text: ' '.repeat(indent + 2), style: {} }] : []
    for (let i = a; i < b; i++) {
      const last = line[line.length - 1]
      if (last && last.style === chars[i].style) last.text += chars[i].ch
      else line.push({ text: chars[i].ch, style: chars[i].style })
    }
    return line
  })
}

function tspans(runs) {
  return runs
    .map(({ text, style }) => {
      const a = []
      if (style.fg) a.push(`fill="${style.fg}"`)
      if (style.bold) a.push('font-weight="bold"')
      return `<tspan${a.length ? ' ' + a.join(' ') : ''}>${esc(text)}</tspan>`
    })
    .join('')
}

// Fixed names and dates, so the commit is the same every time
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'bugbear demo',
  GIT_AUTHOR_EMAIL: 'demo@example.invalid',
  GIT_COMMITTER_NAME: 'bugbear demo',
  GIT_COMMITTER_EMAIL: 'demo@example.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T12:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T12:00:00Z'
}

function record(demo) {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bugbear-demo-')))
  const dir = path.join(tmp, 'work')
  const bin = path.join(tmp, 'bin')
  const home = path.join(tmp, 'home')
  fs.mkdirSync(bin, { recursive: true })
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
  fs.writeFileSync(
    path.join(bin, 'bugbear'),
    `#!/bin/sh\nexec node ${JSON.stringify(path.join(ROOT, 'bin.js'))} "$@"\n`,
    { mode: 0o755 }
  )
  // Installed as a copy, as npm would: a symlink would make it a linked package, which
  // bugbear scans for probes too
  const pkg = path.join(dir, 'node_modules', 'bugbear')
  for (const f of ['package.json', 'index.js', 'lib']) {
    fs.cpSync(path.join(ROOT, f), path.join(pkg, f), { recursive: true })
  }

  const git = (...args) =>
    execFileSync(
      'git',
      ['-C', dir, '-c', 'core.hooksPath=' + os.devNull, '-c', 'commit.gpgsign=false', ...args],
      { env: Object.assign({}, process.env, GIT_ENV), stdio: ['ignore', 'pipe', 'pipe'] }
    )
  const src = fs.readFileSync(EXAMPLE, 'utf8')
  fs.writeFileSync(path.join(dir, 'app.js'), unprobe(src))
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules\nbugbear.jsonl\n')
  git('init', '-q', '-b', 'main')
  git('add', '-A')
  git('commit', '-q', '-m', 'A toy replicator')
  fs.writeFileSync(path.join(dir, 'app.js'), src)

  const scrub = (out) =>
    out
      .split(dir + path.sep)
      .join('')
      .split(dir)
      .join('.')
      .split(tmp)
      .join('.')
  const sh = (cmd) => {
    const env = Object.assign({}, process.env, GIT_ENV, {
      PATH: bin + path.delimiter + process.env.PATH,
      BUGBEAR_HOME: home,
      NO_COLOR: '1'
    })
    delete env.BUGBEAR_FILE
    delete env.BUGBEAR_RUN_GROUP
    try {
      return scrub(
        execFileSync('/bin/sh', ['-c', cmd + ' 2>&1'], {
          cwd: dir,
          env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe']
        })
      )
    } catch (err) {
      return scrub((err.stdout || '') + (err.stderr || ''))
    }
  }

  if (demo.setup) demo.setup(sh)
  const scenes = []
  for (const s of demo.scenes) {
    const out = sh(s.cmd)
    scenes.push(Object.assign({}, s, { lines: highlight(out).flatMap((l) => wrap(l, COLS)) }))
  }
  fs.rmSync(tmp, { recursive: true, force: true })

  // Nothing private may leak into a published SVG
  const text = JSON.stringify(scenes)
  for (const p of [os.homedir(), os.tmpdir(), tmp]) {
    if (text.includes(p)) throw new Error(`demo output still contains ${p}`)
  }
  return scenes
}

// Timeline: each scene shows its caption, types its command, prints its output a line at a time,
// shows its callout, then holds
function render(demo, scenes) {
  const capLines = Math.max(...scenes.map((s) => s.caption.length))
  const CAP = capLines * CAP_LINE + 18
  const rows = Math.max(...scenes.map((s) => 2 + s.lines.length + (s.callout ? 2 : 0)))
  const TOP = BAR + CAP
  const H = TOP + PAD * 2 + rows * LINE_H - 4
  const y = (row) => TOP + PAD + (row + 1) * LINE_H - 5

  const items = []
  let t = 0
  scenes.forEach((s, n) => {
    const els = []
    const off = BAR + 9 + ((capLines - s.caption.length) * CAP_LINE) / 2
    const cap = s.caption
      .map(
        (l, i) =>
          `<text class="cap" x="${PAD + 10}" y="${off + (i + 1) * CAP_LINE - 5}">${esc(l)}</text>`
      )
      .join('')
    els.push({ at: t, svg: cap })
    if (scenes.length > 1) {
      els.push({
        at: t,
        svg: `<text class="ctr" x="${W - PAD}" y="20" text-anchor="end">${n + 1} / ${scenes.length}</text>`
      })
    }
    els.push({
      at: t,
      svg: `<text x="${PAD}" y="${y(0)}"><tspan fill="${MUTED}">${esc('# ' + s.note)}</tspan></text>`
    })
    t += 0.6
    // a long command types a few characters per frame, so the file stays small
    const chars = [...s.cmd]
    const step = Math.ceil(chars.length / TYPE_FRAMES)
    const per = Math.min(TYPE, TYPE_MAX / chars.length) * step
    for (let i = step; i < chars.length + step; i += step) {
      const last = i >= chars.length
      const typed =
        esc(chars.slice(0, i).join('')) + (last ? '' : `<tspan fill="${AMBER}">▌</tspan>`)
      els.push({
        at: t,
        until: last ? null : t + per,
        svg: `<text x="${PAD}" y="${y(1)}"><tspan fill="${AMBER}" font-weight="bold">$ </tspan>${typed}</text>`
      })
      t += per
    }
    t += THINK
    s.lines.forEach((runs, i) => {
      els.push({ at: t, svg: `<text x="${PAD}" y="${y(i + 2)}">${tspans(runs)}</text>` })
      t += LINE
    })
    if (s.callout) {
      t += CALLOUT
      const row = s.lines.length + 3
      const top = y(row) - LINE_H + 5
      els.push({
        at: t,
        svg: `<rect x="${PAD - 6}" y="${top - 3}" width="${W - PAD * 2 + 12}" height="${LINE_H + 6}" rx="4" fill="${AMBER}" fill-opacity="0.14"/><rect x="${PAD - 6}" y="${top - 3}" width="3" height="${LINE_H + 6}" fill="${AMBER}"/><text class="call" x="${PAD + 6}" y="${y(row)}">→ ${esc(s.callout)}</text>`
      })
    }
    t += HOLD
    for (const e of els) e.until = e.until || t
    items.push(...els)
  })

  const total = t
  const pct = (x) => ((x / total) * 100).toFixed(3)
  const css = []
  const body = []
  items.forEach((e, i) => {
    const a = pct(e.at)
    const b = pct(e.until)
    // step-end holds each value until the next keyframe: hidden, shown from a, hidden again from b
    const frames =
      a === '0.000'
        ? `0%{opacity:1}${b}%{opacity:0}`
        : `0%{opacity:0}${a}%{opacity:1}${b}%{opacity:0}`
    css.push(
      `@keyframes k${i}{${frames}}.l${i}{animation:k${i} ${total.toFixed(2)}s step-end infinite}`
    )
    body.push(`<g class="l${i}" opacity="0">${e.svg}</g>`)
  })
  const label = `A terminal session, ${demo.title}: ` + scenes.map((s) => s.cmd).join('; ')
  return {
    seconds: total,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" xml:space="preserve" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(label).replace(/"/g, '&quot;')}">
<style>
text{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'DejaVu Sans Mono','Liberation Mono',monospace;font-size:14px;fill:${FG};white-space:pre;font-variant-ligatures:none}
.cap{font-family:system-ui,-apple-system,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;font-size:15px;font-weight:600;fill:${AMBER};white-space:normal}
.ctr{font-size:12px;fill:${MUTED}}
.call{fill:#ffc45c;font-weight:bold}
${css.join('\n')}
</style>
<rect width="${W}" height="${H}" rx="10" fill="${BG}"/>
<rect width="${W}" height="${BAR}" rx="10" fill="#221c15"/><rect y="${BAR - 10}" width="${W}" height="10" fill="#221c15"/>
<rect y="${BAR}" width="${W}" height="${CAP}" fill="#0f0c09"/><rect x="${PAD}" y="${BAR + 10}" width="3" height="${CAP - 20}" fill="${AMBER}"/><rect y="${TOP - 1}" width="${W}" height="1" fill="#2d251c"/>
<circle cx="20" cy="15" r="6" fill="#ff5f57"/><circle cx="40" cy="15" r="6" fill="#febc2e"/><circle cx="60" cy="15" r="6" fill="#28c840"/>
<text x="${W / 2}" y="20" text-anchor="middle" fill="${MUTED}" style="font-size:12px">bugbear · ${esc(demo.title)}</text>
${body.join('\n')}
</svg>
`
  }
}

const only = process.argv[2]
if (only && !DEMOS[only]) {
  console.error(`no demo "${only}": one of ${Object.keys(DEMOS).join(', ')}`)
  process.exit(2)
}
for (const name of only ? [only] : Object.keys(DEMOS)) {
  const { svg, seconds } = render(DEMOS[name], record(DEMOS[name]))
  const out = path.join(DOCS, `demo-${name}.svg`)
  fs.writeFileSync(out, svg)
  console.log(
    `wrote ${path.relative(process.cwd(), out)} (${(svg.length / 1024).toFixed(0)} KB, ${seconds.toFixed(0)} s)`
  )
}
