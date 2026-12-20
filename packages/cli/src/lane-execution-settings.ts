import {
	executionSettings,
	type LaneExecutionSettings,
} from "@tedix/api-contract/schemas/runner-routing";
import { agentTraits } from "./agent-traits";

export function executionFlags(
	executor: string,
	settings: LaneExecutionSettings = {},
) {
	const resolved = executionSettings(executor, settings);
	return agentTraits(executor).executionFlags?.(resolved) ?? [];
}

/** Adapter sessions keep flat JSON settings; lanes keep the nested policy shape. */
export function agentExecutionSettings(
	settings: Record<string, string | boolean>,
): LaneExecutionSettings {
	const text = (key: string) =>
		typeof settings[key] === "string" ? (settings[key] as string) : undefined;
	const permission = {
		...(Object.hasOwn(settings, "boundary") && { boundary: settings.boundary }),
		...(text("sandbox") && { sandbox: text("sandbox") }),
		...(text("approval") && { approval: text("approval") }),
		...(text("mode") && { mode: text("mode") }),
	};
	return {
		...(text("effort") && { effort: text("effort") }),
		...(Object.keys(permission).length && { permission }),
	} as LaneExecutionSettings;
}
