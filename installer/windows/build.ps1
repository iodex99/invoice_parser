<#
.SYNOPSIS
  Builds the Windows server installer: Python server bundle, desktop app, service wrappers, SBOMs and notices.

.EXAMPLE
  pwsh installer/windows/build.ps1 -Version 0.1.0 -LicenseServerUrl https://licensing.example.com

.NOTES
  Code signing runs only when SIGN_PFX_PATH and SIGN_PFX_PASSWORD are set (Authenticode certificate of Off Manual).
  Without them the installer is unsigned and must not be shipped to customers (see docs/RELEASE_CHECKLIST.md).
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string] $Version,
  [string] $LicenseServerUrl = "",
  [switch] $SkipDesktop
)
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest
$Version = $Version.TrimStart("v")
$FileVersion = ($Version -replace "[^0-9.].*$", "")  # Windows version resources need X.Y.Z
if ($FileVersion -notmatch "^\d+\.\d+\.\d+$") { throw "Version must start with X.Y.Z (got $Version)" }
$Root = Resolve-Path (Join-Path $PSScriptRoot "..\..")
Set-Location $Root
$Build = Join-Path $Root "build"
$Stage = Join-Path $Build "stage"

# WinSW v2.12.0 (MIT), official release asset; SHA-256 recorded 2026-12-07.
$WinSwUrl = "https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe"
$WinSwSha256 = "05b82d46ad331cc16bdc00de5c6332c1ef818df8ceefcd49c726553209b3a0da"

function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Check($what) { if ($LASTEXITCODE -ne 0) { throw "$what failed (exit $LASTEXITCODE)" } }

if (Test-Path $Stage) { Remove-Item -Recurse -Force $Stage }
New-Item -ItemType Directory -Force -Path $Stage, (Join-Path $Stage "services"), (Join-Path $Stage "scripts") | Out-Null

Step "Python environment"
uv sync --frozen --all-packages --group build; Check "uv sync"

Step "OCR models (SHA-256 verified)"
uv run python scripts/fetch_models.py; Check "fetch_models"

Step "Third-party notices"
uv run python scripts/generate_notices.py; Check "generate_notices"

Step "Server bundle (PyInstaller)"
uv run pyinstaller --noconfirm --clean --distpath (Join-Path $Build "dist") --workpath (Join-Path $Build "work") installer/windows/invoice_parser.spec
Check "pyinstaller"
$server = Join-Path $Build "dist\server"
& (Join-Path $server "invoice-parser-admin.exe") check --ocr; Check "bundle self-check"
Copy-Item -Recurse $server (Join-Path $Stage "server")

Step "Service wrappers (WinSW)"
$winsw = Join-Path $Build "WinSW-x64.exe"
if (-not (Test-Path $winsw) -or (Get-FileHash $winsw -Algorithm SHA256).Hash.ToLower() -ne $WinSwSha256) {
  Invoke-WebRequest -Uri $WinSwUrl -OutFile $winsw -UseBasicParsing
}
$got = (Get-FileHash $winsw -Algorithm SHA256).Hash.ToLower()
if ($got -ne $WinSwSha256) { Remove-Item $winsw; throw "WinSW download does not match the pinned SHA-256 ($got)" }
foreach ($svc in @("InvoiceParserApi", "InvoiceParserWorker", "InvoiceParserLicense")) {
  Copy-Item $winsw (Join-Path $Stage "services\$svc.exe")
  Copy-Item (Join-Path $PSScriptRoot "services\$svc.xml") (Join-Path $Stage "services\$svc.xml")
}
Copy-Item (Join-Path $PSScriptRoot "scripts\*.ps1") (Join-Path $Stage "scripts")

if (-not $SkipDesktop) {
  Step "Desktop app (Electron)"
  pnpm install --frozen-lockfile; Check "pnpm install"
  # the release version, as the server reports it, so a running app can tell that the server was updated
  pnpm --filter "./apps/desktop" exec electron-vite build; Check "desktop build"
  pnpm --filter "./apps/desktop" exec electron-builder --config electron-builder.yml --win --x64 --publish never "-c.extraMetadata.version=$Version"
  Check "desktop package"
  $unpacked = Get-ChildItem -Path (Join-Path $Root "apps\desktop\release") -Directory -Filter "win-unpacked" -Recurse | Select-Object -First 1
  if (-not $unpacked) { throw "Desktop build output (win-unpacked) not found" }
  Copy-Item -Recurse $unpacked.FullName (Join-Path $Stage "desktop")
} else {
  New-Item -ItemType Directory -Force (Join-Path $Stage "desktop") | Out-Null
}

Step "SBOMs (CycloneDX)"
uv run cyclonedx-py environment --of JSON -o (Join-Path $Build "sbom-python.cdx.json") .venv; Check "python SBOM"
if (-not $SkipDesktop) {
  # desktop runtime dependencies + Electron; fails rather than writing an empty SBOM
  node (Join-Path $Root "scripts\sbom-desktop.mjs") (Join-Path $Build "sbom-node.cdx.json"); Check "desktop SBOM"
}

function Sign-File($path) {
  if (-not $env:SIGN_PFX_PATH) { return }
  $signtool = Get-ChildItem "${env:ProgramFiles(x86)}\Windows Kits\10\bin" -Recurse -Filter signtool.exe |
    Where-Object { $_.FullName -match "x64" } | Select-Object -Last 1
  & $signtool.FullName sign /f $env:SIGN_PFX_PATH /p $env:SIGN_PFX_PASSWORD /fd SHA256 /td SHA256 `
    /tr "http://timestamp.digicert.com" /d "Invoice Parser" $path
  Check "signtool $path"
}
if ($env:SIGN_PFX_PATH) {
  Step "Code signing"
  Get-ChildItem (Join-Path $Stage "server") -Filter "invoice-parser-*.exe" | ForEach-Object { Sign-File $_.FullName }
  Get-ChildItem (Join-Path $Stage "desktop") -Filter "*.exe" | ForEach-Object { Sign-File $_.FullName }
} else {
  Write-Warning "SIGN_PFX_PATH not set: building UNSIGNED binaries (internal testing only)."
}

Step "Installer (NSIS)"
$makensis = (Get-Command makensis -ErrorAction SilentlyContinue)
if (-not $makensis) { $makensis = Get-Item "${env:ProgramFiles(x86)}\NSIS\makensis.exe" }
& $makensis /V2 "/DVERSION=$Version" "/DFILEVERSION=$FileVersion" "/DLICENSE_SERVER_URL=$LicenseServerUrl" (Join-Path $PSScriptRoot "InvoiceParser.nsi")
Check "makensis"
$setup = Join-Path $Build "InvoiceParser-Server-Setup-$Version.exe"
Sign-File $setup

Step "Checksums"
$sums = Get-ChildItem $Build -File | Where-Object { $_.Name -match "\.(exe|json)$" } |
  ForEach-Object { "{0}  {1}" -f (Get-FileHash $_.FullName -Algorithm SHA256).Hash.ToLower(), $_.Name }
Set-Content -Path (Join-Path $Build "SHA256SUMS.txt") -Value $sums -Encoding ASCII
Write-Host "`nBuilt $setup"
