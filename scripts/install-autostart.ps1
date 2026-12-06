# Registers a Windows scheduled task that keeps the screener running:
#   - at logon
#   - every weekday at 08:40 IST (before the 09:15 open)
#   - restarts the supervisor if it ever exits
#
# Runs as the current user; no administrator prompt needed.
# Remove it with:  powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$taskName = "ORB Screener"

$server = Join-Path $root "dist\server.js"
if (-not (Test-Path $server)) {
  throw "dist\server.js not found - run 'npm run build' first."
}
if (-not (Test-Path (Join-Path $root ".env"))) {
  Write-Warning "No .env file found - the app will run, but Telegram alerts stay off."
}

$action = New-ScheduledTaskAction `
  -Execute (Get-Command powershell.exe).Source `
  -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$root\scripts\run.ps1`"" `
  -WorkingDirectory $root

$triggers = @(
  (New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME),
  (New-ScheduledTaskTrigger -Daily -At "08:40")
)

$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -RestartCount 999 `
  -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit ([TimeSpan]::Zero)

Register-ScheduledTask `
  -TaskName $taskName `
  -Action $action `
  -Trigger $triggers `
  -Settings $settings `
  -Description "Keeps the NSE ORB screener on http://localhost:4318 running during market hours." `
  -Force | Out-Null

Write-Host "Registered scheduled task '$taskName'."
Write-Host "Starting it now..."
Start-ScheduledTask -TaskName $taskName

Start-Sleep -Seconds 6
$task = Get-ScheduledTask -TaskName $taskName
$info = Get-ScheduledTaskInfo -TaskName $taskName
Write-Host ("State: {0}  Last result: {1}" -f $task.State, $info.LastTaskResult)
Write-Host "Logs: $root\data\logs\"
Write-Host "Remove with: powershell -ExecutionPolicy Bypass -File scripts\uninstall-autostart.ps1"
