# Reflex — install the OMP, Vanilla Pi, or Claude Code runtime into the agent directory.
# Run `pnpm build` first (produces dist/reflex.js, dist/reflex-pi.js, and dist/reflex-cc.js).
#   ./scripts/install.ps1               OMP extension
#   ./scripts/install.ps1 -Pi           Vanilla Pi extension (<PI_CODING_AGENT_DIR or ~\.pi\agent>\extensions\reflex.js)
#   ./scripts/install.ps1 -ClaudeCode   Claude Code hook script (<REFLEX_HOME or ~\.reflex>\runtime\reflex-cc.js); prints the settings.json
#                                       hooks block to add (settings are never edited)
param([switch]$ClaudeCode, [switch]$Pi)
$ErrorActionPreference = "Stop"
if ($ClaudeCode -and $Pi) {
  Write-Error "Specify at most one of -ClaudeCode or -Pi" -ErrorAction Continue
  exit 2
}
$dist = Join-Path (Split-Path $PSScriptRoot -Parent) "dist"  # the repo's dist, wherever the script is run from
if ($Pi) {
  $dir = if ($env:PI_CODING_AGENT_DIR) { $env:PI_CODING_AGENT_DIR } else { Join-Path (Join-Path $HOME ".pi") "agent" }
  $ext = Join-Path $dir "extensions"
  $bundle = Join-Path $dist "reflex-pi.js"
  if (-not (Test-Path $bundle)) {
    Write-Error "$bundle not found - run 'pnpm build' first"
    exit 1
  }
  New-Item -ItemType Directory -Force -Path $ext | Out-Null
  $target = Join-Path $ext "reflex.js"
  Copy-Item $bundle $target -Force
  $hosts = Join-Path $dist "hosts.json"
  if (Test-Path $hosts) {
    Copy-Item $hosts (Join-Path $ext "reflex-hosts.json") -Force
  }
  Write-Host "Installed $target"
  Write-Host "Next: restart pi, open a repo, and run /reflex"
  exit 0
}
if ($ClaudeCode) {
  $base = if ($env:REFLEX_HOME) { $env:REFLEX_HOME } else { Join-Path $HOME ".reflex" }
  $dir = Join-Path $base "runtime"
  if (-not (Test-Path (Join-Path $dist "reflex-cc.js"))) {
    Write-Error "$dist\reflex-cc.js not found - run 'pnpm build' first"
    exit 1
  }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Error "node not found on PATH - Claude Code runs the hook with node"
    exit 1
  }
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  Get-ChildItem -Path $dir -Filter "chunk-*.js" -File -ErrorAction SilentlyContinue | Remove-Item -Force
  $script = Join-Path $dir "reflex-cc.js"
  Copy-Item (Join-Path $dist "reflex-cc.js") $script -Force
  Get-ChildItem -Path $dist -Filter "chunk-*.js" -File -ErrorAction SilentlyContinue | ForEach-Object {
    Copy-Item $_.FullName (Join-Path $dir $_.Name) -Force
  }
  if (Test-Path (Join-Path $dist "hosts.json")) {
    Copy-Item (Join-Path $dist "hosts.json") (Join-Path $dir "hosts.json") -Force
  }
  # The bundle is ESM: without this marker Node before 22.7 parses a bare .js as CommonJS.
  Set-Content -Path (Join-Path $dir "package.json") -Value '{"type":"module"}' -Encoding ASCII
  Write-Host "Installed $script"
  Write-Host "Next: merge this block into ~\.claude\settings.json (or a project .claude\settings.json); if it already has `"hooks`", add these events inside that object, not a second `"hooks`" inside it. Then restart Claude Code:"
  node $script settings $script
  # Before PowerShell 7.3 "Stop" does not cover native commands: check node's exit code ourselves.
  # -ErrorAction Continue keeps Write-Error from terminating, so the script exits with node's own code.
  $code = $LASTEXITCODE
  if ($code -ne 0) {
    Write-Error "node could not run $script (exit $code); the bundle is installed but does not load" -ErrorAction Continue
    exit $code
  }
  Write-Host "Project rules: review <repo>\.reflex, then run: node `"$script`" trust <repo>"
  exit 0
}
$dir = if ($env:OMP_AGENT_DIR) { $env:OMP_AGENT_DIR } else { Join-Path $HOME ".omp\agent" }
$ext = Join-Path $dir "extensions"
if (-not (Test-Path (Join-Path $dist "reflex.js"))) {
  Write-Error "$dist\reflex.js not found - run 'pnpm build' first"
  exit 1
}
New-Item -ItemType Directory -Force -Path $ext | Out-Null
Copy-Item (Join-Path $dist "reflex.js") (Join-Path $ext "reflex.js") -Force
if (Test-Path (Join-Path $dist "hosts.json")) {
  Copy-Item (Join-Path $dist "hosts.json") (Join-Path $ext "reflex-hosts.json") -Force
}
Write-Host "Installed $ext\reflex.js"
Write-Host "Next: restart omp, open a repo, and run /reflex"
