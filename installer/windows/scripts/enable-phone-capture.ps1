<#
.SYNOPSIS
  Turns phone capture on (or off) on the Invoice Parser server. Run elevated, as an administrator.

.DESCRIPTION
  Phone capture lets staff photograph paper invoices with a phone on the office Wi-Fi. The phone opens a page
  served by this server on its office-network address; nothing goes through the internet. See
  docs/PHONE_CAPTURE.md.

  This script:
    * writes IP_CAPTURE_HOST (and the port and certificate, if given) into service.env;
    * adds one inbound firewall rule: TCP <Port> on <Address>, from the local subnet only, on private and domain
      networks only, for the InvoiceParserApi service only;
    * restarts the InvoiceParserApi service.

  -Disable removes the setting and the rule.

.EXAMPLE
  .\enable-phone-capture.ps1 -Address 192.168.1.20
.EXAMPLE
  .\enable-phone-capture.ps1 -Address 192.168.1.20 -CertFile C:\certs\server.pem -KeyFile C:\certs\server.key
.EXAMPLE
  .\enable-phone-capture.ps1 -Disable
#>
[CmdletBinding(DefaultParameterSetName = "Enable")]
param(
  [Parameter(Mandatory, ParameterSetName = "Enable")] [string] $Address,
  [Parameter(ParameterSetName = "Enable")] [ValidateRange(1024, 65535)] [int] $Port = 8766,
  [Parameter(ParameterSetName = "Enable")] [string] $CertFile = "",
  [Parameter(ParameterSetName = "Enable")] [string] $KeyFile = "",
  [Parameter(Mandatory, ParameterSetName = "Disable")] [switch] $Disable
)
$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$envFile = Join-Path $env:ProgramData "InvoiceParser\config\service.env"
if (-not (Test-Path $envFile)) { throw "Invoice Parser is not installed on this server ($envFile not found)." }
$ruleName = "Invoice Parser - phone capture (office network)"

$keep = Get-Content $envFile | Where-Object { $_ -notmatch '^\s*IP_CAPTURE_' }
Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule

if ($Disable) {
  Set-Content -Path $envFile -Value $keep -Encoding UTF8
  Write-Host "Phone capture turned off."
} else {
  $ip = $null
  if (-not [System.Net.IPAddress]::TryParse($Address, [ref] $ip)) { throw "'$Address' is not an IP address." }
  $local = Get-NetIPAddress -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -eq $ip.ToString() }
  if (-not $local) { throw "$Address is not an address of this server. Use one shown by ipconfig." }
  if (($CertFile -and -not $KeyFile) -or ($KeyFile -and -not $CertFile)) { throw "Give both -CertFile and -KeyFile, or neither." }
  foreach ($f in @($CertFile, $KeyFile)) { if ($f -and -not (Test-Path $f)) { throw "$f not found." } }
  $lines = @($keep) + @("# Phone capture: the office-network address phones use (docs/PHONE_CAPTURE.md)",
                        "IP_CAPTURE_HOST=$($ip.ToString())", "IP_CAPTURE_PORT=$Port")
  if ($CertFile) { $lines += @("IP_CAPTURE_TLS_CERT=$CertFile", "IP_CAPTURE_TLS_KEY=$KeyFile") }
  Set-Content -Path $envFile -Value $lines -Encoding UTF8
  New-NetFirewallRule -DisplayName $ruleName -Group "Invoice Parser" -Direction Inbound -Action Allow `
    -Service "InvoiceParserApi" -Protocol TCP -LocalPort $Port -LocalAddress $ip.ToString() `
    -RemoteAddress LocalSubnet -Profile Domain,Private | Out-Null
  Write-Host "Phone capture turned on at $($ip.ToString()):$Port (local subnet only)."
  if (-not $CertFile) {
    Write-Host "No certificate given: the page is served over plain HTTP. The phone still encrypts every photo"
    Write-Host "before sending it; see docs/PHONE_CAPTURE.md for what that does and does not protect against."
  }
}

$svc = Get-Service -Name "InvoiceParserApi" -ErrorAction SilentlyContinue
if ($svc) {
  Write-Host "Restarting InvoiceParserApi"
  Restart-Service -Name "InvoiceParserApi" -Force
  $svc.WaitForStatus("Running", "00:01:00")
}
