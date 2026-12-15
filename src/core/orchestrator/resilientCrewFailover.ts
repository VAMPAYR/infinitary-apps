import {
  DEFAULT_FIRSTMATE_RESILIENCE,
  type FirstmateResilienceSettings,
  looksLikeCaptainRestrictedHandoff,
} from "@shared/firstmateResilience";
import { offeringKey, parseOfferingKey, type Slot } from "@shared/modelSlots";
import type { WorkShape } from "@shared/routingPolicy";
import { tierFor } from "../routing/policy";
import { LOCAL_MACHINE_ID } from "../session/session";
import type { TaskRecord } from "../storage/taskRecords";
import { TaskService } from "../tasks/taskService";
import { briefCarriesPictures } from "./crewBrief";
import type { CrewCore } from "./crewCore";
import type { CrewRenewals } from "./crewRenewals";
import type { TaskRuntime } from "./crewRuntime";

/**
 * Host-owned crew resilience orchestrator:
 * 1. Automatic same-level quota failover (`autoSameLevelFailover`): when an
 *    active crewmate's provider/account hits `no_headroom`, automatically move
 *    it between turns to another serveable non-restricted model on that exact
 *    same difficulty level so spending one provider never pauses the workflow.
 * 2. Automatic safety-refusal interception: when a cloud crewmate refuses a
 *    task due to safety/policy restrictions, stamp `shape.restricted = true`
 *    and move it automatically onto the matching restricted-only tier (`HARD`
 *    planner or `NORMAL` implementer).
 * 3. Fresh-chat retry before stepwise escalation for restricted workers: when a
 *    lower-tier restricted worker gets stuck or overflows context, retry in a
 *    fresh conversation up to `restrictedImplementerFreshRetries` times, then
 *    escalate stepwise (`SIMPLE` -> `NORMAL` -> `HARD`).
 */
export class ResilientCrewFailover {
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly core: CrewCore,
    private readonly renewals: CrewRenewals,
  ) {}

  private resilience(): FirstmateResilienceSettings {
    return this.core.options.resilience?.() ?? DEFAULT_FIRSTMATE_RESILIENCE;
  }

  private isModelAvailable(key: string): boolean {
    const available = this.core.options.availableModels?.();
    if (!available) return true;
    return available.some((ref) => offeringKey(ref) === key);
  }

  private slotsOf(key: string): Slot[] {
    const { provider, id } = parseOfferingKey(key);
    if (!provider || !id) return [];
    return this.core.options.slotsOf?.({ provider, id }) ?? [];
  }

  private currentModelKey(record: TaskRecord, task?: TaskRuntime): string | undefined {
    const live = task?.session?.modelRef();
    if (live) return offeringKey(live);
    return record.model ?? undefined;
  }

  /**
   * Whether `record` is currently executing on a `low`-only (`SIMPLE`)
   * restricted worker (such as a fast small local model) that should escalate
   * stepwise to `medium` (`NORMAL`) before cloud `high` (`HARD`) planners.
   */
  isSimpleRestrictedWorker(record: TaskRecord, currentKey: string | undefined): boolean {
    if (!currentKey) return false;
    const settings = this.resilience();
    if (!settings.restrictedOnlyOfferings.includes(currentKey)) return false;
    const slots = this.slotsOf(currentKey);
    return (
      slots.includes("low") &&
      !slots.includes("medium") &&
      !slots.includes("high") &&
      !slots.includes("premium")
    );
  }

  /**
   * Whether `record` is currently executing on a lower-tier restricted
   * worker (`SIMPLE` or `NORMAL`) rather than a `HARD` restricted planner.
   * Matches both tasks stamped `shape.restricted = true` and tasks directly
   * assigned onto a configured restricted-only lower-tier worker.
   */
  isRestrictedImplementer(record: TaskRecord, currentKey: string | undefined): boolean {
    if (!currentKey) return false;
    const settings = this.resilience();
    const cfgImplementers = new Set(
      settings.restrictedCrewImplementers.map((ref) => offeringKey(ref)),
    );
    if (cfgImplementers.has(currentKey)) return true;
    if (!settings.restrictedOnlyOfferings.includes(currentKey)) return false;
    const slots = this.slotsOf(currentKey);
    const hasHigh = slots.includes("high") || slots.includes("premium");
    const hasLower = slots.includes("medium") || slots.includes("low");
    return hasLower && !hasHigh;
  }

  /**
   * Resolve the highest-priority available restricted model for `record`,
   * separating `high`/`premium` planners, `medium` implementers, and `low`
   * bounded workers so medium or hard tasks never downgrade onto a small `low`
   * model unless explicitly forced.
   */
  pickRestrictedTarget(
    record: TaskRecord,
    currentKey: string | undefined,
    mode: "auto" | "planner" | "implementer" | "simple",
  ): string | undefined {
    const settings = this.resilience();
    const board = settings.restrictedOnlyOfferings;
    const boardHigh = board.filter((key) => {
      const slots = this.slotsOf(key);
      return slots.includes("high") || slots.includes("premium");
    });
    const boardMedium = board.filter((key) => {
      const slots = this.slotsOf(key);
      return slots.includes("medium") && !slots.includes("high") && !slots.includes("premium");
    });
    const boardLow = board.filter((key) => {
      const slots = this.slotsOf(key);
      return (
        slots.includes("low") &&
        !slots.includes("medium") &&
        !slots.includes("high") &&
        !slots.includes("premium")
      );
    });
    const cfgPlanners = settings.restrictedCrewPlanners.map((ref) => offeringKey(ref));
    const cfgImplementers = settings.restrictedCrewImplementers.map((ref) => offeringKey(ref));

    let ordered: string[];
    if (mode === "planner") {
      ordered = [...boardHigh, ...cfgPlanners];
    } else if (mode === "implementer") {
      ordered = [...boardMedium, ...cfgImplementers];
    } else if (mode === "simple") {
      ordered = [...boardLow, ...boardMedium, ...cfgImplementers];
    } else {
      const tier = tierFor(this.core.starts.queuedShape(record)).bucket ?? "high";
      if (tier === "low") {
        ordered = [
          ...boardLow,
          ...boardMedium,
          ...cfgImplementers,
          ...boardHigh,
          ...cfgPlanners,
          ...board,
        ];
      } else if (tier === "medium") {
        ordered = [...boardMedium, ...cfgImplementers, ...boardHigh, ...cfgPlanners];
      } else {
        ordered = [...boardHigh, ...cfgPlanners, ...boardMedium, ...cfgImplementers];
      }
    }
    const seen = new Set<string>();
    for (const key of ordered) {
      if (!key || seen.has(key) || key === currentKey) continue;
      seen.add(key);
      if (!this.isModelAvailable(key)) continue;
      return key;
    }
    return undefined;
  }

  /** Next escalation rung for a stuck restricted worker (`low -> medium -> high`). */
  private pickEscalationTarget(
    record: TaskRecord,
    currentKey: string | undefined,
  ): { key: string; steppedToMedium: boolean } | undefined {
    if (this.isSimpleRestrictedWorker(record, currentKey)) {
      const medium = this.pickRestrictedTarget(record, currentKey, "implementer");
      if (medium) return { key: medium, steppedToMedium: true };
    }
    const planner = this.pickRestrictedTarget(record, currentKey, "planner");
    return planner ? { key: planner, steppedToMedium: false } : undefined;
  }

  /** Whether `key` belongs to any configured restricted-task model list. */
  isAnyRestrictedModel(key: string | undefined): boolean {
    if (!key) return false;
    const settings = this.resilience();
    if (settings.restrictedOnlyOfferings.includes(key)) return true;
    const configured = [
      ...settings.restrictedModels,
      ...settings.restrictedCrewPlanners,
      ...settings.restrictedCrewImplementers,
    ];
    return configured.some((ref) => offeringKey(ref) === key);
  }

  /** Synchronous pre-check so `CrewTurns` knows whether safety refusal will be handled automatically. */
  canHandleSafetyRefusal(task: TaskRuntime): boolean {
    if (this.inFlight.has(task.id)) return false;
    const record = this.core.options.tasks.get(task.id);
    if (!record || TaskService.isClosed(record)) return false;
    const currentKey = this.currentModelKey(record, task);
    if (this.isAnyRestrictedModel(currentKey)) return false;
    return this.pickRestrictedTarget(record, currentKey, "auto") !== undefined;
  }

  /**
   * Match an explicit captain handoff request to a specifically named
   * configured restricted model (by model ID or display name tokens), or fall
   * back to the configured restricted implementer / tier target.
   */
  private pickCaptainRequestedTarget(
    record: TaskRecord,
    currentKey: string | undefined,
    captainWords: string,
  ): { key: string; explicitlyNamed: boolean } | undefined {
    const settings = this.resilience();
    const orderedKeys: string[] = [];
    const seen = new Set<string>();
    for (const key of [
      ...settings.restrictedOnlyOfferings,
      ...settings.restrictedCrewImplementers.map((ref) => offeringKey(ref)),
      ...settings.restrictedCrewPlanners.map((ref) => offeringKey(ref)),
      ...settings.restrictedModels.map((ref) => offeringKey(ref)),
    ]) {
      if (!key || seen.has(key) || key === currentKey) continue;
      seen.add(key);
      if (!this.isModelAvailable(key)) continue;
      orderedKeys.push(key);
    }
    const lower = captainWords.toLowerCase();
    for (const key of orderedKeys) {
      const parsed = parseOfferingKey(key);
      if (!parsed.provider || !parsed.id) continue;
      const displayName = this.core.turns.modelName({ provider: parsed.provider, id: parsed.id });
      const tokens = `${parsed.id} ${displayName}`
        .toLowerCase()
        .split(/[^a-z0-9.]+/)
        .filter((token) => token.length >= 2 && !["local", "model", "the", "and", "for"].includes(token));
      if (tokens.some((token) => lower.includes(token))) {
        return { key, explicitlyNamed: true };
      }
    }
    const prefersImplementer =
      /\b(?:local|implement|coding|worker|run|execute)\b/i.test(captainWords) ||
      !this.isAnyRestrictedModel(currentKey);
    const fallback =
      (prefersImplementer ? this.pickRestrictedTarget(record, currentKey, "implementer") : undefined) ??
      this.pickRestrictedTarget(record, currentKey, "auto") ??
      orderedKeys[0];
    return fallback ? { key: fallback, explicitlyNamed: false } : undefined;
  }

  /**
   * Execute a direct host-owned restricted handoff when the captain explicitly
   * asks on a card thread or Crewmate tab to move/hand the task to another
   * worker, local model, or restricted model. Bypasses censored LLM vetoes.
   */
  tryCaptainRestrictedHandoff(
    taskId: string,
    captainWords: string,
    cardId?: string,
  ): boolean {
    if (this.core.disposed() || this.inFlight.has(taskId)) return false;
    const record = this.core.options.tasks.get(taskId);
    if (!record || record.kind !== "work" || TaskService.isClosed(record)) return false;
    const runtime = this.core.tasks.get(taskId);
    const currentKey = this.currentModelKey(record, runtime);
    const matched = this.pickCaptainRequestedTarget(record, currentKey, captainWords);
    if (!matched) return false;
    const hasActionVerb = /\b(?:hand|give|pass|move|switch|route|assign|delegate|send|use|run|let)\b/i.test(
      captainWords,
    );
    const wantsHandoff =
      looksLikeCaptainRestrictedHandoff(captainWords) || (matched.explicitlyNamed && hasActionVerb);
    if (!wantsHandoff) return false;
    // Never hijack ordinary prompts on a task already running on a restricted model
    // unless the captain explicitly named a different target model or said "another worker".
    if (
      this.isAnyRestrictedModel(currentKey) &&
      !matched.explicitlyNamed &&
      !/\b(?:another\s+worker|other\s+agents?|next\s+tier|stronger\s+model)\b/i.test(captainWords)
    ) {
      return false;
    }

    const targetKey = matched.key;
    this.inFlight.add(taskId);
    void (async () => {
      try {
        this.core.options.tasks.placement.setRestrictedState(taskId, { restricted: true });
        this.core.options.inbox.unstick(taskId);
        this.core.options.inbox.movedProvider(taskId);
        const moved = await this.core.moves.requestMove(taskId, {
          by: "captain",
          model: targetKey,
        });
        const parsed = parseOfferingKey(targetKey);
        const label =
          parsed.provider && parsed.id
            ? this.core.turns.modelName({ provider: parsed.provider, id: parsed.id })
            : targetKey;
        if (moved.ok) {
          if (cardId) {
            this.core.cards.addMessage(
              cardId,
              "host",
              `Handed ${record.key || record.id} directly to ${label}.`,
            );
          }
          this.core.options.broadcastEvent({
            type: "firstmate_note",
            taskId,
            text: `Task ${record.key || record.id} was handed directly by the host to restricted model ${label}.`,
          });
        } else if (cardId) {
          this.core.cards.addMessage(
            cardId,
            "host",
            `Could not switch ${record.key || record.id} to ${label}: ${moved.text}`,
          );
        }
      } catch (caught) {
        console.warn("[crew] direct captain restricted handoff failed:", caught);
      } finally {
        this.inFlight.delete(taskId);
      }
    })();
    return true;
  }

  /** Synchronous pre-check for a stuck or overflowing restricted implementer. */
  canHandleRestrictedStuck(task: TaskRuntime): boolean {
    if (this.inFlight.has(task.id)) return false;
    const record = this.core.options.tasks.get(task.id);
    if (!record || TaskService.isClosed(record)) return false;
    const currentKey = this.currentModelKey(record, task);
    if (!this.isRestrictedImplementer(record, currentKey)) return false;
    const retries = record.shape?.restricted_retries ?? 0;
    const maxRetries = this.resilience().restrictedImplementerFreshRetries;
    if (retries < maxRetries) return true;
    return this.pickEscalationTarget(record, currentKey) !== undefined;
  }

  /**
   * Synchronous pre-check for a lower-tier restricted worker that explicitly
   * requested escalation to the next tier (`SIMPLE -> NORMAL -> HARD`) after
   * consulting local sources.
   */
  canHandleRestrictedSelfEscalation(task: TaskRuntime): boolean {
    if (this.inFlight.has(task.id)) return false;
    const record = this.core.options.tasks.get(task.id);
    if (!record || TaskService.isClosed(record)) return false;
    const currentKey = this.currentModelKey(record, task);
    if (!this.isRestrictedImplementer(record, currentKey)) return false;
    return this.pickEscalationTarget(record, currentKey) !== undefined;
  }

  /**
   * Sweep every active task held on a `no_headroom` cut-off or model hold and
   * automatically fail it over to another available provider on the same level.
   */
  reconcileNoHeadroomTasks(): void {
    if (this.core.disposed() || !this.resilience().autoSameLevelFailover) return;
    const serveability = this.core.facts.serveability();
    if (!serveability) return;
    for (const record of this.core.options.tasks.listActive()) {
      if (record.kind !== "work") continue;
      const runtime = this.core.tasks.get(record.id);
      if (runtime?.turn.busy) continue;
      if (this.inFlight.has(record.id) || this.core.moves.isMoving(record.id)) continue;
      if (record.shape?.model_switch) continue;
      const held = this.core.ladder.heldBy(record);
      if (held?.cutOff.class !== "no_headroom") continue;
      if (serveability.movesByItself?.(record.id, held.account)) continue;
      void this.handleSameLevelQuotaFailover(record.id);
    }
  }

  /**
   * Automatically move an active task whose current provider hit `no_headroom`
   * onto another serveable provider on the EXACT SAME difficulty level.
   */
  async handleSameLevelQuotaFailover(taskId: string): Promise<boolean> {
    if (this.core.disposed() || !this.resilience().autoSameLevelFailover) return false;
    if (this.inFlight.has(taskId) || this.core.moves.isMoving(taskId)) return false;
    const record = this.core.options.tasks.get(taskId);
    if (!record || record.kind !== "work" || record.status !== "active") return false;
    const runtime = this.core.tasks.get(taskId);
    if (runtime?.turn.busy || record.shape?.model_switch) return false;
    const router = this.core.options.router;
    if (!router) return false;
    const currentProvider =
      router.servedProvider(taskId) ??
      (record.model ? parseOfferingKey(record.model).provider || undefined : undefined);
    if (!currentProvider) return false;
    const currentLevel: Slot =
      router.servedChoice(taskId)?.slot ??
      tierFor(this.core.starts.queuedShape(record)).bucket ??
      "medium";

    this.inFlight.add(taskId);
    try {
      const machine = this.core.facts.machineOf(taskId);
      const pool =
        machine === LOCAL_MACHINE_ID
          ? undefined
          : await this.core.options.machines?.served(machine, false, taskId);
      const images = briefCarriesPictures(
        this.core.options.tasks,
        taskId,
        record.shape ?? undefined,
      );
      const prepared = await router.prepare({ ...(pool ? { pool } : {}), images });
      const { override_model_id: _pin, ...baseShape } = this.core.starts.queuedShape(record);
      const sameLevelShape: WorkShape =
        currentLevel === "premium"
          ? { ...baseShape, premium_ask: true, level_ask: undefined }
          : { ...baseShape, premium_ask: undefined, level_ask: currentLevel };
      const preview = router.preview(record.prompt, sameLevelShape, {
        ...prepared,
        taskId,
        withoutProvider: currentProvider,
      });
      const choice = preview.result.choice;
      if (!choice || preview.result.servedBucket) return false;
      const targetKey = offeringKey(choice);
      if (record.model === targetKey) return false;
      const moved = await this.core.moves.requestMove(taskId, {
        by: "firstmate",
        model: targetKey,
      });
      if (!moved.ok) return false;
      this.core.options.broadcastEvent({
        type: "firstmate_note",
        taskId,
        text: `Task ${record.key || record.id} automatically failed over on ${currentLevel} to ${this.core.turns.modelName(choice)} because ${currentProvider} ran out of allowance.`,
      });
      return true;
    } catch (caught) {
      console.warn("[crew] same-level quota failover failed:", caught);
      return false;
    } finally {
      this.inFlight.delete(taskId);
    }
  }

  /**
   * Stamp `shape.restricted = true` on a task that hit a safety/policy refusal
   * and automatically move it onto the matching restricted-only model.
   */
  async handleSafetyRefusal(task: TaskRuntime, _reasonText: string): Promise<boolean> {
    if (this.core.disposed() || this.inFlight.has(task.id)) return false;
    const record = this.core.options.tasks.get(task.id);
    if (!record || TaskService.isClosed(record)) return false;
    const currentKey = this.currentModelKey(record, task);
    const targetKey = this.pickRestrictedTarget(record, currentKey, "auto");
    if (!targetKey) return false;
    this.inFlight.add(task.id);
    try {
      this.core.options.tasks.placement.setRestrictedState(task.id, { restricted: true });
      this.core.options.inbox.unstick(task.id);
      this.core.options.inbox.movedProvider(task.id);
      const moved = await this.core.moves.requestMove(task.id, {
        by: "firstmate",
        model: targetKey,
      });
      if (!moved.ok) return false;
      const parsed = parseOfferingKey(targetKey);
      const label =
        parsed.provider && parsed.id
          ? this.core.turns.modelName({ provider: parsed.provider, id: parsed.id })
          : targetKey;
      this.core.options.broadcastEvent({
        type: "firstmate_note",
        taskId: task.id,
        text: `Task ${record.key || record.id} hit a safety refusal and automatically moved to restricted model ${label}.`,
      });
      return true;
    } catch (caught) {
      console.warn("[crew] safety refusal routing failed:", caught);
      return false;
    } finally {
      this.inFlight.delete(task.id);
    }
  }

  /**
   * Retry a stuck or context-exhausted restricted implementer in a fresh
   * conversation first (`restrictedImplementerFreshRetries`); if it stays stuck
   * or explicitly requests escalation (`self-escalated`) after checking local
   * sources, escalate stepwise (`SIMPLE -> NORMAL -> HARD`).
   */
  async handleRestrictedImplementerStuck(
    task: TaskRuntime,
    reason: "stuck" | "overflow" | "self-escalated" | "unreachable",
  ): Promise<"retried" | "escalated" | "none"> {
    if (this.core.disposed() || this.inFlight.has(task.id)) return "none";
    const record = this.core.options.tasks.get(task.id);
    if (!record || TaskService.isClosed(record)) return "none";
    const currentKey = this.currentModelKey(record, task);
    if (!this.isRestrictedImplementer(record, currentKey)) return "none";
    const retries = record.shape?.restricted_retries ?? 0;
    const maxRetries = this.resilience().restrictedImplementerFreshRetries;

    this.inFlight.add(task.id);
    try {
      const skipFreshRetry = reason === "self-escalated" || reason === "unreachable";
      if (!skipFreshRetry && retries < maxRetries) {
        this.core.options.tasks.placement.setRestrictedState(task.id, {
          restricted: true,
          restricted_retries: retries + 1,
        });
        this.core.options.inbox.unstick(task.id);
        this.core.options.broadcastEvent({
          type: "firstmate_note",
          taskId: task.id,
          text: `Restricted implementer on ${record.key || record.id} hit a snag (${reason}); starting fresh-chat retry ${retries + 1}/${maxRetries} before escalating.`,
        });
        await this.renewals.recoverContext(task);
        return "retried";
      }
      const escalation = this.pickEscalationTarget(record, currentKey);
      if (!escalation) return "none";
      this.core.options.tasks.placement.setRestrictedState(task.id, {
        restricted: true,
        ...(escalation.steppedToMedium ? { restricted_retries: 0 } : {}),
      });
      this.core.options.inbox.unstick(task.id);
      this.core.options.inbox.movedProvider(task.id);
      const moved = await this.core.moves.requestMove(task.id, {
        by: "firstmate",
        model: escalation.key,
      });
      if (!moved.ok) return "none";
      const parsed = parseOfferingKey(escalation.key);
      const label =
        parsed.provider && parsed.id
          ? this.core.turns.modelName({ provider: parsed.provider, id: parsed.id })
          : escalation.key;
      const noteText =
        reason === "self-escalated"
          ? `Restricted worker on ${record.key || record.id} requested escalation after checking sources; handed off automatically to ${label}.`
          : reason === "unreachable"
            ? `Restricted worker on ${record.key || record.id} was unreachable or timed out repeatedly; escalated automatically to ${label}.`
            : `Restricted worker on ${record.key || record.id} stayed stuck after fresh-chat retry; escalated automatically to ${label}.`;
      this.core.options.broadcastEvent({
        type: "firstmate_note",
        taskId: task.id,
        text: noteText,
      });
      return "escalated";
    } catch (caught) {
      console.warn("[crew] restricted implementer recovery/escalation failed:", caught);
      return "none";
    } finally {
      this.inFlight.delete(task.id);
    }
  }
}
