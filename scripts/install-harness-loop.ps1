# Registers the Reflex harness distill loop as a daily Windows scheduled task (roadmap Phase 3).
# Review, then run it yourself — this file only registers the task, it never starts it:
#   powershell -ExecutionPolicy Bypass -File scripts\install-harness-loop.ps1 -DopplerProject <project>
# Or set $env:REFLEX_DOPPLER_PROJECT before running.
# Remove with:
#   Unregister-ScheduledTask -TaskName "Reflex harness-loop"
# The task runs under Doppler (secrets injected there, never stored here) and calls
# scripts/harness-loop.ts against the real Reflex home. The loop does not trust the model: its single
# `omp` run is tool-free (--no-tools/--no-extensions/--no-skills/--no-rules), in a
# fresh empty agent dir, with only OS plumbing and the selected provider's variables
# (<PROVIDER>_* plus any -ProviderEnv names) — Doppler's other secrets never reach it.
# `omp` must be reachable in that environment; set OMP_BIN as a Doppler config variable if
# ~/.bun/bin is not on the task PATH.
param(
  [string]$TaskName = "Reflex harness-loop",
  [string]$Time = "07:30",
  [string]$Repo = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path,
  [string]$HomePath = "$env:USERPROFILE\.reflex",
  [string]$Model = "zai/glm-5.3",
  [string]$DopplerProject = $env:REFLEX_DOPPLER_PROJECT,
  [string]$DopplerConfig = "dev",
  [ValidateRange(1, 86400)][int]$TimeoutSeconds = 900,
  # Extra variable NAMES the model step may inherit besides <PROVIDER>_* (e.g. AWS_REGION for bedrock); never values.
  [string[]]$ProviderEnv = @()
)
$ErrorActionPreference = "Stop"
if ([string]::IsNullOrWhiteSpace($DopplerProject)) {
  throw "DopplerProject is required: pass -DopplerProject <name> or set REFLEX_DOPPLER_PROJECT"
}
if ($DopplerProject -notmatch '^[A-Za-z0-9_.-]+$') {
  throw "DopplerProject contains unsupported characters, got '$DopplerProject'"
}
if ([string]::IsNullOrWhiteSpace($DopplerConfig) -or $DopplerConfig -notmatch '^[A-Za-z0-9_.-]+$') {
  throw "DopplerConfig must match ^[A-Za-z0-9_.-]+$, got '$DopplerConfig'"
}
$doppler = (Get-Command doppler -ErrorAction Stop).Source
$bun = (Get-Command bun -ErrorAction Stop).Source
$loop = Join-Path $Repo "scripts\harness-loop.ts"
if (-not (Test-Path $loop)) { throw "scripts/harness-loop.ts not found under $Repo" }
foreach ($name in $ProviderEnv) { if ($name -notmatch '^[A-Za-z_][A-Za-z0-9_]*$') { throw "ProviderEnv entries must be environment variable names, got '$name'" } }
$providerFlags = ($ProviderEnv | ForEach-Object { " --provider-env $_" }) -join ""
$arguments = "run --project $DopplerProject --config $DopplerConfig -- `"$bun`" `"$loop`" --home `"$HomePath`" --model $Model --timeout $TimeoutSeconds$providerFlags"
$action = New-ScheduledTaskAction -Execute $doppler -Argument $arguments -WorkingDirectory $Repo
$trigger = New-ScheduledTaskTrigger -Daily -At $Time
# The loop enforces -TimeoutSeconds itself (and kills the model step's whole process tree); the scheduler
# limit is a backstop for a wedged loop, with headroom for startup and import.
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontAllowParallelRuns -ExecutionTimeLimit (New-TimeSpan -Seconds ($TimeoutSeconds + 300))
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings `
  -Description "Reflex: brief new pooled harness clusters to one headless OMP run; import validated rules as shadow." -Force | Out-Null
Write-Host "registered '$TaskName' (daily at $Time, runs only while you are logged on):"
Write-Host "  $doppler $arguments"
