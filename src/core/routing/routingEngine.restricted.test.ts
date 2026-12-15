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
