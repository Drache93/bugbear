#!/usr/bin/env node
'use strict'

// Node entry point for the MCP server, so `npx -y -p bugbear bugbear-mcp` works without
// Bare installed. Same server as `bugbear mcp`.
const path = require('path')
const process = require('process')

const args = process.argv.slice(2)

// `bugbear-mcp init`: install the skill without needing Bare
if (args[0] === 'init') {
  console.log('installed skill to ' + require('./lib/init')(args[1] || '.'))
  process.exit(0)
}
const i = args.findIndex((a) => a === '--file' || a === '-f')
const file =
  (i !== -1 && args[i + 1]) || process.env.BUGBEAR_FILE || path.join('.', 'bugbear.jsonl')

require('./lib/mcp').serve({ file })
