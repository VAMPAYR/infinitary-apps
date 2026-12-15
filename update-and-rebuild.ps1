param(
  [string]$UpstreamRemote = "upstream",
  [string]$UpstreamBranch = "main",
  [string]$CacheRoot = "",
  [switch]$SkipUpstreamFetch,
  [switch]$SkipTests,
  [switch]$LaunchAfterBuild
)

$ErrorActionPreference = "Stop"

$RepoDir = $PSScriptRoot
$StockTailscaleDir = Join-Path $env:LOCALAPPDATA "Programs\Infinitary\resources\tailscale"
$VendorTailscaleDir = Join-Path $RepoDir "vendor\tailscale"
$DistExe = Join-Path $RepoDir "dist\win-unpacked\Infinitary.exe"

Set-Location $RepoDir

if ($CacheRoot) {
  $env:ELECTRON_CACHE = Join-Path $CacheRoot ".electron-cache"
  $env:ELECTRON_BUILDER_CACHE = Join-Path $CacheRoot ".electron-builder-cache"
  $env:PNPM_HOME = Join-Path $CacheRoot ".pnpm-home"
}
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"

$dirty = git status --porcelain
if (-not $SkipUpstreamFetch) {
  if ($dirty) {
    throw "Working tree has uncommitted edits. Commit local changes or pass -SkipUpstreamFetch."
  }
  $remotes = git remote
  $fetchRemote = if ($remotes -contains $UpstreamRemote) { $UpstreamRemote } else { "origin" }
  Write-Host "[infinitary-custom] Fetching $fetchRemote/$UpstreamBranch..."
  git fetch $fetchRemote $UpstreamBranch --depth 50
  if ($LASTEXITCODE -ne 0) { throw "git fetch failed with exit code $LASTEXITCODE" }
  Write-Host "[infinitary-custom] Rebasing current branch onto $fetchRemote/$UpstreamBranch..."
  git rebase "$fetchRemote/$UpstreamBranch"
  if ($LASTEXITCODE -ne 0) {
    throw "Rebase paused on conflict. Resolve conflicts, run git rebase --continue, then re-run with -SkipUpstreamFetch."
  }
}

Write-Host "[infinitary-custom] Preparing Windows vendor directories..."
New-Item -ItemType Directory -Force -Path $VendorTailscaleDir, (Join-Path $RepoDir "vendor\load-bin"), (Join-Path $RepoDir "vendor\git"), (Join-Path $RepoDir "vendor\git-bin") | Out-Null
if (Test-Path $StockTailscaleDir) {
  Copy-Item -Path (Join-Path $StockTailscaleDir "*") -Destination $VendorTailscaleDir -Recurse -Force
}

if (-not $SkipTests) {
  Write-Host "[infinitary-custom] Running resilience and routing test suites..."
  & ".\node_modules\.bin\vitest.cmd" run `
    src/core/routing/routingEngine.restricted.test.ts `
    src/core/orchestrator/resilientCrewFailover.test.ts `
    src/core/orchestrator/firstmateResilience.test.ts `
    src/shared/ipc.test.ts `
    src/core/tasks/taskPolicies.test.ts
  if ($LASTEXITCODE -ne 0) { throw "Vitest failed with exit code $LASTEXITCODE" }
}

Write-Host "[infinitary-custom] Running prebuild generators and electron-vite build..."
node scripts/generate-messages.ts --compiled
if ($LASTEXITCODE -ne 0) { throw "generate-messages failed" }
node scripts/copy-ort-assets.mjs
if ($LASTEXITCODE -ne 0) { throw "copy-ort-assets failed" }
node scripts/generate-self-source.mjs
if ($LASTEXITCODE -ne 0) { throw "generate-self-source failed" }
node scripts/release-notes.ts generate --dev --out packaging/generated/release-notes.json
if ($LASTEXITCODE -ne 0) { throw "release-notes generation failed" }
node scripts/build.ts
if ($LASTEXITCODE -ne 0) { throw "scripts/build.ts failed" }

Write-Host "[infinitary-custom] Packaging Windows x64 dir build..."
& ".\node_modules\.bin\electron-builder.cmd" --win dir --x64 --config electron-builder.win.yml --publish never
if ($LASTEXITCODE -ne 0) { throw "electron-builder failed with exit code $LASTEXITCODE" }

if (-not (Test-Path $DistExe)) {
  throw "Expected packaged executable not found at $DistExe"
}

Write-Host "[infinitary-custom] Build succeeded: $DistExe"
if ($LaunchAfterBuild) {
  Start-Process -FilePath $DistExe
}
