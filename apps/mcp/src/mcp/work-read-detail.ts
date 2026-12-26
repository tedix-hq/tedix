import type { ToolJsonSchema } from "@tedix/api-contract/schemas/tools";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { AppTool } from "./server-context";
import { cutAtWord } from "./utils/cut-text";

const item = [
	"id",
	"orgId",
	"title",
	"disposition",
	"workKind",
	"priority",
	"projectId",
	"parentWorkItemId",
	"version",
	"sourceIntentId",
	"dispatchState",
	"executorType",
	"executorId",
];
const paths = (root: string, keys: string[]) =>
	keys.map((key) => `${root}.${key}`);

const workReads: Record<string, { fields: string[]; required: string[] }> = {
	"workItems/list": {
		fields: [
			...paths("data", item),
			"data.description",
			"data.activeAttempt",
			"data.latestAttempt",
			"data.blockers",
			"data.epics",
			"data.firstAttemptStartedAt",
			"pagination",
		],
		required: ["data", "pagination"],
	},
	"workItems/getById": {
		fields: [
			...paths("workItem", item),
			"workItem.description",
			"workItem.acceptanceContract.doneLooksLike",
			// Runners echo this version in their saved result.
			"workItem.acceptanceContract.version",
			"workItem.handedInAt",
			"workItem.reviewOfWorkItemId",
			"workItem.reviewWorkItemId",
			"workItem.metadata.reviewStep",
			"workItem.metadata.reviewVersion",
			"workItem.landedAt",
		],
		required: ["workItem"],
	},
	"workItems/listEvents": {
		fields: [
			...paths("events", [
				"id",
				"workItemId",
				"sequence",
				"eventType",
				"occurredAt",
				"attemptId",
			]),
			"nextSequence",
		],
		required: ["events", "nextSequence"],
	},
	"hooks/readWorkBoundary": {
		fields: [
			...paths("item", [
				"id",
				"title",
				"disposition",
				"projectId",
				"objectiveId",
				"acceptanceContract.doneLooksLike",
			]),
		],
		required: ["item"],
	},
};

export function workReadProjection(tool: AppTool) {
	const { endpoint, transport } = tool.config ?? {};
	if (typeof endpoint !== "string") return undefined;
	if (
		transport === "projection" &&
		tool.id === "home:read_work_boundary" &&
		endpoint === "hooks/readWorkBoundary"
	)
		return workReads[endpoint];
	if (
		(transport === "rpc" || transport === undefined) &&
		endpoint.startsWith("workItems/")
	)
		return workReads[endpoint];
}

/** A comments view exists to return comments, so the compact default keeps them. */
export function workReadFields(
	projection: { fields: string[] },
	endpoint: unknown,
	args: Record<string, unknown>,
): string[] {
	return endpoint === "workItems/getById" && args.view === "comments"
		? [...projection.fields, "comments", "commentCount", "commentsNextCursor"]
		: projection.fields;
}

const LIST_DESCRIPTION_CHARS = 300;

/**
 * Full descriptions were 84% of a 50-row Work list (207,000 characters), more
 * than most assistants can read. The compact list keeps the start of each one;
 * a caller that names `data.description` in `_fields` still gets all of it.
 */
export function shortenWorkList(
	tool: AppTool,
	fields: string[] | undefined,
	content: unknown,
): unknown {
	if (
		fields !== workReads["workItems/list"]!.fields ||
		workReadProjection(tool)?.fields !== fields ||
		!isRecord(content) ||
		!Array.isArray(content.data)
	)
		return content;
	return {
		...content,
		data: content.data.map((row: unknown) =>
			isRecord(row) &&
			typeof row.description === "string" &&
			row.description.length > LIST_DESCRIPTION_CHARS
				? {
						...row,
						description: cutAtWord(row.description, LIST_DESCRIPTION_CHARS),
						descriptionTruncated: true,
					}
				: row,
		),
	};
}

const projectedTools = new WeakMap<AppTool, AppTool>();
const sourceOutputSchemas = new WeakMap<ToolJsonSchema, ToolJsonSchema>();
const detailSchema = {
	type: ["string", "null"],
	enum: ["compact", "full", "summary", null],
	description:
		'Work reads default to "compact". Null uses the default. "summary" also selects compact. A compact list shortens long descriptions and marks them descriptionTruncated; read one item for the whole text. Pass "full" for the original response, including Work event payloads.',
};

export function workReadSourceOutputSchema(tool: AppTool) {
	const schema = tool.outputSchema;
	return schema && (sourceOutputSchemas.get(schema) ?? schema);
}

export function readWorkDetail(
	detail: unknown,
): "compact" | "full" | undefined {
	if (detail == null) return undefined;
	return detail === "full" ? "full" : "compact";
}

/** Advertise the gateway argument and both result shapes without editing stored tool rows. */
export function withWorkReadDetail(tool: AppTool): AppTool {
	const projection = workReadProjection(tool);
	if (
		!projection ||
		tool.config?._discoveryShard === true ||
		tool.inputSchema.properties.detail === detailSchema
	)
		return tool;
	const cached = projectedTools.get(tool);
	if (cached) return cached;
	const full = tool.outputSchema;
	const compact: ToolJsonSchema = {
		type: "object",
		required: projection.required,
		properties: Object.fromEntries(
			projection.required.map((key) => [
				key,
				full?.properties?.[key] && projection.fields.includes(key)
					? full.properties[key]
					: key === "events" || key === "data"
						? { type: "array", items: { type: "object" } }
						: { type: "object" },
			]),
		),
	};
	const projected: AppTool = {
		...tool,
		inputSchema: {
			...tool.inputSchema,
			properties: {
				...tool.inputSchema.properties,
				detail: detailSchema,
			},
		},
		outputSchema:
			full && full["x-tedix-provenance"] !== "inferred"
				? {
						type: "object",
						// Local references still resolve against the document root.
						...(full.$defs ? { $defs: full.$defs } : {}),
						...(full.definitions ? { definitions: full.definitions } : {}),
						anyOf: [full, compact],
					}
				: full,
	};
	projectedTools.set(tool, projected);
	if (full && projected.outputSchema && projected.outputSchema !== full)
		sourceOutputSchemas.set(projected.outputSchema, full);
	return projected;
}
