<#
.SYNOPSIS
  Removes the Invoice Parser services, firewall rules and the update task. Firm data in %ProgramData%\InvoiceParser
  is kept unless -RemoveData is given (the uninstaller asks, and defaults to keeping it).
#>
[CmdletBinding()]
param([Parameter(Mandatory)] [string] $InstallDir, [switch] $RemoveData)
$ErrorActionPreference = "Continue"
foreach ($svc in @("InvoiceParserLicense", "InvoiceParserWorker", "InvoiceParserApi")) {
  $s = Get-Service -Name $svc -ErrorAction SilentlyContinue
  if ($s) {
    if ($s.Status -ne "Stopped") { Stop-Service -Name $svc -Force }
    & (Join-Path $InstallDir "services\$svc.exe") uninstall
  }
}
Get-NetFirewallRule -Group "Invoice Parser" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
# The on-demand update task and its folder (registered by install-services.ps1).
try {
  $scheduler = New-Object -ComObject Schedule.Service
  $scheduler.Connect()
  $folder = $scheduler.GetFolder("\InvoiceParser")
  try { $folder.DeleteTask("ApplyUpdate", 0) } catch { }
  $scheduler.GetFolder("\").DeleteFolder("InvoiceParser", 0)
  Write-Host "Removed the scheduled task \InvoiceParser\ApplyUpdate."
} catch {
  Write-Host "No Invoice Parser scheduled task to remove."
}
$staging = Join-Path $env:ProgramData "InvoiceParser\update-staging"
if (Test-Path $staging) { Remove-Item -Recurse -Force $staging -ErrorAction SilentlyContinue }
if ($RemoveData) {
  Remove-Item -Recurse -Force (Join-Path $env:ProgramData "InvoiceParser")
  Write-Host "All Invoice Parser data was deleted."
} else {
  Write-Host "Firm data was kept in $(Join-Path $env:ProgramData 'InvoiceParser')."
}
