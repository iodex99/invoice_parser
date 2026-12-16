<#
.SYNOPSIS
  Returns to the previous version after a failed upgrade: restores the previous server build, its version stamp and
  the pre-upgrade backup (database schema changes cannot always be undone in place). Run elevated.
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
# The version stamp (IP_APP_VERSION in service.env and the service definitions) must name the restored build:
# its app-version.txt, or, for a build from before stamping, no stamp at all (the programs then report their own).
$restored = Join-Path $InstallDir "server\app-version.txt"
$version = if (Test-Path $restored) { (Get-Content -Raw $restored).Trim() } else { "" }
$utf8 = New-Object System.Text.UTF8Encoding($false)
$envLines = @([System.IO.File]::ReadAllLines($env:IP_CONFIG_FILE) | Where-Object { $_ -notmatch '^\s*IP_APP_VERSION\s*=' })
if ($version) { $envLines += "IP_APP_VERSION=$version" }
[System.IO.File]::WriteAllLines($env:IP_CONFIG_FILE, [string[]]$envLines, $utf8)
foreach ($svc in @("InvoiceParserApi", "InvoiceParserWorker", "InvoiceParserLicense")) {
  $xml = Join-Path $InstallDir "services\$svc.xml"
  $text = [System.IO.File]::ReadAllText($xml)
  $pattern = '[ \t]*<env\s+name="IP_APP_VERSION"\s+value="[^"]*"\s*/>\r?\n?'
  $text = [regex]::Replace($text, $pattern, "")
  if ($version) {
    $line = '  <env name="IP_APP_VERSION" value="' + [System.Security.SecurityElement]::Escape($version) + '"/>'
    $text = [regex]::Replace($text, '(\r?\n)([ \t]*<startmode>)', { param($m) $m.Groups[1].Value + $line + $m.Groups[1].Value + $m.Groups[2].Value })
  }
  [System.IO.File]::WriteAllText($xml, $text, $utf8)
}
Write-Host "Version stamp: $(if ($version) { $version } else { 'removed (the restored build reports its own version)' })"
& (Join-Path $InstallDir "server\invoice-parser-admin.exe") backup restore $latest.FullName
if ($LASTEXITCODE -ne 0) { throw "Restore failed. The failed version is kept in $failed; contact support." }
foreach ($svc in @("InvoiceParserApi", "InvoiceParserWorker", "InvoiceParserLicense")) { Start-Service -Name $svc }
Write-Host "Rolled back. Data restored from $($latest.Name)."
