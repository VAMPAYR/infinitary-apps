import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { UpdateChannel, UpdateInstallResult, UpdateStatus } from "@shared/update";
import { UPDATE_LATER, UPDATE_PROBLEMS } from "@shared/updateWords";
import { powerShellWord } from "../devices/joinCommand";
import { windowsPowerShell } from "../storage/ownerOnly";
import { REMOTE_TIMEOUT_MS, git as runGit } from "../workspace/git";
import { compareUrlOf, type SourceGit } from "./sourceUpdates";
import type { UpdateChecker } from "./updateChecker";
import { type UpdateSaving, withUpdateWork } from "./updateWork";
import { RUN_INSTALLER_SCRIPT } from "./windowsInstall";

/**
 * Native in-app updater for a locally packaged custom fork build
 * (`resources/custom-source-build.json`).
 *
 * Guarantees:
 * 1. Automatic upstream detection: polls `upstream/main` every 4 hours (and on
 *    manual Check for updates) inside Infinitary's native update UI.
 * 2. Non-destructive pre-flight compatibility check: runs `git merge-tree` in
 *    memory before offering one-click Update so conflicting upstream edits are
 *    surfaced explicitly without modifying the working tree or risking custom
 *    commits.
 * 3. Atomic staged rebuild and survival gate: clicking Update stages the rebase
 *    in an isolated temporary worktree, runs all custom verification tests and
 *    privacy audits, packages into `dist-staging/win-unpacked`, syncs configured
 *    GitHub remotes, and ONLY swaps binaries after every check passes (keeping
 *    `dist/win-unpacked.previous` and a `backup/pre-update-*` git tag for
 *    instant rollback).
 */

const DEFAULT_INTERVAL_MS = 4 * 60 * 60 * 1000;
export const CUSTOM_SOURCE_BUILD_MARKER = "custom-source-build.json";

export type CustomSourceBuildMarker = {
  customSourceBuild: true;
  version: string;
  repoDir?: string;
  cacheRoot?: string;
  upstreamRemote?: string;
  upstreamBranch?: string;
  customBranch?: string;
  builtAt?: string;
};

export function readCustomSourceBuildMarker(resourcesDir: string): CustomSourceBuildMarker | null {
  if (!resourcesDir) return null;
  const markerPath = join(resourcesDir, CUSTOM_SOURCE_BUILD_MARKER);
  if (!existsSync(markerPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(markerPath, "utf8")) as Partial<CustomSourceBuildMarker>;
    if (parsed.customSourceBuild !== true) return null;
    return {
      customSourceBuild: true,
      version: typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : "custom",
      ...(typeof parsed.repoDir === "string" && parsed.repoDir.trim()
        ? { repoDir: parsed.repoDir.trim() }
        : {}),
      ...(typeof parsed.cacheRoot === "string" && parsed.cacheRoot.trim()
        ? { cacheRoot: parsed.cacheRoot.trim() }
        : {}),
      ...(typeof parsed.upstreamRemote === "string" && parsed.upstreamRemote.trim()
        ? { upstreamRemote: parsed.upstreamRemote.trim() }
        : {}),
      ...(typeof parsed.upstreamBranch === "string" && parsed.upstreamBranch.trim()
        ? { upstreamBranch: parsed.upstreamBranch.trim() }
        : {}),
      ...(typeof parsed.customBranch === "string" && parsed.customBranch.trim()
        ? { customBranch: parsed.customBranch.trim() }
        : {}),
      ...(typeof parsed.builtAt === "string" ? { builtAt: parsed.builtAt } : {}),
    };
  } catch {
    return null;
  }
}

export type ForkRead = {
  head: string;
  upstreamHead: string;
  upstreamBranch: string;
  customBranch: string;
  behind: number;
  ahead: number;
  dirty: boolean;
  conflicts: string[];
  compareUrl: string | null;
};

export type ForkStageResult =
  | { ok: true; stagedDir: string; version: string }
  | { ok: false; problem: string };

export type ForkUpdateOptions = {
  marker: CustomSourceBuildMarker;
  currentVersion: string;
  channel: () => UpdateChannel;
  saving: UpdateSaving;
  end?: () => void;
  openExternal: (url: string) => void | Promise<void>;
  /** Git runner in `marker.repoDir`; defaults to Infinitary's standard runner. */
  git?: SourceGit;
  /** Runs the isolated staging rebase + survival test gate + build; defaults to `update-and-rebuild.ps1`. */
  stageBuild?: (marker: CustomSourceBuildMarker) => Promise<ForkStageResult>;
  /** Launches detached atomic directory swap + relaunch after the app exits. */
  handOverSwap?: (input: {
    pid: number;
    liveDir: string;
    stagedDir: string;
    previousDir: string;
    executableName: string;
  }) => Promise<void>;
  intervalMs?: number;
  now?: () => number;
};

function defaultGit(root: string): SourceGit {
  return (args, options) =>
    runGit(root, args, {
      env: { GIT_TERMINAL_PROMPT: "0" },
      ...(options?.remote ? { timeoutMs: REMOTE_TIMEOUT_MS } : {}),
    });
}

const short = (sha: string) => sha.slice(0, 7);

/** Extract conflicting file paths from `git merge-tree --write-tree` stdout/stderr. */
export function parseMergeTreeConflicts(output: string): string[] {
  const files = new Set<string>();
  for (const line of output.split(/\r?\n/)) {
    const m = /^CONFLICT \([^)]+\): .*? in (.+)$/.exec(line.trim());
    if (m?.[1]) {
      files.add(m[1].trim());
      continue;
    }
    const m2 = /^CONFLICT \([^)]+\): Merge conflict in (.+)$/.exec(line.trim());
    if (m2?.[1]) files.add(m2[1].trim());
  }
  return [...files];
}

/**
 * Detached Windows swapper script run via `Win32_Process.Create` (outlives the
 * exiting app). Waits for `pid` to exit, rotates `liveDir` -> `previousDir` for
 * instant rollback, moves `stagedDir` -> `liveDir`, and launches the updated
 * executable. If moving `stagedDir` fails, restores `previousDir` immediately.
 */
export function buildAtomicSwapScript(input: {
  pid: number;
  liveDir: string;
  stagedDir: string;
  previousDir: string;
  executableName: string;
}): string {
  const lit = powerShellWord;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$old = Get-Process -Id ${input.pid} -ErrorAction SilentlyContinue`,
    "if ($old) { [void]$old.WaitForExit(180000) }",
    "Start-Sleep -Milliseconds 600",
    `$live = ${lit(input.liveDir)}`,
    `$staged = ${lit(input.stagedDir)}`,
    `$prev = ${lit(input.previousDir)}`,
    `$exe = Join-Path $live ${lit(input.executableName)}`,
    "if (-not (Test-Path -LiteralPath (Join-Path $staged 'Infinitary.exe'))) { exit 1 }",
    "if (Test-Path -LiteralPath $prev) { Remove-Item -LiteralPath $prev -Recurse -Force -ErrorAction SilentlyContinue }",
    "try {",
    "  Move-Item -LiteralPath $live -Destination $prev -Force",
    "  Move-Item -LiteralPath $staged -Destination $live -Force",
    "} catch {",
    "  if ((Test-Path -LiteralPath $prev) -and -not (Test-Path -LiteralPath $live)) {",
    "    Move-Item -LiteralPath $prev -Destination $live -Force -ErrorAction SilentlyContinue",
    "  }",
    "  if (Test-Path -LiteralPath $exe) { Start-Process -FilePath $exe -WorkingDirectory $live }",
    "  exit 1",
    "}",
    "if (Test-Path -LiteralPath $exe) { Start-Process -FilePath $exe -WorkingDirectory $live }",
  ].join("\n");
}

async function defaultHandOverSwap(input: {
  pid: number;
  liveDir: string;
  stagedDir: string;
  previousDir: string;
  executableName: string;
}): Promise<void> {
  const script = buildAtomicSwapScript(input);
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      windowsPowerShell(),
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", RUN_INSTALLER_SCRIPT],
      {
        env: { ...process.env, INFINITARY_UPDATE_HAND_OVER: encoded },
        windowsHide: true,
        stdio: "ignore",
      },
    );
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Could not launch detached swapper (exit ${code ?? "unknown"}).`));
    });
  });
}

async function defaultStageBuild(marker: CustomSourceBuildMarker): Promise<ForkStageResult> {
  const repoDir = marker.repoDir;
  if (!repoDir || !existsSync(join(repoDir, "update-and-rebuild.ps1"))) {
    return {
      ok: false,
      problem: "Custom fork checkout could not be found on disk; update skipped with your app untouched.",
    };
  }
  const scriptPath = join(repoDir, "update-and-rebuild.ps1");
  const args = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-File",
    scriptPath,
    "-StagedInAppUpdate",
    "-PushBoth",
  ];
  if (marker.cacheRoot) {
    args.push("-CacheRoot", marker.cacheRoot);
  }
  return new Promise<ForkStageResult>((resolve) => {
    const child = spawn(windowsPowerShell(), args, {
      cwd: repoDir,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      resolve({ ok: false, problem: `Fork update failed to start: ${err.message}` });
    });
    child.on("close", (code) => {
      const stagedMatch = /STAGED_DIR=(.+)/.exec(stdout);
      const versionMatch = /STAGED_VERSION=(.+)/.exec(stdout);
      if (code === 0 && stagedMatch?.[1]) {
        resolve({
          ok: true,
          stagedDir: stagedMatch[1].trim(),
          version: versionMatch?.[1]?.trim() || marker.version,
        });
        return;
      }
      const errLines = `${stderr}\n${stdout}`
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      const summary =
        errLines.find((line) => line.startsWith("FORK_UPDATE_ERROR="))?.replace("FORK_UPDATE_ERROR=", "") ??
        errLines.at(-1) ??
        `Fork update stopped (exit ${code ?? "unknown"}). Your current app and custom commits remain untouched.`;
      resolve({ ok: false, problem: summary });
    });
  });
}

export function createForkUpdateChecker(options: ForkUpdateOptions): UpdateChecker {
  const { marker, saving } = options;
  const repoDir = marker.repoDir ?? "";
  const upstreamRemote = marker.upstreamRemote ?? "upstream";
  const upstreamBranch = marker.upstreamBranch ?? "main";
  const customBranch = marker.customBranch ?? "custom/resilient-failover";
  const git = options.git ?? (repoDir ? defaultGit(repoDir) : undefined);
  const stageBuild = options.stageBuild ?? defaultStageBuild;
  const handOverSwap = options.handOverSwap ?? defaultHandOverSwap;
  const intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());

  let fetchedAt: number | undefined;
  let checkedAt: number | undefined;
  let installing = false;
  let lastProblem: string | undefined;
  let inFlight: Promise<UpdateInstallResult> | undefined;
  let reading: { fetch: boolean; read: Promise<ForkRead | null> } | undefined;

  async function quiet(args: string[]): Promise<string | null> {
    if (!git) return null;
    try {
      return (await git(args)).trim();
    } catch {
      return null;
    }
  }

  async function readFork(fetchRemote: boolean): Promise<ForkRead | null> {
    if (!git || !repoDir) return null;
    const head = (await git(["rev-parse", "HEAD"])).trim();
    if (fetchRemote) {
      await git(["fetch", "--quiet", upstreamRemote, upstreamBranch], { remote: true });
      fetchedAt = now();
    }
    const upstreamRef = `${upstreamRemote}/${upstreamBranch}`;
    const upstreamHead = await quiet(["rev-parse", upstreamRef]);
    if (!upstreamHead) return null;
    const counts = (
      await git(["rev-list", "--left-right", "--count", `${upstreamRef}...HEAD`])
    )
      .trim()
      .split(/\s+/)
      .map(Number);
    const behind = counts[0] ?? 0;
    const ahead = counts[1] ?? 0;
    const dirty =
      (await git(["--no-optional-locks", "status", "--porcelain", "--untracked-files=no"])).trim() !==
      "";
    const remoteUrl = (await quiet(["remote", "get-url", upstreamRemote])) ?? "";
    const mergeBase = (await quiet(["merge-base", upstreamRef, "HEAD"])) ?? head;

    let conflicts: string[] = [];
    if (behind > 0) {
      try {
        await git(["merge-tree", "--write-tree", upstreamRef, "HEAD"]);
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        conflicts = parseMergeTreeConflicts(message);
        if (conflicts.length === 0) conflicts = ["unresolved merge conflict"];
      }
    }

    return {
      head,
      upstreamHead,
      upstreamBranch,
      customBranch,
      behind,
      ahead,
      dirty,
      conflicts,
      compareUrl: compareUrlOf(remoteUrl, mergeBase, upstreamHead),
    };
  }

  function read(fetchRemote: boolean): Promise<ForkRead | null> {
    const under = reading;
    if (under && (under.fetch || !fetchRemote)) return under.read;
    if (under) {
      return under.read.then(
        () => read(fetchRemote),
        () => read(fetchRemote),
      );
    }
    const own = {
      fetch: fetchRemote,
      read: readFork(fetchRemote).finally(() => {
        if (reading === own) reading = undefined;
      }),
    };
    reading = own;
    return own.read;
  }

  function statusOf(copy: ForkRead | null): UpdateStatus {
    const base: UpdateStatus = {
      currentVersion: options.currentVersion,
      channel: options.channel(),
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      upgradeCommand: "",
      ...(checkedAt !== undefined ? { checkedAt } : {}),
      ...(installing ? { phase: "installing" as const } : {}),
    };
    if (!copy) {
      return {
        ...base,
        notice: "Custom fork build active. Sync updates from your local repository.",
        ...(lastProblem ? { problem: lastProblem } : {}),
      };
    }
    const source: UpdateStatus["source"] = {
      branch: copy.upstreamBranch,
      behind: copy.behind,
      ...(copy.behind > 0 && copy.dirty ? { held: "edited" as const } : {}),
    };
    if (copy.behind === 0) {
      return {
        ...base,
        source,
        notice: `Up to date with upstream/${copy.upstreamBranch} (${copy.ahead} custom commit${copy.ahead === 1 ? "" : "s"} preserved).`,
        ...(lastProblem ? { problem: lastProblem } : {}),
      };
    }
    const commitWord = copy.behind === 1 ? "commit" : "commits";
    if (copy.conflicts.length > 0) {
      const listed = copy.conflicts.slice(0, 3).join(", ");
      const extra = copy.conflicts.length > 3 ? ` (+${copy.conflicts.length - 3} more)` : "";
      return {
        ...base,
        source,
        latestVersion: short(copy.upstreamHead),
        updateAvailable: true,
        releaseUrl: copy.compareUrl,
        problem: `${copy.behind} new upstream ${commitWord} conflict with your custom edits (${listed}${extra}). Your current app stays untouched until merged.`,
      };
    }
    if (copy.dirty) {
      return {
        ...base,
        source,
        latestVersion: short(copy.upstreamHead),
        updateAvailable: true,
        releaseUrl: copy.compareUrl,
        problem: `${copy.behind} new upstream ${commitWord} available, paused because your local repository has uncommitted edits.`,
      };
    }
    return {
      ...base,
      source,
      latestVersion: short(copy.upstreamHead),
      updateAvailable: true,
      releaseUrl: copy.compareUrl,
      notice: `${copy.behind} new upstream ${commitWord} verified clean against your ${copy.ahead} custom commit${copy.ahead === 1 ? "" : "s"}. Update tests, syncs, and swaps atomically.`,
      ...(options.end ? { install: { asksPassword: false, restarts: true } } : {}),
      ...(lastProblem ? { problem: lastProblem } : {}),
    };
  }

  async function current(mode: "stale" | "now"): Promise<UpdateStatus> {
    const due = mode === "now" || fetchedAt === undefined || now() - fetchedAt >= intervalMs;
    if (due) {
      try {
        const copy = await read(true);
        checkedAt = now();
        return statusOf(copy);
      } catch {
        if (mode === "now") {
          const fallback = await read(false).catch(() => null);
          const { notice: _n, ...known } = statusOf(fallback);
          return { ...known, phase: "error", problem: UPDATE_PROBLEMS.checkFailed };
        }
        fetchedAt = undefined;
      }
    }
    return statusOf(await read(false).catch(() => null));
  }

  function install(): Promise<UpdateInstallResult> {
    if (inFlight) {
      return Promise.resolve({ ok: false, problem: "A fork update is already running." });
    }
    const run = (async (): Promise<UpdateInstallResult> => {
      if (!options.end) {
        return { ok: false, problem: "This copy cannot restart itself automatically." };
      }
      const copy = await read(true).catch(() => null);
      if (!copy || copy.behind === 0) {
        return { ok: false, problem: "Your custom fork is already up to date with upstream." };
      }
      if (copy.conflicts.length > 0) {
        return {
          ok: false,
          problem: `Automatic update paused: upstream conflicts with your custom edits in ${copy.conflicts.slice(0, 3).join(", ")}. Your existing build was left untouched.`,
        };
      }
      if (copy.dirty) {
        return {
          ok: false,
          problem: "Automatic update paused: commit or stash uncommitted edits in your fork first.",
        };
      }

      installing = true;
      lastProblem = undefined;
      try {
        // Stage, rebase, run the full survival test gate, audit privacy, sync GitHub,
        // and build into dist-staging BEFORE stopping the running app.
        const staged = await stageBuild(marker);
        if (!staged.ok) {
          lastProblem = staged.problem;
          return { ok: false, problem: staged.problem };
        }
        if (!(await saving.save())) {
          return { ok: false, later: true, problem: UPDATE_LATER };
        }
        try {
          const liveDir = join(repoDir, "dist", "win-unpacked");
          const previousDir = join(repoDir, "dist", "win-unpacked.previous");
          await handOverSwap({
            pid: process.pid,
            liveDir,
            stagedDir: staged.stagedDir,
            previousDir,
            executableName: "Infinitary.exe",
          });
        } catch (swapError) {
          saving.release();
          throw swapError;
        }
        options.end?.();
        return { ok: true };
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        lastProblem = message;
        return { ok: false, problem: message };
      } finally {
        installing = false;
      }
    })();
    inFlight = run.finally(() => {
      if (inFlight === run) inFlight = undefined;
    });
    return inFlight;
  }

  return {
    getStatus: async () => withUpdateWork(await current("stale"), saving),
    checkNow: async () => withUpdateWork(await current("now"), saving),
    openReleasePage: async () => {
      const status = await current("stale");
      if (status.releaseUrl) await options.openExternal(status.releaseUrl);
    },
    install,
    later: async () => {
      if (saving.later()) await inFlight;
      return withUpdateWork(await current("stale"), saving);
    },
  };
}
