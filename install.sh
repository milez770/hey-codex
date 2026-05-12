#!/usr/bin/env bash
# Install the hey-codex skill into ~/.claude/skills/hey-codex/
#
# Not needed if you cloned this repo directly into ~/.claude/skills/hey-codex/ —
# in that case the skill is already in place. Use this when the repo lives elsewhere.
set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
DEST="$HOME/.claude/skills/hey-codex"

if [ "$SRC" = "$DEST" ]; then
  echo "Already installed in place: $DEST"
else
  mkdir -p "$DEST/scripts"
  cp "$SRC/SKILL.md" "$DEST/SKILL.md"
  cp "$SRC/scripts/hey-codex.mjs" "$DEST/scripts/hey-codex.mjs"
  echo "Installed hey-codex skill → $DEST"
fi

echo
echo "Next:"
echo "  - make sure the Codex CLI is installed:  npm install -g @openai/codex  &&  codex login"
echo "  - in Claude Code (restart if it was already running), run:  /hey-codex --setup"
