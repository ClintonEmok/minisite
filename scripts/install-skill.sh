#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SKILLS_DIR="${OPENCODE_SKILLS_DIR:-$HOME/.config/opencode/skills}"
TARGET="$SKILLS_DIR/minisite"

mkdir -p "$TARGET/scripts"
cp "$ROOT/SKILL.md" "$TARGET/SKILL.md"
cp "$ROOT/SETUP.md" "$TARGET/SETUP.md"
cp "$ROOT/scripts/publish-site.sh" "$TARGET/scripts/publish-site.sh"
chmod 644 "$TARGET/SKILL.md" "$TARGET/SETUP.md"
chmod 755 "$TARGET/scripts/publish-site.sh"

echo "Installed minisite skill:"
echo "  $TARGET/SKILL.md"
echo "  $TARGET/SETUP.md"
echo "  $TARGET/scripts/publish-site.sh"
echo
echo "Start a new agent session to pick it up."

if ! command -v minisite >/dev/null 2>&1; then
  echo
  echo "The minisite CLI is not on PATH. Enable it with:"
  echo "  cd \"$ROOT\" && npm link"
fi
