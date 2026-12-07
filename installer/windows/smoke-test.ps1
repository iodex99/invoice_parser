<#
.SYNOPSIS
  Installer smoke test: silent install, services and health, loopback-only binding, firewall rules, upgrade in
  place, silent uninstall. Data in %ProgramData%\InvoiceParser must survive the uninstall.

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
      Expect ($cim.StartName -notmatch "^(LocalSystem|\.\\Administrator)$") "$svc does not run as LocalSystem ($($cim.StartName))"
    }
  }

  Step "Health ($label)"
  $h = Wait-Health
  Expect ($null -ne $h) "GET /api/health answers within $HealthTimeoutSeconds s"
  if ($h) {
    Expect ($h.status -eq "ok") "health status is ok ($($h.status))"
    Write-Host "  version $($h.version), setup_required=$($h.setup_required), licence=$($h.license.state)"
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
  Expect (Test-Path (Join-Path $InstallDir "desktop\Invoice Parser.exe")) "desktop app installed"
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

try {
  Step "Silent install"
  $code = Invoke-Setup $Installer @("/S")
  Expect ($code -eq 0) "installer exit code 0 ($code)"
  Test-Installed "fresh install"

  Step "Marker file in the data folder (must survive upgrade and uninstall)"
  $marker = Join-Path $DataRoot "data\smoke-test-marker.txt"
  Set-Content -Path $marker -Value "smoke test $(Get-Date -Format o)"
  Expect (Test-Path $marker) "marker written"

  Step "Upgrade in place (same installer again)"
  $code = Invoke-Setup $Installer @("/S")
  Expect ($code -eq 0) "upgrade exit code 0 ($code)"
  Expect (Test-Path (Join-Path $InstallDir "server.previous")) "previous server build kept for rollback"
  Test-Installed "after upgrade"
  Expect (Test-Path $marker) "data kept across upgrade"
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
