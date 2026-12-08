<#
.SYNOPSIS
  Installs or upgrades the Invoice Parser server services. Run elevated (the NSIS installer calls it).

.DESCRIPTION
  * Creates %ProgramData%\InvoiceParser\{data,config,logs} and locks them down:
      - data, config: Administrators + SYSTEM + the API and worker service accounts only
      - data\license: also the license agent account (it can touch nothing else)
      - no access for ordinary users (they use the desktop app, which talks to the API)
  * Registers three services under per-service virtual accounts (NT SERVICE\<name>), which have no password
    and no rights beyond what is granted here.
  * Firewall: blocks all outbound traffic for the API and the worker services; allows outbound HTTPS (443) for
    the license agent only. The API listens on 127.0.0.1 and gets no inbound rule. Only when phone capture is
    turned on (IP_CAPTURE_HOST in service.env, see enable-phone-capture.ps1) is one inbound rule added: the
    capture port, on that address, from the local subnet, on private and domain networks.
  * Applies database migrations, then starts the services.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $InstallDir,
  [string] $LicenseServerUrl = "",
  [string] $DatabaseUrl = "",
  [int] $Workers = 0,
  [switch] $NoStart
)
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$Root = Join-Path $env:ProgramData "InvoiceParser"
$Data = Join-Path $Root "data"
$Config = Join-Path $Root "config"
$Logs = Join-Path $Root "logs"
$Services = @("InvoiceParserApi", "InvoiceParserWorker", "InvoiceParserLicense")
$ServiceDir = Join-Path $InstallDir "services"
$Admin = Join-Path $InstallDir "server\invoice-parser-admin.exe"

function Write-Step($msg) { Write-Host "==> $msg" }

foreach ($d in @($Root, $Data, $Config, $Logs, (Join-Path $Data "license"))) {
  if (-not (Test-Path $d)) { New-Item -ItemType Directory -Path $d | Out-Null }
}
# A silent install shows nothing: keep a transcript next to the service logs (no secrets are printed below).
Start-Transcript -Path (Join-Path $Logs "install-$(Get-Date -Format yyyyMMdd-HHmmss).log") -Append | Out-Null

function Show-ServiceLog($svc) {
  $dir = Join-Path $Logs $svc
  Get-ChildItem $dir -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 3 | ForEach-Object {
    Write-Host "----- $($_.Name)"
    Get-Content $_.FullName -Tail 40
  }
}

# ---------------------------------------------------------------------------------------------- configuration
$envFile = Join-Path $Config "service.env"
if (-not (Test-Path $envFile)) {
  Write-Step "Writing $envFile"
  $lines = @("# Invoice Parser service settings. Readable only by Administrators and the Invoice Parser services.",
             "IP_DATA_DIR=$Data")
  if ($DatabaseUrl) { $lines += "IP_DATABASE_URL=$DatabaseUrl" }
  if ($Workers -gt 0) { $lines += "IP_WORKERS=$Workers" }
  if ($LicenseServerUrl) { $lines += "IP_LICENSE_SERVER_URL=$LicenseServerUrl" }
  $lines += "# Days after which exported/rejected/duplicate/excluded documents and export packages are deleted (0 = keep)."
  $lines += "IP_RETENTION_DAYS=0"
  Set-Content -Path $envFile -Value $lines -Encoding UTF8
}

# ---------------------------------------------------------------------------------------------- services
foreach ($svc in $Services) {
  $wrapper = Join-Path $ServiceDir "$svc.exe"
  $existing = Get-Service -Name $svc -ErrorAction SilentlyContinue
  if ($existing) {
    Write-Step "Stopping $svc"
    if ($existing.Status -ne "Stopped") { Stop-Service -Name $svc -Force; $existing.WaitForStatus("Stopped", "00:01:00") }
  } else {
    Write-Step "Registering $svc"
    & $wrapper install
    if ($LASTEXITCODE -ne 0) { throw "Could not register $svc" }
  }
  # virtual service account: unique SID per service, no password, no interactive logon
  # A virtual account has no password, so none is passed (Windows PowerShell 5.1 would drop an empty "" argument
  # and sc.exe would then reject the command line).
  $out = & sc.exe config $svc obj= "NT SERVICE\$svc"
  if ($LASTEXITCODE -ne 0) { throw "Could not set the logon account of ${svc}: $out" }
  $account = (Get-CimInstance Win32_Service -Filter "Name='$svc'").StartName
  if ($account -ne "NT SERVICE\$svc") { throw "$svc runs as '$account', expected NT SERVICE\$svc" }
  & sc.exe failure $svc reset= 3600 actions= restart/10000/restart/60000// | Out-Null
}
$licXml = Join-Path $ServiceDir "InvoiceParserLicense.xml"
(Get-Content $licXml -Raw).Replace("@LICENSE_SERVER_URL@", $LicenseServerUrl) | Set-Content $licXml -Encoding UTF8

# ---------------------------------------------------------------------------------------------- permissions
Write-Step "Restricting folder permissions"
function Set-Acl-Exact($path, [string[]] $grants) {
  & icacls.exe $path /inheritance:r /q | Out-Null
  & icacls.exe $path /grant:r "*S-1-5-32-544:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" /q | Out-Null  # Administrators, SYSTEM
  foreach ($g in $grants) { & icacls.exe $path /grant:r $g /q | Out-Null }
  if ($LASTEXITCODE -ne 0) { throw "icacls failed on $path" }
}
Set-Acl-Exact $Root @("NT SERVICE\InvoiceParserApi:(RX)", "NT SERVICE\InvoiceParserWorker:(RX)", "NT SERVICE\InvoiceParserLicense:(RX)")
Set-Acl-Exact $Data @("NT SERVICE\InvoiceParserApi:(OI)(CI)M", "NT SERVICE\InvoiceParserWorker:(OI)(CI)M", "NT SERVICE\InvoiceParserLicense:(RX)")
& icacls.exe (Join-Path $Data "license") /grant:r "NT SERVICE\InvoiceParserLicense:(OI)(CI)M" /q | Out-Null
Set-Acl-Exact $Config @("NT SERVICE\InvoiceParserApi:(OI)(CI)R", "NT SERVICE\InvoiceParserWorker:(OI)(CI)R")
Set-Acl-Exact $Logs @("NT SERVICE\InvoiceParserApi:(OI)(CI)M", "NT SERVICE\InvoiceParserWorker:(OI)(CI)M", "NT SERVICE\InvoiceParserLicense:(OI)(CI)M")
$updates = Join-Path $Root "updates"
if (-not (Test-Path $updates)) { New-Item -ItemType Directory -Path $updates | Out-Null }
Set-Acl-Exact $updates @("NT SERVICE\InvoiceParserLicense:(OI)(CI)M")

# ---------------------------------------------------------------------------------------------- firewall
Write-Step "Configuring Windows Firewall"
Get-NetFirewallRule -Group "Invoice Parser" -ErrorAction SilentlyContinue | Remove-NetFirewallRule
foreach ($svc in @("InvoiceParserApi", "InvoiceParserWorker")) {
  New-NetFirewallRule -DisplayName "Invoice Parser - block outbound ($svc)" -Group "Invoice Parser" `
    -Direction Outbound -Action Block -Service $svc -Profile Any | Out-Null
}
New-NetFirewallRule -DisplayName "Invoice Parser - license agent HTTPS" -Group "Invoice Parser" `
  -Direction Outbound -Action Allow -Service "InvoiceParserLicense" -Protocol TCP -RemotePort 443 -Profile Any | Out-Null
# Phone capture, if turned on: phones on the office network may reach the capture page, and nothing else.
$settings = @{}
Get-Content $envFile | Where-Object { $_ -match '^\s*(IP_[A-Z_]+)\s*=\s*(.*)$' } | ForEach-Object { $settings[$Matches[1]] = $Matches[2].Trim() }
if ($settings.ContainsKey("IP_CAPTURE_HOST") -and $settings["IP_CAPTURE_HOST"]) {
  $capturePort = if ($settings.ContainsKey("IP_CAPTURE_PORT")) { $settings["IP_CAPTURE_PORT"] } else { "8766" }
  New-NetFirewallRule -DisplayName "Invoice Parser - phone capture (office network)" -Group "Invoice Parser" `
    -Direction Inbound -Action Allow -Service "InvoiceParserApi" -Protocol TCP -LocalPort $capturePort `
    -LocalAddress $settings["IP_CAPTURE_HOST"] -RemoteAddress LocalSubnet -Profile Domain,Private | Out-Null
  Write-Step "Phone capture allowed on $($settings["IP_CAPTURE_HOST"]):$capturePort from the local subnet"
}

# ---------------------------------------------------------------------------------------------- database
Write-Step "Applying database migrations"
$env:IP_CONFIG_FILE = $envFile
& $Admin migrate
if ($LASTEXITCODE -ne 0) { throw "Database migration failed. The previous version's data is unchanged; see the logs." }
& $Admin check
if ($LASTEXITCODE -ne 0) { throw "Bundled OCR models or Tally templates failed verification." }

if (-not $NoStart) {
  foreach ($svc in $Services) {
    Write-Step "Starting $svc"
    try {
      Start-Service -Name $svc
      (Get-Service $svc).WaitForStatus("Running", "00:01:00")
    } catch {
      Write-Host "$svc did not start: $($_.Exception.Message)"
      Show-ServiceLog $svc
      Stop-Transcript | Out-Null
      throw "The $svc service did not start. See $Logs."
    }
  }
}
Write-Step "Done. Installation id: $(& $Admin installation-id)"
Stop-Transcript | Out-Null
