import type {
	OsGadgetExecution,
	OsGadgetManifest,
} from "@tedix/api-contract/schemas/os-gadgets";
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

/** An app's functions that save, change or delete, by name, in its own words. */
export type AppChangeLabels = ReadonlyMap<string, string>;

export function appChangeLabels(
	operations: OsGadgetManifest["operations"],
): AppChangeLabels {
	return new Map(
		(operations ?? [])
			.filter((operation) => operation.effect !== "read")
			.map((operation) => [operation.name, operation.description]),
	);
}

function appCall(execution: OsGadgetExecution) {
	return isAppCall(execution)
		? appCallInputSchema.safeParse(execution.input).data
		: undefined;
}

/** What an app call that changes something did; undefined for any other run. */
export function appChangeLabel(
	execution: OsGadgetExecution,
	changes: AppChangeLabels,
): string | undefined {
	const call = appCall(execution);
	return call && changes.get(call.method);
}

const ID_VALUE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** What someone entered for one app call, as named values without record ids. */
export function appCallFields(args: unknown): [string, unknown][] | null {
	const only = Array.isArray(args) && args.length === 1 ? args[0] : null;
	if (!only || typeof only !== "object" || Array.isArray(only)) return null;
	return Object.entries(only)
		.filter(([, value]) => !(typeof value === "string" && ID_VALUE.test(value)))
		.map(([key, value]) => [actionLabel(key), value]);
}

function fieldsLine(fields: [string, unknown][]): string {
	return fields
		.slice(0, 3)
		.map(([key, value]) => `${key}: ${shortValue(value)}`)
		.join(" · ");
}

function firstName(name: string): string {
	return name.includes("@") ? name : (name.trim().split(/\s+/)[0] ?? name);
}

/** Who or what started a run, in the words a teammate would use. */
export function runStarter(
	execution: OsGadgetExecution,
	directory: ActorDirectory,
	changes: AppChangeLabels = new Map(),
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
	const who =
		execution.createdByKind === "service"
			? execution.createdById.startsWith("share_session:")
				? "A guest"
				: execution.lineage.workflowInstanceId
					? "Scheduled"
					: "Automatic"
			: execution.createdByKind === "user"
				? profile
					? firstName(profile.name)
					: "A teammate"
				: (profile?.name ??
					(execution.createdByKind === "tedi" ? "A tedi" : "An agent"));
	// A page calls the app when it opens and refreshes, so a call is not a click.
	const call = appCall(execution);
	if (call)
		return `${who} · ${changes.get(call.method) ?? actionLabel(call.method)}`;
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
export function runSummary(
	execution: OsGadgetExecution,
	changes: AppChangeLabels = new Map(),
): string {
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
	const fields = appChangeLabel(execution, changes)
		? appCallFields(appCall(execution)?.args)
		: null;
	if (fields?.length) return fieldsLine(fields);
	const output = execution.output;
	if (output === null) return "Finished with no output";
	if (typeof output !== "object" || Array.isArray(output))
		return shortValue(output);
	const entries = Object.entries(output);
	if (entries.length === 0) return "Finished with no output";
	return fieldsLine(entries);
}
