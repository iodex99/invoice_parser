<#
.SYNOPSIS
  Removes the Invoice Parser services and firewall rules. Firm data in %ProgramData%\InvoiceParser is kept unless
  -RemoveData is given (the uninstaller asks, and defaults to keeping it).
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
if ($RemoveData) {
  Remove-Item -Recurse -Force (Join-Path $env:ProgramData "InvoiceParser")
  Write-Host "All Invoice Parser data was deleted."
} else {
  Write-Host "Firm data was kept in $(Join-Path $env:ProgramData 'InvoiceParser')."
}
