[CmdletBinding()]
param(
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$hostManifest = Join-Path $repoRoot 'apps/host/Cargo.toml'
$downloadDir = Join-Path $repoRoot 'apps/web/public/downloads'
$cargo = Get-Command cargo -ErrorAction SilentlyContinue
if (-not $cargo) { throw 'Rust Cargo is required. Install the stable Rust toolchain, then reopen PowerShell.' }

$manifestText = Get-Content -LiteralPath $hostManifest -Raw
if ($manifestText -notmatch '(?m)^version\s*=\s*"([^"]+)"') { throw 'Could not read the host version from Cargo.toml.' }
$appVersion = $Matches[1]
if ($appVersion -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw "Host version '$appVersion' is not a release version." }

$sourceFiles = @(
    (Join-Path $repoRoot 'apps/host/Cargo.toml'),
    (Join-Path $repoRoot 'apps/host/Cargo.lock'),
    (Join-Path $repoRoot 'apps/host/build.rs'),
    (Join-Path $repoRoot 'scripts/P2PlayrHost.iss'),
    (Join-Path $repoRoot 'scripts/package-host.ps1')
) + @(Get-ChildItem (Join-Path $repoRoot 'apps/host/src') -File -Recurse | Sort-Object FullName | ForEach-Object FullName)
$sourceManifest = $sourceFiles | ForEach-Object {
    if (-not (Test-Path -LiteralPath $_ -PathType Leaf)) { throw "Missing host source file: $_" }
    $relativePath = $_.Substring($repoRoot.Length).TrimStart('\','/')
    "$relativePath=$((Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash.ToLowerInvariant())"
}
$hasher = [System.Security.Cryptography.SHA256]::Create()
try {
    $sourceInput = [System.Text.Encoding]::UTF8.GetBytes(($sourceManifest -join "`n"))
    $sourceDigest = ([BitConverter]::ToString($hasher.ComputeHash($sourceInput))).Replace('-', '').ToLowerInvariant().Substring(0, 16)
}
finally { $hasher.Dispose() }

$gitCommit = (& git -C $repoRoot rev-parse --verify HEAD 2>$null)
if ($LASTEXITCODE -eq 0 -and $gitCommit) { $commitId = $gitCommit.Trim() }
else { $commitId = 'no-git' }
$buildId = "$commitId-$sourceDigest"
$previousBuildId = $env:P2PLAY_BUILD_ID
$previousTargetDir = $env:CARGO_TARGET_DIR
# Keep a reusable cache inside this checkout. Separate worktrees naturally get
# separate caches, and the release build ID plus source digest are still rebuilt
# and verified on every package run.
$buildTargetDir = Join-Path $repoRoot 'target/p2playr-host-release'
try {
    $env:P2PLAY_BUILD_ID = $buildId
    $env:CARGO_TARGET_DIR = $buildTargetDir
    if (-not $SkipBuild) {
        & cargo build --release --manifest-path $hostManifest
        if ($LASTEXITCODE -ne 0) { throw 'Host build failed.' }
    }
}
finally {
    if ($null -eq $previousBuildId) { Remove-Item Env:P2PLAY_BUILD_ID -ErrorAction SilentlyContinue }
    else { $env:P2PLAY_BUILD_ID = $previousBuildId }
    if ($null -eq $previousTargetDir) { Remove-Item Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue }
    else { $env:CARGO_TARGET_DIR = $previousTargetDir }
}

$verifiedManifest = $sourceFiles | ForEach-Object {
    if (-not (Test-Path -LiteralPath $_ -PathType Leaf)) { throw "Missing host source file: $_" }
    $relativePath = $_.Substring($repoRoot.Length).TrimStart('\','/')
    "$relativePath=$((Get-FileHash -LiteralPath $_ -Algorithm SHA256).Hash.ToLowerInvariant())"
}
$verifyHasher = [System.Security.Cryptography.SHA256]::Create()
try {
    $verifiedDigest = ([BitConverter]::ToString($verifyHasher.ComputeHash([System.Text.Encoding]::UTF8.GetBytes(($verifiedManifest -join "`n"))))).Replace('-', '').ToLowerInvariant().Substring(0, 16)
}
finally { $verifyHasher.Dispose() }
if ($verifiedDigest -ne $sourceDigest) { throw 'Release inputs changed while packaging. Rerun this script after the edits are complete.' }

$builtExe = Join-Path $buildTargetDir 'release/p2play-host.exe'
if (-not (Test-Path -LiteralPath $builtExe -PathType Leaf)) { throw "Host executable was not built: $builtExe" }
$artifactTag = "v$appVersion-$sourceDigest"
$hostExeName = "P2PlayrHost-$artifactTag.exe"
$zipName = "P2PlayrHost-$artifactTag.zip"
$setupName = "P2PlayrHost-$artifactTag-Setup.exe"
$setupPath = Join-Path $downloadDir $setupName
$distRoot = Join-Path $repoRoot 'dist'
if (-not (Test-Path -LiteralPath $distRoot -PathType Container)) {
    New-Item -ItemType Directory -Force -Path $distRoot | Out-Null
}
$distItem = Get-Item -LiteralPath $distRoot -Force
if (($distItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Refusing to package through a junction or reparse point: $distRoot"
}
$distRoot = (Resolve-Path -LiteralPath $distRoot).Path
$repoRootFull = [IO.Path]::GetFullPath($repoRoot).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
$expectedDistRoot = [IO.Path]::GetFullPath((Join-Path $repoRootFull 'dist')).TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar)
if (-not [string]::Equals($distRoot.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar), $expectedDistRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Resolved package output is outside the repository dist folder: $distRoot"
}
$packageDir = [IO.Path]::GetFullPath((Join-Path $distRoot "p2playr-host-$artifactTag"))
$distPrefix = $distRoot.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
if (-not $packageDir.StartsWith($distPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Refusing to package outside repository dist: $packageDir"
}
if (Test-Path -LiteralPath $packageDir) {
    $packageItem = Get-Item -LiteralPath $packageDir -Force
    if (($packageItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Refusing to clear a package directory that is a junction or reparse point: $packageDir"
    }
    $resolvedPackageDir = (Resolve-Path -LiteralPath $packageDir).Path
    if (-not [string]::Equals($resolvedPackageDir.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar), $packageDir.TrimEnd([IO.Path]::DirectorySeparatorChar, [IO.Path]::AltDirectorySeparatorChar), [StringComparison]::OrdinalIgnoreCase)) {
        throw "Resolved package directory differs from the validated target: $resolvedPackageDir"
    }
    $pending = [Collections.Generic.Stack[string]]::new()
    $pending.Push($packageDir)
    while ($pending.Count -gt 0) {
        foreach ($item in Get-ChildItem -LiteralPath $pending.Pop() -Force) {
            if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw "Refusing to recursively clear package output containing a junction or reparse point: $($item.FullName)"
            }
            if ($item.PSIsContainer) { $pending.Push($item.FullName) }
        }
    }
}
New-Item -ItemType Directory -Force -Path $packageDir, $downloadDir | Out-Null
Get-ChildItem -LiteralPath $packageDir -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force

Copy-Item -LiteralPath $builtExe -Destination (Join-Path $packageDir $hostExeName)
$readme = @"
P2Playr Host for Windows ($appVersion)

This package contains the Windows desktop host app and command-line tools. It
does not include a game or FFmpeg. Use a dedicated standard Windows account
with no personal files or signed-in personal apps.

Requirements: Windows 11, a current NVIDIA driver and supported NVIDIA GPU,
and FFmpeg with the gfxcapture filter, h264_nvenc encoder, and libopus encoder.

1. Install and open P2Playr Host, then click Sign in in the app.
   Your browser opens P2Playr. Sign in or create an account, then click
   Connect this PC. The app connects automatically and remembers your PC.
   Permanent credentials stay encrypted for this Windows account. Connection
   help provides a manual fallback when browser connection is unavailable.
2. Choose Scan libraries for an offline Steam or Epic title, or Browse .exe
   for a custom game. Confirm This game supports offline play and choose
   Add to library. Select the saved game and click Test & share game.
   Only after a successful capture test does Host enable and publish it.
   Store launchers may require their own sign-in, update or Play click locally.
   The Host captures the selected game, never the launcher's account screen.
3. Choose Start hosting and play from the website in Phone or PC
   mode. Stop hosting ends active sessions and makes this PC unavailable.
   Host requests that Windows keep the PC running while hosting is enabled.
   Keep laptops plugged in; lid-close, manual sleep and battery policies still apply.
4. Minimize to background minimizes the setup app while hosting stays on.
   Reopening Host restores the same app. The game uses this Windows desktop.
   Switching to another app pauses remote keyboard/mouse input; returning to
   the game resumes it. An independent game desktop requires a separate
   supported Windows/graphics session or another PC.

If the app requests its video component, use Install video component. PC setup checks
the required capture, video and audio components. The optional virtual
controller is separate; keyboard/mouse touch mappings work without it.
The stream fits the actual game frame automatically. Unrecognized games keep
their native display mode and window size. If a game's fullscreen mode cannot
be captured, select Windowed or Borderless in that game and test it again.
Imported games stay private until you explicitly click Test & share game
and the capture test and publication succeed. The public catalog shows only
shared games with an online, available host; stopped or busy PCs are excluded. Shared play costs 5 coins per session; the host receives the full 5
coins once playback is confirmed and the session settles. New accounts start
with 100 coins. Playing from your own PC is free.
Publishing approves use of your signed-in Windows/game profile while you are
idle. The current process management is not a Windows security sandbox.
Use a dedicated gaming account without personal files for community hosting.
Check the game's streaming permission before publishing it.
On another Windows account, sign in again; credentials use Windows DPAPI.

RE9 and PRAGMATA have backed-up, reversible windowed display profiles. Capture
and encoding stay on the NVIDIA GPU. Fit preserves the whole game picture;
optional Fill crops its edges. Phone mode uses screen swipes for relative mouse
looking. Use the Look/Cursor toggle for aiming versus tapping game menus. Look
speed is adjustable from 1 to 2000, and the right look stick is optional.
Picture quality follows your connection in Auto mode. Standard caps data use;
Sharper probes more detail when the connection is healthy. Direct WebRTC adjusts
bitrate without changing the game frame size. A rate change briefly restarts
the video encoder at a keyframe; audio and input stay connected.

In Touch settings, Custom buttons adds labeled keyboard or left/right/middle
mouse actions. A new button opens placement mode immediately: drag it and press
Done, or use its saved position sliders. Each game remembers its own layout.
Every gameplay button can be moved and resized independently. Hold Fire and
slide the same finger to turn while shooting. Aim can be held or toggled; normal
look speed, aiming speed, vertical speed, movement dead zone and sprint are
adjustable. Camera mode never turns a stationary screen tap into a shot.
Updated direct WebRTC sessions send cumulative camera motion independently of
reliable key/button edges, with a reliable final motion total for loss recovery.
The game still uses the active Windows desktop. Independent local work while
someone plays needs a separate gaming computer or a supported isolated gaming
session with its own graphics and input; hiding the Host app does not create it.

The Host download does not bundle FFmpeg. The optional winget package is GPL-3.0.
Install a compatible FFmpeg build or put ffmpeg.exe next to $hostExeName. If the
app reports a missing filter, encoder, or NVIDIA device, use a Windows FFmpeg
build containing all three required components and check again. Host
logs are saved beside the per-user P2Playr Host configuration as host.log.

Protected or anti-cheat games, exclusive fullscreen, remote use, and publishers'
licensing may prevent use. VALORANT is not supported. The process job is not a
security sandbox; do not host untrusted games on an account with personal data.

Release source: $buildId
"@
Set-Content -LiteralPath (Join-Path $packageDir 'README.txt') -Value $readme -Encoding UTF8

$packageExe = Join-Path $packageDir $hostExeName
$exeHash = (Get-FileHash -LiteralPath $packageExe -Algorithm SHA256).Hash.ToLowerInvariant()
$readmeHash = (Get-FileHash -LiteralPath (Join-Path $packageDir 'README.txt') -Algorithm SHA256).Hash.ToLowerInvariant()
$zipPath = Join-Path $downloadDir $zipName
Compress-Archive -Path (Join-Path $packageDir '*') -DestinationPath $zipPath -Force

$isccCommand = Get-Command ISCC.exe -ErrorAction SilentlyContinue
$isccPath = if ($isccCommand) { $isccCommand.Source } else { $null }
if (-not $isccPath) {
    $programFilesX86 = [Environment]::GetFolderPath('ProgramFilesX86')
    $candidate = Join-Path $programFilesX86 'Inno Setup 6/ISCC.exe'
    if (Test-Path -LiteralPath $candidate -PathType Leaf) { $isccPath = $candidate }
}
if (-not $isccPath) { throw 'Inno Setup 6 is required to build the real Windows installer. Install its free compiler and rerun this script.' }
$installerScript = Join-Path $PSScriptRoot 'P2PlayrHost.iss'
& $isccPath /Qp "/DProductVersion=$appVersion" "/DHostExe=$packageExe" "/DHostReadme=$(Join-Path $packageDir 'README.txt')" "/DOutputFolder=$downloadDir" "/DSetupFilename=$($setupName -replace '\.exe$','')" $installerScript
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $setupPath -PathType Leaf)) { throw 'Inno Setup could not compile the Host installer.' }
$setupHash = (Get-FileHash -LiteralPath $setupPath -Algorithm SHA256).Hash.ToLowerInvariant()
$zipHash = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()

$release = [ordered]@{
    product = 'P2Playr Host'
    version = $appVersion
    release = $artifactTag
    sourceCommit = $commitId
    sourceDigest = $sourceDigest
    buildId = $buildId
    generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    platform = 'windows-x64'
    runtime = 'Windows 11; NVIDIA NVENC and compatible FFmpeg required'
    artifacts = [ordered]@{
        exe = [ordered]@{ file = 'P2PlayrHost.exe'; versionedFile = $hostExeName; sha256 = $exeHash }
        zip = [ordered]@{ file = 'P2PlayrHost.zip'; versionedFile = $zipName; sha256 = $zipHash }
        installer = [ordered]@{ file = 'P2PlayrHostSetup.exe'; versionedFile = $setupName; sha256 = $setupHash }
        readme = [ordered]@{ file = 'P2PlayrHost-README.txt'; sha256 = $readmeHash }
    }
    signature = 'unsigned; verify SHA-256 against this release manifest'
}
$manifestPath = Join-Path $downloadDir 'P2PlayrHost-release.json'
$manifestJson = $release | ConvertTo-Json -Depth 8
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
[System.IO.File]::WriteAllText($manifestPath, $manifestJson, $utf8NoBom)

# Stable URLs used by the host page are copies of the same versioned artifacts.
Copy-Item -LiteralPath $packageExe -Destination (Join-Path $downloadDir $hostExeName) -Force
Copy-Item -LiteralPath $packageExe -Destination (Join-Path $downloadDir 'P2PlayrHost.exe') -Force
Copy-Item -LiteralPath $zipPath -Destination (Join-Path $downloadDir 'P2PlayrHost.zip') -Force
Copy-Item -LiteralPath $setupPath -Destination (Join-Path $downloadDir 'P2PlayrHostSetup.exe') -Force
Copy-Item -LiteralPath (Join-Path $packageDir 'README.txt') -Destination (Join-Path $downloadDir 'P2PlayrHost-README.txt') -Force

# Keep published versioned downloads available for cached pages and rollback.
# Retiring an older release is a separate, deliberate release-management action.

foreach ($obsoleteName in @(
    'NextroHubHost.exe', 'NextroHubStarterGame.exe', 'NextroHubHost.zip',
    'P2PlayHost.zip', 'P2PlayrStarterGame.exe'
)) {
    Remove-Item -LiteralPath (Join-Path $downloadDir $obsoleteName) -Force -ErrorAction SilentlyContinue
}

Write-Output "Release: $artifactTag"
Write-Output "EXE: $((Join-Path $downloadDir $hostExeName))"
Write-Output "ZIP: $zipPath"
Write-Output "Installer: $setupPath"
Write-Output "Manifest: $manifestPath"
