# Keeps the screener running. Started by the "ORB Screener" scheduled task.
# Restarts the server if it crashes, and writes a daily log to data/logs.

$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$logDir = Join-Path $root "data\logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$log = Join-Path $logDir ("server-{0}.log" -f (Get-Date -Format "yyyy-MM-dd"))

function Write-Log([string]$message) {
  "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $message |
    Add-Content -Path $log -Encoding utf8
}

$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node) { $node = "C:\Program Files\nodejs\node.exe" }
if (-not (Test-Path $node)) {
  Write-Log "node.exe not found; cannot start"
  exit 1
}
if (-not (Test-Path (Join-Path $root "dist\server.js"))) {
  Write-Log "dist\server.js missing; run 'npm run build' first"
  exit 1
}

Write-Log "supervisor starting (node=$node)"
while ($true) {
  $started = Get-Date
  & $node "dist\server.js" 2>&1 | ForEach-Object { Write-Log ([string]$_) }
  $code = $LASTEXITCODE
  $seconds = [int]((Get-Date) - $started).TotalSeconds
  Write-Log "server exited code=$code after ${seconds}s"

  # A clean exit in under ten seconds means something is fundamentally wrong
  # (e.g. the port is taken); do not spin forever.
  if ($code -eq 0 -and $seconds -lt 10) {
    Write-Log "fast clean exit; supervisor stopping"
    break
  }
  Start-Sleep -Seconds 10
}
