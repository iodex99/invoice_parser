<#
.SYNOPSIS
  Installs an update the license agent has downloaded and verified. Run by the scheduled task
  \InvoiceParser\ApplyUpdate (as SYSTEM), which the local API starts when a Firm Admin clicks *Install update*.

.DESCRIPTION
  Contract with the local API (do not change one side without the other):

    request  <DataDir>\update\apply-request.json
             {"version", "file", "sha256", "size", "requested_at"}       written by the API
    result   <DataDir>\update\apply-result.json
             {"version", "status": "running"|"installed"|"failed", "step", "message", "finished_at"}   written here
             step, while running: "checking" (the file is checked), then "installing" (the installer runs: it
             backs up the data, stops the services, installs and starts them again, so the API is unreachable
             for part of it). The desktop app shows these as the steps of its progress bar.

  DataDir is IP_DATA_DIR from service.env (default %ProgramData%\InvoiceParser\data). The installer must be
  %ProgramData%\InvoiceParser\updates\<file>. Before anything runs, this script:

    * rejects a file name with a path separator, "..", a drive or stream colon, or anything but [A-Za-z0-9._-];
    * requires version, file, sha256 and size to equal what the license agent recorded in
      <DataDir>\license\status.json ("update" entry, with "sha256_verified": true and "included": true);
    * copies the file into a folder only Administrators and SYSTEM can write, then checks the copy's size and
      SHA-256 against the request and requires a valid Authenticode signature (Get-AuthenticodeSignature Status
      'Valid'), unless service.env has IP_ALLOW_UNSIGNED_UPDATES=1 (test builds). When the installed server is
      itself signed, the update must be signed by the same publisher (certificate subject);
    * runs the copy silently (/S). The installer finds the existing installation in the registry and keeps
      service.env (licence server, database, workers), the data and the previous build for rollback.

  It never uses the network. It logs to %ProgramData%\InvoiceParser\logs\apply-update.log and deletes the request
  file when it is done, whatever the outcome.

  -Root and -InstallerRunner exist for installer/windows/tests/test-apply-update.ps1 only. The scheduled task
  passes neither, and the local API cannot change the task's arguments (it may run the task, not modify it).
#>
[CmdletBinding()]
param(
  [string] $Root = (Join-Path $env:ProgramData "InvoiceParser"),
  # Test hook: a .ps1 run instead of the installer, as  -File <runner> -Installer <copy> -Arguments /S
  [string] $InstallerRunner = ""
)
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$Utf8 = New-Object System.Text.UTF8Encoding($false)  # no BOM: Python's json.loads rejects one
$LogDir = Join-Path $Root "logs"
$LogFile = Join-Path $LogDir "apply-update.log"
$ConfigFile = Join-Path $Root "config\service.env"
$UpdatesDir = Join-Path $Root "updates"
$StagingDir = Join-Path $Root "update-staging"
$InstallDir = Split-Path -Parent $PSScriptRoot  # <InstallDir>\scripts\apply-update.ps1

function Write-Log([string] $msg) {
  if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null }
  $line = "{0} {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg
  [System.IO.File]::AppendAllText($LogFile, $line + [Environment]::NewLine, $Utf8)
}

function Read-ServiceEnv([string] $path) {
  $values = @{}
  if (Test-Path $path) {
    foreach ($raw in [System.IO.File]::ReadAllLines($path)) {
      $line = $raw.Trim([char]0xFEFF, " ", "`t")
      if ($line -match '^(IP_[A-Z0-9_]+)\s*=\s*(.*)$') { $values[$Matches[1]] = $Matches[2].Trim() }
    }
  }
  return $values
}

function Write-JsonAtomic([string] $path, $object) {
  $dir = Split-Path -Parent $path
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
  $tmp = Join-Path $dir (".{0}.{1}.tmp" -f (Split-Path -Leaf $path), [Guid]::NewGuid().ToString("N").Substring(0, 8))
  [System.IO.File]::WriteAllText($tmp, ($object | ConvertTo-Json -Compress -Depth 4), $Utf8)
  if (Test-Path $path) { [System.IO.File]::Replace($tmp, $path, [NullString]::Value) } else { [System.IO.File]::Move($tmp, $path) }
}

function Read-JsonFile([string] $path) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
  try { return ([System.IO.File]::ReadAllText($path) | ConvertFrom-Json) } catch { return $null }
}

function Get-Field($object, [string] $name) {
  if ($null -eq $object) { return $null }
  $p = $object.PSObject.Properties[$name]
  if ($null -eq $p) { return $null }
  return $p.Value
}

function Test-SafeFileName([string] $name) {
  if ([string]::IsNullOrWhiteSpace($name)) { return $false }
  if ($name.Contains("/") -or $name.Contains("\") -or $name.Contains("..") -or $name.Contains(":")) { return $false }
  if ($name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]{0,150}$') { return $false }
  return $name.EndsWith(".exe", [StringComparison]::OrdinalIgnoreCase)
}

function Get-Sha256([string] $path) { return (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }

function Get-SignerSubject([string] $path) {
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
  $sig = Get-AuthenticodeSignature -LiteralPath $path
  if ($sig.Status -ne "Valid" -or $null -eq $sig.SignerCertificate) { return $null }
  return $sig.SignerCertificate.Subject
}

# --------------------------------------------------------------------------------------------- start
$settings = Read-ServiceEnv $ConfigFile
$DataDir = if ($settings.ContainsKey("IP_DATA_DIR") -and $settings["IP_DATA_DIR"]) { $settings["IP_DATA_DIR"] } else { Join-Path $Root "data" }
$UpdateDir = Join-Path $DataDir "update"
$RequestFile = Join-Path $UpdateDir "apply-request.json"
$ResultFile = Join-Path $UpdateDir "apply-result.json"
$StatusFile = Join-Path $DataDir "license\status.json"
$AllowUnsigned = $settings.ContainsKey("IP_ALLOW_UNSIGNED_UPDATES") -and $settings["IP_ALLOW_UNSIGNED_UPDATES"] -eq "1"

$version = ""
$status = "failed"
$message = ""
$exitCode = 1
try {
  Write-Log "---- apply-update started (data folder $DataDir)"
  $req = Read-JsonFile $RequestFile
  if ($null -eq $req) { throw "No readable update request was found ($RequestFile)." }
  $version = [string](Get-Field $req "version")
  $file = [string](Get-Field $req "file")
  $sha256 = ([string](Get-Field $req "sha256")).ToLowerInvariant()
  $sizeRaw = Get-Field $req "size"
  Write-JsonAtomic $ResultFile ([ordered]@{ version = $version; status = "running"; step = "checking"; message = "Checking the update file."; finished_at = $null })
  Write-Log "request: version '$version', file '$file', sha256 $sha256, size $sizeRaw"

  if ($version -notmatch '^\d+\.\d+\.\d+([-+][0-9A-Za-z.+-]{1,64})?$') { throw "The update request has an invalid version." }
  if (-not (Test-SafeFileName $file)) { throw "The update request names an invalid file; only a plain .exe file name in the updates folder is accepted." }
  if ($sha256 -notmatch '^[0-9a-f]{64}$') { throw "The update request has an invalid SHA-256." }
  [long] $size = 0
  if (-not [long]::TryParse([string]$sizeRaw, [ref] $size) -or $size -le 0) { throw "The update request has an invalid size." }

  # The license agent's record of what it downloaded and verified against the signed release manifest.
  $agent = Read-JsonFile $StatusFile
  $upd = Get-Field $agent "update"
  if ($null -eq $upd) { throw "The license agent has not recorded a downloaded update." }
  [long] $agentSize = -1
  [void][long]::TryParse([string](Get-Field $upd "size"), [ref] $agentSize)
  $agentSha = ([string](Get-Field $upd "sha256")).ToLowerInvariant()
  if ([string](Get-Field $upd "version") -ne $version -or [string](Get-Field $upd "file") -cne $file -or
      $agentSha -ne $sha256 -or $agentSize -ne $size) {
    throw "The update request does not match the update the license agent downloaded."
  }
  if ((Get-Field $upd "sha256_verified") -ne $true) { throw "The license agent has not verified this update's SHA-256." }
  if ((Get-Field $upd "included") -ne $true) { throw "This update is not included in the firm's licence." }

  $source = Join-Path $UpdatesDir $file
  $resolvedDir = [System.IO.Path]::GetFullPath($UpdatesDir).TrimEnd("\")
  if ([System.IO.Path]::GetDirectoryName([System.IO.Path]::GetFullPath($source)) -ne $resolvedDir) { throw "The update file is outside the updates folder." }
  if (-not (Test-Path -LiteralPath $source -PathType Leaf)) { throw "The update file $file is not in $UpdatesDir." }
  if ((Get-Item -LiteralPath $source).Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "The update file is a link; it was not used." }

  # Work on a private copy: the updates folder is writable by the license agent, the staging folder is not.
  if (Test-Path $StagingDir) { Remove-Item -LiteralPath $StagingDir -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $StagingDir | Out-Null
  $copy = Join-Path $StagingDir $file
  Copy-Item -LiteralPath $source -Destination $copy -Force

  $gotSize = (Get-Item -LiteralPath $copy).Length
  if ($gotSize -ne $size) { throw "The update file's size ($gotSize bytes) does not match the request ($size bytes)." }
  $gotSha = Get-Sha256 $copy
  if ($gotSha -ne $sha256) { throw "The update file's SHA-256 does not match the request and the license agent's record." }
  Write-Log "size and SHA-256 match"

  $sig = Get-AuthenticodeSignature -LiteralPath $copy
  Write-Log "Authenticode: $($sig.Status)"
  if ($sig.Status -ne "Valid") {
    if (-not $AllowUnsigned) {
      throw "The update file does not have a valid Authenticode signature ($($sig.Status)). It was not installed."
    }
    Write-Log "IP_ALLOW_UNSIGNED_UPDATES=1 in service.env: installing without a valid signature (test build)"
  } else {
    $installed = Get-SignerSubject (Join-Path $InstallDir "server\invoice-parser-api.exe")
    if ($installed -and $sig.SignerCertificate.Subject -ne $installed) {
      throw "The update is signed by '$($sig.SignerCertificate.Subject)', not by the publisher of the installed version. It was not installed."
    }
    Write-Log "signed by $($sig.SignerCertificate.Subject)"
  }

  # Silent upgrade. The installer reads the existing installation from the registry and keeps service.env.
  Write-JsonAtomic $ResultFile ([ordered]@{ version = $version; status = "running"; step = "installing"; message = "Backing up and installing."; finished_at = $null })
  Write-Log "running the installer silently"
  if ($InstallerRunner) {
    & powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $InstallerRunner -Installer $copy -Arguments "/S"
    $exitCode = $LASTEXITCODE
  } else {
    $p = Start-Process -FilePath $copy -ArgumentList "/S" -Wait -PassThru
    $exitCode = $p.ExitCode
  }
  Write-Log "installer exit code $exitCode"
  if ($exitCode -eq 0) {
    $status = "installed"
    $message = "Version $version was installed."
  } else {
    $message = "The installer stopped with exit code $exitCode. See the logs in $LogDir. If the app does not work, " +
      "run scripts\rollback.ps1 to return to the previous version."
  }
} catch {
  $status = "failed"
  $message = $_.Exception.Message
  Write-Log "FAILED: $message"
} finally {
  try {
    Write-JsonAtomic $ResultFile ([ordered]@{
      version = $version; status = $status; step = $null; message = $message
      finished_at = (Get-Date).ToUniversalTime().ToString("yyyy-MM-dd'T'HH:mm:ss'Z'")
    })
  } catch { Write-Log "could not write the result file: $($_.Exception.Message)" }
  if (Test-Path -LiteralPath $RequestFile) { Remove-Item -LiteralPath $RequestFile -Force -ErrorAction SilentlyContinue }
  if (Test-Path $StagingDir) { Remove-Item -LiteralPath $StagingDir -Recurse -Force -ErrorAction SilentlyContinue }
  Write-Log "---- apply-update finished: $status"
}
if ($status -eq "installed") { exit 0 } else { exit 1 }
