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

type ReadProjection = {
	fields: string[];
	required: string[];
	list?: { key: string; description: string };
};

const directoryFields = ["id", "name", "status"];
const reads: Readonly<Record<string, ReadProjection | undefined>> = {
	"osWorkspaces/workspaces/list": {
		fields: [
			...paths("items", [...directoryFields, "description"]),
			"truncated",
		],
		required: ["items", "truncated"],
		list: { key: "items", description: "description" },
	},
	"tedis/list": {
		fields: [
			...paths("data", [
				...directoryFields,
				"displayName",
				"slug",
				"retiredSlug",
				"personality",
				"primaryModel",
			]),
			"pagination",
		],
		required: ["data", "pagination"],
		list: { key: "data", description: "personality" },
	},
	"projects/list": {
		fields: [
			...paths("data", [...directoryFields, "description"]),
			"pagination",
		],
		required: ["data", "pagination"],
		list: { key: "data", description: "description" },
	},
	"workItems/list": {
		fields: [
			...paths("data", item),
			"data.description",
			"data.activeAttempt",
			"data.latestAttempt",
			"data.blockers",
			"data.epics",
			"data.firstAttemptStartedAt",
			"data.attemptGrantCount",
			"data.readiness",
			"pagination",
		],
		required: ["data", "pagination"],
	},
	"dispatcherHealth/list": {
		fields: ["reportedAt", "currentRoutingRevision", "data"],
		required: ["reportedAt", "data"],
	},
	"osWorkspaces/outputs/get": {
		fields: [
			"output",
			...paths("currentRevision", [
				"id",
				"outputId",
				"revision",
				"content",
				"note",
				"producedBy",
				"createdAt",
			]),
			"suggestionAuthorName",
			"sheetLinkProof",
			"sheetValues",
			"sheetChart",
			"pivotCountRows",
			"authoringHomeRun",
		],
		required: ["output", "currentRevision"],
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
			"taskFiles",
			"taskFilesNextOffset",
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

export function readProjection(tool: AppTool) {
	const { endpoint, transport } = tool.config ?? {};
	if (typeof endpoint !== "string") return undefined;
	if (
		transport === "projection" &&
		tool.id === "home:read_work_boundary" &&
		endpoint === "hooks/readWorkBoundary"
	)
		return reads[endpoint];
	if (
		(transport === "rpc" || transport === undefined) &&
		endpoint !== "hooks/readWorkBoundary" &&
		Object.hasOwn(reads, endpoint)
	)
		return reads[endpoint];
}

/** A comments view exists to return comments, so the compact default keeps them. */
export function compactReadFields(
	projection: { fields: string[] },
	endpoint: unknown,
	args: Record<string, unknown>,
): string[] {
	if (endpoint === "osWorkspaces/outputs/get" && args.pivotCount)
		return projection.fields.filter(
			(field) => field !== "currentRevision.content",
		);
	return endpoint === "workItems/getById" && args.view === "comments"
		? [...projection.fields, "comments", "commentCount", "commentsNextCursor"]
		: projection.fields;
}

const LIST_DESCRIPTION_CHARS = 160;

/**
 * Full descriptions were 84% of a 50-row Work list (207,000 characters), more
 * than most assistants can read. The compact list keeps the start of each one;
 * a caller that names `data.description` in `_fields` still gets all of it.
 */
export function shapeCompactList(
	tool: AppTool,
	fields: string[] | undefined,
	content: unknown,
): unknown {
	const projection = readProjection(tool);
	if (!projection || projection.fields !== fields || !isRecord(content))
		return content;

	if (
		tool.config?.endpoint === "dispatcherHealth/list" &&
		Array.isArray(content.data)
	) {
		return {
			...content,
			data: content.data.map((row: unknown) => {
				if (
					!isRecord(row) ||
					!isRecord(row.duty) ||
					!Array.isArray(row.duty.providers)
				)
					return row;
				return {
					...row,
					duty: {
						...row.duty,
						providers: row.duty.providers.map((provider: unknown) => {
							if (!isRecord(provider)) return provider;
							const { models: _models, ...status } = provider;
							return status;
						}),
					},
				};
			}),
		};
	}

	if (projection.list) {
		const { key, description } = projection.list;
		const rows = content[key];
		if (!Array.isArray(rows)) return content;
		const entries = rows.filter(isRecord);
		// Reorder within the page so offsets still refer to the same records.
		entries.sort(
			(a, b) =>
				Number(a.status === "archived") - Number(b.status === "archived"),
		);
		return {
			...content,
			[key]: entries.map((row) => {
				const text = row[description];
				return typeof text === "string"
					? {
							...row,
							[description]: cutAtWord(text.replace(/\s+/g, " ").trim(), 120),
						}
					: row;
			}),
		};
	}

	if (
		tool.config?.endpoint !== "workItems/list" ||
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

const directoryDetailSchema = {
	...detailSchema,
	description:
		'Defaults to "compact": ID, names, status, a one-line description and pagination. Archived rows appear after other rows on each page. Pass "full" for original records or use _fields to select exact fields from them.',
};

const outputDetailSchema = {
	...detailSchema,
	description:
		'Defaults to the output, current content and any requested sheet values or link proof. With pivotCount, it includes the requested rows and omits the workbook body. Pass detail: "full" for revision access and author metadata.',
};

const healthDetailSchema = {
	...detailSchema,
	description:
		'Defaults to lane and provider health. Pass detail: "full" for provider model lists.',
};

export function readSourceOutputSchema(tool: AppTool) {
	const schema = tool.outputSchema;
	return schema && (sourceOutputSchemas.get(schema) ?? schema);
}

export function readDetail(detail: unknown): "compact" | "full" | undefined {
	if (detail == null) return undefined;
	return detail === "full" ? "full" : "compact";
}

/** Advertise the gateway argument and both result shapes without editing stored tool rows. */
export function withReadDetail(tool: AppTool): AppTool {
	const projection = readProjection(tool);
	if (!projection || tool.config?._discoveryShard === true) return tool;
	const detail = projection.list
		? directoryDetailSchema
		: tool.config?.endpoint === "osWorkspaces/outputs/get"
			? outputDetailSchema
			: tool.config?.endpoint === "dispatcherHealth/list"
				? healthDetailSchema
				: detailSchema;
	if (tool.inputSchema.properties.detail === detail) return tool;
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
					: key === "events" || key === "data" || key === "items"
						? { type: "array", items: { type: "object" } }
						: {
								type:
									key === "truncated"
										? "boolean"
										: key === "reportedAt"
											? "string"
											: "object",
							},
			]),
		),
	};
	const projected: AppTool = {
		...tool,
		inputSchema: {
			...tool.inputSchema,
			properties: {
				...tool.inputSchema.properties,
				detail,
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
