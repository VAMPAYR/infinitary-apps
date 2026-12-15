import { describe, expect, it, vi } from "vitest";
import {
  buildAtomicSwapScript,
  createForkUpdateChecker,
  type CustomSourceBuildMarker,
  parseMergeTreeConflicts,
} from "./forkUpdates";
import { createUpdateSaving } from "./updateWork";

const MARKER: CustomSourceBuildMarker = {
  customSourceBuild: true,
  version: "0.8.19",
  repoDir: "/repo/custom-fork",
  upstreamRemote: "upstream",
  upstreamBranch: "main",
  customBranch: "custom/resilient-failover",
};

function mockGit(state: {
  behind: number;
  ahead: number;
  dirty?: boolean;
  conflictError?: string;
}) {
  return vi.fn(async (args: string[]) => {
    const key = args.join(" ");
    if (key === "rev-parse HEAD") return "aaaa1111bbbb2222";
    if (key.startsWith("fetch ")) return "";
    if (key === "rev-parse upstream/main") return "cccc3333dddd4444";
    if (key.startsWith("rev-list --left-right --count")) {
      return `${state.behind}\t${state.ahead}`;
    }
    if (key.includes("status --porcelain")) return state.dirty ? " M src/core/foo.ts\n" : "";
    if (key.startsWith("remote get-url")) return "https://github.com/org/repo.git";
    if (key.startsWith("merge-base")) return "eeee5555ffff6666";
    if (key.startsWith("merge-tree --write-tree")) {
      if (state.conflictError) throw new Error(state.conflictError);
      return "9999aaaa";
    }
    return "";
  });
}

describe("createForkUpdateChecker", () => {
  it("reports up to date when upstream has zero new commits", async () => {
    const checker = createForkUpdateChecker({
      marker: MARKER,
      currentVersion: "0.8.19",
      channel: () => "stable",
      saving: createUpdateSaving(undefined),
      end: vi.fn(),
      openExternal: vi.fn(),
      git: mockGit({ behind: 0, ahead: 2 }),
    });

    const status = await checker.checkNow();
    expect(status.updateAvailable).toBe(false);
    expect(status.install).toBeUndefined();
    expect(status.notice).toContain("Up to date with upstream/main");
    expect(status.notice).toContain("2 custom commits preserved");
  });

  it("offers one-click Update when upstream has new commits that merge cleanly with custom commits", async () => {
    const checker = createForkUpdateChecker({
      marker: MARKER,
      currentVersion: "0.8.19",
      channel: () => "stable",
      saving: createUpdateSaving(undefined),
      end: vi.fn(),
      openExternal: vi.fn(),
      git: mockGit({ behind: 4, ahead: 2 }),
    });

    const status = await checker.checkNow();
    expect(status.updateAvailable).toBe(true);
    expect(status.latestVersion).toBe("cccc333");
    expect(status.install).toEqual({ asksPassword: false, restarts: true });
    expect(status.problem).toBeUndefined();
    expect(status.notice).toContain("4 new upstream commits verified clean");
    expect(status.releaseUrl).toBe(
      "https://github.com/org/repo/compare/eeee5555ffff6666...cccc3333dddd4444",
    );
  });

  it("blocks one-click Update and names conflicting files when git merge-tree detects a conflict", async () => {
    const conflictOut = [
      "CONFLICT (content): Merge conflict in src/core/orchestrator/firstmateSeat.ts",
      "CONFLICT (content): Merge conflict in src/renderer/src/settings/SubscriptionsTab.tsx",
    ].join("\n");
    const end = vi.fn();
    const checker = createForkUpdateChecker({
      marker: MARKER,
      currentVersion: "0.8.19",
      channel: () => "stable",
      saving: createUpdateSaving(undefined),
      end,
      openExternal: vi.fn(),
      git: mockGit({ behind: 3, ahead: 2, conflictError: conflictOut }),
    });

    const status = await checker.checkNow();
    expect(status.updateAvailable).toBe(true);
    expect(status.install).toBeUndefined();
    expect(status.problem).toContain("firstmateSeat.ts");
    expect(status.problem).toContain("SubscriptionsTab.tsx");

    const installResult = await checker.install();
    expect(installResult.ok).toBe(false);
    expect(end).not.toHaveBeenCalled();
  });

  it("keeps the running app untouched if the staged test gate or build fails", async () => {
    const end = vi.fn();
    const handOverSwap = vi.fn(async () => {});
    const checker = createForkUpdateChecker({
      marker: MARKER,
      currentVersion: "0.8.19",
      channel: () => "stable",
      saving: createUpdateSaving(undefined),
      end,
      openExternal: vi.fn(),
      git: mockGit({ behind: 2, ahead: 2 }),
      stageBuild: vi.fn(async () => ({
        ok: false as const,
        problem: "Custom feature survival tests failed. Your app was left untouched.",
      })),
      handOverSwap,
    });

    const result = await checker.install();
    expect(result).toEqual({
      ok: false,
      problem: "Custom feature survival tests failed. Your app was left untouched.",
    });
    expect(handOverSwap).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  });

  it("hands off atomic swap and exits cleanly only after staged build and tests succeed", async () => {
    const end = vi.fn();
    const handOverSwap = vi.fn(async () => {});
    const checker = createForkUpdateChecker({
      marker: MARKER,
      currentVersion: "0.8.19",
      channel: () => "stable",
      saving: createUpdateSaving(undefined),
      end,
      openExternal: vi.fn(),
      git: mockGit({ behind: 2, ahead: 2 }),
      stageBuild: vi.fn(async () => ({
        ok: true as const,
        stagedDir: "/repo/custom-fork/dist-staging/win-unpacked",
        version: "0.8.20",
      })),
      handOverSwap,
    });

    const result = await checker.install();
    expect(result).toEqual({ ok: true });
    expect(handOverSwap).toHaveBeenCalledWith(
      expect.objectContaining({
        stagedDir: "/repo/custom-fork/dist-staging/win-unpacked",
        executableName: "Infinitary.exe",
      }),
    );
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("parses merge-tree conflicts and generates safe atomic swap script with rollback", () => {
    expect(
      parseMergeTreeConflicts(
        "CONFLICT (content): Merge conflict in src/core/routing/router.ts\n",
      ),
    ).toEqual(["src/core/routing/router.ts"]);

    const script = buildAtomicSwapScript({
      pid: 12345,
      liveDir: "D:\\app\\dist\\win-unpacked",
      stagedDir: "D:\\app\\dist-staging\\win-unpacked",
      previousDir: "D:\\app\\dist\\win-unpacked.previous",
      executableName: "Infinitary.exe",
    });
    expect(script).toContain("Get-Process -Id 12345");
    expect(script).toContain("Move-Item -LiteralPath $live -Destination $prev -Force");
    expect(script).toContain("Move-Item -LiteralPath $staged -Destination $live -Force");
    expect(script).toContain("Move-Item -LiteralPath $prev -Destination $live -Force");
  });
});
