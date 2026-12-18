import type { OsGadgetExecution } from "@tedix/api-contract/schemas/os-gadgets";
import * as z from "zod";
import { sentenceCase } from "@/lib/format";
import type { ActorDirectory } from "@/lib/work-actor";

export const TERMINAL_EXECUTION_STATUSES = new Set([
	"denied",
	"completed",
	"failed",
	"canceled",
]);

/** Project one canonical receipt output into the portable MCP Apps result shape. */
export function gadgetExecutionToolResult(
	execution: OsGadgetExecution,
): Record<string, unknown> | undefined {
	if (execution.output === null) return undefined;
	const structuredContent =
		typeof execution.output === "object" &&
		execution.output !== null &&
		!Array.isArray(execution.output)
			? execution.output
			: { value: execution.output };
	return {
		content: [{ type: "text", text: JSON.stringify(execution.output) }],
		structuredContent,
		_meta: {
			"tedix/execution": {
				id: execution.id,
				revision: execution.revision,
				status: execution.status,
				runId: execution.lineage.runId,
				workflowInstanceId: execution.lineage.workflowInstanceId,
			},
		},
	};
}

export const connectionObservationSchema = z.object({
	kind: z.literal("connection_observation"),
	toolId: z.string(),
	providerId: z.string(),
	resourceName: z.string().nullish(),
	account: z.enum(["personal", "organization"]),
	actingUserId: z.string(),
	ownAccess: z.string(),
	mode: z.enum(["audit", "enforce"]),
	wouldDeny: z.boolean(),
	containsRestrictedData: z.boolean(),
});

export const appCallInputSchema = z.object({
	method: z.string().min(1),
	args: z.unknown().optional(),
});

export function isAppCall(execution: OsGadgetExecution): boolean {
	return execution.grantedCapabilities.includes("app.call");
}

/** "rateItem" or "rate_item" → "Rate item". */
export function actionLabel(method: string): string {
	return sentenceCase(
		method.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase(),
	);
}

function firstName(name: string): string {
	return name.includes("@") ? name : (name.trim().split(/\s+/)[0] ?? name);
}

/** Who or what started a run, in the words a teammate would use. */
export function runStarter(
	execution: OsGadgetExecution,
	directory: ActorDirectory,
): string {
	const profile = directory.get(
		`${execution.createdByKind}:${execution.createdById}`,
	);
	const observation = connectionObservationSchema.safeParse(execution.input);
	if (observation.success) {
		const reader = directory.get(`user:${observation.data.actingUserId}`);
		const what = observation.data.resourceName ?? observation.data.toolId;
		return `${reader ? firstName(reader.name) : "Someone"} read ${what}`;
	}
	if (execution.createdByKind === "service")
		return execution.lineage.workflowInstanceId ? "Scheduled" : "Automatic";
	const who =
		execution.createdByKind === "user"
			? profile
				? firstName(profile.name)
				: "A teammate"
			: (profile?.name ??
				(execution.createdByKind === "tedi" ? "A tedi" : "An agent"));
	const call = appCallInputSchema.safeParse(execution.input);
	if (isAppCall(execution) && call.success)
		return `${who} clicked ${actionLabel(call.data.method)}`;
	return execution.createdByKind === "user" ? `${who} ran it` : who;
}

export function shortValue(value: unknown): string {
	if (value === null) return "empty";
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean")
		return String(value);
	if (Array.isArray(value))
		return `${value.length} ${value.length === 1 ? "item" : "items"}`;
	return `${Object.keys(value as object).length} fields`;
}

/** One line that says what the run produced, or why it did not. */
export function runSummary(execution: OsGadgetExecution): string {
	if (execution.error) return execution.error.split("\n")[0]!;
	switch (execution.status) {
		case "denied":
			return "Not allowed to run";
		case "awaiting_approval":
			return "Waiting for someone to approve it";
		case "queued":
			return "Waiting to start";
		case "running":
			return "Working…";
		case "paused":
			return "Paused";
		case "canceled":
			return "Canceled before it finished";
		case "failed":
			return "Stopped with an error";
	}
	const observation = connectionObservationSchema.safeParse(execution.input);
	if (observation.success)
		return `${observation.data.resourceName ?? observation.data.toolId} in ${observation.data.providerId}`;
	const output = execution.output;
	if (output === null) return "Finished with no output";
	if (typeof output !== "object" || Array.isArray(output))
		return shortValue(output);
	const entries = Object.entries(output);
	if (entries.length === 0) return "Finished with no output";
	return entries
		.slice(0, 3)
		.map(([key, value]) => `${key}: ${shortValue(value)}`)
		.join(" · ");
}
