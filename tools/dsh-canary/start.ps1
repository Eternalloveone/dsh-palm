# Launch an isolated web profile using the SDK installed in the canary directory.
param(
  [string]$HostAddress = '127.0.0.1',
  [string]$Canary = 'D:\dsh-canary',
  [ValidateRange(1024,65535)][int]$Port = 3099,
  [switch]$PrepareOnly,
  [string]$PalmArchive,
  [string]$PalmDir = (Join-Path $PSScriptRoot '..\..\packages\dsh-palm')
)
$ErrorActionPreference = 'Stop'
$Canary = (Resolve-Path -LiteralPath $Canary).Path
$CanaryHome = Join-Path $Canary 'home'
$fixture = Test-Path -LiteralPath (Join-Path $Canary 'qa-session.json') -PathType Leaf
$launcher = Join-Path $PSScriptRoot 'fixture-host.mjs'
$ProfileDir = Join-Path $CanaryHome 'profiles\web'
$bin = Join-Path $Canary 'node_modules\@deepseek-ai\dsh\lib\bin.js'
$node = (Get-Command node.exe -ErrorAction Stop).Source
$pkg = Get-Content -Raw -LiteralPath (Join-Path $Canary 'node_modules\@deepseek-ai\dsh\package.json') | ConvertFrom-Json
if ($PalmArchive) {
  $palm = (Resolve-Path -LiteralPath $PalmArchive).Path
  if (!(Test-Path -LiteralPath $palm -PathType Leaf) -or $palm -notlike '*.tgz') { throw 'Expected an npm tarball.' }
  $dependency = 'file:' + $palm.Replace('\', '/')
} else {
  $palm = (Resolve-Path -LiteralPath $PalmDir).Path
  if (!(Test-Path -LiteralPath "$palm\lib\index.js")) { throw 'Build dsh-palm before starting a canary.' }
  $dependency = 'link:' + $palm.Replace('\', '/')
}
$parsedHost = [System.Net.IPAddress]::Parse($HostAddress)
if ($parsedHost.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork -or
    $parsedHost.Equals([System.Net.IPAddress]::Any) -or
    $HostAddress -notin @(Get-NetIPAddress -AddressFamily IPv4 | Select-Object -ExpandProperty IPAddress)) {
  throw 'HostAddress must be a concrete IPv4 address assigned to this machine.'
}
if (!$PrepareOnly -and (Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)) {
  throw "Port $Port is already in use. Stop the previous canary first."
}
if ($PrepareOnly -and ((Test-Path -LiteralPath (Join-Path $Canary 'palm-host.json')) -or
    !(Test-Path -LiteralPath (Join-Path $Canary 'qa-session.json')) -or $HostAddress -ne '127.0.0.1')) {
  throw 'PrepareOnly requires a separate loopback fixture without a running profile.'
}
New-Item -ItemType Directory -Force -Path $ProfileDir | Out-Null
$profileJson = @{
  name = 'dsh-profile-canary'
  private = $true
  dependencies = @{
    '@deepseek-ai/dsh-settings' = $pkg.version
    '@eternalloveone/dsh-palm' = $dependency
  }
  dsh = @{ profile = @{ bundles = @('@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@eternalloveone/dsh-palm') } }
} | ConvertTo-Json -Depth 6
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $ProfileDir 'package.json'), $profileJson, $utf8)

$env:DSH_HOME = $CanaryHome
$env:DSH_AGENTS_HOME = Join-Path $CanaryHome 'agents'
$env:NO_COLOR = '1'
Write-Output "DSH $($pkg.version) / $CanaryHome"
if ($fixture) {
  & $node $launcher install $Canary
} else {
  & $node $bin plugin --profile web install
}
if ($LASTEXITCODE -ne 0) { throw "dsh plugin install failed with exit code $LASTEXITCODE" }
if ($PrepareOnly) { Write-Output 'Fixture installed. No server started.'; return }

$base = "http://$($HostAddress):$Port"
$argv = @(('"' + $bin + '"'), 'web')
if ($HostAddress -eq '127.0.0.1') {
  # Use actual pairing on loopback. Never overwrite the existing device store.
  $patch = Join-Path $Canary 'palm-loopback.yml'
  [IO.File]::WriteAllText($patch, "- id: dsh-palm`n  config:`n    publicBaseUrl: $base`n", $utf8)
  $argv += @('--patch', ('"' + $patch + '"'))
}
# DSH parses global options before handing the remaining arguments to web.
$argv += @('--port', [string]$Port, '--host', $HostAddress, '--trusted-host', "$($HostAddress):$Port", '--no-open')
$out = Join-Path $Canary 'canary.out.log'
$err = Join-Path $Canary 'canary.err.log'
if ($fixture) {
  $childId = & $node $launcher web $Canary $HostAddress ([string]$Port)
  if ($LASTEXITCODE -ne 0 -or $childId -notmatch '^\d+$') { throw 'Isolated host launch failed.' }
  $p = Get-Process -Id ([int]$childId) -ErrorAction Stop
} else {
  $p = Start-Process -FilePath $node -ArgumentList $argv -WorkingDirectory $Canary -RedirectStandardOutput $out -RedirectStandardError $err -PassThru -WindowStyle Hidden
}
Write-Output "pid=$($p.Id)"
for ($i = 0; $i -lt 60; $i++) {
  Start-Sleep -Seconds 2
  if ($p.HasExited) { throw "Canary exited ($($p.ExitCode)). See $err" }
  try {
    $r = Invoke-WebRequest -Uri "$base/m/" -UseBasicParsing -TimeoutSec 3
    if ($r.StatusCode -eq 200 -and (Get-NetTCPConnection -LocalPort $Port -OwningProcess $p.Id -State Listen -ErrorAction SilentlyContinue)) {
      [IO.File]::WriteAllText((Join-Path $Canary 'palm-host.json'), (@{ pid = $p.Id; port = $Port; base = $base; sdk = $pkg.version; package = $palm; isolated = $fixture } | ConvertTo-Json), $utf8)
      Write-Output "READY=True $base/m/"
      return
    }
  } catch { }
}
if (!$p.HasExited) { $p.Kill() }
throw "Canary did not become ready. See $err"
