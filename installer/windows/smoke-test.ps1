<#
.SYNOPSIS
  Installer smoke test: silent install, services and health, loopback-only binding, firewall rules, upgrade in
  place, silent uninstall. Data in %ProgramData%\InvoiceParser must survive the uninstall.

  Also: /LICENSEKEY= queues an activation request that the license agent reads, and the key appears in no
  setting, log or registry value; the on-demand task \InvoiceParser\ApplyUpdate exists (SYSTEM, no triggers,
  runnable by the API's account) and is removed on uninstall; IP_APP_VERSION is stamped into service.env;
  the desktop app is in its version's folder (app-<version>) and an upgrade removes older versions' folders;
  an upgrade keeps the settings; /ALLOWUNSIGNEDUPDATES; and "Install update" end to end: the task, started the
  way the API starts it, installs a verified installer from the updates folder.

  The licence server is set to https://127.0.0.1:9 (nothing listens there), so the dummy licence key is never
  sent to a real licence server.

  Run ONLY on a disposable Windows machine (CI runner or test VM): it installs Windows services, firewall rules and
  files under Program Files, and refuses to run where Invoice Parser is already installed.

.EXAMPLE
  ./installer/windows/smoke-test.ps1 -Installer build\InvoiceParser-Server-Setup-0.1.0.exe
#>
param(
  [Parameter(Mandatory)] [string] $Installer,
  [int] $Port = 8765,
  [int] $HealthTimeoutSeconds = 180
)

$ErrorActionPreference = "Stop"
$InstallDir = Join-Path $env:ProgramFiles "Off Manual\Invoice Parser"
$DataRoot = Join-Path $env:ProgramData "InvoiceParser"
$Services = @("InvoiceParserApi", "InvoiceParserWorker", "InvoiceParserLicense")
$EnvFile = Join-Path $DataRoot "config\service.env"
$DummyKey = "TEST-KEY2-SMKE-2345"           # well-formed, never valid
$TestLicenseServer = "https://127.0.0.1:9"  # nothing listens: the agent's activation fails locally
$failures = [System.Collections.Generic.List[string]]::new()

function Step($m) { Write-Host "`n== $m" -ForegroundColor Cyan }
function Ok($m) { Write-Host "  ok   $m" -ForegroundColor Green }
function Fail($m) { Write-Host "  FAIL $m" -ForegroundColor Red; $failures.Add($m) }
function Expect([bool] $cond, [string] $m) { if ($cond) { Ok $m } else { Fail $m } }

function Invoke-Setup([string] $exe, [string[]] $arguments) {
  $p = Start-Process -FilePath $exe -ArgumentList $arguments -Wait -PassThru
  return $p.ExitCode
}

function Wait-Health {
  $deadline = (Get-Date).AddSeconds($HealthTimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    try {
      return Invoke-RestMethod -Uri "http://127.0.0.1:$Port/api/health" -TimeoutSec 5
    } catch {
      Start-Sleep -Seconds 3
    }
  }
  return $null
}

function Show-Logs {
  # install transcript and WinSW logs (one sub-folder per service)
  $logs = Join-Path $DataRoot "logs"
  if (Test-Path $logs) {
    Get-ChildItem $logs -File -Recurse | Sort-Object LastWriteTime | Select-Object -Last 10 | ForEach-Object {
      Write-Host "`n----- $($_.FullName) (last 60 lines)"
      Get-Content $_.FullName -Tail 60
    }
  } else {
    Write-Host "`n(no $logs folder)"
  }
  Write-Host "`n----- Service Control Manager events"
  Get-WinEvent -FilterHashtable @{ LogName = "System"; ProviderName = "Service Control Manager"; StartTime = $Started } `
    -MaxEvents 30 -ErrorAction SilentlyContinue | Where-Object { $_.Message -match "Invoice Parser" } |
    ForEach-Object { Write-Host "  $($_.TimeCreated.ToString('HH:mm:ss')) $($_.Message)" }
  Write-Host "`n----- Application errors"
  Get-WinEvent -FilterHashtable @{ LogName = "Application"; Level = 2; StartTime = $Started } -MaxEvents 10 `
    -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  $($_.TimeCreated.ToString('HH:mm:ss')) $($_.ProviderName): $($_.Message)" }
  Get-Service -Name "InvoiceParser*" -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "  service $($_.Name): $($_.Status)" }
}

function Show-ApiStartup {
  # Run the API in the foreground for a few seconds to capture a start-up error the service hides.
  $exe = Join-Path $InstallDir "server\invoice-parser-api.exe"
  if (-not (Test-Path $exe)) { Write-Host "(no $exe)"; return }
  $out = Join-Path $env:TEMP "ip-api-out.txt"
  $err = Join-Path $env:TEMP "ip-api-err.txt"
  $env:IP_DATA_DIR = Join-Path $DataRoot "data"
  $env:IP_RUN_WORKER = "0"
  $env:IP_PORT = "8799"
  $p = Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe) -RedirectStandardOutput $out `
    -RedirectStandardError $err -PassThru -NoNewWindow
  Start-Sleep -Seconds 25
  if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force; Write-Host "`n(API ran for 25 s in the foreground without exiting)" }
  else { Write-Host "`n(API exited with code $($p.ExitCode))" }
  Write-Host "----- API stdout"; Get-Content $out -Tail 40 -ErrorAction SilentlyContinue
  Write-Host "----- API stderr"; Get-Content $err -Tail 60 -ErrorAction SilentlyContinue
  Remove-Item Env:IP_PORT, Env:IP_RUN_WORKER, Env:IP_DATA_DIR -ErrorAction SilentlyContinue
}

function Get-EnvValues {
  $values = @{}
  if (Test-Path $EnvFile) {
    foreach ($l in [System.IO.File]::ReadAllLines($EnvFile)) {
      if ($l.Trim([char]0xFEFF, " ", "`t") -match '^(IP_[A-Z0-9_]+)\s*=\s*(.*)$') { $values[$Matches[1]] = $Matches[2].Trim() }
    }
  }
  return $values
}

function Test-UpdateTask([string] $label) {
  Step "Update task ($label)"
  $task = Get-ScheduledTask -TaskPath "\InvoiceParser\" -TaskName "ApplyUpdate" -ErrorAction SilentlyContinue
  Expect ($null -ne $task) "scheduled task \InvoiceParser\ApplyUpdate exists"
  if (-not $task) { return }
  Expect ($task.Principal.UserId -match "SYSTEM") "runs as SYSTEM ($($task.Principal.UserId))"
  # A task without triggers has Triggers = $null, and @($null).Count is 1 in Windows PowerShell 5.1.
  $triggers = @($task.Triggers | Where-Object { $null -ne $_ }).Count
  Expect ($triggers -eq 0) "has no triggers ($triggers)"
  $command = (@($task.Actions) | ForEach-Object { "$($_.Execute) $($_.Arguments)" }) -join " | "
  Expect ($command -match "apply-update\.ps1" -and $command -match "-ExecutionPolicy Bypass" -and $command -match "-NoProfile") "runs scripts\apply-update.ps1 ($command)"
  $sid = (New-Object System.Security.Principal.NTAccount("NT SERVICE", "InvoiceParserApi")).Translate(
    [System.Security.Principal.SecurityIdentifier]).Value
  $scheduler = New-Object -ComObject Schedule.Service
  $scheduler.Connect()
  $sddl = $scheduler.GetFolder("\InvoiceParser").GetTask("ApplyUpdate").GetSecurityDescriptor(4)
  $ace = [regex]::Match($sddl, "\(A;[^;]*;([^;]+);;;$([regex]::Escape($sid))\)")
  Expect ($ace.Success) "the API's account may use the task ($sddl)"
  if ($ace.Success) {
    Expect ($ace.Groups[1].Value -notmatch "FA|GA|GW|WD|WO|SD|FW") "the API's account may run it but not change it ($($ace.Groups[1].Value))"
  }
  Expect ($sddl -notmatch "\(A;[^;]*;[^;]+;;;(WD|AU|BU)\)") "no access for Everyone, Authenticated Users or Users"
}

function Test-KeyNotStored([string] $label) {
  Step "Licence key not stored ($label)"
  $hits = @()
  $dirs = @((Join-Path $DataRoot "config"), (Join-Path $DataRoot "logs"), (Join-Path $DataRoot "data\license"),
            (Join-Path $InstallDir "services"), (Join-Path $InstallDir "scripts"))
  foreach ($dir in $dirs) {
    if (Test-Path $dir) {
      $hits += @(Get-ChildItem $dir -File -Recurse -ErrorAction SilentlyContinue | Where-Object { $_.Length -lt 50MB } |
        Select-String -SimpleMatch $DummyKey -List -ErrorAction SilentlyContinue | ForEach-Object { $_.Path })
    }
  }
  Expect ($hits.Count -eq 0) "key not in service.env, logs, the licence folder or the service definitions ($($hits -join ', '))"
  $reg = Get-ItemProperty "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\InvoiceParser" -ErrorAction SilentlyContinue
  $regText = if ($reg) { ($reg.PSObject.Properties | ForEach-Object { "$($_.Value)" }) -join " " } else { "" }
  Expect ($regText -notmatch [regex]::Escape($DummyKey)) "key not in the uninstall registry key"
}

function Test-Installed([string] $label) {
  Step "Services ($label)"
  foreach ($svc in $Services) {
    $s = Get-Service -Name $svc -ErrorAction SilentlyContinue
    Expect ($null -ne $s) "$svc exists"
    if ($s) {
      Expect ($s.StartType -eq "Automatic") "$svc starts automatically ($($s.StartType))"
      $s.WaitForStatus("Running", [TimeSpan]::FromSeconds(60))
      Expect ((Get-Service $svc).Status -eq "Running") "$svc is running"
      $cim = Get-CimInstance Win32_Service -Filter "Name='$svc'"
      Expect ($cim.StartName -eq "NT SERVICE\$svc") "$svc runs as its virtual account ($($cim.StartName))"
    }
  }

  Step "Health ($label)"
  $h = Wait-Health
  Expect ($null -ne $h) "GET /api/health answers within $HealthTimeoutSeconds s"
  if ($h) {
    Expect ($h.status -eq "ok") "health status is ok ($($h.status))"
    Write-Host "  version $($h.version), setup_required=$($h.setup_required), licence=$($h.license.state)"
    if ($Version) { Expect ($h.version -eq $Version) "API reports the installed version (IP_APP_VERSION): $($h.version)" }
  }

  Step "Network exposure ($label)"
  $listen = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
  Expect ($listen.Count -gt 0) "something listens on port $Port"
  foreach ($l in $listen) {
    Expect ($l.LocalAddress -in @("127.0.0.1", "::1")) "port $Port is bound to loopback only ($($l.LocalAddress))"
  }
  $rules = @(Get-NetFirewallRule -Group "Invoice Parser" -ErrorAction SilentlyContinue)
  Expect ($rules.Count -ge 3) "firewall rules installed ($($rules.Count))"
  foreach ($svc in @("InvoiceParserApi", "InvoiceParserWorker")) {
    $block = $rules | Where-Object { $_.DisplayName -like "*block outbound*$svc*" -and $_.Action -eq "Block" -and $_.Direction -eq "Outbound" -and $_.Enabled -eq "True" }
    Expect ($null -ne $block) "outbound traffic blocked for $svc"
  }

  Step "Files ($label)"
  Expect (Test-Path (Join-Path $InstallDir "app-$Version\Invoice Parser.exe")) "desktop app installed in app-$Version"
  $appDirs = @(Get-ChildItem $InstallDir -Directory -Filter "app-*" | ForEach-Object Name)
  Expect ($appDirs.Count -eq 1) "one desktop app folder ($($appDirs -join ', '))"
  Expect (-not (Test-Path (Join-Path $InstallDir "desktop"))) "no unversioned desktop folder"
  $reg = Get-ItemProperty "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\InvoiceParser" -ErrorAction SilentlyContinue
  Expect ($reg -and $reg.AppDir -eq "app-$Version") "registry AppDir is app-$Version ($($reg.AppDir))"
  $lnk = Join-Path $env:ProgramData "Microsoft\Windows\Start Menu\Programs\Invoice Parser\Invoice Parser.lnk"
  $target = if (Test-Path $lnk) { (New-Object -ComObject WScript.Shell).CreateShortcut($lnk).TargetPath } else { "" }
  Expect ($target -like "*\app-$Version\Invoice Parser.exe") "Start menu shortcut opens app-$Version ($target)"
  Expect (Test-Path (Join-Path $InstallDir "Uninstall.exe")) "uninstaller present"
  Expect (Test-Path (Join-Path $DataRoot "data")) "data folder created"
  $acl = (Get-Acl (Join-Path $DataRoot "data")).Access | ForEach-Object { $_.IdentityReference.Value }
  Expect (-not ($acl -match "\\Users$|Everyone|Authenticated Users")) "data folder not readable by all users"
}

# ------------------------------------------------------------------------------------------------ run
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw "Run as Administrator."
}
if (Get-Service -Name "InvoiceParserApi" -ErrorAction SilentlyContinue) {
  throw "Invoice Parser is already installed here. Run this test only on a disposable machine."
}
$Installer = (Resolve-Path $Installer).Path
$Started = Get-Date
$Version = if ((Split-Path -Leaf $Installer) -match '^InvoiceParser-Server-Setup-(.+)\.exe$') { $Matches[1] } else { "" }

try {
  Step "Silent install with a licence key"
  $code = Invoke-Setup $Installer @("/S", "/LICENSESERVER=$TestLicenseServer", "/LICENSEKEY=$DummyKey")
  Expect ($code -eq 0) "installer exit code 0 ($code)"
  Test-Installed "fresh install"
  Test-UpdateTask "fresh install"

  Step "Settings (fresh install)"
  $envValues = Get-EnvValues
  Expect ($Version -and $envValues["IP_APP_VERSION"] -eq $Version) "IP_APP_VERSION=$($envValues["IP_APP_VERSION"]) in service.env (installer $Version)"
  Expect ($envValues["IP_LICENSE_SERVER_URL"] -eq $TestLicenseServer) "licence server from /LICENSESERVER= ($($envValues["IP_LICENSE_SERVER_URL"]))"
  Expect (-not $envValues.ContainsKey("IP_ALLOW_UNSIGNED_UPDATES")) "unsigned updates not allowed by default"
  $agentXml = Get-Content -Raw (Join-Path $InstallDir "services\InvoiceParserLicense.xml")
  Expect ($agentXml -match [regex]::Escape("name=`"IP_APP_VERSION`" value=`"$Version`"")) "license agent gets IP_APP_VERSION"
  Expect ($agentXml -match [regex]::Escape("value=`"$TestLicenseServer`"")) "license agent gets the licence server"

  Step "Licence activation queued for the license agent"
  # The agent consumes the request within seconds and answers in license\results; either proves the queue works
  # and that the agent could read the file.
  $lic = Join-Path $DataRoot "data\license"
  $deadline = (Get-Date).AddSeconds(90)
  $answered = $false
  do {
    $pending = @(Get-ChildItem (Join-Path $lic "requests") -Filter "*.json" -File -ErrorAction SilentlyContinue)
    $results = @(Get-ChildItem (Join-Path $lic "results") -Filter "*.json" -File -ErrorAction SilentlyContinue)
    if ($pending.Count -eq 0 -and $results.Count -gt 0) { $answered = $true; break }
    Start-Sleep -Seconds 3
  } while ((Get-Date) -lt $deadline)
  Expect $answered "the license agent read the activation request and answered (requests: $($pending.Count), results: $($results.Count))"
  foreach ($r in $results) { Write-Host "  agent answer: $(Get-Content -Raw $r.FullName)" }
  Test-KeyNotStored "fresh install"

  Step "Marker file in the data folder (must survive upgrade and uninstall)"
  $marker = Join-Path $DataRoot "data\smoke-test-marker.txt"
  Set-Content -Path $marker -Value "smoke test $(Get-Date -Format o)"
  Expect (Test-Path $marker) "marker written"

  Step "Upgrade in place (same installer again, /ALLOWUNSIGNEDUPDATES)"
  # Desktop app folders of older versions: the one being replaced (registry AppDir, it may still be open) is
  # kept, older ones are removed.
  $regPath = "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\InvoiceParser"
  foreach ($old in @("app-0.0.1", "app-0.0.2")) {
    New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir $old) | Out-Null
    Set-Content -Path (Join-Path $InstallDir "$old\Invoice Parser.exe") -Value "old"
  }
  Set-ItemProperty -Path $regPath -Name AppDir -Value "app-0.0.2"
  $code = Invoke-Setup $Installer @("/S", "/ALLOWUNSIGNEDUPDATES")
  Expect ($code -eq 0) "upgrade exit code 0 ($code)"
  Expect (-not (Test-Path (Join-Path $InstallDir "app-0.0.1"))) "an older desktop app folder is removed"
  Expect (Test-Path (Join-Path $InstallDir "app-0.0.2\Invoice Parser.exe")) "the replaced version's folder is kept (it may be open)"
  Remove-Item -Recurse -Force (Join-Path $InstallDir "app-0.0.2") -ErrorAction SilentlyContinue
  Expect (Test-Path (Join-Path $InstallDir "server.previous")) "previous server build kept for rollback"
  Test-Installed "after upgrade"
  Test-UpdateTask "after upgrade"
  Expect (Test-Path $marker) "data kept across upgrade"
  $envValues = Get-EnvValues
  Expect ($envValues["IP_LICENSE_SERVER_URL"] -eq $TestLicenseServer) "licence server kept across upgrade ($($envValues["IP_LICENSE_SERVER_URL"]))"
  Expect ($envValues["IP_RETENTION_DAYS"] -eq "0") "other settings kept across upgrade"
  Expect ($envValues["IP_APP_VERSION"] -eq $Version) "IP_APP_VERSION still $Version"
  Expect ($envValues["IP_ALLOW_UNSIGNED_UPDATES"] -eq "1") "/ALLOWUNSIGNEDUPDATES sets IP_ALLOW_UNSIGNED_UPDATES=1"

  Step "Install update from the app (the ApplyUpdate task with a verified installer)"
  # What the license agent and the API would have done: the installer in updates\, the agent's record of it,
  # the request. The agent is stopped meanwhile so that it does not rewrite its status file.
  Stop-Service InvoiceParserLicense -Force
  $updFile = "$Version-$(Split-Path -Leaf $Installer)"
  Copy-Item $Installer (Join-Path $DataRoot "updates\$updFile") -Force
  $sha = (Get-FileHash $Installer -Algorithm SHA256).Hash.ToLower()
  $size = (Get-Item $Installer).Length
  $statusPath = Join-Path $DataRoot "data\license\status.json"
  $agentStatus = if (Test-Path $statusPath) { Get-Content -Raw $statusPath | ConvertFrom-Json } else { [pscustomobject]@{} }
  $agentStatus | Add-Member -Force -NotePropertyName update -NotePropertyValue ([pscustomobject]@{
    version = $Version; file = $updFile; sha256 = $sha; size = $size; sha256_verified = $true; included = $true })
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [System.IO.File]::WriteAllText($statusPath, ($agentStatus | ConvertTo-Json -Depth 6), $utf8)
  $updDir = Join-Path $DataRoot "data\update"
  New-Item -ItemType Directory -Force -Path $updDir | Out-Null
  Remove-Item (Join-Path $updDir "apply-result.json") -ErrorAction SilentlyContinue
  [System.IO.File]::WriteAllText((Join-Path $updDir "apply-request.json"), (@{
    version = $Version; file = $updFile; sha256 = $sha; size = $size; requested_at = (Get-Date).ToUniversalTime().ToString("o")
  } | ConvertTo-Json), $utf8)
  Start-ScheduledTask -TaskPath "\InvoiceParser\" -TaskName "ApplyUpdate"
  $deadline = (Get-Date).AddSeconds(900)
  $applied = $null
  do {
    Start-Sleep -Seconds 5
    $applied = Get-Content -Raw (Join-Path $updDir "apply-result.json") -ErrorAction SilentlyContinue | ConvertFrom-Json
  } while ((Get-Date) -lt $deadline -and (-not $applied -or $applied.status -eq "running"))
  Expect ($null -ne $applied -and $applied.status -eq "installed") "update installed by the task ($($applied.status): $($applied.message))"
  Expect (-not (Test-Path (Join-Path $updDir "apply-request.json"))) "request file deleted by the task"
  $log = Join-Path $DataRoot "logs\apply-update.log"
  if (Test-Path $log) { Write-Host "----- apply-update.log"; Get-Content $log -Tail 20 }
  Test-Installed "after Install update"
  Test-UpdateTask "after Install update"
  Expect (Test-Path $marker) "data kept across Install update"
  Test-KeyNotStored "after upgrades"
} catch {
  Fail "unexpected error: $($_.Exception.Message)"
} finally {
  if ($failures.Count) { Show-Logs; Show-ApiStartup }
  Step "Silent uninstall (keeps data by default)"
  $uninstaller = Join-Path $InstallDir "Uninstall.exe"
  if (Test-Path $uninstaller) {
    # _?= runs the uninstaller in place so this script can wait for it
    $code = Invoke-Setup $uninstaller @("/S", "_?=$InstallDir")
    Expect ($code -eq 0) "uninstaller exit code 0 ($code)"
    foreach ($svc in $Services) {
      Expect ($null -eq (Get-Service -Name $svc -ErrorAction SilentlyContinue)) "$svc removed"
    }
    Expect (@(Get-NetFirewallRule -Group "Invoice Parser" -ErrorAction SilentlyContinue).Count -eq 0) "firewall rules removed"
    Expect ($null -eq (Get-ScheduledTask -TaskPath "\InvoiceParser\" -TaskName "ApplyUpdate" -ErrorAction SilentlyContinue)) "update task removed"
    Expect (-not (Test-Path (Join-Path $InstallDir "server"))) "program files removed"
    Expect (Test-Path (Join-Path $DataRoot "data\smoke-test-marker.txt")) "firm data kept after uninstall"
  } else {
    Fail "uninstaller not found"
  }
}

Write-Host ""
if ($failures.Count) {
  Write-Host "$($failures.Count) check(s) failed:" -ForegroundColor Red
  $failures | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
  exit 1
}
Write-Host "Installer smoke test passed." -ForegroundColor Green
