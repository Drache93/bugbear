#!/usr/bin/env node
'use strict'

// Node entry point for the MCP server, so `npx -y bugbear-mcp` works without
// Bare installed. Same server as `bugbear mcp`.
const path = require('path')

const args = process.argv.slice(2)
const i = args.findIndex((a) => a === '--file' || a === '-f')
const file =
  (i !== -1 && args[i + 1]) || process.env.BUGBEAR_FILE || path.join('.', 'bugbear.jsonl')

require('./lib/mcp').serve({ file })
