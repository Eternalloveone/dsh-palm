# Stop only the running web process whose binary, PID and listener all match.
[CmdletBinding(SupportsShouldProcess=$true)]
param(
  [Parameter(Mandatory=$true)][string]$Canary
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath $Canary).Path
$config = Get-Content -Raw -LiteralPath (Join-Path $root 'palm-host.json') | ConvertFrom-Json
$owner = [int]$config.pid
$port = [int]$config.port
if ($owner -le 0 -or $port -lt 1024 -or $port -gt 65535) { throw 'Invalid canary metadata.' }
$proc = Get-Process -Id $owner -ErrorAction SilentlyContinue
if (!$proc) { Write-Output 'Already stopped.'; return }
$details = Get-CimInstance Win32_Process -Filter "ProcessId=$owner"
$expected = Join-Path $root 'node_modules\@deepseek-ai\dsh\lib\bin.js'
$escaped = [regex]::Escape($expected)
$command = [string]$details.CommandLine
if ($details.Name -ne 'node.exe' -or
    $command -notmatch ('\s(?:"' + $escaped + '"|' + $escaped + ')\s+web\s') -or
    $command -notmatch ("--port\s+$port(?:\s|$)") -or
    !(Get-NetTCPConnection -LocalPort $port -OwningProcess $owner -State Listen -ErrorAction SilentlyContinue)) {
  throw 'Refusing to stop a process that does not match this canary.'
}
if ($PSCmdlet.ShouldProcess("$root ($owner)", 'Stop DSH canary')) {
  if (!$proc.HasExited) {
    Stop-Process -InputObject $proc -ErrorAction Stop
    if (!$proc.WaitForExit(10000)) { throw 'The canary did not exit.' }
  }
  Write-Output "Stopped DSH canary at port $port."
}
