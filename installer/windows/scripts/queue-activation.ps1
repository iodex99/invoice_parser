<#
.SYNOPSIS
  Queues a one-time licence activation for the license agent. The installer runs it after the services are
  installed when a licence key was entered on the Licence page (or given with /LICENSEKEY=).

.DESCRIPTION
  The key is read from the environment variable IP_SETUP_LICENSE_KEY, never from the command line (an install
  transcript or a process list would show it). It is written only into the license agent's request queue, the same
  file the local API writes for "Activate" in the app (license_agent.licence.LicenseStore.submit):

    <DataDir>\license\requests\<16 hex>.json    {"kind": "activate", "license_key": "XXXX-XXXX-XXXX-XXXX"}

  written atomically (temporary name not ending in .json, then renamed) and readable only by Administrators,
  SYSTEM and the license agent's account. The agent reads the request, deletes it and activates; the app's Licence
  page shows the licence once it is active (the agent's answer in license\results is not shown anywhere). The key
  is not written to service.env, the registry or any log, and this script never prints it.

  -DataDir and -AgentAccount exist for installer/windows/tests/test-apply-update.ps1.
#>
[CmdletBinding()]
param(
  [string] $DataDir = "",
  [string] $AgentAccount = "NT SERVICE\InvoiceParserLicense"
)
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$key = [Environment]::GetEnvironmentVariable("IP_SETUP_LICENSE_KEY", "Process")
[Environment]::SetEnvironmentVariable("IP_SETUP_LICENSE_KEY", $null, "Process")
if ([string]::IsNullOrWhiteSpace($key)) { Write-Host "No licence key given; nothing to queue."; exit 0 }
$key = ($key -replace '\s', '').ToUpperInvariant()
if ($key -cnotmatch '^[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$') {
  Write-Host "The licence key is not in the form XXXX-XXXX-XXXX-XXXX; no activation was queued."
  exit 2
}

if (-not $DataDir) {
  $root = Join-Path $env:ProgramData "InvoiceParser"
  $DataDir = Join-Path $root "data"
  $envFile = Join-Path $root "config\service.env"
  if (Test-Path $envFile) {
    foreach ($raw in [System.IO.File]::ReadAllLines($envFile)) {
      if ($raw.Trim([char]0xFEFF, " ", "`t") -match '^IP_DATA_DIR\s*=\s*(.+)$') { $DataDir = $Matches[1].Trim() }
    }
  }
}
$requests = Join-Path $DataDir "license\requests"
if (-not (Test-Path $requests)) { New-Item -ItemType Directory -Force -Path $requests | Out-Null }

$bytes = New-Object byte[] 8
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$rng.Dispose()
$rid = -join ($bytes | ForEach-Object { $_.ToString("x2") })
$final = Join-Path $requests "$rid.json"
$tmp = Join-Path $requests ".$rid.json.$([Guid]::NewGuid().ToString('N').Substring(0, 8)).tmp"

$json = '{"kind": "activate", "license_key": "' + $key + '"}'  # the key is [A-Z0-9-] only: no escaping needed
[System.IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
try {
  # Only Administrators, SYSTEM and the license agent may read the request (and the agent must delete it).
  $out = & icacls.exe $tmp /inheritance:r /grant:r "*S-1-5-32-544:F" "*S-1-5-18:F" "${AgentAccount}:M" /q 2>&1
  if ($LASTEXITCODE -ne 0) { throw "icacls failed: $out" }
  [System.IO.File]::Move($tmp, $final)
} catch {
  Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue
  Write-Host "Could not queue the licence activation: $($_.Exception.Message)"
  exit 1
}
$key = $null
Write-Host "Licence activation queued for the license agent (request $rid). The Licence page in the app shows the licence once it is active."
exit 0
