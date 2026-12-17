import { SupervisorActivityResultSchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { parseServerResponse } from "./server-response";
import { stripControlChars } from "./terminal";
import { callConfiguredNativeTool } from "./work-native";
import type { NativeToolContext } from "./work";

export async function readSupervisorActivity(
	ctx: NativeToolContext,
	json: boolean,
): Promise<string> {
	const day = new Date();
	day.setHours(0, 0, 0, 0);
	const raw = await callConfiguredNativeTool(
		ctx,
		"tedis.get_supervisor_activity",
		{ since: day.toISOString() },
	);
	const activity = parseServerResponse(
		SupervisorActivityResultSchema,
		raw,
		"The supervisor activity response",
	);
	if (json) return JSON.stringify(activity, null, 2);

	return [
		`Live deployments today (${activity.total})`,
		...activity.recent.map(
			({ liveAt, title }) =>
				`  ${stripControlChars(liveAt)}  ${stripControlChars(title)}`,
		),
		"",
		`Recent routing decisions (${activity.routing.length})`,
		...activity.routing.map(
			({ at, title, decisionModel, executor, likelihood }) => {
				const decider = decisionModel.toLowerCase().includes("jev")
					? "Jev"
					: "Clef";
				const decision = executor
					? `${decider} chose ${stripControlChars(executor)}`
					: `${decider} returned no eligible route`;
				const confidence =
					likelihood === null
						? ""
						: ` · ${Math.round(likelihood * 100)}% likelihood`;
				return `  ${stripControlChars(at)}  ${decision}  ${stripControlChars(title)}${confidence}`;
			},
		),
	].join("\n");
}
