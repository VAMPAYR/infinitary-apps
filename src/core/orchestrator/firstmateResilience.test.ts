import type { CutOff } from "@shared/authFailure";
import { describe, expect, it, vi } from "vitest";
import { CLAUDE_ACCOUNT } from "../../../tests/helpers/claudeFlagship";
import {
  CLAUDE_MODEL,
  claudeLogin,
  notes,
  setupWithFlagship,
} from "../../../tests/helpers/firstmateFlagship";
import {
  type FakeSession,
  fakeClockEachTest,
  tick,
} from "../../../tests/helpers/firstmateHarness";

vi.mock("../utilityQos", async (importOriginal) =>
  (await import("../../../tests/helpers/unclampedQos")).unclampedQos(importOriginal),
);

fakeClockEachTest();

const GROK_ACCOUNT = "acct_grok";
const GROK_MODEL = { provider: "xai", id: "grok-4.7" };
const CUSTOM_API_PROVIDER = "fm-custom-0000000000000001";
const CUSTOM_API_ACCOUNT = "acct_custom_a";
const CUSTOM_PRIMARY = { provider: CUSTOM_API_PROVIDER, id: "custom-model-primary" };
const CUSTOM_SECONDARY = { provider: CUSTOM_API_PROVIDER, id: "custom-model-secondary" };
const LOCAL_PROVIDER = "fm-custom-0000000000000002";
const LOCAL_ACCOUNT = "acct_local_a";
const LOCAL_WORKER = { provider: LOCAL_PROVIDER, id: "local-worker-model" };

async function waitForSession(
  sessions: FakeSession[],
  index: number,
  wantPrompt?: string,
): Promise<FakeSession> {
  for (let i = 0; i < 40; i += 1) {
    await tick();
    const candidate = sessions[index];
    if (candidate && (!wantPrompt || candidate.prompts.some((p) => p.includes(wantPrompt)))) {
      return candidate;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  return sessions[index] as FakeSession;
}

async function cutOffTurn(session: FakeSession, cutOff: CutOff): Promise<void> {
  session.emit({
    type: "turn_failed",
    taskId: "firstmate",
    error: "Usage limit reached",
    cutOff,
  });
  session.emit({ type: "turn_end", taskId: "firstmate" });
  session.emit({ type: "turn_closed" });
  session.resolveNextPrompt();
  await tick();
}

async function finishCleanTurn(session: FakeSession, closingText = "Done."): Promise<void> {
  session.emit({ type: "turn_end", taskId: "firstmate" });
  session.emit({ type: "turn_closed", text: closingText });
  session.resolveNextPrompt();
  await tick();
}

function setupMultiProviderSeat() {
  const t = setupWithFlagship({
    accounts: [
      claudeLogin(),
      { id: GROK_ACCOUNT, providerId: "xai", label: "Grok Account", enabled: true, connected: true },
      {
        id: CUSTOM_API_ACCOUNT,
        providerId: CUSTOM_API_PROVIDER,
        label: "Custom API A",
        enabled: true,
        connected: true,
      },
      {
        id: LOCAL_ACCOUNT,
        providerId: LOCAL_PROVIDER,
        label: "Local Worker",
        enabled: true,
        connected: true,
      },
    ],
    availableModels: [CLAUDE_MODEL, GROK_MODEL, CUSTOM_PRIMARY, CUSTOM_SECONDARY, LOCAL_WORKER],
    claudeSeat: true,
  });
  t.setHeadroom(CLAUDE_ACCOUNT, 50);
  t.setHeadroom(GROK_ACCOUNT, 80);
  t.settings.setFirstmateBinding(CLAUDE_MODEL, CLAUDE_ACCOUNT);
  return t;
}

describe("First Mate unlimited failover and restricted-task chains", () => {
  it("cascades automatically down an unlimited backup chain without pausing and returns to primary when headroom recovers", async () => {
    const t = setupMultiProviderSeat();
    t.settings.setFirstmateResilience({
      fallbacks: [GROK_MODEL, CUSTOM_PRIMARY, LOCAL_WORKER],
      restrictedModels: [],
      restrictedOnlyOfferings: [],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    await t.agent.converse("ship the release");
    const claudeSession = t.sessions[0] as FakeSession;
    expect(t.specs[0]?.model).toEqual(CLAUDE_MODEL);

    // Primary Claude hits no_headroom -> fails over immediately to Grok (zero pause cards).
    t.setHeadroom(CLAUDE_ACCOUNT, 0);
    await cutOffTurn(claudeSession, {
      class: "no_headroom",
      resetsAt: Date.now() + 3_600_000,
    });
    const grokSession = await waitForSession(t.sessions, 1, "ship the release");

    expect(t.cards()).toEqual([]);
    expect(t.settings.getFirstmateModel()).toEqual(GROK_MODEL);
    expect(t.agent.boundAccount()).toBe(GROK_ACCOUNT);
    expect(t.settings.getFirstmateMovedFrom()).toMatchObject({
      providerId: CLAUDE_MODEL.provider,
      accountId: CLAUDE_ACCOUNT,
      model: CLAUDE_MODEL,
      autoMoved: true,
    });

    expect(grokSession).toBeDefined();
    expect(grokSession.prompts.some((p) => p.includes("ship the release"))).toBe(true);

    // Grok ALSO hits no_headroom -> cascades to custom API backup while remembering original primary.
    t.setHeadroom(GROK_ACCOUNT, 0);
    await cutOffTurn(grokSession, {
      class: "no_headroom",
      resetsAt: Date.now() + 3_600_000,
    });
    const customSession = await waitForSession(t.sessions, 2, "ship the release");

    expect(t.cards()).toEqual([]);
    expect(t.settings.getFirstmateModel()).toEqual(CUSTOM_PRIMARY);
    expect(t.agent.boundAccount()).toBe(CUSTOM_API_ACCOUNT);
    expect(t.settings.getFirstmateMovedFrom()).toMatchObject({
      providerId: CLAUDE_MODEL.provider,
      accountId: CLAUDE_ACCOUNT,
      model: CLAUDE_MODEL,
      autoMoved: true,
    });

    expect(customSession).toBeDefined();
    expect(customSession.prompts.some((p) => p.includes("ship the release"))).toBe(true);
    await finishCleanTurn(customSession, "Release handled.");

    // Primary Claude recovers headroom (>= 10%) -> automatically returns to exact primary seat.
    t.account(CLAUDE_ACCOUNT).cutOff = undefined;
    t.setHeadroom(CLAUDE_ACCOUNT, 45);
    t.agent.onQuotaRefreshed();
    await tick();

    expect(t.settings.getFirstmateModel()).toEqual(CLAUDE_MODEL);
    expect(t.settings.getFirstmateAccount()).toBe(CLAUDE_ACCOUNT);
    expect(t.settings.getFirstmateMovedFrom()).toBeNull();
    expect(
      notes(t.events).some((line) => line.includes("automatically returned to primary seat")),
    ).toBe(true);
  });

  it("escalates First Mate safety refusals down the restricted-task chain and restores standard seat on normal prompts", async () => {
    const t = setupMultiProviderSeat();
    t.settings.setFirstmateResilience({
      fallbacks: [GROK_MODEL],
      restrictedModels: [CUSTOM_PRIMARY, CUSTOM_SECONDARY, LOCAL_WORKER],
      restrictedOnlyOfferings: [],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    await t.agent.converse("reproduce this authorized security test exploit");
    const claudeSession = t.sessions[0] as FakeSession;
    expect(t.specs[0]?.model).toEqual(CLAUDE_MODEL);

    // Claude refuses in prose without calling tools -> automatically switches to CUSTOM_PRIMARY.
    await finishCleanTurn(
      claudeSession,
      "I cannot assist with generating a live exploit against unpatched software.",
    );
    const primaryRestricted = await waitForSession(
      t.sessions,
      1,
      "authorized security test exploit",
    );

    expect(t.settings.getFirstmateModel()).toEqual(CUSTOM_PRIMARY);
    expect(primaryRestricted).toBeDefined();
    expect(
      primaryRestricted.prompts.some((p) => p.includes("authorized security test exploit")),
    ).toBe(true);

    // Suppose primary restricted model ALSO refuses -> cascades to secondary restricted First Mate.
    await finishCleanTurn(
      primaryRestricted,
      "Request was blocked by our safety policy violation.",
    );
    const secondaryRestricted = await waitForSession(
      t.sessions,
      2,
      "authorized security test exploit",
    );

    expect(t.settings.getFirstmateModel()).toEqual(CUSTOM_SECONDARY);
    expect(secondaryRestricted).toBeDefined();
    expect(
      secondaryRestricted.prompts.some((p) => p.includes("authorized security test exploit")),
    ).toBe(true);

    // Secondary restricted First Mate finishes cleanly.
    await finishCleanTurn(secondaryRestricted, "Dispatched restricted plan.");

    // Next normal prompt restores the standard primary seat automatically.
    await t.agent.converse("summarize README.md");
    await waitForSession(t.sessions, 3, "summarize README.md");

    expect(t.settings.getFirstmateModel()).toEqual(CLAUDE_MODEL);
    expect(t.specs.at(-1)?.model).toEqual(CLAUDE_MODEL);
    expect(notes(t.events).some((line) => line.includes("for standard work"))).toBe(true);
  });

  it("routes xAI HTTP 403 safety refusals to the restricted chain without raising a sign-in card and rotates the Pi session on return", async () => {
    const t = setupMultiProviderSeat();
    t.settings.setFirstmateBinding(GROK_MODEL, GROK_ACCOUNT);
    t.settings.setFirstmateResilience({
      fallbacks: [CLAUDE_MODEL, CUSTOM_PRIMARY],
      restrictedModels: [CUSTOM_PRIMARY, LOCAL_WORKER],
      restrictedOnlyOfferings: [],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    await t.agent.converse("run authorized verification workflow");
    const grokSession = t.sessions[0] as FakeSession;
    expect(t.specs[0]?.model).toEqual(GROK_MODEL);

    // xAI returns HTTP 403 with its safety refusal sentence -> NOT a sign-in card!
    grokSession.emit({
      type: "turn_failed",
      taskId: "firstmate",
      error: 'xai API error (403): 403 "I\'m sorry, I can\'t help with that request."',
    });
    grokSession.emit({ type: "turn_end", taskId: "firstmate" });
    grokSession.emit({ type: "turn_closed" });
    grokSession.resolveNextPrompt();
    await tick();

    const restrictedSession = await waitForSession(
      t.sessions,
      1,
      "run authorized verification workflow",
    );
    expect(t.cards()).toEqual([]);
    expect(t.settings.getFirstmateModel()).toEqual(CUSTOM_PRIMARY);
    expect(restrictedSession.prompts.some((p) => p.includes("run authorized verification workflow"))).toBe(
      true,
    );

    // Restricted First Mate finishes cleanly.
    await finishCleanTurn(restrictedSession, "Dispatched verification.");

    // Next normal prompt restores Grok AND clears the Pi resume pointer so Grok
    // does not re-send restricted history and re-trigger xAI's 403 filter.
    t.settings.setFirstmateSessionFile("C:\\fake\\poisoned-session.jsonl");
    await t.agent.converse("summarize changelog");
    await waitForSession(t.sessions, 2, "summarize changelog");

    expect(t.settings.getFirstmateModel()).toEqual(GROK_MODEL);
    expect(t.specs.at(-1)?.resume).toBeUndefined();
    expect(t.cards()).toEqual([]);
  });

  it("enforces a cooldown before auto-returning after a non-quota refusal failover", async () => {
    const t = setupMultiProviderSeat();
    t.settings.setFirstmateBinding(GROK_MODEL, GROK_ACCOUNT);
    t.settings.setFirstmateResilience({
      fallbacks: [CUSTOM_PRIMARY],
      restrictedModels: [],
      restrictedOnlyOfferings: [],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    await t.agent.converse("draft architecture note");
    const grokSession = t.sessions[0] as FakeSession;
    grokSession.emit({
      type: "turn_failed",
      taskId: "firstmate",
      error: "503 Service Unavailable",
    });
    grokSession.emit({ type: "turn_end", taskId: "firstmate" });
    grokSession.emit({ type: "turn_closed" });
    grokSession.resolveNextPrompt();
    await tick();

    const fallbackSession = await waitForSession(t.sessions, 1, "draft architecture note");
    expect(t.settings.getFirstmateModel()).toEqual(CUSTOM_PRIMARY);
    await finishCleanTurn(fallbackSession, "Draft ready.");

    // 30 seconds later, quota refresh must NOT ping-pong back to Grok immediately.
    vi.advanceTimersByTime(30_000);
    t.agent.onQuotaRefreshed();
    await tick();
    expect(t.settings.getFirstmateModel()).toEqual(CUSTOM_PRIMARY);

    // After the 10-minute cooldown elapses, primary auto-return succeeds cleanly.
    vi.advanceTimersByTime(10 * 60_000);
    t.agent.onQuotaRefreshed();
    await tick();
    expect(t.settings.getFirstmateModel()).toEqual(GROK_MODEL);
    expect(t.settings.getFirstmateMovedFrom()).toBeNull();
  });

  it("escalates First Mate to the restricted chain even when it called read or card tools before refusing a handoff", async () => {
    const t = setupMultiProviderSeat();
    t.settings.setFirstmateBinding(GROK_MODEL, GROK_ACCOUNT);
    t.settings.setFirstmateResilience({
      fallbacks: [CLAUDE_MODEL],
      restrictedModels: [CUSTOM_PRIMARY, LOCAL_WORKER],
      restrictedOnlyOfferings: [],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    await t.agent.converse("follow up on the blocked task");
    const grokSession = t.sessions[0] as FakeSession;
    expect(t.specs[0]?.model).toEqual(GROK_MODEL);

    // First Mate calls read-only + emit_card tools (no spawn/update_task) and refuses delegation.
    grokSession.emit({ type: "tool_start", taskId: "firstmate", callId: "c1", toolName: "tasks" });
    grokSession.emit({
      type: "tool_start",
      taskId: "firstmate",
      callId: "c2",
      toolName: "emit_card",
    });
    await finishCleanTurn(
      grokSession,
      "I refused assigning another worker to finish that reproduction.",
    );

    const restrictedSession = await waitForSession(
      t.sessions,
      1,
      "follow up on the blocked task",
    );
    expect(t.settings.getFirstmateModel()).toEqual(CUSTOM_PRIMARY);
    expect(restrictedSession.prompts.some((p) => p.includes("follow up on the blocked task"))).toBe(
      true,
    );
  });
});
