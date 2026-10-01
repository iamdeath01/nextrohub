$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$stateFile = Join-Path $repoRoot '.local-demo\processes.json'
if (-not (Test-Path -LiteralPath $stateFile)) { Write-Output 'No local P2Playr process file found.'; exit 0 }
$state = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
foreach ($entry in @($state.processes)) {
    $process = Get-Process -Id $entry.id -ErrorAction SilentlyContinue
    $expected = $entry.path
    if (-not $expected) {
        if ($entry.name -in @('api', 'web')) { $expected = (Get-Command node -ErrorAction SilentlyContinue).Source }
        if ($entry.name -eq 'host') { $expected = Join-Path $repoRoot 'apps\host\target\release\p2play-host.exe' }
    }
    if ($process -and $process.Path -eq $expected) {
        Stop-Process -Id $entry.id -Force -ErrorAction SilentlyContinue
    }
}
if ($state.postgresStarted) {
    $pgCtl = Join-Path $env:TEMP 'p2play-postgres-17\pgsql\bin\pg_ctl.exe'
    $pgData = Join-Path $env:TEMP 'p2play-pgdata'
    if ((Test-Path -LiteralPath $pgCtl) -and (Test-Path -LiteralPath $pgData)) {
        & $pgCtl -D $pgData stop -m fast | Out-Null
    }
}
Remove-Item -LiteralPath $stateFile -Force
Write-Output 'P2Playr local stack stopped.'
