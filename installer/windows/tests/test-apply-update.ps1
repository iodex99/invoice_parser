<#
.SYNOPSIS
  Tests scripts\apply-update.ps1 and scripts\queue-activation.ps1 against temporary folders. Needs no elevation,
  installs nothing, registers nothing and uses no network.

  apply-update.ps1 runs with -Root <temp> and -InstallerRunner <fake runner>, so no installer is started: the fake
  runner records that it was called and exits with the code the test asks for. The dummy "installer" is random
  bytes, so Get-AuthenticodeSignature does not report it Valid; the success path uses IP_ALLOW_UNSIGNED_UPDATES=1. A valid
  signature is not tested here (it needs a trusted code-signing certificate).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File installer\windows\tests\test-apply-update.ps1
#>
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$Scripts = Join-Path (Split-Path -Parent $PSScriptRoot) "scripts"
$Apply = Join-Path $Scripts "apply-update.ps1"
$Queue = Join-Path $Scripts "queue-activation.ps1"
$Base = Join-Path ([System.IO.Path]::GetTempPath()) ("ip-apply-update-test-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$script:passed = 0
$script:failed = [System.Collections.Generic.List[string]]::new()

function Check([bool] $cond, [string] $what) {
  if ($cond) { $script:passed++; Write-Host "  ok   $what" -ForegroundColor Green }
  else { $script:failed.Add($what); Write-Host "  FAIL $what" -ForegroundColor Red }
}

function Write-Json([string] $path, $obj) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $path) | Out-Null
  [System.IO.File]::WriteAllText($path, ($obj | ConvertTo-Json -Depth 4), $Utf8)
}

function Sha256Hex([byte[]] $bytes) {
  $h = [System.Security.Cryptography.SHA256]::Create()
  try { return (-join ($h.ComputeHash($bytes) | ForEach-Object { $_.ToString("x2") })) } finally { $h.Dispose() }
}

# The fake installer runner: records its arguments and the progress report it sees, exits with IP_TEST_RUNNER_EXIT.
New-Item -ItemType Directory -Force -Path $Base | Out-Null
$Runner = Join-Path $Base "fake-runner.ps1"
[System.IO.File]::WriteAllText($Runner, @'
param([string] $Installer, [string] $Arguments)
$exists = Test-Path -LiteralPath $Installer
$seen = if (Test-Path -LiteralPath $env:IP_TEST_RESULT_FILE) { [System.IO.File]::ReadAllText($env:IP_TEST_RESULT_FILE) } else { "" }
Set-Content -Path $env:IP_TEST_RUNNER_MARKER -Value "installer=$Installer`r`nargs=$Arguments`r`nexists=$exists`r`nresult=$seen"
exit [int]$env:IP_TEST_RUNNER_EXIT
'@, $Utf8)

<#
  Builds a fake installation root and runs apply-update.ps1 on it.
  -FileName: name in the request and the agent status; -FileBytes: content in updates\
  -RequestSha / -StatusSha: override the SHA-256 in the request / the agent's status (default: the real one)
#>
function Invoke-Case {
  param(
    [string] $Name,
    [string] $FileName = "0.2.0-InvoiceParser-Server-Setup-0.2.0.exe",
    [switch] $AllowUnsigned,
    [string] $RequestSha = "",
    [string] $StatusSha = "",
    [object] $Included = $true,
    [int] $RunnerExit = 0,
    [switch] $NoRequest
  )
  $root = Join-Path $Base $Name
  $data = Join-Path $root "data"
  New-Item -ItemType Directory -Force -Path (Join-Path $root "config"), (Join-Path $root "updates"), (Join-Path $root "logs") | Out-Null
  $envLines = @("# test service.env", "IP_DATA_DIR=$data", "IP_APP_VERSION=0.1.0")
  if ($AllowUnsigned) { $envLines += "IP_ALLOW_UNSIGNED_UPDATES=1" }
  [System.IO.File]::WriteAllLines((Join-Path $root "config\service.env"), [string[]]$envLines, $Utf8)

  $bytes = New-Object byte[] 4096
  (New-Object System.Random 42).NextBytes($bytes)
  $real = Sha256Hex $bytes
  $safeName = $FileName -replace '[\\/:]', '_' -replace '\.\.', '_'
  [System.IO.File]::WriteAllBytes((Join-Path $root "updates\$safeName"), $bytes)
  $reqSha = if ($RequestSha) { $RequestSha } else { $real }
  $stSha = if ($StatusSha) { $StatusSha } else { $reqSha }

  Write-Json (Join-Path $data "license\status.json") ([ordered]@{
    server_configured = $true
    update = [ordered]@{ version = "0.2.0"; file = $FileName; sha256 = $stSha; size = $bytes.Length
                         sha256_verified = $true; included = $Included; authenticode = "unsigned" }
  })
  $request = Join-Path $data "update\apply-request.json"
  if (-not $NoRequest) {
    Write-Json $request ([ordered]@{ version = "0.2.0"; file = $FileName; sha256 = $reqSha; size = $bytes.Length
                                     requested_at = "2026-12-16T10:00:00Z" })
  }

  $marker = Join-Path $root "runner-called.txt"
  $env:IP_TEST_RUNNER_MARKER = $marker
  $env:IP_TEST_RUNNER_EXIT = "$RunnerExit"
  $env:IP_TEST_RESULT_FILE = Join-Path $data "update\apply-result.json"
  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Apply -Root $root -InstallerRunner $Runner | Out-Null
  $code = $LASTEXITCODE
  $resultPath = Join-Path $data "update\apply-result.json"
  $raw = if (Test-Path $resultPath) { [System.IO.File]::ReadAllBytes($resultPath) } else { $null }
  $result = if ($raw) { [System.Text.Encoding]::UTF8.GetString($raw) | ConvertFrom-Json } else { $null }
  return [pscustomobject]@{
    Code = $code; Result = $result; Raw = $raw
    RunnerCalled = (Test-Path $marker)
    RunnerLog = if (Test-Path $marker) { Get-Content -Raw $marker } else { "" }
    RequestLeft = (Test-Path $request)
    Log = if (Test-Path (Join-Path $root "logs\apply-update.log")) { Get-Content -Raw (Join-Path $root "logs\apply-update.log") } else { "" }
    StagingLeft = (Test-Path (Join-Path $root "update-staging"))
  }
}

try {
  Write-Host "`n== good file, unsigned allowed by IP_ALLOW_UNSIGNED_UPDATES=1"
  $r = Invoke-Case -Name "good" -AllowUnsigned
  Check ($r.Code -eq 0) "exit code 0 ($($r.Code))"
  Check ($null -ne $r.Result -and $r.Result.status -eq "installed") "result status installed ($($r.Result.status): $($r.Result.message))"
  Check ($r.Result.version -eq "0.2.0") "result names the version"
  Check ($r.Result.finished_at -match '^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$') "finished_at is UTC ISO 8601 ($($r.Result.finished_at))"
  Check ($r.RunnerCalled) "installer runner called"
  Check ($r.RunnerLog -match "args=/S") "installer run with /S"
  Check ($r.RunnerLog -match '"status":"running"' -and $r.RunnerLog -match '"step":"installing"') "while the installer runs, the report says running, step installing"
  Check ($null -eq $r.Result.step) "the final report has no step ($($r.Result.step))"
  Check ($r.RunnerLog -match "update-staging" -and $r.RunnerLog -match "exists=True") "the verified private copy is run, not the file in updates\"
  Check (-not $r.RequestLeft) "request file deleted"
  Check (-not $r.StagingLeft) "staging copy removed"
  Check ($r.Raw[0] -ne 0xEF) "result JSON has no BOM"
  Check ($r.Log -match "installer exit code 0") "log records the exit code"

  Write-Host "`n== hash mismatch (request and agent agree, the file differs)"
  $r = Invoke-Case -Name "hash" -AllowUnsigned -RequestSha ("ab" * 32)
  Check ($r.Code -ne 0) "non-zero exit code ($($r.Code))"
  Check ($r.Result.status -eq "failed") "result status failed"
  Check ($r.Result.message -match "SHA-256") "message names the SHA-256 ($($r.Result.message))"
  Check (-not $r.RunnerCalled) "installer runner NOT called"
  Check (-not $r.RequestLeft) "request file deleted"

  Write-Host "`n== request differs from the license agent's record"
  $r = Invoke-Case -Name "agent" -AllowUnsigned -StatusSha ("cd" * 32)
  Check ($r.Result.status -eq "failed" -and $r.Result.message -match "license agent") "failed: $($r.Result.message)"
  Check (-not $r.RunnerCalled) "installer runner NOT called"

  Write-Host "`n== update not included in the licence"
  $r = Invoke-Case -Name "included" -AllowUnsigned -Included $false
  Check ($r.Result.status -eq "failed" -and $r.Result.message -match "not included") "failed: $($r.Result.message)"
  Check (-not $r.RunnerCalled) "installer runner NOT called"

  $i = 0
  foreach ($bad in @("..\evil.exe", "../evil.exe", "sub\evil.exe", "C:evil.exe", "evil.exe:stream", "..evil.exe", "evil.msi")) {
    $i++
    Write-Host "`n== path traversal / bad file name: $bad"
    $r = Invoke-Case -Name "bad$i" -AllowUnsigned -FileName $bad
    Check ($r.Result.status -eq "failed" -and $r.Result.message -match "invalid file") "rejected: $($r.Result.message)"
    Check (-not $r.RunnerCalled) "installer runner NOT called"
    Check (-not $r.RequestLeft) "request file deleted"
  }

  Write-Host "`n== unsigned without IP_ALLOW_UNSIGNED_UPDATES"
  $r = Invoke-Case -Name "unsigned"
  Check ($r.Result.status -eq "failed" -and $r.Result.message -match "Authenticode") "rejected: $($r.Result.message)"
  Check (-not $r.RunnerCalled) "installer runner NOT called"

  Write-Host "`n== installer fails (exit code 3)"
  $r = Invoke-Case -Name "exit3" -AllowUnsigned -RunnerExit 3
  Check ($r.RunnerCalled) "installer runner called"
  Check ($r.Result.status -eq "failed" -and $r.Result.message -match "exit code 3") "failed: $($r.Result.message)"
  Check ($r.Code -ne 0) "non-zero exit code"

  Write-Host "`n== no request file"
  $r = Invoke-Case -Name "norequest" -AllowUnsigned -NoRequest
  Check ($r.Result.status -eq "failed") "result status failed ($($r.Result.message))"
  Check (-not $r.RunnerCalled) "installer runner NOT called"

  # ------------------------------------------------------------------------------------------- queue-activation
  Write-Host "`n== queue-activation: valid key (typed in lower case with spaces)"
  $qdata = Join-Path $Base "queue\data"
  $typed = " abcd-ef23-gh45-jk67 "
  $env:IP_SETUP_LICENSE_KEY = $typed
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  $out = & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Queue -DataDir $qdata -AgentAccount $me 2>&1 | Out-String
  $code = $LASTEXITCODE
  Remove-Item Env:IP_SETUP_LICENSE_KEY -ErrorAction SilentlyContinue
  $reqDir = Join-Path $qdata "license\requests"
  $files = @(Get-ChildItem -Path $reqDir -Force -File -ErrorAction SilentlyContinue)
  Check ($code -eq 0) "exit code 0 ($code)"
  Check ($files.Count -eq 1) "one file in license\requests ($($files.Count))"
  if ($files.Count -eq 1) {
    Check ($files[0].Name -match '^[0-9a-f]{16}\.json$') "file name is <16 hex>.json like LicenseStore.submit ($($files[0].Name))"
    $bytes = [System.IO.File]::ReadAllBytes($files[0].FullName)
    Check ($bytes[0] -ne 0xEF) "no BOM"
    $text = $Utf8.GetString($bytes)
    Check ($text -ceq '{"kind": "activate", "license_key": "ABCD-EF23-GH45-JK67"}') "content is the activate request ($text)"
    $acl = (Get-Acl $files[0].FullName).Access
    Check (@($acl | Where-Object { $_.IsInherited }).Count -eq 0) "no inherited permissions"
    Check (@($acl | Where-Object { $_.IdentityReference.Value -eq $me }).Count -eq 1) "agent account granted"
  }
  Check ($out -notmatch "ABCD-EF23" -and $out -notmatch "abcd-ef23") "key not printed"

  Write-Host "`n== queue-activation: malformed key"
  $qdata2 = Join-Path $Base "queue2\data"
  $env:IP_SETUP_LICENSE_KEY = "ABCD-EF23-GH45"
  & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $Queue -DataDir $qdata2 -AgentAccount $me | Out-Null
  $code = $LASTEXITCODE
  Remove-Item Env:IP_SETUP_LICENSE_KEY -ErrorAction SilentlyContinue
  Check ($code -eq 2) "exit code 2 ($code)"
  Check (@(Get-ChildItem -Path (Join-Path $qdata2 "license\requests") -Force -File -ErrorAction SilentlyContinue).Count -eq 0) "no request written"
} finally {
  Remove-Item Env:IP_TEST_RUNNER_MARKER, Env:IP_TEST_RUNNER_EXIT -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force $Base -ErrorAction SilentlyContinue
}

Write-Host ""
if ($script:failed.Count) {
  Write-Host "$($script:passed) passed, $($script:failed.Count) failed:" -ForegroundColor Red
  $script:failed | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
  exit 1
}
Write-Host "$($script:passed) checks passed." -ForegroundColor Green
