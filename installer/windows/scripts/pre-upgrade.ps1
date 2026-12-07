<#
.SYNOPSIS
  Runs before files are replaced during an upgrade: takes a verified backup and stops the services.
  If the backup fails, the upgrade stops and nothing is changed.
#>
[CmdletBinding()]
param([Parameter(Mandatory)] [string] $InstallDir)
$ErrorActionPreference = "Stop"
$Admin = Join-Path $InstallDir "server\invoice-parser-admin.exe"
$env:IP_CONFIG_FILE = Join-Path $env:ProgramData "InvoiceParser\config\service.env"
if (Test-Path $Admin) {
  Write-Host "==> Pre-upgrade backup"
  & $Admin backup create --label pre-upgrade
  if ($LASTEXITCODE -ne 0) { throw "Pre-upgrade backup failed; upgrade cancelled." }
}
foreach ($svc in @("InvoiceParserLicense", "InvoiceParserWorker", "InvoiceParserApi")) {
  $s = Get-Service -Name $svc -ErrorAction SilentlyContinue
  if ($s -and $s.Status -ne "Stopped") { Stop-Service -Name $svc -Force; $s.WaitForStatus("Stopped", "00:01:00") }
}
