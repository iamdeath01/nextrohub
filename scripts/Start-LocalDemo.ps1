param([switch]$StartHost)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$stateDir = Join-Path $repoRoot '.local-demo'
$stateFile = Join-Path $stateDir 'processes.json'
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null

$nodeExe = (Get-Command node -ErrorAction Stop).Source
$pgCtl = Join-Path $env:TEMP 'p2play-postgres-17\pgsql\bin\pg_ctl.exe'
$pgData = Join-Path $env:TEMP 'p2play-pgdata'
$caddyExe = Join-Path $env:TEMP 'p2play-caddy\caddy.exe'
$turnExe = Join-Path $repoRoot 'infra\local-turn\target\debug\p2play-local-turn.exe'
$webCli = Join-Path $repoRoot 'apps\web\node_modules\next\dist\bin\next'
foreach ($path in @($pgCtl, $pgData, $caddyExe, $turnExe, $webCli)) {
    if (-not (Test-Path -LiteralPath $path)) { throw "Local launch requirement missing: $path. See README.md." }
}
$hostExe = Join-Path $repoRoot 'apps\host\target\release\p2play-host.exe'
if ($StartHost -and -not (Test-Path -LiteralPath $hostExe)) {
    throw "Host executable missing: $hostExe. Build the host and configure an approved game before using -StartHost."
}

if (Test-Path -LiteralPath $stateFile) {
    $old = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    $running = @($old.processes | Where-Object { Get-Process -Id $_.id -ErrorAction SilentlyContinue })
    if ($running.Count -gt 0) { throw 'Local launch already appears to be running. Use scripts/Stop-LocalDemo.ps1 first.' }
}

$postgresStarted = $false
& $pgCtl -D $pgData status 2>$null | Out-Null
if ($LASTEXITCODE -ne 0) {
    & $pgCtl -D $pgData -l (Join-Path $stateDir 'postgres.log') -o '-h 127.0.0.1 -p 5432' start
    if ($LASTEXITCODE -ne 0) { throw 'Could not start PostgreSQL.' }
    $postgresStarted = $true
}

$env:WEB_ORIGIN = 'http://127.0.0.1:8080'
$env:API_HOST = '127.0.0.1'
$env:MOCK_PAYMENTS = 'false'
$env:NEXT_PUBLIC_API_URL = '/api'
$env:TURN_URLS = 'turn:127.0.0.1:3478?transport=udp'
$env:TURN_TEST_USERNAME = 'demo'
$env:TURN_TEST_CREDENTIAL = [guid]::NewGuid().ToString('N')
$env:P2PLAY_LOCAL_TURN_PASSWORD = $env:TURN_TEST_CREDENTIAL
$env:FORCE_RELAY_ICE = 'false'
$processes = @()

# Next embeds NEXT_PUBLIC_API_URL at build time. A prior Netlify build may
# point the local site at the undeployed production API unless rebuilt here.
& pnpm --dir (Join-Path $repoRoot 'apps\web') build
if ($LASTEXITCODE -ne 0) { throw 'Local website build failed.' }

function Start-LoggedProcess {
    param([string]$Name, [string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory)
    $stdout = Join-Path $stateDir "$Name.out.log"
    $stderr = Join-Path $stateDir "$Name.err.log"
    $options = @{ FilePath = $FilePath; WorkingDirectory = $WorkingDirectory; WindowStyle = 'Hidden';
        RedirectStandardOutput = $stdout; RedirectStandardError = $stderr; PassThru = $true }
    if ($Arguments.Count -gt 0) { $options.ArgumentList = $Arguments }
    $process = Start-Process @options
    return @{ name = $Name; id = $process.Id; path = $FilePath }
}

$processes += Start-LoggedProcess -Name 'turn' -FilePath $turnExe -Arguments @() -WorkingDirectory $repoRoot
$processes += Start-LoggedProcess -Name 'api' -FilePath $nodeExe -Arguments @('--import', 'tsx', 'src/index.ts') -WorkingDirectory (Join-Path $repoRoot 'apps\api')

$env:P2PLAY_LOCAL_TURN_PASSWORD = $null
$env:TURN_TEST_USERNAME = $null
$env:TURN_TEST_CREDENTIAL = $null
$processes += Start-LoggedProcess -Name 'web' -FilePath $nodeExe -Arguments @($webCli, 'start', '--hostname', '127.0.0.1', '--port', '3000') -WorkingDirectory (Join-Path $repoRoot 'apps\web')
$processes += Start-LoggedProcess -Name 'caddy' -FilePath $caddyExe -Arguments @('run', '--config', (Join-Path $repoRoot 'infra\Caddyfile.local')) -WorkingDirectory $repoRoot
if ($StartHost) {
    $processes += Start-LoggedProcess -Name 'host' -FilePath $hostExe -Arguments @('serve') -WorkingDirectory $repoRoot
}

@{ postgresStarted = $postgresStarted; processes = $processes } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $stateFile -Encoding UTF8

$ready = $false
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    try {
        $api = Invoke-RestMethod -Uri 'http://127.0.0.1:8080/api/ready' -TimeoutSec 2
        $page = Invoke-WebRequest -Uri 'http://127.0.0.1:8080/' -UseBasicParsing -TimeoutSec 2
        if ($api.ok -and $page.StatusCode -eq 200) { $ready = $true; break }
    } catch { Start-Sleep -Milliseconds 500 }
}
if (-not $ready) { throw "The local site did not become ready. Check logs in $stateDir." }
Write-Output 'P2Playr is running locally at http://127.0.0.1:8080'
if ($StartHost) { Write-Output 'The configured host agent was started.' }
else { Write-Output 'No host or demo game was started. Pair a PC with an approved game to enable hosting.' }
