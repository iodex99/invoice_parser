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
  * Registers the on-demand scheduled task \InvoiceParser\ApplyUpdate (runs scripts\apply-update.ps1 as SYSTEM,
    no triggers). Only the API service's account may run it besides Administrators; nobody else may read or
    change it.
  * Applies database migrations, then starts the services.

  Settings in service.env are kept on an upgrade. Only these change:
    * IP_APP_VERSION is set to -AppVersion on every install and upgrade;
    * IP_LICENSE_SERVER_URL is set when -LicenseServerUrl is given (the installer passes it on a first install,
      and on an upgrade only with /LICENSESERVER=), or added from -DefaultLicenseServerUrl when the file has no
      such line at all;
    * IP_ALLOW_UNSIGNED_UPDATES=1 is added with -AllowUnsignedUpdates (installer switch /ALLOWUNSIGNEDUPDATES).
  The database URL and the worker count are written on the first install only. The installer passes the database
  URL in the environment variable IP_SETUP_DATABASE_URL, not on the command line, because the transcript below
  records the command line.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $InstallDir,
  [string] $LicenseServerUrl = "",
  [string] $DefaultLicenseServerUrl = "",
  [string] $DatabaseUrl = "",
  [int] $Workers = 0,
  [string] $AppVersion = "",
  [switch] $AllowUnsignedUpdates,
  [switch] $NoStart
)
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$LicenseServerGiven = $PSBoundParameters.ContainsKey("LicenseServerUrl")
if (-not $DatabaseUrl -and $env:IP_SETUP_DATABASE_URL) { $DatabaseUrl = $env:IP_SETUP_DATABASE_URL }
Remove-Item Env:IP_SETUP_DATABASE_URL -ErrorAction SilentlyContinue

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
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
if (-not (Test-Path $envFile)) {
  Write-Step "Writing $envFile"
  $url = if ($LicenseServerGiven) { $LicenseServerUrl } else { $DefaultLicenseServerUrl }
  $lines = @("# Invoice Parser service settings. Readable only by Administrators and the Invoice Parser services.",
             "IP_DATA_DIR=$Data")
  if ($DatabaseUrl) { $lines += "IP_DATABASE_URL=$DatabaseUrl" }
  if ($Workers -gt 0) { $lines += "IP_WORKERS=$Workers" }
  $lines += "# Licence server (the only outbound connection, made by the license agent). Empty: offline licence file only."
  $lines += "IP_LICENSE_SERVER_URL=$url"
  $lines += "# Days after which exported/rejected/duplicate/excluded documents and export packages are deleted (0 = keep)."
  $lines += "IP_RETENTION_DAYS=0"
  [System.IO.File]::WriteAllLines($envFile, [string[]]$lines, $Utf8NoBom)
} else {
  Write-Step "Keeping the settings in $envFile"
  if ($DatabaseUrl -or $Workers -gt 0) {
    Write-Host "    (database and worker settings are only written on a first install; edit service.env to change them)"
  }
}

function Set-EnvValue([string] $name, [string] $value) {
  # Replaces the line "name=..." in service.env, or appends it. Values written here are never secrets.
  $current = @([System.IO.File]::ReadAllLines($envFile))
  $found = $false
  $out = foreach ($l in $current) {
    if ($l.Trim([char]0xFEFF, " ", "`t") -match "^$name\s*=") { if (-not $found) { "$name=$value"; $found = $true } }
    else { $l }
  }
  if (-not $found) { $out = @($out) + "$name=$value" }
  [System.IO.File]::WriteAllLines($envFile, [string[]]@($out), $Utf8NoBom)
}
function Read-EnvValues {
  $values = @{}
  foreach ($l in [System.IO.File]::ReadAllLines($envFile)) {
    if ($l.Trim([char]0xFEFF, " ", "`t") -match '^(IP_[A-Z0-9_]+)\s*=\s*(.*)$') { $values[$Matches[1]] = $Matches[2].Trim() }
  }
  return $values
}

$envBefore = Read-EnvValues
if ($LicenseServerGiven) {
  Set-EnvValue "IP_LICENSE_SERVER_URL" $LicenseServerUrl
} elseif (-not $envBefore.ContainsKey("IP_LICENSE_SERVER_URL") -and $DefaultLicenseServerUrl) {
  Set-EnvValue "IP_LICENSE_SERVER_URL" $DefaultLicenseServerUrl
}
if ($AppVersion) {
  Write-Step "Version $AppVersion"
  Set-EnvValue "IP_APP_VERSION" $AppVersion
  # kept with the build, so that rollback.ps1 can stamp the version of the build it restores
  [System.IO.File]::WriteAllText((Join-Path $InstallDir "server\app-version.txt"), $AppVersion, $Utf8NoBom)
}
if ($AllowUnsignedUpdates) {
  Write-Step "Updates without a valid Authenticode signature are allowed (IP_ALLOW_UNSIGNED_UPDATES=1; test builds only)"
  Set-EnvValue "IP_ALLOW_UNSIGNED_UPDATES" "1"
}
$settings = Read-EnvValues
$EffectiveLicenseServer = if ($settings.ContainsKey("IP_LICENSE_SERVER_URL")) { $settings["IP_LICENSE_SERVER_URL"] } else { "" }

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
# WinSW v2 has no "environment file" setting. The API and the worker read service.env themselves
# (local_api.config.config_file_path); the license agent may not read config\ (it holds the database password),
# so it gets its two settings as <env> entries in its service definition. IP_APP_VERSION goes into every
# definition so that all three report the same version. The value attributes are replaced (not only the
# @...@ placeholders), so running this script again on already-stamped files also works.
function Set-XmlEnv([string] $xmlPath, [string] $name, [string] $value, [switch] $RemoveIfEmpty) {
  $text = [System.IO.File]::ReadAllText($xmlPath)
  $pattern = '(<env\s+name="' + $name + '"\s+value=")[^"]*("\s*/>)'
  if ($value -or -not $RemoveIfEmpty) {
    $escaped = [System.Security.SecurityElement]::Escape($value)
    $text = [regex]::Replace($text, $pattern, { param($m) $m.Groups[1].Value + $escaped + $m.Groups[2].Value })
  } else {
    # an empty variable would hide the program's own default (an empty version string, for example)
    $text = [regex]::Replace($text, '[ \t]*' + $pattern + '\r?\n?', "")
  }
  [System.IO.File]::WriteAllText($xmlPath, $text, $Utf8NoBom)
}
foreach ($svc in $Services) { Set-XmlEnv (Join-Path $ServiceDir "$svc.xml") "IP_APP_VERSION" $AppVersion -RemoveIfEmpty }
Set-XmlEnv (Join-Path $ServiceDir "InvoiceParserLicense.xml") "IP_LICENSE_SERVER_URL" $EffectiveLicenseServer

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
# The API only reads here: it checks that the verified installer is present before asking the update task to run it.
Set-Acl-Exact $updates @("NT SERVICE\InvoiceParserLicense:(OI)(CI)M", "NT SERVICE\InvoiceParserApi:(OI)(CI)RX")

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

# ---------------------------------------------------------------------------------------------- update task
# \InvoiceParser\ApplyUpdate: on demand only (no triggers), runs scripts\apply-update.ps1 as SYSTEM. The local API
# starts it when a Firm Admin clicks "Install update". The API's virtual account may read and run the task
# (GRGX) but not change or delete it; Administrators and SYSTEM have full control; nobody else has access.
function Register-ApplyUpdateTask {
  $apiSid = (New-Object System.Security.Principal.NTAccount("NT SERVICE", "InvoiceParserApi")).Translate(
    [System.Security.Principal.SecurityIdentifier]).Value
  $taskSddl = "D:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;GRGX;;;$apiSid)"
  $folderSddl = "D:P(A;;FA;;;BA)(A;;FA;;;SY)(A;;GR;;;$apiSid)"
  $scheduler = New-Object -ComObject Schedule.Service
  $scheduler.Connect()
  $folder = $null
  try { $folder = $scheduler.GetFolder("\InvoiceParser") } catch { $folder = $null }
  if ($null -eq $folder) { $folder = $scheduler.GetFolder("\").CreateFolder("InvoiceParser", $folderSddl) }
  $folder.SetSecurityDescriptor($folderSddl, 0)

  $current = $null
  try { $current = $folder.GetTask("ApplyUpdate") } catch { $current = $null }
  if ($null -ne $current -and $current.State -eq 4) {
    # TASK_STATE_RUNNING: this upgrade was started by the task itself. Updating a running task's definition is
    # not worth the risk of ending the instance that waits for this installer; the definition is the same.
    Write-Step "The update task is running (this upgrade was started from the app); its definition is kept"
    return
  }

  $def = $scheduler.NewTask(0)
  $def.RegistrationInfo.Author = "Off Manual"
  $def.RegistrationInfo.Description = "Installs an update of Invoice Parser that the license agent downloaded and " +
    "verified. Started from the app by a Firm Admin (Install update). Runs scripts\apply-update.ps1."
  $def.Principal.RunLevel = 1        # highest
  $def.Settings.Enabled = $true
  $def.Settings.AllowDemandStart = $true
  $def.Settings.StartWhenAvailable = $false
  $def.Settings.MultipleInstances = 2  # ignore a second start while one runs
  $def.Settings.DisallowStartIfOnBatteries = $false
  $def.Settings.StopIfGoingOnBatteries = $false
  $def.Settings.ExecutionTimeLimit = "PT2H"
  $action = $def.Actions.Create(0)   # TASK_ACTION_EXEC; no triggers are added
  $action.Path = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
  $action.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$(Join-Path $InstallDir 'scripts\apply-update.ps1')`""
  $action.WorkingDirectory = $Root
  # 6 = create or update; 5 = service account (SYSTEM, no password)
  $folder.RegisterTaskDefinition("ApplyUpdate", $def, 6, "SYSTEM", $null, 5, $taskSddl) | Out-Null
  $folder.GetTask("ApplyUpdate").SetSecurityDescriptor($taskSddl, 0)
}
Write-Step "Registering the update task \InvoiceParser\ApplyUpdate"
try {
  Register-ApplyUpdateTask
} catch {
  # Not fatal: the server works without it, and an update can still be installed by running the installer.
  Write-Warning "Could not register the update task: $($_.Exception.Message). 'Install update' in the app will not work until the installer is run again."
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
