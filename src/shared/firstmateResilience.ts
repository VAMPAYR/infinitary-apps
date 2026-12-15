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
];

/**
 * High-precision detector for cloud safety or policy refusals in errors,
 * crewmate reports, or First Mate closing text. Ordinary build, test, or
 * network errors must not match.
 */
export function looksLikeSafetyRefusal(text: string | undefined | null): boolean {
  if (!text) return false;
  const sample = text.trim();
  if (!sample) return false;
  return (
    isProviderSafetyRefusal(sample) ||
    SAFETY_REFUSAL_PATTERNS.some((pattern) => pattern.test(sample))
  );
}
