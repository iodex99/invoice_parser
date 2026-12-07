<#
.SYNOPSIS
  Returns to the previous version after a failed upgrade: restores the previous server build and the pre-upgrade
  backup (database schema changes cannot always be undone in place). Run elevated.
#>
[CmdletBinding()]
param([Parameter(Mandatory)] [string] $InstallDir)
$ErrorActionPreference = "Stop"
$prev = Join-Path $InstallDir "server.previous"
if (-not (Test-Path $prev)) { throw "No previous version is kept in $prev." }
$backups = Join-Path $env:ProgramData "InvoiceParser\data\backups"
$latest = Get-ChildItem $backups -Filter "InvoiceParser-backup-*-pre-upgrade.zip" | Sort-Object Name -Descending | Select-Object -First 1
if (-not $latest) { throw "No pre-upgrade backup found in $backups." }
foreach ($svc in @("InvoiceParserLicense", "InvoiceParserWorker", "InvoiceParserApi")) {
  $s = Get-Service -Name $svc -ErrorAction SilentlyContinue
  if ($s -and $s.Status -ne "Stopped") { Stop-Service -Name $svc -Force; $s.WaitForStatus("Stopped", "00:01:00") }
}
$failed = Join-Path $InstallDir "server.failed"
if (Test-Path $failed) { Remove-Item -Recurse -Force $failed }
Rename-Item (Join-Path $InstallDir "server") "server.failed"
Rename-Item $prev "server"
$env:IP_CONFIG_FILE = Join-Path $env:ProgramData "InvoiceParser\config\service.env"
& (Join-Path $InstallDir "server\invoice-parser-admin.exe") backup restore $latest.FullName
if ($LASTEXITCODE -ne 0) { throw "Restore failed. The failed version is kept in $failed; contact support." }
foreach ($svc in @("InvoiceParserApi", "InvoiceParserWorker", "InvoiceParserLicense")) { Start-Service -Name $svc }
Write-Host "Rolled back. Data restored from $($latest.Name)."
