<h1 align="center">Infinitary (Resilient Routing Fork)</h1>

<p align="center">
  <img
    alt="Platform"
    src="https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-blue?style=flat-square"
  />
  <a href="LICENSE"
    ><img
      alt="License: MIT"
      src="https://img.shields.io/badge/license-MIT-green?style=flat-square"
  /></a>
</p>

<h3 align="center">Your own AI studio with resilient multi-provider failover.</h3>

Infinitary is a free, open-source desktop app for macOS, Linux, and Windows. One first mate orchestrates your projects, plans tasks, and dispatches parallel crewmates in isolated working copies while returning reviewable decision cards and verified results.

## Fork Additions (`custom/resilient-failover`)

This fork tracks upstream `infinitary-labs/infinitary-apps` (`main`) and adds optional multi-provider resilience and routing controls under **Settings → Intelligence**:

- **Unlimited First Mate failover chains:** Configure an ordered backup list (`fallbacks`) behind your primary First Mate. Quota exhaustion, provider refusals, sign-outs, client unavailability, or timeouts cascade automatically across backups with zero workflow pause and return automatically to your primary seat at an idle boundary once allowance recovers.
- **Unlimited restricted-task First Mate chains:** Configure ordered fallback seats (`restrictedModels`) used automatically for safety-blocked tasks and refusal recoveries, restoring your standard First Mate automatically on normal work.
- **Per-model `Restricted only` mode and three-tier stepwise escalation:** Mark any model on the Models board as `Restricted only`. Normal tasks skip marked models completely; restricted tasks prioritize them by tier (`HARD` for planning, `NORMAL` for grounded implementation, `SIMPLE` for bounded chores). Stuck lower-tier restricted workers receive configurable fresh-chat retries before escalating stepwise (`SIMPLE` → `NORMAL` → `HARD`).
- **Automatic same-level crew quota failover:** Exhausting one provider on a difficulty level automatically moves active crewmates between turns to another available non-restricted provider on the same level rather than pausing the queue.

## Core Architecture

- **One orchestrator, parallel crewmates:** A single first mate plans work and coordinates parallel crewmates, each in its own working copy.
- **Card-driven review:** Decisions, diffs, and verification evidence return as structured cards.
- **Bring your own subscriptions and endpoints:** Connect Claude, Codex, Grok, Copilot, Kimi Code, OpenRouter, Amazon Bedrock, Antigravity, or custom OpenAI-compatible local and remote endpoints.
- **Local-first privacy:** Builds compiled from source send no usage telemetry. Your work goes strictly to the model providers and Git remotes you configure.

## Build From Source

```sh
git clone https://github.com/VAMPAYR/infinitary-apps.git
cd infinitary-apps
pnpm install
pnpm dev
```

A source build opens [your saved user data](docs/saved-data-compatibility.md#a-run-from-source) just like an installed build, so close any running installed copy first. To run against an isolated directory instead, set `INFINITARY_USER_DATA_DIR` to an empty folder.

### Automatic In-App Fork Updates and Survival Gate

Custom Windows builds packaged with `update-and-rebuild.ps1` include a native in-app fork updater (`src/core/update/forkUpdates.ts`):

- Checks `upstream/main` automatically every 4 hours (and on **Check for updates** in **Settings → General → Version**) and verifies compatibility against your custom commits in memory via `git merge-tree`.
- Shows the native **Update** control inside Infinitary when upstream commits merge cleanly; blocks one-click overwrite and lists exact conflicting files whenever upstream edits overlap custom lines.
- Clicking **Update** creates a `backup/pre-update-*` Git tag, rebases and runs the full custom feature test gate plus privacy audit, packages into `dist-staging` without touching the live app, syncs both remotes, rotates the previous build to `dist/win-unpacked.previous`, and swaps atomically only after every check passes.

Manual CLI trigger (optional):

```powershell
.\update-and-rebuild.ps1 -PushBoth -CacheRoot D:\ -LaunchAfterBuild
```

## License and Attribution

This repository is a derivative fork of Infinitary, originally created by Infinitary Labs, Inc. and licensed under the [MIT License](LICENSE). All original copyright notices, third-party licenses, and attributions are preserved in [LICENSE](LICENSE) and [NOTICE](NOTICE).
