const fs = require('fs')
const path = require('path')

// Copies the Claude Code skill into <dir>/.claude/skills/bugbear
module.exports = function init(dir = '.') {
  const dest = path.join(dir, '.claude', 'skills', 'bugbear')
  fs.mkdirSync(dest, { recursive: true })
  fs.copyFileSync(
    path.join(__dirname, '..', 'skills', 'bugbear', 'SKILL.md'),
    path.join(dest, 'SKILL.md')
  )
  return path.join(dest, 'SKILL.md')
}
