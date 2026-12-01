#!/bin/sh
# Reflex — install the OMP, Vanilla Pi, or Claude Code runtime into the agent directory.
# Run `pnpm build` first (produces dist/reflex.js, dist/reflex-pi.js, and dist/reflex-cc.js).
#   sh scripts/install.sh                 OMP extension
#   sh scripts/install.sh --pi            Vanilla Pi extension (<PI_CODING_AGENT_DIR or ~/.pi/agent>/extensions/reflex.js)
#   sh scripts/install.sh --claude-code   Claude Code hook script (<REFLEX_HOME or ~/.reflex>/runtime/reflex-cc.js); prints the settings.json
#                                         hooks block to add (settings are never edited)
set -e
usage() {
  echo "Usage: sh scripts/install.sh [--pi | --claude-code]" >&2
}
if [ "$#" -gt 1 ]; then
  echo "install.sh: expected at most 1 argument" >&2
  usage
  exit 2
fi
if [ "$#" -eq 1 ]; then
  case "$1" in
    --pi|--claude-code) ;;
    -h|--help)
      usage
      exit 2
      ;;
    *)
      echo "install.sh: unknown option: $1" >&2
      usage
      exit 2
      ;;
  esac
fi
cd "$(dirname "$0")/.."  # dist/ is the repo's, wherever the script is run from
if [ "$1" = "--pi" ]; then
  dir="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
  ext="$dir/extensions"
  if [ ! -f dist/reflex-pi.js ]; then
    echo "dist/reflex-pi.js not found - run 'pnpm build' first" >&2
    exit 1
  fi
  mkdir -p "$ext"
  cp dist/reflex-pi.js "$ext/reflex.js"
  if [ -f dist/hosts.json ]; then cp dist/hosts.json "$ext/reflex-hosts.json"; fi
  echo "Installed $ext/reflex.js"
  echo "Next: restart pi, open a repo, and run /reflex"
  exit 0
fi
if [ "$1" = "--claude-code" ]; then
  dir="${REFLEX_HOME:-$HOME/.reflex}/runtime"
  if [ ! -f dist/reflex-cc.js ]; then
    echo "dist/reflex-cc.js not found - run 'pnpm build' first" >&2
    exit 1
  fi
  if ! command -v node >/dev/null 2>&1; then
    echo "node not found on PATH - Claude Code runs the hook with node" >&2
    exit 1
  fi
  mkdir -p "$dir"
  for old_chunk in "$dir"/chunk-*.js; do
    if [ -f "$old_chunk" ]; then rm -f "$old_chunk"; fi
  done
  cp dist/reflex-cc.js "$dir/reflex-cc.js"
  for chunk in dist/chunk-*.js; do
    if [ -f "$chunk" ]; then cp "$chunk" "$dir/"; fi
  done
  if [ -f dist/hosts.json ]; then cp dist/hosts.json "$dir/hosts.json"; fi
  # The bundle is ESM: without this marker Node before 22.7 parses a bare .js as CommonJS.
  echo '{"type":"module"}' > "$dir/package.json"
  echo "Installed $dir/reflex-cc.js"
  echo "Next: merge this block into ~/.claude/settings.json (or a project .claude/settings.json); if it already has \"hooks\", add these events inside that object, not a second \"hooks\" inside it. Then restart Claude Code:"
  node "$dir/reflex-cc.js" settings "$dir/reflex-cc.js"
  echo "Project rules: review <repo>/.reflex, then run: node \"$dir/reflex-cc.js\" trust <repo>"
  exit 0
fi
dir="${OMP_AGENT_DIR:-$HOME/.omp/agent}"
ext="$dir/extensions"
if [ ! -f dist/reflex.js ]; then
  echo "dist/reflex.js not found - run 'pnpm build' first" >&2
  exit 1
fi
mkdir -p "$ext"
cp dist/reflex.js "$ext/reflex.js"
if [ -f dist/hosts.json ]; then cp dist/hosts.json "$ext/reflex-hosts.json"; fi
echo "Installed $ext/reflex.js"
echo "Next: restart omp, open a repo, and run /reflex"
