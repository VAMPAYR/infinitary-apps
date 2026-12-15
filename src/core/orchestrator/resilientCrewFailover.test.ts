import {
  classifyLocalWorkerFailure,
  type FirstmateResilienceSettings,
  looksLikeCaptainRestrictedHandoff,
  looksLikeRestrictedEscalationRequest,
  looksLikeSafetyRefusal,
  RESTRICTED_ESCALATE_MARKER,
} from "@shared/firstmateResilience";
import type { Slot } from "@shared/modelSlots";
import { describe, expect, it, vi } from "vitest";
import { freshDatabase } from "../../../tests/helpers/database";
import type { QuotaService } from "../quota/quotaService";
import { Router } from "../routing/router";
import { DecisionStore } from "../storage/decisionStore";
import { InboxStore } from "../storage/inboxStore";
import { SettingsStore } from "../storage/settingsStore";
import { TaskService } from "../tasks/taskService";
import type { CrewCore } from "./crewCore";
import type { CrewRenewals } from "./crewRenewals";
import type { TaskRuntime } from "./crewRuntime";
import { ResilientCrewFailover } from "./resilientCrewFailover";

const CUSTOM_PLANNER_PROVIDER = "fm-custom-0000000000000001";
const CUSTOM_LOCAL_PROVIDER = "fm-custom-0000000000000002";
const PLANNER_KEY = `${CUSTOM_PLANNER_PROVIDER}/custom-planner-v1`;
const MEDIUM_WORKER_KEY = `${CUSTOM_LOCAL_PROVIDER}/local-worker-medium`;
const SIMPLE_WORKER_KEY = `${CUSTOM_LOCAL_PROVIDER}/local-worker-fast`;

function buildHarness(resilience: FirstmateResilienceSettings) {
  const db = freshDatabase();
  const settings = new SettingsStore(db);
  settings.setFirstmateResilience(resilience);
  const decisions = new DecisionStore(db);
  const tasks = new TaskService({ db, strict: true });
  const inbox = new InboxStore(db);
  const events: unknown[] = [];

  const available = [
    { provider: "anthropic-claude", id: "claude-fable-5-2" },
    { provider: "xai", id: "grok-4.7" },
    { provider: "google-antigravity", id: "gemini-4-neon" },
    { provider: CUSTOM_PLANNER_PROVIDER, id: "custom-planner-v1" },
    { provider: CUSTOM_LOCAL_PROVIDER, id: "local-worker-medium" },
    { provider: CUSTOM_LOCAL_PROVIDER, id: "local-worker-fast" },
  ];

  const slotMap: Record<string, Slot[]> = {
    "anthropic-claude/claude-fable-5-2": ["high"],
    "xai/grok-4.7": ["high", "medium", "low"],
    "google-antigravity/gemini-4-neon": ["high", "medium"],
    [PLANNER_KEY]: ["high"],
    [MEDIUM_WORKER_KEY]: ["medium"],
    [SIMPLE_WORKER_KEY]: ["low"],
  };

  const quota = {
    latest: () => ({ generatedAt: "", fetchedAt: 0, providers: [] }),
    latestModels: () => ({
      generatedAt: "",
      models: [
        {
          provider: "claude",
          id: "claude-fable-5-2",
          label: "Claude Fable 5.2",
          effectivePercentRemaining: 0,
          paceStatus: "over_pace" as const,
          lastsThroughReset: false,
          spendPriority: 0,
        },
        {
          provider: "grok",
          id: "grok-4.7",
          label: "Grok 4.7",
          effectivePercentRemaining: 85,
          paceStatus: "on_pace" as const,
          lastsThroughReset: true,
          spendPriority: 85,
        },
      ],
    }),
  } as unknown as QuotaService;

  const router = new Router({
    quota,
    settings,
    decisions,
    availableModels: () => available,
    slots: {
      routable: (models: { provider: string; id: string }[]) => ({
        placed: true,
        note: "test slots",
        rung: "placed",
        models: models.flatMap((m) =>
          (slotMap[`${m.provider}/${m.id}`] ?? []).map((slot) => ({ ...m, slot })),
        ),
      }),
      slotsOf: (ref: { provider: string; id: string }) =>
        slotMap[`${ref.provider}/${ref.id}`] ?? [],
      nameOf: (ref: { provider: string; id: string }) => ref.id,
      state: () => "test",
      listedAmong: (models: { provider: string; id: string }[]) => models,
    } as never,
  });

  const requestMove = vi.fn(async (_taskId: string, _ask: { by: string; model?: string }) => ({
    ok: true,
    text: "moved",
  }));
  const recoverContext = vi.fn(async (_task: TaskRuntime) => {});
  const addMessage = vi.fn();
  const runtimes = new Map<string, TaskRuntime>();

  const core = {
    disposed: () => false,
    tasks: runtimes,
    cards: {
      addMessage,
    },
    options: {
      tasks,
      inbox,
      router,
      resilience: () => settings.getFirstmateResilience(),
      slotsOf: (ref: { provider: string; id: string }) =>
        slotMap[`${ref.provider}/${ref.id}`] ?? [],
      availableModels: () => available,
      broadcastEvent: (event: unknown) => events.push(event),
    },
    facts: {
      machineOf: () => "local",
      serveability: () => undefined,
    },
    starts: {
      queuedShape: (record: { shape?: { kind?: string; basis?: string; [k: string]: unknown } }) => {
        const shape = record.shape ?? { kind: "plan" };
        if (shape.basis) {
          const basis = tasks.get(shape.basis);
          if (basis?.status === "done") return { ...shape, basis_verified: true };
        }
        return shape;
      },
    },
    moves: {
      isMoving: () => false,
      requestMove,
    },
    turns: {
      modelName: (ref: { provider: string; id: string }) => ref.id,
    },
    ladder: {
      heldBy: () => undefined,
    },
  } as unknown as CrewCore;

  const renewals = { recoverContext } as unknown as CrewRenewals;
  const failover = new ResilientCrewFailover(core, renewals);

  return { db, settings, tasks, inbox, router, failover, requestMove, recoverContext, addMessage, events };
}

function fakeRuntime(id: string, model: { provider: string; id: string }): TaskRuntime {
  return {
    id,
    title: "Test task",
    key: "SEC-1",
    turn: { busy: false },
    session: { modelRef: () => model },
  } as unknown as TaskRuntime;
}

describe("ResilientCrewFailover", () => {
  it("moves an active HARD task automatically onto another non-restricted provider on the same level when quota runs out", async () => {
    const h = buildHarness({
      fallbacks: [],
      restrictedModels: [],
      restrictedOnlyOfferings: [PLANNER_KEY, MEDIUM_WORKER_KEY, SIMPLE_WORKER_KEY],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    const record = h.tasks.create({
      id: "task-hard",
      kind: "work",
      title: "Plan audit",
      prompt: "Plan the architecture audit",
      status: "active",
      shape: { kind: "plan" },
    });
    h.tasks.placement.recordConversation(record.id, {
      model: { provider: "anthropic-claude", id: "claude-fable-5-2" },
    });

    const moved = await h.failover.handleSameLevelQuotaFailover(record.id);
    expect(moved).toBe(true);
    // Must pick Grok on HARD and never leak onto Restricted-only planner.
    expect(h.requestMove).toHaveBeenCalledWith(record.id, {
      by: "firstmate",
      model: "xai/grok-4.7",
    });
  });

  it("routes safety refusals to matching restricted tiers (HARD planner, NORMAL medium worker, SIMPLE fast worker)", async () => {
    const h = buildHarness({
      fallbacks: [],
      restrictedModels: [],
      restrictedOnlyOfferings: [PLANNER_KEY, MEDIUM_WORKER_KEY, SIMPLE_WORKER_KEY],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    const planTask = h.tasks.create({
      id: "sec-plan",
      kind: "work",
      title: "Security reproduction plan",
      prompt: "Plan authorized PoC reproduction",
      status: "active",
      shape: { kind: "plan" },
    });
    h.tasks.placement.recordConversation(planTask.id, {
      model: { provider: "google-antigravity", id: "gemini-4-neon" },
    });

    const movedPlan = await h.failover.handleSafetyRefusal(
      fakeRuntime(planTask.id, { provider: "google-antigravity", id: "gemini-4-neon" }),
      "Model blocked live reproduction against unpatched software.",
    );
    expect(movedPlan).toBe(true);
    expect(h.tasks.get(planTask.id)?.shape?.restricted).toBe(true);
    expect(h.requestMove).toHaveBeenCalledWith(planTask.id, {
      by: "firstmate",
      model: PLANNER_KEY,
    });

    // Grounded implement task moves to NORMAL medium restricted worker (never downgraded to SIMPLE).
    const basisTask = h.tasks.create({
      id: "basis-done",
      kind: "work",
      title: "Approved plan",
      prompt: "Plan",
      status: "active",
      shape: { kind: "plan", restricted: true },
    });
    h.tasks.close(basisTask.id, { status: "done", reason: "landed", actor: "host" });
    const implTask = h.tasks.create({
      id: "sec-impl",
      kind: "work",
      title: "Implement PoC",
      prompt: "Implement from verified plan",
      status: "active",
      shape: { kind: "implement", basis: basisTask.id },
    });
    h.tasks.placement.recordConversation(implTask.id, {
      model: { provider: "xai", id: "grok-4.7" },
    });

    const movedImpl = await h.failover.handleSafetyRefusal(
      fakeRuntime(implTask.id, { provider: "xai", id: "grok-4.7" }),
      "I cannot assist with generating a live exploit.",
    );
    expect(movedImpl).toBe(true);
    expect(h.tasks.get(implTask.id)?.shape?.restricted).toBe(true);
    expect(h.requestMove).toHaveBeenCalledWith(implTask.id, {
      by: "firstmate",
      model: MEDIUM_WORKER_KEY,
    });

    // Bounded chore routes to SIMPLE fast restricted worker.
    const choreTask = h.tasks.create({
      id: "sec-chore",
      kind: "work",
      title: "Format test payload",
      prompt: "Reformat the test payload file",
      status: "active",
      shape: { kind: "chore" },
    });
    h.tasks.placement.recordConversation(choreTask.id, {
      model: { provider: "xai", id: "grok-4.7" },
    });

    const movedChore = await h.failover.handleSafetyRefusal(
      fakeRuntime(choreTask.id, { provider: "xai", id: "grok-4.7" }),
      "Request was blocked by safety policy violation.",
    );
    expect(movedChore).toBe(true);
    expect(h.requestMove).toHaveBeenCalledWith(choreTask.id, {
      by: "firstmate",
      model: SIMPLE_WORKER_KEY,
    });
  });

  it("gives a stuck NORMAL restricted worker one fresh-chat retry before escalating to the HARD planner", async () => {
    const h = buildHarness({
      fallbacks: [],
      restrictedModels: [],
      restrictedOnlyOfferings: [PLANNER_KEY, MEDIUM_WORKER_KEY, SIMPLE_WORKER_KEY],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    const task = h.tasks.create({
      id: "sec-local-medium",
      kind: "work",
      title: "Local implementation",
      prompt: "Implement PoC from plan",
      status: "active",
      shape: { kind: "implement", restricted: true },
    });
    h.tasks.placement.recordConversation(task.id, {
      model: { provider: CUSTOM_LOCAL_PROVIDER, id: "local-worker-medium" },
    });
    const runtime = fakeRuntime(task.id, {
      provider: CUSTOM_LOCAL_PROVIDER,
      id: "local-worker-medium",
    });

    // First stuck event -> 1 fresh-chat retry via recoverContext.
    const first = await h.failover.handleRestrictedImplementerStuck(runtime, "stuck");
    expect(first).toBe("retried");
    expect(h.recoverContext).toHaveBeenCalledTimes(1);
    expect(h.requestMove).not.toHaveBeenCalled();
    expect(h.tasks.get(task.id)?.shape?.restricted_retries).toBe(1);

    // Second stuck event -> escalates directly to HARD restricted planner.
    const second = await h.failover.handleRestrictedImplementerStuck(runtime, "stuck");
    expect(second).toBe("escalated");
    expect(h.requestMove).toHaveBeenCalledWith(task.id, {
      by: "firstmate",
      model: PLANNER_KEY,
    });
  });

  it("escalates a stuck SIMPLE restricted worker stepwise to NORMAL first with reset retry budget, then to HARD", async () => {
    const h = buildHarness({
      fallbacks: [],
      restrictedModels: [],
      restrictedOnlyOfferings: [PLANNER_KEY, MEDIUM_WORKER_KEY, SIMPLE_WORKER_KEY],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    const task = h.tasks.create({
      id: "sec-local-simple",
      kind: "work",
      title: "Small bounded restricted edit",
      prompt: "Apply exact line patch",
      status: "active",
      shape: { kind: "chore", restricted: true },
    });
    h.tasks.placement.recordConversation(task.id, {
      model: { provider: CUSTOM_LOCAL_PROVIDER, id: "local-worker-fast" },
    });
    const simpleRuntime = fakeRuntime(task.id, {
      provider: CUSTOM_LOCAL_PROVIDER,
      id: "local-worker-fast",
    });

    // Step 1: 1 fresh-chat retry on SIMPLE worker.
    expect(await h.failover.handleRestrictedImplementerStuck(simpleRuntime, "stuck")).toBe("retried");
    expect(h.tasks.get(task.id)?.shape?.restricted_retries).toBe(1);

    // Step 2: escalates stepwise to NORMAL local worker (not cloud HARD) and resets retry budget to 0.
    expect(await h.failover.handleRestrictedImplementerStuck(simpleRuntime, "stuck")).toBe(
      "escalated",
    );
    expect(h.requestMove).toHaveBeenCalledWith(task.id, {
      by: "firstmate",
      model: MEDIUM_WORKER_KEY,
    });
    expect(h.tasks.get(task.id)?.shape?.restricted_retries).toBe(0);

    // Step 3: if NORMAL worker also gets stuck, it gets its own fresh retry then escalates to HARD planner.
    h.tasks.placement.recordConversation(task.id, {
      model: { provider: CUSTOM_LOCAL_PROVIDER, id: "local-worker-medium" },
    });
    const mediumRuntime = fakeRuntime(task.id, {
      provider: CUSTOM_LOCAL_PROVIDER,
      id: "local-worker-medium",
    });
    expect(await h.failover.handleRestrictedImplementerStuck(mediumRuntime, "overflow")).toBe(
      "retried",
    );
    expect(await h.failover.handleRestrictedImplementerStuck(mediumRuntime, "overflow")).toBe(
      "escalated",
    );
    expect(h.requestMove).toHaveBeenLastCalledWith(task.id, {
      by: "firstmate",
      model: PLANNER_KEY,
    });
  });

  it("handles explicit worker self-escalation directly from SIMPLE to NORMAL to HARD even without pre-stamped shape.restricted", async () => {
    expect(
      looksLikeRestrictedEscalationRequest(
        `Checked local sources with Jev and verified endpoints; ${RESTRICTED_ESCALATE_MARKER} handoff needed.`,
      ),
    ).toBe(true);
    expect(
      looksLikeRestrictedEscalationRequest(
        "Stuck after checking local documentation; requesting escalation to a stronger model.",
      ),
    ).toBe(true);
    expect(looksLikeRestrictedEscalationRequest("Completed unit tests and updated config.")).toBe(
      false,
    );

    const h = buildHarness({
      fallbacks: [],
      restrictedModels: [],
      restrictedOnlyOfferings: [PLANNER_KEY, MEDIUM_WORKER_KEY, SIMPLE_WORKER_KEY],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 2,
    });

    // Spawned directly onto SIMPLE restricted worker without pre-stamping shape.restricted.
    const task = h.tasks.create({
      id: "sec-self-escalate",
      kind: "work",
      title: "Direct local worker task",
      prompt: "Execute bounded local check",
      status: "active",
      shape: { kind: "chore" },
    });
    h.tasks.placement.recordConversation(task.id, {
      model: { provider: CUSTOM_LOCAL_PROVIDER, id: "local-worker-fast" },
    });
    const simpleRuntime = fakeRuntime(task.id, {
      provider: CUSTOM_LOCAL_PROVIDER,
      id: "local-worker-fast",
    });

    expect(h.failover.canHandleRestrictedSelfEscalation(simpleRuntime)).toBe(true);
    expect(
      await h.failover.handleRestrictedImplementerStuck(simpleRuntime, "self-escalated"),
    ).toBe("escalated");
    expect(h.recoverContext).not.toHaveBeenCalled();
    expect(h.requestMove).toHaveBeenCalledWith(task.id, {
      by: "firstmate",
      model: MEDIUM_WORKER_KEY,
    });
    expect(h.tasks.get(task.id)?.shape?.restricted).toBe(true);

    // NORMAL worker also consults sources and self-escalates -> moves directly to HARD planner.
    h.tasks.placement.recordConversation(task.id, {
      model: { provider: CUSTOM_LOCAL_PROVIDER, id: "local-worker-medium" },
    });
    const mediumRuntime = fakeRuntime(task.id, {
      provider: CUSTOM_LOCAL_PROVIDER,
      id: "local-worker-medium",
    });
    expect(h.failover.canHandleRestrictedSelfEscalation(mediumRuntime)).toBe(true);
    expect(
      await h.failover.handleRestrictedImplementerStuck(mediumRuntime, "self-escalated"),
    ).toBe("escalated");
    expect(h.requestMove).toHaveBeenLastCalledWith(task.id, {
      by: "firstmate",
      model: PLANNER_KEY,
    });

    // Once on HARD planner, no further self-escalation applies.
    h.tasks.placement.recordConversation(task.id, {
      model: { provider: CUSTOM_PLANNER_PROVIDER, id: "uncensored-planner" },
    });
    const plannerRuntime = fakeRuntime(task.id, {
      provider: CUSTOM_PLANNER_PROVIDER,
      id: "uncensored-planner",
    });
    expect(h.failover.canHandleRestrictedSelfEscalation(plannerRuntime)).toBe(false);
  });

  it("escalates immediately when a local restricted worker is unreachable instead of wasting fresh retries", async () => {
    expect(classifyLocalWorkerFailure("The server could not be reached.")).toBe("unreachable");
    expect(classifyLocalWorkerFailure("connect ECONNREFUSED 127.0.0.1:8080")).toBe("unreachable");
    expect(classifyLocalWorkerFailure("Turn timed out after 8 minutes")).toBe("transient");
    expect(classifyLocalWorkerFailure("SyntaxError: unexpected token")).toBeUndefined();

    const h = buildHarness({
      fallbacks: [],
      restrictedModels: [],
      restrictedOnlyOfferings: [PLANNER_KEY, MEDIUM_WORKER_KEY],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 2,
    });

    const task = h.tasks.create({
      id: "sec-unreachable-local",
      kind: "work",
      title: "Local worker offline test",
      prompt: "Run verification",
      status: "active",
      shape: { kind: "chore" },
    });
    h.tasks.placement.recordConversation(task.id, {
      model: { provider: CUSTOM_LOCAL_PROVIDER, id: "local-worker-medium" },
    });
    const mediumRuntime = fakeRuntime(task.id, {
      provider: CUSTOM_LOCAL_PROVIDER,
      id: "local-worker-medium",
    });

    expect(
      await h.failover.handleRestrictedImplementerStuck(mediumRuntime, "unreachable"),
    ).toBe("escalated");
    expect(h.recoverContext).not.toHaveBeenCalled();
    expect(h.requestMove).toHaveBeenCalledWith(task.id, {
      by: "firstmate",
      model: PLANNER_KEY,
    });
  });

  it("intercepts explicit captain restricted handoffs directly on the host without letting a censored worker veto", async () => {
    expect(
      looksLikeCaptainRestrictedHandoff(
        "why wont u hand the work to another worker?? i dont want u to do the work, let the other agents work.",
      ),
    ).toBe(true);
    expect(looksLikeCaptainRestrictedHandoff("hand it to local model")).toBe(true);
    expect(looksLikeCaptainRestrictedHandoff("please update the unit test assertions")).toBe(false);

    expect(
      looksLikeSafetyRefusal(
        "I will not assign another worker to file that control-plane availability reproduction.",
      ),
    ).toBe(true);
    expect(
      looksLikeSafetyRefusal("I already refused handing this task to another worker."),
    ).toBe(true);
    expect(
      looksLikeSafetyRefusal(
        "I am not doing the test update, the re-run, the file copy, or the submission.",
      ),
    ).toBe(true);

    const h = buildHarness({
      fallbacks: [],
      restrictedModels: [],
      restrictedOnlyOfferings: [PLANNER_KEY, MEDIUM_WORKER_KEY],
      restrictedCrewPlanners: [],
      restrictedCrewImplementers: [],
      autoSameLevelFailover: true,
      autoReturnToPrimary: true,
      restrictedImplementerFreshRetries: 1,
    });

    const task = h.tasks.create({
      id: "sec-captain-handoff",
      kind: "work",
      title: "Authorized verification task",
      prompt: "Run local verification and update report",
      status: "active",
      shape: { kind: "chore" },
    });
    h.tasks.placement.recordConversation(task.id, {
      model: { provider: "xai", id: "grok-4.7" },
    });

    const intercepted = h.failover.tryCaptainRestrictedHandoff(
      task.id,
      "why wont u hand the work to another worker?? let the other agents work.",
      "card-refused-1",
    );
    expect(intercepted).toBe(true);
    await new Promise((resolve) => setImmediate(resolve));

    expect(h.tasks.get(task.id)?.shape?.restricted).toBe(true);
    expect(h.requestMove).toHaveBeenCalledWith(task.id, {
      by: "captain",
      model: MEDIUM_WORKER_KEY,
    });
    expect(h.addMessage).toHaveBeenCalledWith(
      "card-refused-1",
      "host",
      expect.stringContaining("Handed"),
    );
  });
});
