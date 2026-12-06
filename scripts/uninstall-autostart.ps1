# Stops and removes the "ORB Screener" scheduled task.
# The server itself is left alone; stop it separately if it is running.

$ErrorActionPreference = "Continue"
$taskName = "ORB Screener"

$task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($null -eq $task) {
  Write-Host "Task '$taskName' is not registered."
  exit 0
}

if ($task.State -eq "Running") {
  Stop-ScheduledTask -TaskName $taskName
  Write-Host "Stopped the running task."
}

Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
Write-Host "Removed scheduled task '$taskName'."
