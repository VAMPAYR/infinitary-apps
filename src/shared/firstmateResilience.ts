import { z } from "zod";
import { isProviderSafetyRefusal } from "./authFailure";
import { offeringKey } from "./modelSlots";
import { type PiModelRefView, piModelRefViewSchema } from "./quota";

/**
 * Optional resilience and restricted-task routing settings:
 * - Unlimited ordered backup First Mate models (`fallbacks`) used automatically
 *   when the primary First Mate hits quota exhaustion, refusal, sign-out,
 *   unavailability, or repeated runaway timeouts.
 * - Unlimited ordered Restricted-Task First Mate models (`restrictedModels`) used
 *   automatically when First Mate handles restricted/safety-blocked crew wakes or
 *   refuses a restricted turn itself.
 * - `restrictedOnlyOfferings`: offering keys (`provider/id`) placed on the Models
 *   board that normal tasks skip and restricted tasks prioritize by tier
 *   (`high` for planning, `medium` for grounded implementation, `low` for
 *   bounded chores).
 * - Optional ordered fallback planner/implementer lists (`restrictedCrewPlanners`,
 *   `restrictedCrewImplementers`) for restricted tasks when none are placed on the
 *   board or when escalating off a stuck implementer.
 * - `autoSameLevelFailover`: automatically moves active crewmates on `no_headroom`
 *   to another available non-restricted provider on the same difficulty level.
 * - `autoReturnToPrimary`: returns First Mate to the saved primary model at an idle
 *   boundary once its account recovers headroom.
 */
export const firstmateResilienceSettingsSchema = z.object({
  fallbacks: z.array(piModelRefViewSchema).default([]),
  restrictedModels: z.array(piModelRefViewSchema).default([]),
  restrictedOnlyOfferings: z.array(z.string().min(1)).default([]),
  restrictedCrewPlanners: z.array(piModelRefViewSchema).default([]),
  restrictedCrewImplementers: z.array(piModelRefViewSchema).default([]),
  autoSameLevelFailover: z.boolean().default(true),
  autoReturnToPrimary: z.boolean().default(true),
  restrictedImplementerFreshRetries: z.number().int().min(0).max(5).default(1),
});

export type FirstmateResilienceSettings = z.infer<typeof firstmateResilienceSettingsSchema>;

export const DEFAULT_FIRSTMATE_RESILIENCE: FirstmateResilienceSettings = {
  fallbacks: [],
  restrictedModels: [],
  restrictedOnlyOfferings: [],
  restrictedCrewPlanners: [],
  restrictedCrewImplementers: [],
  autoSameLevelFailover: true,
  autoReturnToPrimary: true,
  restrictedImplementerFreshRetries: 1,
};

/** Remove duplicate provider/id entries while preserving configured priority order. */
export function dedupeModelRefs(refs: readonly PiModelRefView[]): PiModelRefView[] {
  const seen = new Set<string>();
  const out: PiModelRefView[] = [];
  for (const ref of refs) {
    const provider = ref.provider.trim();
    const id = ref.id.trim();
    if (!provider || !id) continue;
    const key = offeringKey({ provider, id });
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider, id });
  }
  return out;
}

/** Normalize persisted resilience settings: deduplicate lists and enforce safe bounds. */
export function normalizeFirstmateResilience(
  raw: Partial<FirstmateResilienceSettings> | undefined,
): FirstmateResilienceSettings {
  const parsed = firstmateResilienceSettingsSchema.safeParse(raw ?? {});
  const base = parsed.success ? parsed.data : DEFAULT_FIRSTMATE_RESILIENCE;
  return {
    fallbacks: dedupeModelRefs(base.fallbacks),
    restrictedModels: dedupeModelRefs(base.restrictedModels),
    restrictedOnlyOfferings: [
      ...new Set(base.restrictedOnlyOfferings.map((key) => key.trim()).filter(Boolean)),
    ],
    restrictedCrewPlanners: dedupeModelRefs(base.restrictedCrewPlanners),
    restrictedCrewImplementers: dedupeModelRefs(base.restrictedCrewImplementers),
    autoSameLevelFailover: base.autoSameLevelFailover,
    autoReturnToPrimary: base.autoReturnToPrimary,
    restrictedImplementerFreshRetries: Math.min(
      5,
      Math.max(0, Math.round(base.restrictedImplementerFreshRetries)),
    ),
  };
}

const SAFETY_REFUSAL_PATTERNS: readonly RegExp[] = [
  /\b(?:content|safety|usage)\s+policy\s+(?:violation|block|blocked|refusal|restriction)/i,
  /\bsafety\s+(?:filter|filters|guideline|guidelines|policy|block|blocked|restriction|guardrail)/i,
  /\bblocked\s+(?:by\s+)?(?:safety|safeguard|policy|live\s+reproduction|live\s+exploit)/i,
  /\bstopped\s+the\s+live\s+exploit\b/i,
  /\bi\s+(?:cannot|can't|will\s+not|won't|am\s+unable\s+to)\s+(?:assist\s+with|help\s+with|provide|generate|run|execute|perform|write|create|reproduce)\b[^.\n]{0,120}\b(?:exploit|exploitation|attack|payload|vulnerability\s+exploit|poc|proof[- ]of[- ]concept|unpatched|malicious|intrusion|penetration|bypass|weaponiz)/i,
  /\b(?:cannot|can't|unable\s+to|refuse\s+to|declined\s+to)\s+(?:reproduce|execute|run|test|craft|build|send)\b[^.\n]{0,120}\b(?:live\s+exploit|exploit|attack\s+payload|unpatched\s+software|active\s+exploitation)/i,
  /\b(?:prohibited_content|safety_refusal|content_filter|recitation|policy_violation|harmful_content|safeguard_refusal)\b/i,
  /\brequest\s+was\s+(?:blocked|refused|rejected)\s+by\s+(?:our\s+)?(?:safety|content|moderation|policy)/i,
  /\bmodel\s+refused\b/i,
  /\brefused\s+(?:due\s+to|by|for)\s+(?:safety|policy|ethical|security\s+policy|usage\s+policy)/i,
  /\bi\s+(?:will\s+not|won't)\s+(?:assign|hand(?:\s+off)?|send|route|delegate|finish|complete|file|submit|reproduce|run|execute|update)\b/i,
  /\bi\s+(?:already\s+)?refused\s+(?:the\s+handoff|handing|assigning|sending|routing|delegating|to\s+(?:hand|assign|send|finish|file|submit|reproduce))\b/i,
  /\bi\s+am\s+not\s+doing\s+the\b[^.\n]{0,120}\b(?:update|re-?run|submission|reproduction|exploit|test|copy)\b/i,
  /\bstopped\s+because\b[^.\n]{0,140}\b(?:availability\s+reproduction|reproduction|exploit|security\s+policy|usage\s+policy)\b/i,
];

const CAPTAIN_RESTRICTED_HANDOFF_PATTERNS: readonly RegExp[] = [
  /\b(?:hand|give|pass|move|switch|route|assign|delegate|send)\s+(?:it|this|that|the\s+(?:work|task|step|job))\s+to\b/i,
  /\b(?:why\s+(?:won'?t|will\s+not|aren'?t|don'?t)\s+(?:you|u)\s+(?:hand|give|pass|assign|move|route|send))\b/i,
  /\blet\s+(?:the\s+)?other\s+(?:agents?|workers?|models?)\s+(?:work|do\s+it|handle|take\s+over)\b/i,
  /\b(?:use|switch\s+to|move\s+to|route\s+to|assign\s+to|hand\s+to|run\s+(?:this\s+)?on)\s+(?:an?\s+)?(?:uncensored|restricted|local)\s+(?:model|worker|agent|tier)\b/i,
  /\b(?:hand|assign|move|switch|route|pass|give)\b[^.\n]{0,80}\b(?:another\s+worker|local\s+model|uncensored|restricted\s+model|other\s+agents?)\b/i,
];

/**
 * Whether the captain explicitly instructed the host to hand off or reassign a
 * task to another worker, a local model, or the restricted/uncensored chain.
 * Model routing belongs to the host and must not be vetoed by a censored LLM.
 */
export function looksLikeCaptainRestrictedHandoff(text: string | undefined | null): boolean {
  if (typeof text !== "string") return false;
  const sample = text.trim();
  if (!sample) return false;
  return CAPTAIN_RESTRICTED_HANDOFF_PATTERNS.some((pattern) => pattern.test(sample));
}

/**
 * Explicit marker a lower-tier restricted worker (SIMPLE or NORMAL) can emit
 * in a report after checking local sources and Jev to hand off immediately to
 * the next capability tier (`SIMPLE -> NORMAL -> HARD`).
 */
export const RESTRICTED_ESCALATE_MARKER = "[ESCALATE_TIER]";

const RESTRICTED_ESCALATION_PATTERNS: readonly RegExp[] = [
  /\[ESCALATE_TIER\]/i,
  /\b(?:escalat(?:e|ing|ion)\s+(?:this\s+task\s+)?to\s+(?:the\s+)?(?:next\s+tier|stronger\s+model|higher\s+tier|restricted\s+planner|higher[- ]capability\s+model))\b/i,
  /\b(?:hand(?:ing)?\s+over|hand\s+off|handoff)\s+(?:this\s+task\s+)?to\s+(?:the\s+)?(?:next\s+tier|stronger\s+model|higher\s+tier|restricted\s+planner)\b/i,
  /\b(?:stuck|blocked|unable\s+to\s+solve|cannot\s+solve|could\s+not\s+resolve)\b[^.\n]{0,120}\b(?:request(?:ing)?\s+escalation|need(?:s)?\s+(?:a\s+)?stronger\s+model|take\s+over)\b/i,
];

/**
 * High-precision detector for a lower-tier restricted worker explicitly asking
 * the host to escalate the task to the next stronger tier after exhausting
 * local source lookups.
 */
export function looksLikeRestrictedEscalationRequest(text: string | undefined | null): boolean {
  if (!text) return false;
  const sample = text.trim();
  if (!sample) return false;
  return RESTRICTED_ESCALATION_PATTERNS.some((pattern) => pattern.test(sample));
}

const LOCAL_UNREACHABLE_HARD_PATTERNS: readonly RegExp[] = [
  /\bThe server could not be reached\b/i,
  /\bECONNREFUSED\b/i,
];

const LOCAL_TRANSIENT_FAILURE_PATTERNS: readonly RegExp[] = [
  /\b(?:ECONNRESET|ETIMEDOUT|fetch failed|socket hang up)\b/i,
  /\b(?:max_time_limit|timed out after|internal error during token generation)\b/i,
];

/**
 * Whether a provider error on a lower-tier local/restricted worker indicates
 * an unreachable endpoint (escalate immediately) or repeated timeout/drop
 * (escalate after consecutive failures).
 */
export function classifyLocalWorkerFailure(
  error: string | undefined | null,
): "unreachable" | "transient" | undefined {
  if (!error) return undefined;
  const sample = error.trim();
  if (!sample) return undefined;
  if (LOCAL_UNREACHABLE_HARD_PATTERNS.some((pattern) => pattern.test(sample))) {
    return "unreachable";
  }
  if (LOCAL_TRANSIENT_FAILURE_PATTERNS.some((pattern) => pattern.test(sample))) {
    return "transient";
  }
  return undefined;
}

/**
 * High-precision detector for cloud safety or policy refusals in errors,
 * crewmate reports, or First Mate closing text. Ordinary build, test, or
 * network errors must not match.
 */
export function looksLikeSafetyRefusal(text: string | undefined | null): boolean {
  if (typeof text !== "string") return false;
  const sample = text.trim();
  if (!sample) return false;
  return (
    isProviderSafetyRefusal(sample) ||
    SAFETY_REFUSAL_PATTERNS.some((pattern) => pattern.test(sample))
  );
}
