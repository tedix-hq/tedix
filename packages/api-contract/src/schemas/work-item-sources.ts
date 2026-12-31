import * as z from "zod";
import { JsonRecordSchema } from "@tedix/api-contract/schemas/work-item-fields";

// ── Source graph ─────────────────────────────────────────────────────────────

export const WorkItemSourceKindSchema = z.enum([
	"document",
	"thread",
	"message",
	"file",
	"record",
	"page",
	"other",
]);

export const WorkItemSourceStateSchema = z.enum([
	"current",
	"changed",
	"missing",
	"tombstoned",
]);

export const WorkItemSourceSchema = z.object({
	id: z.string(),
	orgId: z.string(),
	projectId: z.string().nullable(),
	workItemId: z.string().nullable(),
	provider: z.string(),
	externalId: z.string(),
	kind: WorkItemSourceKindSchema,
	externalUrl: z.string().nullable(),
	title: z.string().nullable(),
	contentHash: z.string().nullable(),
	state: WorkItemSourceStateSchema,
	lastCheckedAt: z.string().nullable(),
	lastChangedAt: z.string().nullable(),
	missingSinceAt: z.string().nullable(),
	tombstonedAt: z.string().nullable(),
	attributedTo: z.string().nullable(),
	metadata: JsonRecordSchema.nullable(),
	createdAt: z.string(),
	updatedAt: z.string().nullable(),
});

const SOURCE_METADATA_MAX_CHARS = 16_384;

export const AttachWorkItemSourceInputSchema = z
	.object({
		projectId: z
			.uuid()
			.optional()
			.describe(
				"Project to attach the source to. Required if workItemId is omitted.",
			),
		workItemId: z
			.uuid()
			.optional()
			.describe(
				"Work Item to attach the source to. Required if projectId is omitted.",
			),
		provider: z
			.string()
			.min(1)
			.max(100)
			.describe("Name of the provider that owns the source."),
		externalId: z
			.string()
			.min(1)
			.max(500)
			.describe("Stable ID of the source within its provider."),
		kind: WorkItemSourceKindSchema.optional().describe(
			"Type of external source.",
		),
		externalUrl: z
			.url()
			.max(2000)
			.optional()
			.describe("URL for opening the source at its provider."),
		title: z
			.string()
			.max(500)
			.optional()
			.describe("Display title of the source."),
		contentHash: z
			.string()
			.max(200)
			.optional()
			.describe(
				"Caller-computed digest of the source content. Tedix compares it for changes without interpreting it.",
			),
		metadata: JsonRecordSchema.refine(
			(value) => JSON.stringify(value).length <= SOURCE_METADATA_MAX_CHARS,
			`Metadata must stay under ${SOURCE_METADATA_MAX_CHARS} characters when serialized`,
		)
			.optional()
			.describe(
				"Additional attributes of the source; omit the source content.",
			),
	})
	.refine((v) => Boolean(v.projectId || v.workItemId), {
		message: "A source must attach to a project, a work item, or both.",
	});

export const AttachWorkItemSourceResultSchema = z.object({
	source: WorkItemSourceSchema,
});

export const RemoveWorkItemSourceInputSchema = z.strictObject({
	workItemId: z.uuid().describe("Task the link is attached to."),
	sourceId: z
		.uuid()
		.describe("Source record ID returned by listing task sources."),
});

export const RemoveWorkItemSourceResultSchema = z.object({
	removed: z.boolean(),
});

export const ListWorkItemSourcesInputSchema = z.strictObject({
	projectId: z.uuid().optional().describe("Filter by the attached project."),
	workItemId: z.uuid().optional().describe("Filter by the attached Work Item."),
	provider: z
		.string()
		.max(100)
		.optional()
		.describe("Filter by source provider name."),
	includeTombstoned: z
		.boolean()
		.optional()
		.describe("Include tombstoned sources, which are excluded by default."),
	limit: z
		.number()
		.int()
		.min(1)
		.max(500)
		.optional()
		.describe("Maximum sources to return per page (default 100, maximum 500)."),
	offset: z
		.number()
		.int()
		.min(0)
		.optional()
		.describe("Number of matching sources to skip (default 0)."),
});

export const ListWorkItemSourcesResultSchema = z.object({
	data: z.array(WorkItemSourceSchema),
	pagination: z.object({
		limit: z.number(),
		offset: z.number(),
		total: z.number(),
		hasMore: z.boolean(),
	}),
	freshness: z.object({
		byState: z.record(z.string(), z.number()),
		total: z.number(),
		oldestCheckedAt: z.string().nullable(),
		neverChecked: z.number(),
	}),
});

export const ReconcileWorkItemSourcesInputSchema = z.object({
	provider: z
		.string()
		.min(1)
		.max(100)
		.describe("Name of the source provider being reconciled."),
	projectId: z
		.uuid()
		.optional()
		.describe("Limit the search for newly missing sources to this project."),
	seenExternalIds: z
		.array(z.string().max(500))
		.max(2000)
		.describe(
			"Every external ID seen for this provider and, if specified, project (maximum 2000 IDs). Omitted sources are marked missing. Skip reconciliation if the full set cannot be supplied.",
		),
	graceHours: z
		.number()
		.int()
		.min(1)
		.max(720)
		.optional()
		.describe(
			"Hours a source may stay missing before it is tombstoned (default 72; pass 168 for one week).",
		),
	dryRun: z
		.boolean()
		.optional()
		.describe(
			"Return current freshness without marking or tombstoning sources.",
		),
});

export const ReconcileWorkItemSourcesResultSchema = z.object({
	markedMissing: z.number(),
	tombstoned: z.array(z.string()),
	dryRun: z.boolean(),
	freshness: z.object({
		byState: z.record(z.string(), z.number()),
		total: z.number(),
		oldestCheckedAt: z.string().nullable(),
		neverChecked: z.number(),
	}),
});
