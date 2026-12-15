import { isCustomApiProvider } from "@shared/customApi";
import type { FirstmateResilienceSettings } from "@shared/firstmateResilience";
import type { ModelSlotsView, Slot, SlotModelView } from "@shared/modelSlots";
import { offeringKey } from "@shared/modelSlots";
import { providerServesRole } from "@shared/providers";
import type { PiModelRefView } from "@shared/quota";
import { useMemo, useState } from "react";
import { SlotBadge, Switch } from "../design";
import { FIRSTMATE_SELECT_STYLE } from "./GeneralTab";
import { SETTINGS_QUIET_TEXT, SettingError } from "./settingRows";
import "./resilience.css";

const chevron = (
  <svg
    width="14"
    height="14"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.5"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="m6 9 6 6 6-6" />
  </svg>
);

const iconUp = (
  <svg
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="m18 15-6-6-6 6" />
  </svg>
);

const iconDown = (
  <svg
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="m6 9 6 6 6-6" />
  </svg>
);

const iconRemove = (
  <svg
    width="12"
    height="12"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  </svg>
);

type ModelOption = {
  provider: string;
  id: string;
  key: string;
  providerLabel: string;
  modelLabel: string;
  label: string;
};

function canServeFirstmate(model: { provider: string }): boolean {
  return isCustomApiProvider(model.provider) || providerServesRole(model.provider, "firstmate");
}

function buildOptions(
  slots: ModelSlotsView | null,
  firstmateOnly: boolean,
): { list: ModelOption[]; byKey: Map<string, ModelOption> } {
  const all: SlotModelView[] = [...(slots?.models ?? []), ...(slots?.byName ?? [])];
  const seen = new Set<string>();
  const list: ModelOption[] = [];
  const byKey = new Map<string, ModelOption>();
  for (const model of all) {
    const key = offeringKey(model);
    if (seen.has(key)) continue;
    seen.add(key);
    const option: ModelOption = {
      provider: model.provider,
      id: model.id,
      key,
      providerLabel: model.providerLabel,
      modelLabel: model.label,
      label: `${model.providerLabel} · ${model.label}`,
    };
    byKey.set(key, option);
    if (firstmateOnly && !canServeFirstmate(model)) continue;
    list.push(option);
  }
  return { list, byKey };
}

function OrderedModelChain({
  title,
  description,
  items,
  options,
  byKey,
  placeholder,
  disabled,
  onChange,
}: {
  title: string;
  description: string;
  items: readonly PiModelRefView[];
  options: readonly ModelOption[];
  byKey: ReadonlyMap<string, ModelOption>;
  placeholder: string;
  disabled: boolean;
  onChange: (next: PiModelRefView[]) => void;
}) {
  const usedKeys = new Set(items.map((item) => offeringKey(item)));
  const addable = options.filter((opt) => !usedKeys.has(opt.key));

  const move = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= items.length) return;
    const next = [...items];
    const [entry] = next.splice(index, 1);
    if (!entry) return;
    next.splice(target, 0, entry);
    onChange(next);
  };

  const remove = (index: number) => {
    onChange(items.filter((_, i) => i !== index));
  };

  const add = (key: string) => {
    const found = options.find((opt) => opt.key === key);
    if (!found) return;
    onChange([...items, { provider: found.provider, id: found.id }]);
  };

  return (
    <div className="fm-resilience-section">
      <div className="fm-resilience-head">
        <span className="fm-resilience-title">{title}</span>
        <span className="fm-resilience-desc">{description}</span>
      </div>

      {items.length > 0 ? (
        <div className="fm-resilience-chain">
          {items.map((item, index) => {
            const key = offeringKey(item);
            const meta = byKey.get(key);
            const providerLabel = meta?.providerLabel ?? item.provider;
            const modelLabel = meta?.modelLabel ?? item.id;
            const accessibleName = `${providerLabel} ${modelLabel}`;
            return (
              <div key={key} className="fm-resilience-chip">
                <div className="fm-resilience-chip-main">
                  <span className="fm-resilience-rank">{index + 1}.</span>
                  <span className="fm-resilience-provider">{providerLabel}</span>
                  <span className="fm-resilience-model">{modelLabel}</span>
                </div>
                <div className="fm-resilience-actions">
                  <button
                    type="button"
                    className="fm-resilience-icon-btn"
                    disabled={disabled || index === 0}
                    aria-label={`Move ${accessibleName} up`}
                    onClick={() => move(index, -1)}
                  >
                    {iconUp}
                  </button>
                  <button
                    type="button"
                    className="fm-resilience-icon-btn"
                    disabled={disabled || index === items.length - 1}
                    aria-label={`Move ${accessibleName} down`}
                    onClick={() => move(index, 1)}
                  >
                    {iconDown}
                  </button>
                  <button
                    type="button"
                    className="fm-resilience-icon-btn"
                    data-danger=""
                    disabled={disabled}
                    aria-label={`Remove ${accessibleName}`}
                    onClick={() => remove(index)}
                  >
                    {iconRemove}
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <span className="fm-resilience-empty">None configured</span>
      )}

      <div className="fm-resilience-add">
        <select
          aria-label={placeholder}
          value=""
          disabled={disabled || addable.length === 0}
          onChange={(event) => {
            if (event.target.value) add(event.target.value);
          }}
          style={{ ...FIRSTMATE_SELECT_STYLE, width: "100%", maxWidth: 380 }}
        >
          <option value="">
            {addable.length > 0 ? placeholder : "All eligible models added"}
          </option>
          {addable.map((opt) => (
            <option key={opt.key} value={opt.key}>
              {opt.label}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

const RESTRICTED_TIERS: readonly Slot[] = ["high", "medium", "low"];

/**
 * Optional collapsible resilience panel in Settings -> Intelligence:
 * - Unlimited ordered Backup First Mate chain (`fallbacks`)
 * - Unlimited ordered Restricted-task First Mate chain (`restrictedModels`)
 * - Live read-only Restricted-only tier pipeline reflecting Models board toggles
 * - Same-level crew failover, auto-return to primary, and fresh-chat retry cap
 * - Collapsed advanced crew escalation overrides (`restrictedCrewPlanners` / `restrictedCrewImplementers`)
 */
export function FirstmateResilienceSection({
  resilience,
  slots,
  saving,
  error,
  onSave,
}: {
  resilience: FirstmateResilienceSettings | null;
  slots: ModelSlotsView | null;
  saving: boolean;
  error: string | null;
  onSave: (next: FirstmateResilienceSettings) => void;
}) {
  const [open, setOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const firstmateOptions = useMemo(() => buildOptions(slots, true), [slots]);
  const allOptions = useMemo(() => buildOptions(slots, false), [slots]);

  const restrictedByTier = useMemo(() => {
    const out: Record<Slot, string[]> = { premium: [], high: [], medium: [], low: [] };
    if (!resilience || !slots) return out;
    const restrictedSet = new Set(resilience.restrictedOnlyOfferings);
    for (const model of slots.models) {
      const key = offeringKey(model);
      if (!restrictedSet.has(key)) continue;
      for (const slot of model.slots) {
        out[slot].push(model.label);
      }
    }
    return out;
  }, [resilience, slots]);

  if (!resilience) return null;

  const summaryParts = [
    resilience.fallbacks.length > 0
      ? `${resilience.fallbacks.length} backup${resilience.fallbacks.length === 1 ? "" : "s"}`
      : "",
    resilience.restrictedModels.length > 0
      ? `${resilience.restrictedModels.length} restricted first mate${resilience.restrictedModels.length === 1 ? "" : "s"}`
      : "",
    resilience.restrictedOnlyOfferings.length > 0
      ? `${resilience.restrictedOnlyOfferings.length} restricted-only`
      : "",
    resilience.autoSameLevelFailover ? "same-level failover on" : "same-level failover off",
  ].filter(Boolean);

  const summary = summaryParts.length > 0 ? summaryParts.join(" · ") : "Optional";
  const overrideCount =
    resilience.restrictedCrewPlanners.length + resilience.restrictedCrewImplementers.length;

  const update = (patch: Partial<FirstmateResilienceSettings>) => {
    onSave({ ...resilience, ...patch });
  };

  return (
    <section
      aria-label="Failover and restricted routing"
      className="fm-subs-disclose"
      data-firstmate-resilience=""
    >
      <button
        type="button"
        className="fm-subs-disclose-head"
        aria-expanded={open}
        aria-controls="fm-subs-resilience-panel"
        onClick={() => setOpen((current) => !current)}
      >
        <span style={{ fontSize: "var(--text-base)", fontWeight: 500, color: "var(--fg-1)" }}>
          Failover &amp; restricted routing
        </span>
        <span
          style={{
            fontFamily: "var(--font-mono)",
            fontSize: "var(--text-xs)",
            color: SETTINGS_QUIET_TEXT,
            minWidth: 0,
            overflowWrap: "anywhere",
          }}
        >
          {summary}
        </span>
        <span className="fm-subs-chevron">{chevron}</span>
      </button>

      {open && (
        <div id="fm-subs-resilience-panel" className="fm-subs-disclose-body fm-resilience-body">
          <OrderedModelChain
            title="Backup First Mate chain"
            description="Ordered backups used automatically if your primary First Mate runs out of allowance, fails, or disconnects."
            items={resilience.fallbacks}
            options={firstmateOptions.list}
            byKey={firstmateOptions.byKey}
            placeholder="Add backup First Mate..."
            disabled={saving}
            onChange={(fallbacks) => update({ fallbacks })}
          />

          <OrderedModelChain
            title="Restricted-task First Mate chain"
            description="Ordered seats used automatically when a prompt or task is safety-blocked. Returns to your standard First Mate on normal work."
            items={resilience.restrictedModels}
            options={firstmateOptions.list}
            byKey={firstmateOptions.byKey}
            placeholder="Add restricted-task First Mate..."
            disabled={saving}
            onChange={(restrictedModels) => update({ restrictedModels })}
          />

          <div className="fm-resilience-section">
            <div className="fm-resilience-head">
              <span className="fm-resilience-title">Restricted crew tiers</span>
              <span className="fm-resilience-desc">
                Models marked Restricted only in the Models board run restricted work by tier
                (escalating stepwise from Simple to Normal to Hard) and stay idle on normal work.
              </span>
            </div>
            <div className="fm-resilience-pipeline">
              {RESTRICTED_TIERS.map((slot) => {
                const names = restrictedByTier[slot];
                return (
                  <div key={slot} className="fm-resilience-pipeline-row">
                    <SlotBadge slot={slot} />
                    <span
                      className="fm-resilience-pipeline-models"
                      data-empty={names.length === 0 ? "" : undefined}
                    >
                      {names.length > 0 ? names.join(" · ") : "None marked Restricted only"}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>

          <div style={{ borderTop: "1px solid var(--line-1)" }}>
            <div className="fm-resilience-toggle-row">
              <div className="fm-resilience-head">
                <span className="fm-resilience-title">
                  Auto-switch crewmates on same level when allowance runs out
                </span>
                <span className="fm-resilience-desc">
                  Active tasks move between turns to another available model on the same level so
                  exhausting one provider never pauses the workflow.
                </span>
              </div>
              <Switch
                aria-label="Auto-switch crewmates on same level when allowance runs out"
                checked={resilience.autoSameLevelFailover}
                disabled={saving}
                onChange={(autoSameLevelFailover) => update({ autoSameLevelFailover })}
              />
            </div>

            <div className="fm-resilience-toggle-row">
              <div className="fm-resilience-head">
                <span className="fm-resilience-title">
                  Auto-return First Mate to primary when allowance recovers
                </span>
                <span className="fm-resilience-desc">
                  Moves back at an idle boundary once your primary account regains headroom.
                </span>
              </div>
              <Switch
                aria-label="Auto-return First Mate to primary when allowance recovers"
                checked={resilience.autoReturnToPrimary}
                disabled={saving}
                onChange={(autoReturnToPrimary) => update({ autoReturnToPrimary })}
              />
            </div>

            <div className="fm-resilience-toggle-row">
              <div className="fm-resilience-head">
                <span className="fm-resilience-title">
                  Fresh-chat retries before escalating a stuck restricted worker
                </span>
                <span className="fm-resilience-desc">
                  Gives a lower-tier restricted worker a clean conversation before stepping up to
                  the next tier.
                </span>
              </div>
              <select
                aria-label="Fresh-chat retries before escalating a stuck restricted worker"
                value={String(resilience.restrictedImplementerFreshRetries)}
                disabled={saving}
                onChange={(event) =>
                  update({ restrictedImplementerFreshRetries: Number(event.target.value) })
                }
                style={{ ...FIRSTMATE_SELECT_STYLE, width: 72 }}
              >
                {[0, 1, 2, 3, 4, 5].map((count) => (
                  <option key={count} value={String(count)}>
                    {count}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <button
            type="button"
            className="fm-resilience-subtoggle"
            aria-expanded={advancedOpen}
            aria-controls="fm-resilience-overrides"
            onClick={() => setAdvancedOpen((current) => !current)}
          >
            <span>Crew escalation overrides</span>
            <span className="fm-resilience-subcount">
              {overrideCount > 0 ? `${overrideCount} configured` : "optional"}
            </span>
            <span className="fm-subs-chevron">{chevron}</span>
          </button>

          {advancedOpen && (
            <div id="fm-resilience-overrides" style={{ borderTop: "1px solid var(--line-1)" }}>
              <OrderedModelChain
                title="Restricted crew planners (Hard fallback)"
                description="Fallback escalation chain when no Restricted-only model sits in Hard."
                items={resilience.restrictedCrewPlanners}
                options={allOptions.list}
                byKey={allOptions.byKey}
                placeholder="Add restricted planner model..."
                disabled={saving}
                onChange={(restrictedCrewPlanners) => update({ restrictedCrewPlanners })}
              />

              <OrderedModelChain
                title="Restricted crew implementers (Normal fallback)"
                description="Fallback implementer chain when no Restricted-only model sits in Normal."
                items={resilience.restrictedCrewImplementers}
                options={allOptions.list}
                byKey={allOptions.byKey}
                placeholder="Add restricted implementer model..."
                disabled={saving}
                onChange={(restrictedCrewImplementers) => update({ restrictedCrewImplementers })}
              />
            </div>
          )}

          {error && (
            <div style={{ paddingInline: 18, paddingBottom: 14 }}>
              <SettingError error={error} surface="firstmate-resilience" />
            </div>
          )}
        </div>
      )}
    </section>
  );
}
