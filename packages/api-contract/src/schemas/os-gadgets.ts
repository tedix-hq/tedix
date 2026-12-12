import * as z from "zod";
import { JsonValueSchema } from "./common";
import { CARD_REVIEW_ENTRY, CardReviewConfigSchema } from "./os-card-review";
import {
	CATALOG_SURFACE_ENTRY,
	CatalogSurfaceConfigSchema,
} from "./os-catalog-surface";
import { WORK_MAP_ENTRY, WorkMapConfigSchema } from "./os-work-map";
import { workDashboardSettingsIssues } from "./os-work-dashboard";
import {
	APP_RUNTIME_ENTRY,
	AppRuntimeConfigSchema,
	AppRuntimePublicOperationsSchema,
} from "./os-app-runtime";
import {
	DECISION_DECK_ENTRY,
	DecisionDeckConfigSchema,
} from "./os-decision-deck";
import {
	ACTIVITY_FEED_ENTRY,
	ActivityFeedConfigSchema,
} from "./os-activity-feed";
import {
	KERNEL_TRACES_ENTRY,
	KernelTracesConfigSchema,
} from "./os-kernel-traces";
import {
	OUTBOUND_REVIEW_ENTRY,
	OutboundReviewConfigSchema,
} from "./os-outbound-review";
import {
	OFFICE_ENTRY,
	AGENTS_ENTRY,
	AGENT_SCORECARD_ENTRY,
	COMPUTERS_ENTRY,
	WORK_DISPATCH_ENTRY,
	WorkDispatchConfigSchema,
	OfficeConfigSchema,
	AgentsConfigSchema,
	AgentScorecardConfigSchema,
	ComputersConfigSchema,
} from "./os-session-apps";
import { WorkItemExecutionPreflightDecisionSchema } from "@tedix/api-contract/schemas/work-execution";
import { OsGadgetResourceGrantSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import { OsCreatedByKindSchema } from "@tedix/api-contract/schemas/os-collaboration";

export const OsGadgetStatusSchema = z.enum(["active", "archived"]);

/**
 * The declared shape of one gadget revision: capabilities it needs, the entry
 * point that serves it, the governed skill it dispatches, and free-form
 * authoring notes. Persisted as the JSON text `os_gadget_revisions.manifest`.
 */
export const OsGadgetExportDescriptorSchema = z
	.object({
		version: z.literal(1),
		id: z
			.string()
			.regex(/^[a-z][a-z0-9_-]{0,63}$/)
			.describe("Stable identifier selected by the download action"),
		label: z.string().min(1).max(80),
		artifactPath: z
			.string()
			.regex(/^outputs\/[A-Za-z0-9._~-]{1,200}\.json$/)
			.describe(
				"Run-relative output artifact whose step value contains bytesBase64Encoded and mimeType",
			),
		mimeType: z
			.string()
			.regex(
				/^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i,
			)
			.describe(
				"Exact media type the declared artifact must report before a download URL is minted",
			),
		extension: z
			.string()
			.regex(/^[a-z0-9]{1,16}$/)
			.describe("Lowercase filename extension without a leading dot"),
	})
	.strict();

export const PERSONAL_READ_CONSENT_ENTRY = "tedix:app/personal-read-consent";
export const PersonalReadConsentConfigSchema = z.strictObject({
	version: z.literal(1),
	skillId: z.string().uuid(),
	resourceId: z.string().uuid(),
	workerName: z.string().min(1).max(80),
	providers: z
		.array(
			z.strictObject({
				id: z.string().min(1).max(200),
				name: z.string().min(1).max(80),
			}),
		)
		.min(1)
		.max(5),
});

/** A sidebar page an organization can fill with its own app. */
export const OsSidebarPageSchema = z.enum(["computers", "usage"]);
export type OsSidebarPage = z.infer<typeof OsSidebarPageSchema>;

export const OsGadgetManifestSchema = z
	.object({
		preview: z
			.strictObject({
				image: z
					.string()
					.max(100_000)
					.regex(/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/),
				alt: z.string().trim().min(1).max(240),
			})
			.optional()
			.describe(
				"Saved app screenshot shown on its workspace card. PNG, JPEG or WebP data URL, at most 100,000 characters; no remote image requests or app execution. Review with each app revision and exclude private viewer-specific data.",
			),
		navigation: z
			.strictObject({
				board: z.boolean().optional(),
				workspaceDefault: z
					.boolean()
					.optional()
					.describe(
						"Open this accessible app when the workspace has no explicit selection",
					),
				work: z.enum(["deck", "feed"]).optional(),
				sidebar: OsSidebarPageSchema.optional().describe(
					"Open this accessible app from that sidebar page instead of the built-in one",
				),
				workDefault: z
					.boolean()
					.optional()
					.describe(
						"Open this accessible Work app when no view or app is selected",
					),
			})
			.optional(),
		capabilities: z.array(z.string().min(1).max(200)).max(100).default([]),
		operations: AppRuntimePublicOperationsSchema.optional().describe(
			"Public runtime app methods discoverable without reading source code",
		),
		resourceGrants: z
			.array(OsGadgetResourceGrantSchema)
			.max(25)
			.optional()
			.describe(
				"Named least-authority resource grants; absent on app revisions recorded before resource grants existed",
			),
		entry: z
			.string()
			.min(1)
			.max(512)
			.describe(
				"Display/authoring hint for the surface that serves the app. Execution never loads this: when skillSlug is absent, entry selects the governed skill only if it matches a skill slug shape",
			),
		skillSlug: z
			.string()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Slug of the governed skill this app dispatches through skill-runtime; falls back to entry when entry matches a skill slug shape",
			),
		exports: z
			.array(OsGadgetExportDescriptorSchema)
			.max(10)
			.optional()
			.describe(
				"Versioned, allowlisted download formats produced by the governed skill run; absent on app revisions with no custom exports",
			),
		description: z
			.string()
			.trim()
			.min(1)
			.max(160)
			.optional()
			.describe(
				"One-line purpose shown on the app's card in the workspace, e.g. \"Decide on today's Inbox and Social cards\"; overrides the app record's description",
			),
		notes: z
			.string()
			.max(10_000)
			.optional()
			.describe(
				"Free-form authoring notes; omitted when the author added none",
			),
		config: z
			.record(z.string(), JsonValueSchema)
			.optional()
			.refine(
				(value) =>
					value === undefined || JSON.stringify(value).length <= 20_000,
				{ message: "App config must be at most 20,000 characters as JSON" },
			)
			.describe(
				"Non-secret settings of a built-in app selected by its entry; omitted for apps without settings. For the Card review app (entry tedix:app/card-review) this is {version: 1, sources: [{label, workspaceId, cardSheetPrefix, maxRuns?, columns: {source, why, useful, reason, done, number?, type?, who?, action?, draft?}, doIt: approve | copy_and_open, rules?: {sheetTitle, idColumn, textColumn, statusColumn}, feedbackSheetTitle?, reasonChips?: {useful?, notUseful?}, channels?: [{label, match}]}]}; columns name sheet headers",
			),
	})
	.refine(
		(value) =>
			new Set((value.resourceGrants ?? []).map((grant) => grant.slot)).size ===
			(value.resourceGrants ?? []).length,
		{
			path: ["resourceGrants"],
			message: "Resource grant slots must be unique",
		},
	)
	.refine(
		(value) =>
			new Set((value.exports ?? []).map((descriptor) => descriptor.id)).size ===
			(value.exports ?? []).length,
		{
			path: ["exports"],
			message: "App export ids must be unique",
		},
	)
	.superRefine((manifest, ctx) => {
		if (manifest.operations && manifest.entry !== APP_RUNTIME_ENTRY) {
			ctx.addIssue({
				code: "custom",
				path: ["operations"],
				message: "Only runtime apps declare operations",
			});
		}
		for (const [index, operation] of (manifest.operations ?? []).entries()) {
			if (!operation.outputSlot) continue;
			const grant = manifest.resourceGrants?.find(
				(grant) => grant.slot === operation.outputSlot,
			);
			const allowed =
				operation.effect === "read"
					? grant?.operations.includes("outputs.read")
					: grant?.operations.some(
							(value) => value === "outputs.patch" || value === "outputs.write",
						);
			if (!allowed)
				ctx.addIssue({
					code: "custom",
					path: ["operations", index, "outputSlot"],
					message:
						"Operation output slot needs a matching Output resource grant",
				});
		}
	});

/**
 * A manifest as written: a built-in app's settings must match that app's
 * schema, so a bad configuration fails the write with a precise message
 * instead of rendering a broken app. Reads keep the lenient schema so a
 * stored revision never becomes unreadable.
 */
export const OsGadgetManifestWriteSchema = OsGadgetManifestSchema.superRefine(
	(value, ctx) => {
		const schema =
			value.entry.trim() === CARD_REVIEW_ENTRY
				? CardReviewConfigSchema
				: value.entry.trim() === OUTBOUND_REVIEW_ENTRY
					? OutboundReviewConfigSchema
					: value.entry.trim() === PERSONAL_READ_CONSENT_ENTRY
						? PersonalReadConsentConfigSchema
						: value.entry.trim() === OFFICE_ENTRY
							? OfficeConfigSchema
							: value.entry.trim() === AGENTS_ENTRY
								? AgentsConfigSchema
								: value.entry.trim() === AGENT_SCORECARD_ENTRY
									? AgentScorecardConfigSchema
									: value.entry.trim() === COMPUTERS_ENTRY
										? ComputersConfigSchema
										: value.entry.trim() === DECISION_DECK_ENTRY
											? DecisionDeckConfigSchema
											: value.entry.trim() === ACTIVITY_FEED_ENTRY
												? ActivityFeedConfigSchema
												: value.entry.trim() === WORK_DISPATCH_ENTRY
													? WorkDispatchConfigSchema
													: value.entry.trim() === WORK_MAP_ENTRY
														? WorkMapConfigSchema
														: value.entry.trim() === CATALOG_SURFACE_ENTRY
															? CatalogSurfaceConfigSchema
															: value.entry.trim() === APP_RUNTIME_ENTRY
																? AppRuntimeConfigSchema
																: value.entry.trim() === KERNEL_TRACES_ENTRY
																	? KernelTracesConfigSchema
																	: null;
		if (!schema) return;
		const parsed = schema.safeParse(value.config);
		if (!parsed.success) {
			for (const issue of parsed.error.issues)
				ctx.addIssue({
					code: "custom",
					path: ["config", ...issue.path.map(String)],
					message: issue.message,
				});
			return;
		}
		for (const issue of workDashboardSettingsIssues(value))
			ctx.addIssue({
				code: "custom",
				path: ["config", "settings", ...issue.path.map(String)],
				message: issue.message,
			});
	},
);

/** A Tedix OS gadget: a versioned unit of workspace capability. */
export const OsGadgetSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	workspaceId: z.string().uuid(),
	name: z.string(),
	description: z
		.string()
		.nullable()
		.describe("Optional operator-facing summary; null when never set"),
	status: OsGadgetStatusSchema,
	currentRevisionId: z
		.string()
		.uuid()
		.nullable()
		.describe(
			"Latest revision id, maintained by the revision write batch (plain text, no FK); null until the first revision is recorded",
		),
	sourceBlueprintRevisionId: z
		.string()
		.nullable()
		.describe(
			"Per-app lineage: the exact blueprint revision whose definition declared this app; null for hand-created apps",
		),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
});

export const OsWorkspaceAppSearchItemSchema = OsGadgetSchema.pick({
	id: true,
	name: true,
	description: true,
	workspaceId: true,
}).extend({ workspaceName: z.string() });

/** One immutable gadget revision; `revision` is a per-gadget 1-based counter. */
export const OsGadgetRevisionSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	gadgetId: z.string().uuid(),
	revision: z.number().int().positive(),
	manifest: OsGadgetManifestSchema,
	sourceArtifactRef: z
		.string()
		.nullable()
		.describe(
			"Reference to the built artifact this revision was recorded from; null for manifest-only revisions",
		),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
});

export const OsGadgetExecutionOutputCutoverSchema = z.object({
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	phase: z.enum(["publish", "clear"]),
});

export const OsGadgetExecutionOutputCopySchema = z.object({
	executionId: z.uuid(),
	sha256: z.string().regex(/^[0-9a-f]{64}$/),
	bytes: z.number().int().positive(),
});

export const OsGadgetExecutionStatusSchema = z.enum([
	"denied",
	"queued",
	"awaiting_approval",
	"running",
	"paused",
	"completed",
	"failed",
	"canceled",
]);

/**
 * The admission decision recorded on every execution receipt. New dispatches
 * carry the full capability/policy preflight decision trail. The decisions
 * field remains optional so immutable receipts written before governed-only
 * dispatch stay readable as historical evidence.
 */
export const OsGadgetExecutionPolicyDecisionSchema = z.object({
	allowed: z.boolean(),
	reasons: z
		.array(z.string().min(1).max(500))
		.max(20)
		.default([])
		.describe("Denial reasons; empty when the execution was admitted"),
	decisions: z
		.array(WorkItemExecutionPreflightDecisionSchema)
		.max(100)
		.optional()
		.describe(
			"Per-subject preflight decisions resolved for a governed tedi-executed run; absent only on historical receipts created before governed-only dispatch",
		),
});

/**
 * Dispatch lineage of a governed receipt. A parked approval has no runId until
 * it is approved and dispatched; historical pre-governance receipts may also
 * have null lineage. New terminal receipts always settle from runtime evidence.
 */
export const OsGadgetExecutionLineageSchema = z.object({
	runId: z
		.string()
		.nullable()
		.describe(
			"Dispatched skill run id; null while awaiting approval or on immutable historical pre-governance receipts",
		),
	workflowInstanceId: z
		.string()
		.nullable()
		.describe("Engine workflow instance backing the dispatched run"),
	tediId: z
		.string()
		.nullable()
		.describe("The tedi the governed run executes as"),
	workItemId: z
		.string()
		.nullable()
		.describe("Work Item admitted with the run, when the caller linked one"),
	traceBundleId: z
		.string()
		.nullable()
		.describe("Evidence/trace bundle reference recorded by runtime settlement"),
	billingReservationId: z
		.string()
		.nullable()
		.describe("Billing reservation taken at dispatch admission"),
	approvalRequestId: z
		.string()
		.nullable()
		.describe("Approval request parked on an awaiting_approval receipt"),
	runtimeEnvironment: z
		.string()
		.nullable()
		.describe("Deploy environment that admitted the dispatch"),
	agentSessionId: z
		.string()
		.nullable()
		.describe("External-agent session that started the run, when attested"),
	executionEpoch: z
		.number()
		.int()
		.nonnegative()
		.describe("Mirror of the dispatched run's execution epoch at admission"),
});

/**
 * One governed Gadget execution receipt, backed by `os_gadget_executions`.
 * Receipts are audit evidence: they carry no FK to the gadget and survive its
 * deletion. `revisionId`/`revision` pin exactly what was admitted to run;
 * `lineage` pins the dispatched skill run when the receipt is governed.
 */
export const OsGadgetExecutionSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	workspaceId: z.string().uuid(),
	gadgetId: z.string().uuid(),
	revisionId: z
		.string()
		.uuid()
		.nullable()
		.describe(
			"Pinned revision id; null when admission was denied before any revision existed",
		),
	revision: z
		.number()
		.int()
		.positive()
		.nullable()
		.describe("Pinned per-app revision number matching revisionId"),
	status: OsGadgetExecutionStatusSchema,
	grantedCapabilities: z
		.array(z.string())
		.describe("The explicit capability set granted at admission"),
	policyDecision: OsGadgetExecutionPolicyDecisionSchema,
	input: JsonValueSchema.nullable().describe(
		"Caller-supplied execution input; null when none was given",
	),
	output: JsonValueSchema.nullable().describe(
		"Runtime-reported output recorded at terminal settlement",
	),
	error: z
		.string()
		.nullable()
		.describe(
			"Failure detail recorded at completion; null unless the run failed",
		),
	costs: JsonValueSchema.nullable().describe(
		"Runtime-reported cost summary recorded at terminal settlement",
	),
	evidenceRefs: z
		.array(z.string())
		.nullable()
		.describe("Artifact/evidence references recorded from runtime evidence"),
	lineage: OsGadgetExecutionLineageSchema,
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	completedAt: z
		.string()
		.nullable()
		.describe("Set when the receipt settled; null while running or denied"),
});

export type OsGadgetExecutionStatus = z.infer<
	typeof OsGadgetExecutionStatusSchema
>;
export type OsGadgetExecutionPolicyDecision = z.infer<
	typeof OsGadgetExecutionPolicyDecisionSchema
>;
export type OsGadgetExecutionLineage = z.infer<
	typeof OsGadgetExecutionLineageSchema
>;
export type OsGadgetExecution = z.infer<typeof OsGadgetExecutionSchema>;

export type OsGadgetStatus = z.infer<typeof OsGadgetStatusSchema>;

export type OsGadget = z.infer<typeof OsGadgetSchema>;
export type OsGadgetManifest = z.infer<typeof OsGadgetManifestSchema>;

export type OsGadgetExportDescriptor = z.infer<
	typeof OsGadgetExportDescriptorSchema
>;
export type OsGadgetRevision = z.infer<typeof OsGadgetRevisionSchema>;
