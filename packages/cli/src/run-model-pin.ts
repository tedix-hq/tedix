import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { keepsItsTool } from "./lane-dispatch-assignment";
import type { DispatchItem } from "./lane-dispatch-projection";
import { RestartResumeFallback } from "./lane-receipt-schema";
import type { LocalExecutor, RoutingPolicy } from "./lane-routing";
import type { RunnerLog } from "./runner-log";

/**
 * A model mismatch says nothing about executor health, so it never feeds
 * the executor's usage-limit backoff.
 */
export class ModelPinMismatchError extends Error {}

/** A pin names the model bare or with its provider ("codex/gpt-6.2-sol"). */
function runsPinnedModel(model: string, pin: string) {
	return model === pin || model.slice(model.indexOf("/") + 1) === pin;
}

export function checkRouteModelPin(
	item: DispatchItem,
	policy: RoutingPolicy,
	selection: { executor: LocalExecutor; model?: string; tiered: boolean },
	adopted: boolean,
	pickedModel: string | null | undefined,
	log: RunnerLog["log"],
) {
	const { executor, model } = selection;
	// A dispatch-plan requirement supersedes any local workModels pin;
	// admission checks the session's enrolled model server-side too.
	const declaredPin = laneDispatchModelRequirement(item.metadata?.laneDispatch);
	const modelPins = declaredPin
		? [declaredPin]
		: (policy.workModels ?? []).filter((pin) => pin.workItemId === item.id);
	const policyPin = modelPins.find((pin) => pin.executor === executor)?.model;
	// On a tiered retry a policy workModels pin is a preference: the rule
	// may have passed it over in favor of an eligible route.
	const pinPassedOver =
		!adopted &&
		!declaredPin &&
		policyPin !== undefined &&
		selection.tiered &&
		!keepsItsTool(item) &&
		model !== undefined &&
		!runsPinnedModel(model, policyPin);
	if (pinPassedOver)
		log(
			"model-pin-passed-over",
			item.id,
			`Routing passed over the Work model preference ${policyPin}; running on ${executor}/${model}`,
		);
	const pinnedModel = (pinPassedOver ? undefined : policyPin) ?? pickedModel;
	if (!adopted && pinnedModel && model && !runsPinnedModel(model, pinnedModel))
		throw new ModelPinMismatchError(
			`${executor} route ${model} is not the pinned ${pinnedModel} for Work ${item.id}; no session opened`,
		);
	if (adopted && modelPins.length && !pinnedModel)
		throw new RestartResumeFallback(
			`its model pin names ${[...new Set(modelPins.map((pin) => pin.executor))].join(", ")}`,
		);
	return { declaredPin, pinnedModel };
}
