param(
  [string]$UpstreamRemote = "upstream",
  [string]$UpstreamBranch = "main",
  [string]$PublicRemote = "origin",
  [string]$PrivateRemote = "private",
  [string]$CustomBranch = "custom/resilient-failover",
  [string]$CacheRoot = "",
  [string]$BuildVersion = "",
  [switch]$SkipUpstreamFetch,
  [switch]$SkipTests,
  [switch]$SkipBuild,
  [switch]$StagedInAppUpdate,
  [switch]$PushPublic,
  [switch]$PushPrivate,
  [switch]$PushBoth,
  [switch]$LaunchAfterBuild
)

$ErrorActionPreference = "Stop"

$RepoDir = $PSScriptRoot
$StockTailscaleDir = Join-Path $env:LOCALAPPDATA "Programs\Infinitary\resources\tailscale"
$VendorTailscaleDir = Join-Path $RepoDir "vendor\tailscale"
$OutputRelDir = if ($StagedInAppUpdate) { "dist-staging" } else { "dist" }
$DistOutDir = Join-Path $RepoDir "$OutputRelDir\win-unpacked"
$DistExe = Join-Path $DistOutDir "Infinitary.exe"

Set-Location $RepoDir

if ($CacheRoot) {
  $env:ELECTRON_CACHE = Join-Path $CacheRoot ".electron-cache"
  $env:ELECTRON_BUILDER_CACHE = Join-Path $CacheRoot ".electron-builder-cache"
  $env:PNPM_HOME = Join-Path $CacheRoot ".pnpm-home"
}
$env:CSC_IDENTITY_AUTO_DISCOVERY = "false"

if ($PushBoth) {
  $PushPublic = $true
  $PushPrivate = $true
}

$remotes = @(git remote)
$fetchRemote = if ($remotes -contains $UpstreamRemote) { $UpstreamRemote } else { $PublicRemote }
$preRebaseHead = (git rev-parse HEAD).Trim()
$preMainHead = (git rev-parse $UpstreamBranch 2>$null)
if ($preMainHead) { $preMainHead = $preMainHead.Trim() }
$rebased = $false

function Restore-OnFailure([string]$Reason) {
  if ($StagedInAppUpdate) {
    Write-Host "FORK_UPDATE_ERROR=$Reason"
    if ($rebased) {
      Write-Host "[infinitary-sync] Rolling back local branch to pre-update commit $preRebaseHead..."
      git rebase --abort 2>$null | Out-Null
      git reset --hard $preRebaseHead 2>$null | Out-Null
      if ($preMainHead) {
        git branch -f $UpstreamBranch $preMainHead 2>$null | Out-Null
      }
    }
    $stagingRoot = Join-Path $RepoDir "dist-staging"
    if (Test-Path -LiteralPath $stagingRoot) {
      Remove-Item -LiteralPath $stagingRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
  }
}

try {
  if (-not $SkipUpstreamFetch) {
    $dirty = git status --porcelain
    if ($dirty) {
      throw "Working tree has uncommitted edits. Commit local changes or pass -SkipUpstreamFetch."
    }

    Write-Host "[infinitary-sync] Fetching $fetchRemote/$UpstreamBranch..."
    git fetch $fetchRemote $UpstreamBranch
    if ($LASTEXITCODE -ne 0) { throw "git fetch failed with exit code $LASTEXITCODE" }

    $currentBranch = (git rev-parse --abbrev-ref HEAD).Trim()
    if ($currentBranch -ne $CustomBranch) {
      git checkout $CustomBranch
      if ($LASTEXITCODE -ne 0) { throw "Failed to checkout $CustomBranch" }
    }

    # Pre-flight non-destructive conflict check before modifying any file.
    $behindCount = [int]((git rev-list --count "HEAD..$fetchRemote/$UpstreamBranch").Trim())
    if ($behindCount -gt 0) {
      $mergeCheck = git merge-tree --write-tree "$fetchRemote/$UpstreamBranch" HEAD 2>&1
      if ($LASTEXITCODE -ne 0) {
        $conflictFiles = @($mergeCheck | ForEach-Object {
          if ("$_" -match 'CONFLICT \([^)]+\): .*? in (.+)$') { $Matches[1].Trim() }
        } | Select-Object -Unique)
        $where = if ($conflictFiles.Count -gt 0) { $conflictFiles -join ", " } else { "custom files" }
        throw "Upstream conflicts with your custom changes ($where). Your repo and current app were left untouched."
      }

      $backupTag = "backup/pre-update-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
      git tag $backupTag $preRebaseHead 2>$null | Out-Null
      Write-Host "[infinitary-sync] Created rollback tag $backupTag at $($preRebaseHead.Substring(0, 7))."
    }

    $rebased = $true
    Write-Host "[infinitary-sync] Fast-forwarding local $UpstreamBranch to $fetchRemote/$UpstreamBranch..."
    git branch -f $UpstreamBranch "$fetchRemote/$UpstreamBranch"
    if ($LASTEXITCODE -ne 0) { throw "Failed to fast-forward $UpstreamBranch" }

    Write-Host "[infinitary-sync] Rebasing $CustomBranch onto $fetchRemote/$UpstreamBranch..."
    git rebase "$fetchRemote/$UpstreamBranch"
    if ($LASTEXITCODE -ne 0) {
      throw "Rebase stopped on conflict. Your current app and custom commits were preserved."
    }

    $postRebaseHead = (git rev-parse HEAD).Trim()
    if ($postRebaseHead -ne $preRebaseHead) {
      $depChanged = @(git diff --name-only "$preRebaseHead..$postRebaseHead" -- package.json pnpm-lock.yaml)
      if ($depChanged.Count -gt 0) {
        Write-Host "[infinitary-sync] Upstream updated dependencies ($($depChanged -join ', ')); running pnpm install..."
        $pnpmArgs = @("install")
        if ($CacheRoot) {
          $pnpmArgs += @("--store-dir", (Join-Path $CacheRoot ".pnpm-store"))
        }
        & pnpm @pnpmArgs
        if ($LASTEXITCODE -ne 0) { throw "pnpm install failed with exit code $LASTEXITCODE" }
      }
    }
  }

  if (-not $SkipTests) {
    Write-Host "[infinitary-sync] Running survival test gate across all custom features..."
    node scripts/logical-css.ts
    if ($LASTEXITCODE -ne 0) { throw "logical-css check failed with exit code $LASTEXITCODE" }
    & ".\node_modules\.bin\vitest.cmd" run `
      src/core/routing/routingEngine.restricted.test.ts `
      src/core/orchestrator/resilientCrewFailover.test.ts `
      src/core/orchestrator/firstmateResilience.test.ts `
      src/core/update/forkUpdates.test.ts `
      src/core/update/updateChecker.test.ts `
      src/shared/ipc.test.ts `
      src/core/tasks/taskPolicies.test.ts
    if ($LASTEXITCODE -ne 0) { throw "Custom feature survival tests failed (exit $LASTEXITCODE). Update aborted with your app untouched." }
  }

  if ($PushPublic) {
    Write-Host "[infinitary-sync] Auditing diff above $fetchRemote/$UpstreamBranch for private data before public push..."
    $diffLines = @(git log -p "$fetchRemote/$UpstreamBranch..$CustomBranch" | Where-Object { $_ -match '^\+' -and $_ -notmatch '^\+\+\+' })
    $blocked = @(
      'fm-custom-[0-9a-f]{16}'
      ('gh' + 'o_[A-Za-z0-9]{10,}')
      ('sk-' + '[A-Za-z0-9]{12,}')
      'Bearer\s+[A-Za-z0-9._-]{12,}'
      ('C:' + '\\Users\\')
      ('C:' + '/Users/')
      '@gmail\.com'
    )
    $auditHits = @()
    foreach ($line in $diffLines) {
      foreach ($pat in $blocked) {
        if ($pat -eq 'fm-custom-[0-9a-f]{16}' -and $line -match 'fm-custom-000000000000000[12]') {
          continue
        }
        if ($line -match $pat) {
          $auditHits += "[$pat] $($line.Substring(0, [Math]::Min(120, $line.Length)))"
        }
      }
    }
    if ($auditHits.Count -gt 0) {
      $auditHits | Select-Object -First 10 | ForEach-Object { Write-Error $_ }
      throw "Public push aborted: privacy audit found $($auditHits.Count) blocked pattern(s)."
    }
    Write-Host "[infinitary-sync] Privacy audit passed (0 hits)."
  }

  if (-not $SkipBuild) {
    Write-Host "[infinitary-sync] Preparing Windows vendor directories..."
    New-Item -ItemType Directory -Force -Path $VendorTailscaleDir, (Join-Path $RepoDir "vendor\load-bin"), (Join-Path $RepoDir "vendor\git"), (Join-Path $RepoDir "vendor\git-bin") | Out-Null
    if (Test-Path $StockTailscaleDir) {
      Copy-Item -Path (Join-Path $StockTailscaleDir "*") -Destination $VendorTailscaleDir -Recurse -Force
    }

    Write-Host "[infinitary-sync] Running prebuild generators and electron-vite build..."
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

    if (-not $BuildVersion) {
      $candidates = New-Object System.Collections.Generic.List[string]
      try {
        $tags = @(git ls-remote --tags $fetchRemote "refs/tags/v*" 2>$null | ForEach-Object {
          if ($_ -match 'refs/tags/v(\d+\.\d+\.\d+)$') { $Matches[1] }
        })
        foreach ($t in $tags) { $candidates.Add($t) }
      } catch {}
      try {
        $channelFile = Join-Path $env:APPDATA "infinitary\update-channel.json"
        if (Test-Path $channelFile) {
          $ch = Get-Content $channelFile -Raw | ConvertFrom-Json
          if ($ch.version -match '^(\d+\.\d+\.\d+)') {
            $candidates.Add($Matches[1])
          }
        }
      } catch {}
      if ($candidates.Count -gt 0) {
        $BuildVersion = ($candidates | Sort-Object { [version]$_ } | Select-Object -Last 1)
      }
    }

    if (-not $StagedInAppUpdate) {
      $runningTarget = @(Get-Process | Where-Object {
        $_.ProcessName -match '^Infinitary$' -and $_.Path -eq $DistExe
      } -ErrorAction SilentlyContinue)
      if ($runningTarget.Count -gt 0) {
        Write-Host "[infinitary-sync] Closing running custom Infinitary before packaging..."
        $runningTarget | ForEach-Object { try { $_.CloseMainWindow() | Out-Null } catch {} }
        Start-Sleep -Seconds 3
        $stillRunning = @(Get-Process | Where-Object {
          $_.ProcessName -match '^Infinitary$' -and $_.Path -eq $DistExe
        } -ErrorAction SilentlyContinue)
        if ($stillRunning.Count -gt 0) {
          $stillRunning | Stop-Process -Force -ErrorAction SilentlyContinue
          Start-Sleep -Seconds 2
        }
      }
    }

    Write-Host "[infinitary-sync] Packaging Windows x64 dir build into $OutputRelDir$(if ($BuildVersion) { " (version $BuildVersion)" })..."
    $builderArgs = @("--win", "dir", "--x64", "--config", "electron-builder.win.yml", "--publish", "never")
    if ($StagedInAppUpdate) {
      $builderArgs += "-c.directories.output=$OutputRelDir"
    }
    if ($BuildVersion) {
      $builderArgs += "-c.extraMetadata.version=$BuildVersion"
    }
    & ".\node_modules\.bin\electron-builder.cmd" @builderArgs
    if ($LASTEXITCODE -ne 0) { throw "electron-builder failed with exit code $LASTEXITCODE" }

    if (-not (Test-Path $DistExe)) {
      throw "Expected packaged executable not found at $DistExe"
    }

    $markerPath = Join-Path $DistOutDir "resources\custom-source-build.json"
    $markerObj = @{
      customSourceBuild = $true
      version           = if ($BuildVersion) { $BuildVersion } else { "custom" }
      repoDir           = $RepoDir
      upstreamRemote    = $fetchRemote
      upstreamBranch    = $UpstreamBranch
      customBranch      = $CustomBranch
      builtAt           = (Get-Date).ToUniversalTime().ToString("o")
    }
    if ($CacheRoot) {
      $markerObj["cacheRoot"] = $CacheRoot
    }
    $markerJson = $markerObj | ConvertTo-Json -Compress
    [System.IO.File]::WriteAllText($markerPath, $markerJson, [System.Text.UTF8Encoding]::new($false))
  }

  # Push to GitHub ONLY after all tests AND packaging succeeded!
  if ($PushPublic -and ($remotes -contains $PublicRemote)) {
    Write-Host "[infinitary-sync] Pushing $UpstreamBranch and $CustomBranch to public remote ($PublicRemote)..."
    git push $PublicRemote $UpstreamBranch
    if ($LASTEXITCODE -ne 0) { throw "git push $PublicRemote $UpstreamBranch failed" }
    git push --force-with-lease $PublicRemote $CustomBranch
    if ($LASTEXITCODE -ne 0) { throw "git push $PublicRemote $CustomBranch failed" }
  }

  if ($PushPrivate -and ($remotes -contains $PrivateRemote)) {
    Write-Host "[infinitary-sync] Pushing $UpstreamBranch and $CustomBranch to private remote ($PrivateRemote)..."
    git push $PrivateRemote $UpstreamBranch
    if ($LASTEXITCODE -ne 0) { throw "git push $PrivateRemote $UpstreamBranch failed" }
    git push --force-with-lease $PrivateRemote $CustomBranch
    if ($LASTEXITCODE -ne 0) { throw "git push $PrivateRemote $CustomBranch failed" }
  }

  if ($StagedInAppUpdate) {
    Write-Host "STAGED_DIR=$DistOutDir"
    Write-Host "STAGED_VERSION=$(if ($BuildVersion) { $BuildVersion } else { 'custom' })"
    return
  }

  if ($SkipBuild) {
    Write-Host "[infinitary-sync] Sync complete (-SkipBuild enabled)."
    return
  }

  Write-Host "[infinitary-sync] Build succeeded: $DistExe"
  if ($LaunchAfterBuild) {
    Start-Process -FilePath $DistExe -WorkingDirectory $DistOutDir
  }
} catch {
  $msg = $_.Exception.Message
  Restore-OnFailure $msg
  throw
}
