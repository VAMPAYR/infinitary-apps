import {
  DEFAULT_FIRSTMATE_RESILIENCE,
  type FirstmateResilienceSettings,
  sortBySlotOrder,
} from "@shared/firstmateResilience";
import { TOP_BAR_HEIGHT } from "@shared/macWindowButtons";
import { modelNames } from "@shared/modelDisplayName";
import { type ModelSlotsView, offeringKey, type Slot } from "@shared/modelSlots";
import { type PiModelRefView, type RoutingSettings, servedModelKey } from "@shared/quota";
import { Fragment, memo, useEffect, useMemo, useState } from "react";
import { useShellStore } from "./store";
import "./stageLineup.css";

const LANE_LABELS: readonly { slot: Slot; label: string }[] = [
  { slot: "high", label: "Hard" },
  { slot: "medium", label: "Normal" },
  { slot: "low", label: "Simple" },
];

type LineupState = {
  slots: ModelSlotsView;
  firstmate: PiModelRefView | null;
  routing: RoutingSettings;
  resilience: FirstmateResilienceSettings;
};

/**
 * Quiet single-line strip centered beneath the top bar on the empty main stage
 * showing the seated First Mate and the top-ranked non-restricted model in each
 * crew lane. Clicking opens Settings -> Intelligence.
 */
export const StageLineup = memo(function StageLineup({ hidden }: { hidden: boolean }) {
  const [state, setState] = useState<LineupState | null>(null);

  useEffect(() => {
    const api = window.infinitary;
    if (!api?.models?.slots || !api?.settings?.getFirstmateModel) return;
    let live = true;
    let seq = 0;
    const refresh = () => {
      const current = ++seq;
      void Promise.all([
        api.models.slots(),
        api.settings.getFirstmateModel(),
        api.settings.getRouting(),
        api.settings.getFirstmateResilience
          ? api.settings.getFirstmateResilience()
          : Promise.resolve(DEFAULT_FIRSTMATE_RESILIENCE),
      ]).then(
        ([slots, firstmate, routing, resilience]) => {
          if (!live || current !== seq) return;
          setState({ slots, firstmate, routing, resilience });
        },
        () => {},
      );
    };
    refresh();
    const offModels = api.models.onChanged?.(refresh);
    const offQuota = api.quota?.onSnapshot?.(refresh);
    return () => {
      live = false;
      offModels?.();
      offQuota?.();
    };
  }, []);

  const entries = useMemo(() => {
    if (!state) return [];
    const { slots, firstmate, routing, resilience } = state;
    if (slots.models.length === 0 && !firstmate) return [];
    const nameOf = modelNames([...slots.models, ...slots.byName]);
    const restricted = new Set(resilience.restrictedOnlyOfferings);
    const out: { role: string; model: string; extra?: number; empty?: true }[] = [];

    if (firstmate) {
      out.push({ role: "Mate", model: nameOf(offeringKey(firstmate)) });
    }

    if (routing.pins.length > 0) {
      const firstPin = routing.pins[0];
      if (firstPin) {
        out.push({
          role: "Pinned ✱",
          model: nameOf(servedModelKey(firstPin)),
          ...(routing.pins.length > 1 ? { extra: routing.pins.length - 1 } : {}),
        });
      }
      return out;
    }

    for (const { slot, label } of LANE_LABELS) {
      const members = slots.models.filter(
        (model) => model.slots.includes(slot) && !restricted.has(offeringKey(model)),
      );
      const ordered = sortBySlotOrder(members, offeringKey, resilience.slotOrder[slot]);
      const lead = ordered[0];
      if (lead) {
        out.push({
          role: label,
          model: nameOf(offeringKey(lead)),
          ...(ordered.length > 1 ? { extra: ordered.length - 1 } : {}),
        });
      } else {
        out.push({ role: label, model: "none", empty: true });
      }
    }
    return out;
  }, [state]);

  if (entries.length === 0) return null;

  return (
    <button
      type="button"
      className="fm-stage-lineup"
      data-stage-lineup=""
      inert={hidden}
      title="Active Intelligence lineup. Click to edit in Settings."
      aria-label="Open Intelligence model settings"
      onClick={() => useShellStore.setState({ view: "settings", settingsSection: "subscriptions" })}
      style={{
        insetBlockStart: TOP_BAR_HEIGHT + 8,
        opacity: hidden ? 0 : 1,
        visibility: hidden ? "hidden" : "visible",
        pointerEvents: hidden ? "none" : "auto",
      }}
    >
      {entries.map((entry, index) => (
        <Fragment key={entry.role}>
          {index > 0 && (
            <span className="fm-stage-lineup-sep" aria-hidden="true">
              ·
            </span>
          )}
          <span className="fm-stage-lineup-item">
            <span className="fm-stage-lineup-role">{entry.role}</span>
            <span
              className="fm-stage-lineup-model"
              data-empty={entry.empty ? "" : undefined}
            >
              {entry.model}
            </span>
            {entry.extra !== undefined && (
              <span className="fm-stage-lineup-extra">+{entry.extra}</span>
            )}
          </span>
        </Fragment>
      ))}
    </button>
  );
});
