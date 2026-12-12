import * as z from "zod";
import { WorkItemDispositionSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { WorkItemReadinessStateSchema } from "@tedix/api-contract/schemas/work-readiness";

// =============================================================================
// Work-graph steward — coherence report + gated repair (deterministic, no LLM)
// =============================================================================

export const WorkGraphDuplicateClusterSchema = z.object({
	canonicalWorkItemId: z.string(),
	duplicateWorkItemIds: z.array(z.string()),
	workItemIds: z.array(z.string()),
	normalizedTitle: z.string(),
	method: z.enum(["exact", "jaccard"]),
	suggestedAction: z.literal("link_duplicates"),
});

export const WorkGraphIdleAcceptedFindingSchema = z.object({
	workItemId: z.string(),
	title: z.string(),
	disposition: WorkItemDispositionSchema,
	readiness: WorkItemReadinessStateSchema,
	lastActivityAt: z.string(),
	idleDays: z.number(),
	suggestedAction: z.literal("review_idle"),
});

export const WorkGraphNamingIssueSchema = z.enum([
	"empty_title",
	"overlong_title",
	"tier_violation",
	"orphan_project",
	"unlinked_project",
	"unfiled_project_match",
	"orphan_parent",
]);
export type WorkGraphNamingIssue = z.infer<typeof WorkGraphNamingIssueSchema>;

export const WorkGraphNamingFindingSchema = z.object({
	workItemId: z.string(),
	issue: WorkGraphNamingIssueSchema,
	detail: z.string(),
	suggestedAction: z.literal("flag"),
});

export const WorkGraphExpiredAttemptFindingSchema = z.object({
	workItemId: z.string(),
	attemptId: z.string(),
	executorType: z.enum(["human", "tedi", "external_agent"]),
	executorId: z.string(),
	executorSessionId: z
		.string()
		.nullable()
		.describe(
			"Nullable for tedi attempts and historical executions without a session identity.",
		),
	expiresAt: z
		.string()
		.nullable()
		.describe(
			"Nullable only for historical attempts created before bounded leases were required.",
		),
	suggestedAction: z.literal("flag"),
});

export const WorkGraphHealthReportSchema = z.object({
	orgId: z.string(),
	projectId: z.string().nullable(),
	generatedAt: z.string(),
	idleThresholdDays: z.number(),
	dupThreshold: z.number(),
	scannedCount: z.number(),
	duplicates: z.array(WorkGraphDuplicateClusterSchema),
	idleAccepted: z.array(WorkGraphIdleAcceptedFindingSchema),
	naming: z.array(WorkGraphNamingFindingSchema),
	expiredAttempts: z.array(WorkGraphExpiredAttemptFindingSchema),
	counts: z.object({
		duplicateClusters: z.number(),
		duplicateItems: z.number(),
		idleAccepted: z.number(),
		naming: z.number(),
		expiredAttempts: z.number(),
	}),
	truncated: z.object({
		scan: z.boolean(),
		idleAccepted: z.boolean(),
		expiredAttempts: z.boolean(),
	}),
});
export type WorkGraphHealthReportOutput = z.infer<
	typeof WorkGraphHealthReportSchema
>;

export const WorkGraphStewardActionSchema = z.enum(["link_duplicates", "flag"]);
export type WorkGraphStewardAction = z.infer<
	typeof WorkGraphStewardActionSchema
>;

export const WorkGraphStewardOutcomeSchema = z.object({
	applied: z.boolean(),
	report: WorkGraphHealthReportSchema,
	actions: z.object({
		linkedDuplicateClusters: z.number(),
		linkedDuplicateRelations: z.number(),
		flaggedNaming: z.number(),
		flaggedExpiredAttempts: z.number(),
		duplicateComments: z.number(),
	}),
	errors: z.array(z.string()),
});
export type WorkGraphStewardOutcomeOutput = z.infer<
	typeof WorkGraphStewardOutcomeSchema
>;

export const GetWorkGraphHealthInputSchema = z.object({
	projectId: z.uuid().optional(),
	idleThresholdDays: z.number().int().min(1).max(365).default(14),
	dupThreshold: z.number().min(0.1).max(1).default(0.85),
	scanCap: z.number().int().min(10).max(2000).default(500),
});
export type GetWorkGraphHealthInput = z.infer<
	typeof GetWorkGraphHealthInputSchema
>;

export const RunWorkGraphStewardInputSchema = z.object({
	confirmDestructive: z
		.boolean()
		.optional()
		.describe(
			"Explicit confirmation for stateless MCP clients that cannot answer form elicitation",
		),
	reason: z
		.string()
		.min(1)
		.max(4000)
		.optional()
		.describe("Audited reason for running the destructive work-graph steward"),
	projectId: z.uuid().optional(),
	apply: z.boolean().default(false),
	idleThresholdDays: z.number().int().min(1).max(365).default(14),
	dupThreshold: z.number().min(0.1).max(1).default(0.85),
	scanCap: z.number().int().min(10).max(2000).default(500),
	actions: z
		.array(WorkGraphStewardActionSchema)
		.min(1)
		.default(["link_duplicates", "flag"]),
	limit: z.number().int().min(1).max(1000).default(200),
});
export type RunWorkGraphStewardInput = z.infer<
	typeof RunWorkGraphStewardInputSchema
>;

// =============================================================================
// Org graph health — the blocked-work dependency read (org "digital twin",
// Stage 1). Sibling of the work-graph steward's health report.
// =============================================================================

export const OrgGraphRootBlockerSchema = z.object({
	id: z.string(),
	title: z.string(),
	disposition: WorkItemDispositionSchema,
	/** Accountable owner for the blocker. */
	ownerTediId: z.string().nullable(),
	/** Distinct non-terminal items transitively reachable along `blocks` edges. */
	downstreamBlockedCount: z.number(),
});

export const OrgGraphBlockerTediSchema = z.object({
	tediId: z.string(),
	rootBlockerCount: z.number(),
	downstreamImpact: z.number(),
});

export const OrgGraphCapabilityStallSchema = z.object({
	valueStream: z.string().nullable(),
	paceLayer: z.string(),
	capabilityId: z.string(),
	dependencyBlockedCount: z.number(),
});

export const OrgGraphHealthReportSchema = z.object({
	orgId: z.string(),
	generatedAt: z.string(),
	limit: z.number(),
	rootBlockers: z.array(OrgGraphRootBlockerSchema),
	blockerTedis: z.array(OrgGraphBlockerTediSchema),
	capabilityStall: z.array(OrgGraphCapabilityStallSchema),
	capabilityLinksAvailable: z.boolean(),
	counts: z.object({
		totalNonTerminal: z.number(),
		blockedCount: z.number(),
		rootBlockerCount: z.number(),
		scannedCount: z.number(),
		truncated: z.boolean(),
	}),
	notes: z.array(z.string()),
});
export type OrgGraphHealthReportOutput = z.infer<
	typeof OrgGraphHealthReportSchema
>;

export const GetOrgGraphHealthInputSchema = z.object({
	/** Canonical project scope. */
	projectId: z.uuid().optional(),
	/** Root blockers to return, ranked by downstream impact (default 20). */
	limit: z.number().int().min(1).max(100).default(20),
});
export type GetOrgGraphHealthInput = z.infer<
	typeof GetOrgGraphHealthInputSchema
>;
