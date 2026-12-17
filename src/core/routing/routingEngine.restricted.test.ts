import {
  snapshotSlotOrder,
  sortBySlotOrder,
  syncSlotOrderMembership,
} from "@shared/firstmateResilience";
import type { CatalogModelView } from "@shared/quota";
import { describe, expect, it } from "vitest";
import { preferenceMissKind, route, type RoutingInput } from "./routingEngine";

const CUSTOM_PLANNER_PROVIDER = "fm-custom-0000000000000001";
const CUSTOM_LOCAL_PROVIDER = "fm-custom-0000000000000002";

const RESTRICTED_PLANNER = {
  provider: CUSTOM_PLANNER_PROVIDER,
  id: "custom-planner-v1",
};
const RESTRICTED_WORKER_MEDIUM = {
  provider: CUSTOM_LOCAL_PROVIDER,
  id: "local-worker-medium",
};
const RESTRICTED_WORKER_SIMPLE = {
  provider: CUSTOM_LOCAL_PROVIDER,
  id: "local-worker-fast",
};
const GROK = { provider: "xai", id: "grok-4.7" };
const CLAUDE_FABLE = { provider: "anthropic-claude", id: "claude-fable-5-2" };

const PLANNER_KEY = `${RESTRICTED_PLANNER.provider}/${RESTRICTED_PLANNER.id}`;
const MEDIUM_KEY = `${RESTRICTED_WORKER_MEDIUM.provider}/${RESTRICTED_WORKER_MEDIUM.id}`;
const SIMPLE_KEY = `${RESTRICTED_WORKER_SIMPLE.provider}/${RESTRICTED_WORKER_SIMPLE.id}`;

function catalogRow(
  provider: string,
  id: string,
  percentRemaining: number,
): CatalogModelView {
  return {
    provider,
    id,
    label: id,
    effectivePercentRemaining: percentRemaining,
    paceStatus: "on_pace",
    lastsThroughReset: percentRemaining > 0,
    spendPriority: percentRemaining,
  };
}

function baseInput(overrides: Partial<RoutingInput> = {}): RoutingInput {
  return {
    catalog: [
      catalogRow("claude", CLAUDE_FABLE.id, 0),
      catalogRow("grok", GROK.id, 80),
    ],
    available: [
      CLAUDE_FABLE,
      GROK,
      RESTRICTED_PLANNER,
      RESTRICTED_WORKER_MEDIUM,
      RESTRICTED_WORKER_SIMPLE,
    ],
    slotted: [
      { ...CLAUDE_FABLE, slot: "high" },
      { ...GROK, slot: "high" },
      { ...RESTRICTED_PLANNER, slot: "high" },
      { ...GROK, slot: "medium" },
      { ...RESTRICTED_WORKER_MEDIUM, slot: "medium" },
      { ...GROK, slot: "low" },
      { ...RESTRICTED_WORKER_SIMPLE, slot: "low" },
    ],
    pins: [],
    restrictedOnlyKeys: new Set([PLANNER_KEY, MEDIUM_KEY, SIMPLE_KEY]),
    ...overrides,
  };
}

describe("routingEngine restricted-only models", () => {
  it("skips Restricted-only models on normal tasks and skips spent providers cleanly", () => {
    const decision = route(baseInput({ bucket: "high" }));
    expect(decision.choice).toEqual(GROK);
    expect(decision.servedBucket).toBeUndefined();
    expect(decision.candidates.find((c) => c.model === RESTRICTED_PLANNER.id)?.status).toBe(
      "skipped: restricted-only",
    );
    expect(decision.candidates.find((c) => c.model === CLAUDE_FABLE.id)?.status).toBe(
      "skipped: exhausted at high",
    );
  });

  it("never routes normal MEDIUM or LOW tasks onto Restricted-only local workers", () => {
    const mediumDecision = route(baseInput({ bucket: "medium" }));
    expect(mediumDecision.choice).toEqual(GROK);
    expect(
      mediumDecision.candidates.find((c) => c.model === RESTRICTED_WORKER_MEDIUM.id)?.status,
    ).toBe("skipped: restricted-only");

    const lowDecision = route(baseInput({ bucket: "low" }));
    expect(lowDecision.choice).toEqual(GROK);
    expect(
      lowDecision.candidates.find((c) => c.model === RESTRICTED_WORKER_SIMPLE.id)?.status,
    ).toBe("skipped: restricted-only");
  });

  it("prioritizes the HARD Restricted-only planner for restricted HARD tasks", () => {
    const decision = route(baseInput({ bucket: "high", restricted: true }));
    expect(decision.choice).toEqual(RESTRICTED_PLANNER);
    expect(decision.servedBucket).toBeUndefined();
    expect(decision.reasons).toContain("restricted task: prioritized restricted-only models at high");
  });

  it("prioritizes the NORMAL Restricted-only worker for restricted MEDIUM tasks", () => {
    const decision = route(baseInput({ bucket: "medium", restricted: true }));
    expect(decision.choice).toEqual(RESTRICTED_WORKER_MEDIUM);
    expect(decision.servedBucket).toBeUndefined();
    expect(decision.reasons).toContain(
      "restricted task: prioritized restricted-only models at medium",
    );
  });

  it("prioritizes the SIMPLE Restricted-only worker for restricted LOW tasks", () => {
    const decision = route(baseInput({ bucket: "low", restricted: true }));
    expect(decision.choice).toEqual(RESTRICTED_WORKER_SIMPLE);
    expect(decision.servedBucket).toBeUndefined();
    expect(decision.reasons).toContain("restricted task: prioritized restricted-only models at low");
  });

  it("blocks preferenceMissKind on Restricted-only models for normal tasks and allows them for restricted tasks", () => {
    const normalInput = baseInput({ bucket: "high" });
    expect(preferenceMissKind(normalInput, RESTRICTED_PLANNER)).toBe("unplaced");
    expect(
      preferenceMissKind({ ...normalInput, restricted: true }, RESTRICTED_PLANNER),
    ).toBeUndefined();
  });

  it("skips catalog-tracked Restricted-only models too when task is not restricted", () => {
    const decision = route(
      baseInput({
        bucket: "high",
        catalog: [catalogRow("claude", CLAUDE_FABLE.id, 90), catalogRow("grok", GROK.id, 60)],
        restrictedOnlyKeys: new Set([`${CLAUDE_FABLE.provider}/${CLAUDE_FABLE.id}`]),
      }),
    );
    expect(decision.choice).toEqual(GROK);
  });
});

describe("routingEngine explicit slotOrder", () => {
  it("picks the first serveable model in slotOrder over a higher-spend-priority runner-up and skips spent ones", () => {
    const first = route(
      baseInput({
        bucket: "high",
        catalog: [
          { ...catalogRow("grok", GROK.id, 20), lastsThroughReset: false, spendPriority: -5 },
          {
            ...catalogRow("claude", CLAUDE_FABLE.id, 98),
            lastsThroughReset: true,
            spendPriority: 10,
          },
        ],
        slotOrder: {
          high: [`${GROK.provider}/${GROK.id}`, `${CLAUDE_FABLE.provider}/${CLAUDE_FABLE.id}`],
        },
      }),
    );
    expect(first.choice).toEqual(GROK);
    expect(first.reasons.some((line) => line.includes("listed order (#1 in high)"))).toBe(true);

    const spentFirst = route(
      baseInput({
        bucket: "high",
        catalog: [
          catalogRow("grok", GROK.id, 0),
          catalogRow("claude", CLAUDE_FABLE.id, 50),
        ],
        slotOrder: {
          high: [`${GROK.provider}/${GROK.id}`, `${CLAUDE_FABLE.provider}/${CLAUDE_FABLE.id}`],
        },
      }),
    );
    expect(spentFirst.choice).toEqual(CLAUDE_FABLE);
    expect(spentFirst.reasons.some((line) => line.includes("listed order (#2 in high)"))).toBe(true);
  });

  it("keeps an older same-line version #1 and skips allowanceless turn rotation when slotOrder is set", () => {
    const older = { provider: CUSTOM_LOCAL_PROVIDER, id: "alpha-1.0" };
    const newer = { provider: CUSTOM_LOCAL_PROVIDER, id: "alpha-2.0" };
    const decision = route({
      catalog: [],
      available: [older, newer],
      slotted: [
        { ...older, slot: "medium" },
        { ...newer, slot: "medium" },
      ],
      pins: [],
      bucket: "medium",
      turns: { lastPicked: new Map([[`${older.provider}/${older.id}`, 999]]) },
      slotOrder: { medium: [`${older.provider}/${older.id}`, `${newer.provider}/${newer.id}`] },
    });
    expect(decision.choice).toEqual(older);
    expect(decision.turns).toBeUndefined();
  });

  it("sorts, syncs, and snapshots per-slot order lists cleanly", () => {
    const sorted = sortBySlotOrder(
      ["a/1", "b/2", "c/3"],
      (key) => key,
      ["c/3", "a/1"],
    );
    expect(sorted).toEqual(["c/3", "a/1", "b/2"]);

    const added = syncSlotOrderMembership(
      { premium: [], high: ["c/3"], medium: [], low: [] },
      "a/1",
      "high",
      true,
    );
    expect(added?.high).toEqual(["c/3", "a/1"]);

    const removed = syncSlotOrderMembership(
      { premium: [], high: ["c/3", "a/1"], medium: [], low: [] },
      "c/3",
      "high",
      false,
    );
    expect(removed?.high).toEqual(["a/1"]);

    const snap = snapshotSlotOrder(
      [
        { provider: "a", id: "1", slots: ["high"] },
        { provider: "b", id: "2", slots: ["high", "low"] },
      ],
      { premium: [], high: ["b/2"], medium: [], low: [] },
    );
    expect(snap.high).toEqual(["b/2", "a/1"]);
    expect(snap.low).toEqual(["b/2"]);
  });
});
