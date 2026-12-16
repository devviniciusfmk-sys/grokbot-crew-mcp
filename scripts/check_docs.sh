#!/usr/bin/env bash
# Fails if the repo does not follow our documentation standard.
set -u
fail=0
err() { echo "x $1"; fail=1; }

for f in README.md AGENTS.md CHANGELOG.md LICENSE docs/ARCHITECTURE.md docs/DECISIONS.md; do
  [ -s "$f" ] || err "missing $f"
done

for h in "## The problem" "## Stack" "## Architecture" "## Run it" "## Tests" "## How I built it" "## Roadmap"; do
  grep -qF "$h" README.md 2>/dev/null || err "README has no section: $h"
done

grep -q '```mermaid' README.md 2>/dev/null || err "README has no Mermaid diagram"

ls docs/screenshots/*.png >/dev/null 2>&1 || err "no real screenshot in docs/screenshots/"

leftovers=$(grep -rlnI --exclude-dir=.git --exclude-dir=node_modules --exclude-dir=.github --exclude=check_docs.sh '{{' . 2>/dev/null)
[ -z "$leftovers" ] || err "template placeholders left in: $(echo $leftovers)"

hype=$(grep -rniE --exclude-dir=node_modules --include='*.md' 'production-grade|production-ready|blazing|revolutionary|seamless|cutting-edge|world-class' . 2>/dev/null | grep -v AGENTS.md)
[ -z "$hype" ] || err "marketing words found:
$hype"

git ls-files 2>/dev/null | grep -qE '(^|/)\.env$' && err ".env is committed"

[ $fail -eq 0 ] && echo "ok: docs follow the standard"
exit $fail
