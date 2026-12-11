/**
 * Tedix OS workspace domain wire schemas.
 *
 * The core database holds `os_workspaces`, `os_gadgets`, `os_gadget_revisions`,
 * `os_gadget_executions`, `os_blueprints` and `os_blueprint_revisions`; files
 * (`os_outputs`, `os_output_revisions`) live in each workspace's own store.
 * These tables back these shapes. All ids are
 * caller/router-generated UUIDs and all timestamps are ISO-8601 text. Revision
 * bodies (`manifest`, `definition`, `content`) persist as JSON text columns;
 * these schemas define their structured wire form — applications serialize at
 * the D1 boundary.
 *
 * This is the from-scratch OS domain: it has no relationship to the
 * bridge tables in `packages/db/src/schema/os-instances.ts` or the Workshop
 * projections in `contracts/os-instances.ts`.
 */

import * as z from "zod";
import {
	WorkspaceFileMediaKindSchema,
	WorkspaceFileReferenceSchema,
	WorkspaceUploadKindSchema,
} from "./workspace-files";
import { BlueprintProvisioningSchema } from "./blueprint-provisioning";
import { OsLocaleSchema } from "./user-settings";
import { ApprovalModeSchema } from "./workspace-agent-access";
import { FactoryBlueprintSchema } from "./factory-blueprints";
import { type JsonValue, JsonValueSchema } from "./common";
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
	AppRuntimeFilesSchema,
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
import { ModelRefSchema } from "./model-catalog";
import {
	OS_DECK_MAX_SLIDES,
	OS_DOCUMENT_MAX_BLOCKS,
	OS_SHEET_CELL_MAX_LENGTH,
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
	OS_SLIDE_MAX_ELEMENTS,
	OS_SLIDE_MAX_TEXT_CHARS,
	OS_SLIDE_MAX_X,
	OS_SLIDE_MAX_Y,
	OS_SLIDE_MIN_X,
	OS_SLIDE_MIN_Y,
} from "../utils/os-output-limits";
import { OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS } from "../utils/os-output-assets";
import {
	ExecutionPreflightPinSchema,
	WorkItemCapabilityConnectionRefSchema,
	WorkItemExecutionPreflightDecisionSchema,
} from "./work-items";

/** Principal kind recorded on every Tedix OS row for accountability. */
export const OsCreatedByKindSchema = z.enum([
	"user",
	"tedi",
	"external_agent",
	"service",
]);

/** Lowercase sha-256 hex digest. */
const Sha256HexSchema = z
	.string()
	.regex(/^[0-9a-f]{64}$/, "expected a lowercase sha-256 hex digest");

export const WorkspaceRecoveryDrillInputSchema = z.object({
	drillId: z.uuid(),
	phase: z.enum(["prepare", "restore", "verify"]),
});
const WorkspaceEventPilotWitnessSchema = z.object({
	head: z.number().int().positive(),
	count: z.number().int().positive(),
	historySha256: Sha256HexSchema,
});
export const WorkspaceRecoveryDrillResultSchema = z.object({
	/** `restarting`: restore reset the fixture object; call verify next. */
	state: z.enum(["prepared", "restarting", "verified"]),
	capturedAt: z.string(),
	eventPilot: z
		.object({
			checkpoint: WorkspaceEventPilotWitnessSchema,
			replay: WorkspaceEventPilotWitnessSchema,
		})
		.optional(),
	receiptPilot: z
		.object({
			gadgetId: z.uuid(),
			executionId: z.uuid(),
			receiptSha256: Sha256HexSchema,
			outputSha256: Sha256HexSchema,
			pageSha256: Sha256HexSchema,
			pagePosition: z.number().int().positive(),
		})
		.optional(),
	statePilot: z
		.object({
			gadgetId: z.uuid(),
			stateSha256: Sha256HexSchema,
			revision: z.number().int().positive(),
			historyCount: z.number().int().positive(),
			epoch: z.number().int().positive(),
		})
		.optional(),
});
export type WorkspaceRecoveryDrillResult = z.infer<
	typeof WorkspaceRecoveryDrillResultSchema
>;

export const OsWorkspaceStatusSchema = z.enum(["active", "archived"]);

/**
 * `org`: every organization member can see the workspace. `private`: only the
 * owning member and that member's own tedis and agents acting for them; no
 * organization role overrides it.
 */
export const OsWorkspaceVisibilitySchema = z.enum(["org", "private"]);
export type OsWorkspaceVisibility = z.infer<typeof OsWorkspaceVisibilitySchema>;

export const OsConversationAddressSchema = z.object({
	workspaceId: z.string().uuid(),
	conversationId: z.string().regex(/^[A-Za-z0-9_-]{1,48}$/),
});

export const MoveOsConversationInputSchema = OsConversationAddressSchema.extend(
	{
		targetWorkspaceId: z.string().uuid(),
		confirmVisibility: z
			.boolean()
			.optional()
			.describe(
				"Confirm that members of the destination workspace will be able to see the private chat, its history and its outputs.",
			),
		proposal: z
			.strictObject({ reason: z.string().trim().min(1).max(300) })
			.optional()
			.describe(
				"Set when the person accepted the chat tedi's proposal to move here; the reason is the tedi's own words. Saved as the person's placement memory. Leave out for a move the person chose themself.",
			),
	},
);

export const DeclineOsConversationMoveInputSchema =
	OsConversationAddressSchema.extend({
		targetWorkspaceId: z.string().uuid(),
		reason: z.string().trim().min(1).max(300),
	});

export const MoveOsConversationResultSchema = z.object({
	destination: OsConversationAddressSchema,
	visibilityNotice: z.string().nullable(),
});

export const OsConversationMoveTargetsSchema = z.object({
	items: z.array(
		z.object({
			id: z.string().uuid(),
			name: z.string(),
			description: z.string().nullable(),
			updatedAt: z.string().describe("When the workspace last changed"),
			visibilityNotice: z.string().nullable(),
		}),
	),
});

export const OsWorkspaceProjectStatusSchema = z.enum(["active", "removed"]);

/** A Workspace-scoped reference to one canonical Work project. */
export const OsWorkspaceProjectSchema = z
	.object({
		id: z.string().uuid(),
		organizationId: z.string(),
		workspaceId: z.string().uuid(),
		projectId: z.string().uuid(),
		status: OsWorkspaceProjectStatusSchema,
		createdByKind: OsCreatedByKindSchema,
		createdById: z.string(),
		createdAt: z.string(),
		updatedAt: z.string(),
		removedAt: z
			.string()
			.nullable()
			.describe("Removal timestamp; null while the project link is active"),
	})
	.strict();
export type OsWorkspaceProject = z.infer<typeof OsWorkspaceProjectSchema>;

export const OsWorkspaceWorkOfferProjectsSchema = z.strictObject({
	hasLinkedProjects: z.boolean(),
	items: z.array(z.strictObject({ id: z.uuid(), name: z.string() })),
});

/** Lifecycle of a non-secret external resource reference attached to a Workspace. */
export const OsWorkspaceResourceStatusSchema = z.enum(["active", "removed"]);

export const OsWorkspaceResourceAvailabilitySchema = z
	.object({
		status: z.enum([
			"available",
			"missing_connection",
			"expired_connection",
			"check_failed",
			"not_executable",
		]),
		reason: z
			.string()
			.max(300)
			.nullable()
			.describe(
				"Null when available; otherwise a secret-free operator explanation for the blocked state",
			),
		checkedAt: z.string(),
	})
	.strict()
	.describe(
		"Secret-free, point-in-time projection of the canonical MCP connection backing this reference",
	);

const OsWorkspaceResourceMetadataKeySchema = z
	.string()
	.max(200)
	.refine(
		(key) => !/(?:token|secret|password|api[_-]?key|credential)/i.test(key),
		"Workspace resource metadata cannot contain credential-like fields",
	);

/**
 * One concrete provider object selected for a Workspace.
 *
 * This is deliberately a reference, never a credential container. The MCP
 * connection/token vault remains authoritative for authorization and secrets;
 * this record only names which external object is relevant to the Workspace.
 */
export const OsWorkspaceResourceSchema = z
	.object({
		id: z.string().uuid(),
		organizationId: z.string(),
		workspaceId: z.string().uuid(),
		slot: z
			.string()
			.trim()
			.min(1)
			.max(120)
			.nullable()
			.describe(
				"Named resource slot, unique within the Workspace; null when unassigned",
			),
		providerId: z.string().trim().min(1).max(160),
		connectionScope: z.enum(["tenant", "user"]),
		personalOwnerUserId: z.string().min(1).nullable().default(null),
		connectionInstanceId: z.string().uuid().nullable().default(null),
		providerAccess: z
			.object({ canRead: z.boolean(), canWrite: z.boolean() })
			.strict()
			.nullable()
			.default(null),
		requiredScopes: z
			.array(z.string().trim().min(1).max(300))
			.max(50)
			.default([]),
		resourceType: z.string().trim().min(1).max(160),
		providerResourceId: z.string().trim().min(1).max(1000),
		name: z.string().trim().min(1).max(200),
		metadata: z
			.record(OsWorkspaceResourceMetadataKeySchema, JsonValueSchema)
			.default({})
			.describe(
				"Bounded display/discovery metadata only; credentials and provider secrets are forbidden",
			),
		status: OsWorkspaceResourceStatusSchema,
		availability: OsWorkspaceResourceAvailabilitySchema.optional().describe(
			"Present when canonical connection availability has been checked for this response; omitted from unenriched resource references, including blueprint materialization results",
		),
		createdByKind: OsCreatedByKindSchema,
		createdById: z.string(),
		createdAt: z.string(),
		updatedAt: z.string(),
		removedAt: z
			.string()
			.nullable()
			.describe("Null while active; set when removal revoked Workspace use"),
	})
	.strict();
export type OsWorkspaceResource = z.infer<typeof OsWorkspaceResourceSchema>;

export const OsWorkspaceDriveFileSchema = z.object({
	id: z.string(),
	name: z.string(),
	mimeType: z.string(),
	modifiedTime: z.string().nullable(),
	version: z.string().nullable(),
});
export const OsWorkspaceDriveReadSchema = z.object({
	resourceId: z.uuid(),
	file: OsWorkspaceDriveFileSchema,
	contentMimeType: z.string(),
	encoding: z.literal("base64"),
	data: z.string(),
	byteOffset: z.number().int().nonnegative(),
	byteLength: z.number().int().nonnegative(),
	nextByteOffset: z.number().int().nonnegative().nullable(),
});
export type OsWorkspaceDriveRead = z.infer<typeof OsWorkspaceDriveReadSchema>;

export const OsWorkspaceDriveListInputSchema = z.strictObject({
	resourceId: z.uuid(),
	pageToken: z.string().max(2048).optional(),
	limit: z.number().int().min(1).max(50).default(25),
});
export const OsWorkspaceDriveFileInputSchema = z.object({
	resourceId: z.uuid(),
	fileId: z
		.string()
		.regex(/^[A-Za-z0-9_-]{1,255}$/)
		.optional(),
	byteOffset: z
		.number()
		.int()
		.min(0)
		.max(Number.MAX_SAFE_INTEGER - 8193)
		.default(0),
	byteLimit: z.number().int().min(1).max(8192).default(8192),
	expectedVersion: z.string().min(1).max(200).optional(),
	exportMimeType: z.string().max(200).optional(),
});
export const OsWorkspaceDriveListResultSchema = z.object({
	items: z.array(OsWorkspaceDriveFileSchema),
	nextPageToken: z.string().nullable(),
});
export const WorkspaceChatDriveInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.uuid(),
	userId: z.string().min(1),
	request: z.discriminatedUnion("operation", [
		z.strictObject({
			operation: z.literal("list"),
			args: OsWorkspaceDriveListInputSchema,
		}),
		z.strictObject({
			operation: z.literal("read"),
			args: OsWorkspaceDriveFileInputSchema.strict(),
		}),
	]),
});

export type WorkspaceChatDriveInput = z.input<
	typeof WorkspaceChatDriveInputSchema
>;
export type WorkspaceChatDriveResult =
	| {
			status: "listed";
			result: z.infer<typeof OsWorkspaceDriveListResultSchema>;
	  }
	| { status: "read"; result: OsWorkspaceDriveRead }
	| { status: "refused"; message: string };

/** Page-bounded text read from an exact Workspace-bound provider PDF. */
export const OsWorkspacePdfReadSchema = z.object({
	resourceId: z.string().uuid(),
	providerResourceId: z.string(),
	fileName: z.string(),
	mimeType: z.literal("application/pdf"),
	modifiedTime: z
		.string()
		.nullable()
		.describe("Null when Google Drive did not return a modification time."),
	version: z
		.string()
		.nullable()
		.describe("Null when Google Drive did not return a revision number."),
	sha256: z.string().regex(/^[a-f0-9]{64}$/),
	sizeBytes: z.number().int().nonnegative(),
	totalPages: z.number().int().positive(),
	pages: z.array(
		z.object({
			page: z.number().int().positive(),
			text: z.string(),
			truncated: z.boolean(),
			nextCharOffset: z
				.number()
				.int()
				.nonnegative()
				.nullable()
				.describe("Null when the entire page window has been returned."),
		}),
	),
	hasMorePages: z.boolean(),
});
export type OsWorkspacePdfRead = z.infer<typeof OsWorkspacePdfReadSchema>;

/** Input used after provider discovery selects one concrete external object. */
export const OsWorkspaceResourceSelectionSchema = z
	.object({
		providerId: z.string().trim().min(1).max(160),
		connectionScope: z.enum(["tenant", "user"]),
		connectionInstanceId: z.string().uuid().optional(),
		providerAccess: z
			.object({ canRead: z.literal(true), canWrite: z.boolean() })
			.strict()
			.optional()
			.describe(
				"Drive access choice. Omit for read-only. This never grants provider scopes or bypasses write approval.",
			),
		requiredScopes: z
			.array(z.string().trim().min(1).max(300))
			.max(50)
			.default([]),
		resourceType: z.string().trim().min(1).max(160),
		providerResourceId: z.string().trim().min(1).max(1000),
		name: z.string().trim().min(1).max(200),
		metadata: z
			.record(OsWorkspaceResourceMetadataKeySchema, JsonValueSchema)
			.default({}),
	})
	.strict()
	.refine(
		(value) =>
			value.connectionScope !== "user" || Boolean(value.connectionInstanceId),
		{
			message: "Select the exact personal account",
			path: ["connectionInstanceId"],
		},
	);
export type OsWorkspaceResourceSelection = z.infer<
	typeof OsWorkspaceResourceSelectionSchema
>;

export const OsWorkspaceResourceSlotSchema = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.regex(/^[a-z][a-z0-9_]*$/, "Resource slots use lower snake_case");

export const OsBlueprintResourceRequirementSchema = z
	.object({
		slot: OsWorkspaceResourceSlotSchema,
		providerId: z.string().trim().min(1).max(160),
		tokenScope: z.enum(["tenant", "user", "either"]).default("either"),
		scopes: z.array(z.string().trim().min(1).max(300)).max(50).default([]),
		resourceType: z.string().trim().min(1).max(160),
		label: z.string().trim().min(1).max(200),
	})
	.strict();

export const OsBlueprintResourceBindingSchema = z
	.object({
		slot: OsWorkspaceResourceSlotSchema,
		selection: OsWorkspaceResourceSelectionSchema,
	})
	.strict();
export type OsBlueprintResourceBinding = z.infer<
	typeof OsBlueprintResourceBindingSchema
>;

export const OsAppStarterSlotSchema = OsBlueprintResourceRequirementSchema.pick(
	{
		slot: true,
		label: true,
	},
).extend({ resourceType: z.enum(["output", "project"]) });
export type OsAppStarterSlot = z.infer<typeof OsAppStarterSlotSchema>;

export const OsGadgetResourceGrantSchema = z
	.object({
		slot: OsWorkspaceResourceSlotSchema,
		operations: z
			.array(z.string().trim().min(1).max(160))
			.min(1)
			.max(50)
			.refine((values) => new Set(values).size === values.length, {
				message: "Resource grant operations must be unique",
			}),
	})
	.strict();

export const OsGadgetContextEnvelopeSchema = z
	.object({
		version: z.literal(1),
		organizationId: z.string(),
		workspace: z
			.object({ id: z.string().uuid(), name: z.string().max(200) })
			.strict(),
		gadget: z
			.object({
				id: z.string().uuid(),
				name: z.string().max(200),
				revisionId: z.string().uuid(),
				revision: z.number().int().positive(),
			})
			.strict(),
		resources: z
			.array(
				z
					.object({
						slot: OsWorkspaceResourceSlotSchema,
						providerId: z.string().max(160),
						resourceType: z.string().max(160),
						providerResourceId: z.string().max(1000),
						name: z.string().max(200),
						operations: z.array(z.string().max(160)).max(50),
					})
					.strict(),
			)
			.max(25),
	})
	.strict()
	.describe(
		"Host-assembled, secret-free context passed to one app run; it contains only the current organization/workspace identity and resources explicitly granted by the pinned manifest",
	);
export type OsGadgetContextEnvelope = z.infer<
	typeof OsGadgetContextEnvelopeSchema
>;

/**
 * Personal presentation metadata for a workspace. The workspace row remains
 * the tenant authority; this projection never changes membership or lifecycle.
 */
export const OsWorkspacePreferenceSchema = z.object({
	workspaceId: z.string().uuid(),
	favorite: z.boolean(),
	lastOpenedAt: z
		.string()
		.datetime()
		.nullable()
		.describe("Null until the user first opens this workspace"),
	updatedAt: z.string(),
});

export const OsGadgetStatusSchema = z.enum(["active", "archived"]);

export const OsBlueprintStatusSchema = z.enum([
	"draft",
	"published",
	"archived",
]);

/**
 * The workspace's published core summary row — usage, run status and Work
 * links — read from `os_workspace_summaries` by cross-workspace readers.
 * Eventually consistent: the workspace store feeds it through a queue, so it
 * trails the workspace's own writes by the queue lag (bounded seconds).
 */
export const OsWorkspaceSummarySchema = z
	.object({
		revision: z.number().int().positive(),
		usage: z.object({
			conversationCount: z.number().int().nonnegative(),
			messageCount: z.number().int().nonnegative(),
			runCount: z.number().int().nonnegative(),
		}),
		runStatus: z.object({
			activeRunCount: z.number().int().nonnegative(),
			latestRun: z
				.object({
					id: z.string(),
					status: z.string(),
					updatedAt: z.string(),
				})
				.nullable(),
		}),
		workLinks: z.array(OsWorkspaceProjectSchema),
		publishedAt: z.string(),
		appliedAt: z.string(),
	})
	.strict();
export type OsWorkspaceSummary = z.infer<typeof OsWorkspaceSummarySchema>;

/** A Tedix OS workspace: the org-scoped container for gadgets. */
export const OsWorkspaceSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	name: z.string(),
	description: z
		.string()
		.nullable()
		.describe("Optional operator-facing summary; null when never set"),
	status: OsWorkspaceStatusSchema,
	sourceBlueprintId: z
		.string()
		.nullable()
		.describe(
			"Instantiation provenance: the blueprint this workspace was created from (no FK — survives blueprint deletion); null for hand-created workspaces",
		),
	sourceBlueprintRevisionId: z
		.string()
		.nullable()
		.describe(
			"The exact blueprint revision the instantiation pinned; null for hand-created workspaces",
		),
	sourceBlueprintRevisionNumber: z
		.number()
		.int()
		.positive()
		.nullable()
		.describe(
			"The pinned revision's per-blueprint counter, so provenance reads without a second query; null for hand-created workspaces",
		),
	// Declared lazily: the preflight envelope, the rollback reference, and the
	// upgrade decision are all defined further down this file (they depend on the
	// blueprint requirement schemas). These are the module's only forward
	// references.
	instantiationPreflight: z
		.lazy(() => OsBlueprintPreflightSchema)
		.nullable()
		.describe(
			"Dependency resolution recorded at instantiation. Skills and policy packs move in place, so this evidence is not reconstructible later; null for hand-created workspaces",
		),
	rollbackReference: z
		.lazy(() => OsWorkspaceRollbackReferenceSchema)
		.nullable()
		.describe(
			"The blueprint revision an applied upgrade would return to, with the evidence recorded while it was pinned; null until an upgrade is applied",
		),
	blueprintDecision: z
		.lazy(() => OsWorkspaceBlueprintDecisionSchema)
		.nullable()
		.describe(
			"The last recorded apply-or-stay-pinned review. Null means nobody has reviewed an upgrade — which is NOT the same as a recorded decision to stay",
		),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	visibility: OsWorkspaceVisibilitySchema.describe(
		"org: every member sees it; private: only ownerUserId and their own tedis and agents",
	),
	ownerUserId: z
		.string()
		.nullable()
		.describe("The member who owns a private workspace; null for org"),
	iconUrl: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Public URL of the workspace's uploaded icon, shown instead of its initials; null or absent when none is set",
		),
	defaultTediId: z
		.string()
		.nullable()
		.optional()
		.describe(
			"The tedi that answers a person's chat message when they pick nobody; null or absent when the workspace agent answers",
		),
	machineAccess: z
		.boolean()
		.nullable()
		.optional()
		.describe(
			"Whether the agent and tedis may use the computer of the person who sent a chat message; null or absent means the default: on in a private workspace, off in one other people can open",
		),
	highestApprovalMode: ApprovalModeSchema.nullable()
		.optional()
		.describe(
			"The loosest approval mode members may pick in this workspace's chat; null or absent means the default: auto in a private workspace, ask_for_changes in one other people can open",
		),
	summary: OsWorkspaceSummarySchema.nullable()
		.optional()
		.describe(
			"The workspace's published core summary row (usage, run status, Work links); eventually consistent, null until the first snapshot lands",
		),
});

/** Image types a workspace icon may be uploaded as. */
export const OS_WORKSPACE_ICON_CONTENT_TYPES = [
	"image/png",
	"image/jpeg",
	"image/webp",
	"image/svg+xml",
] as const;

/** Largest workspace icon accepted, in bytes (1 MiB). */
export const OS_WORKSPACE_ICON_MAX_BYTES = 1024 * 1024;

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

export const OsOutputKindSchema = z.enum([
	"document",
	"sheet",
	"presentation",
	"video",
]);

export const OsOutputStatusSchema = z.enum(["active", "archived"]);

/**
 * The file formats an output revision can be exported as.
 *
 * `pdf` and `png` are renderings — the output is laid out as HTML and printed
 * or photographed, so they apply to every kind. The three Office formats are
 * generated from the content model itself and are therefore kind-specific: a
 * spreadsheet becomes a workbook with its cells and formulas, not a picture of
 * one, and there is no meaningful `.xlsx` of a slide deck.
 */
export const OsOutputExportFormatSchema = z.enum([
	"pdf",
	"png",
	"xlsx",
	"docx",
	"pptx",
	"markdown",
	"html",
	"csv",
]);

/**
 * Which output kinds each export format applies to. Shared by the router,
 * which refuses an inapplicable format, and by the OS, which only offers the
 * applicable ones — one table, so the UI can never show a button the server
 * rejects.
 */
export const OS_OUTPUT_EXPORT_FORMAT_KINDS = {
	pdf: ["document", "sheet", "presentation", "video"],
	png: ["document", "sheet", "presentation", "video"],
	xlsx: ["sheet"],
	docx: ["document"],
	pptx: ["presentation"],
	markdown: ["document"],
	html: ["document", "presentation"],
	csv: ["sheet"],
} as const satisfies Record<
	z.infer<typeof OsOutputExportFormatSchema>,
	readonly OsOutputKind[]
>;

/** The export formats offered for one output kind, in presentation order. */
export function osOutputExportFormatsForKind(
	kind: OsOutputKind,
): Array<z.infer<typeof OsOutputExportFormatSchema>> {
	return OsOutputExportFormatSchema.options.filter((format) =>
		(OS_OUTPUT_EXPORT_FORMAT_KINDS[format] as readonly OsOutputKind[]).includes(
			kind,
		),
	);
}

/**
 * One image of an output, asked for by an editor that cannot load images
 * itself or by an agent that wants to look at one.
 */
export const OsOutputImageInputSchema = z.object({
	workspaceId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"The workspace the caller believes the file is in; a file that has moved fails NOT_FOUND. Omit to skip that check.",
		),
	outputId: z.string().uuid(),
	url: z
		.string()
		.max(2_000)
		.regex(
			/^(?:https:\/\/|tedix-asset:[a-f0-9]{64}$)/i,
			"Use an https:// link or a tedix-asset: reference",
		)
		.describe(
			"Either a `tedix-asset:<sha256>` reference from the file's content (an image stored with the file), or an https image link the current revision uses: a slide image, a slide background, the organization logo of a deck with a logo element, or a document image.",
		),
});

export const OsOutputImageResultSchema = z.object({
	dataUrl: z
		.string()
		.describe("The image as a data URL, for display only; never store it."),
});

/** One image to store with an output, so content can name it by reference. */
export const OsOutputImageUploadInputSchema = z.object({
	workspaceId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"The workspace the caller believes the file is in; a file that has moved fails NOT_FOUND. Omit to skip that check.",
		),
	outputId: z.string().uuid(),
	dataUrl: z
		.string()
		.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
		.regex(/^data:image\//i, "Send the image as a data:image/... URL")
		.describe(
			"The image as a data URL: PNG, JPEG, GIF, WebP or self-contained SVG, at most 5 MB.",
		),
});

export const OsOutputImageUploadResultSchema = z.object({
	reference: z
		.string()
		.describe(
			"`tedix-asset:<sha256>`: put it where the content takes an image source (slide element `src`, slide `backgroundImage`, document image `attrs.src`).",
		),
});

/** One semantic block of a OS document output. */
export const OsDocumentBlockSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("heading"),
		level: z.number().int().min(1).max(4),
		text: z.string().max(2_000),
	}),
	z.object({ type: z.literal("paragraph"), text: z.string().max(20_000) }),
	z.object({
		type: z.literal("list"),
		ordered: z.boolean().default(false),
		items: z.array(z.string().max(2_000)).max(200),
	}),
	z.object({
		type: z.literal("code"),
		language: z
			.string()
			.max(60)
			.optional()
			.describe("Display-hint language tag; omitted for plain code"),
		text: z.string().max(40_000),
	}),
	z.object({ type: z.literal("quote"), text: z.string().max(20_000) }),
	z.object({
		type: z.literal("table"),
		headers: z.array(z.string().max(4_000)).min(1).max(64),
		rows: z.array(z.array(z.string().max(4_000)).max(64)).max(1_000),
		align: z
			.array(z.enum(["left", "center", "right"]).nullable())
			.max(64)
			.optional(),
		widths: z.array(z.number().int().min(40).max(2_000)).max(64).optional(),
	}),
	z.object({ type: z.literal("divider") }),
	WorkspaceFileReferenceSchema.extend({ type: z.literal("workspaceFile") }),
	z.object({ type: z.literal("callout"), text: z.string().max(20_000) }),
	z.object({
		type: z.literal("toggle"),
		summary: z.string().max(2_000),
		text: z.string().max(20_000),
	}),
	z.object({
		type: z.literal("checklist"),
		items: z
			.array(z.object({ text: z.string().max(20_000), checked: z.boolean() }))
			.max(200),
	}),
]);

export const OsSheetCellSchema = z.union([
	z.string().max(OS_SHEET_CELL_MAX_LENGTH),
	z.number(),
	z.boolean(),
	z.null(),
]);

/**
 * Tiptap-compatible rich-text JSON. The OS document editor persists this
 * alongside `blocks`: rich text owns the interactive round-trip while blocks
 * stay the stable semantic/headless projection used by patchDocument.
 */
export interface OsRichTextNode {
	type: string;
	attrs?: Record<string, JsonValue>;
	marks?: Array<{ type: string; attrs?: Record<string, JsonValue> }>;
	text?: string;
	content?: OsRichTextNode[];
}

const OsRichTextMarkSchema = z.object({
	type: z.string().min(1).max(80),
	attrs: z
		.record(z.string(), JsonValueSchema)
		.optional()
		.describe(
			"Mark-specific attributes; omitted when the mark has no parameters",
		),
});

export const OsRichTextNodeSchema: z.ZodType<OsRichTextNode> = z.lazy(() =>
	z.object({
		type: z.string().min(1).max(80),
		attrs: z
			.record(z.string(), JsonValueSchema)
			.optional()
			.describe(
				"Node-specific attributes; omitted for nodes with no parameters",
			),
		marks: z
			.array(OsRichTextMarkSchema)
			.max(32)
			.optional()
			.describe("Inline marks; omitted when text has no formatting"),
		text: z
			.string()
			.max(200_000)
			.optional()
			.describe("Text payload; omitted for structural nodes"),
		content: z
			.array(OsRichTextNodeSchema)
			.max(10_000)
			.optional()
			.describe("Child nodes; omitted for leaf nodes"),
	}),
);

export const OsRichTextDocumentSchema = z.object({
	type: z.literal("doc"),
	content: z.array(OsRichTextNodeSchema).max(10_000).default([]),
});

export const OsDocumentAppearanceSchema = z
	.object({
		typeface: z.enum(["sans", "serif", "mono"]).default("sans"),
		wide: z.boolean().default(false),
		footer: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.regex(/^[^\n\r]*$/, "The page footer is one line")
			.optional()
			.describe(
				"One line printed small at the bottom of every page after the first in a PDF export; omitted for no page footer",
			),
	})
	.strict();

export const OsWorkbookCellFormatSchema = z.object({
	fontSize: z
		.number()
		.int()
		.min(6)
		.max(96)
		.optional()
		.describe("Cell font size in CSS pixels; omitted for the sheet default"),
	bold: z
		.boolean()
		.optional()
		.describe("Bold override; omitted for normal weight"),
	italic: z
		.boolean()
		.optional()
		.describe("Italic override; omitted for roman text"),
	underline: z
		.boolean()
		.optional()
		.describe("Underline override; omitted when off"),
	strike: z.boolean().optional().describe("Strike override; omitted when off"),
	textColor: z
		.string()
		.max(32)
		.optional()
		.describe("Text color override; omitted for the theme default"),
	fillColor: z
		.string()
		.max(32)
		.optional()
		.describe("Cell fill override; omitted for a transparent cell"),
	horizontalAlign: z
		.enum(["left", "center", "right"])
		.optional()
		.describe(
			"Horizontal alignment override; omitted for type-aware alignment",
		),
	wrap: z
		.boolean()
		.optional()
		.describe("Text wrapping override; omitted when wrapping is off"),
	numberFormat: z
		.enum([
			"automatic",
			"number",
			"integer",
			"text",
			"datetime",
			"currency",
			"percent",
			"scientific",
			"date",
			"time",
		])
		.optional()
		.describe("Number presentation override; omitted for automatic formatting"),
	decimals: z.number().int().min(0).max(15).optional(),
});

export const OsWorkbookCellSchema = z.object({
	/** User-authored literal or formula beginning with `=`. */
	input: z.string().max(OS_SHEET_CELL_MAX_LENGTH).default(""),
	/** Deterministic cached display value; recalculated by editors after writes. */
	value: OsSheetCellSchema.default(null),
	format: OsWorkbookCellFormatSchema.optional().describe(
		"Cell-local visual formatting; omitted when the workbook defaults apply",
	),
});

export const OsWorkbookColumnSchema = z.object({
	id: z.string().min(1).max(80),
	label: z.string().min(1).max(200),
	width: z.number().int().min(36).max(640).default(120),
});

export const OsWorkbookChartSchema = z.object({
	id: z.string().min(1).max(80),
	type: z.enum(["line", "area", "pie", "stackedBar"]),
	range: z.string().min(1).max(8_192),
	title: z.string().max(200).default(""),
	xAxisTitle: z.string().max(100).default(""),
	yAxisTitle: z.string().max(100).default(""),
	legend: z.boolean().default(true),
	firstRowHeaders: z.boolean().default(false),
	firstColLabels: z.boolean().default(true),
	smooth: z.boolean().default(false),
	x: z.number().int().min(0).max(2_000_000).default(0),
	y: z.number().int().min(0).max(2_000_000).default(0),
	width: z.number().int().min(240).max(1_600).default(520),
	height: z.number().int().min(160).max(1_200).default(320),
});

export const OsWorkbookPivotSchema = z.object({
	sourceSheetId: z.string().min(1).max(80),
	sourceRange: z.string().min(1).max(8_192),
	rowField: z.string().min(1).max(200),
	columnField: z.string().max(200).default(""),
	valueField: z.string().min(1).max(200),
	aggregate: z.enum(["sum", "count", "average", "min", "max"]).default("sum"),
	showRowTotals: z.boolean().default(true),
	showColumnTotals: z.boolean().default(true),
	filterField: z.string().max(200).default(""),
	filterValues: z.array(z.string().max(200)).max(500).default([]),
});

export const OsWorkbookSheetSchema = z.object({
	id: z.string().min(1).max(80),
	name: z.string().min(1).max(120),
	columns: z.array(OsWorkbookColumnSchema).min(1).max(OS_SHEET_MAX_COLUMNS),
	rows: z
		.array(z.array(OsWorkbookCellSchema.nullable()).max(OS_SHEET_MAX_COLUMNS))
		.max(OS_SHEET_MAX_ROWS),
	charts: z.array(OsWorkbookChartSchema).max(100).optional(),
	pivot: OsWorkbookPivotSchema.optional(),
	rowHeights: z
		.array(z.number().int().min(20).max(600))
		.max(OS_SHEET_MAX_ROWS)
		.optional(),
	frozenRows: z.number().int().min(0).max(OS_SHEET_MAX_ROWS).default(0),
	frozenColumns: z.number().int().min(0).max(OS_SHEET_MAX_COLUMNS).default(0),
	filter: z
		.preprocess(
			// A filter saved by an earlier editor (header row and hidden values)
			// becomes the current shape, showing every row.
			(value) =>
				value && typeof value === "object" && "headerRow" in value
					? {
							row: (value as { headerRow: number }).headerRow,
							endRow: OS_SHEET_MAX_ROWS - 1,
							columns: [],
							criteria: {},
							rowOrder: [],
							sort: null,
						}
					: value,
			z.object({
				row: z
					.number()
					.int()
					.min(0)
					.max(OS_SHEET_MAX_ROWS)
					.describe("The header row; the table's rows below it are filtered"),
				endRow: z
					.number()
					.int()
					.min(0)
					.max(OS_SHEET_MAX_ROWS)
					.describe("The table's last row"),
				columns: z
					.array(z.number().int().min(0).max(OS_SHEET_MAX_COLUMNS))
					.max(OS_SHEET_MAX_COLUMNS)
					.describe("The columns the filter covers; empty for every column"),
				criteria: z
					.record(z.string(), z.array(z.string().max(8_194)).max(500))
					.describe(
						"Per column (by position), the value tokens that show: n:12, s:text, b:1, e:#N/A, z: for blank, x:__none__ for none. A column without an entry shows everything",
					),
				rowOrder: z
					.array(z.number().int().min(0))
					.max(OS_SHEET_MAX_ROWS)
					.default([])
					.describe("Where each table row began, so a sort can be undone"),
				sort: z
					.object({
						column: z.number().int().min(0).max(OS_SHEET_MAX_COLUMNS),
						direction: z.enum(["asc", "desc"]),
					})
					.nullable()
					.default(null),
			}),
		)
		.optional()
		.describe(
			"A filter everyone sees: table rows whose value in a filtered column is not chosen are not shown. Omitted for no filter",
		),
});

export const OsWorkbookSchema = z.object({
	locale: OsLocaleSchema.optional(),
	currency: z
		.string()
		.regex(/^[A-Z]{3}$/)
		.optional(),
	activeSheetId: z.string().min(1).max(80),
	sheets: z.array(OsWorkbookSheetSchema).min(1).max(32),
});

export const OsPresentationElementTypeSchema = z.enum([
	"title",
	"subtitle",
	"text",
	"bullet",
	"label",
	"card",
	"box",
	"image",
	"svg",
	"divider",
	"shape",
	"arrow",
	"logo",
	"sectionLabel",
	"tonePill",
]);

export const OsPresentationElementPropsSchema = z.object({
	eyebrow: z.string().max(300).optional(),
	title: z.string().max(2_000).optional(),
	body: z.string().max(OS_SLIDE_MAX_TEXT_CHARS).optional(),
	tone: z
		.enum(["neutral", "accent", "success", "warning", "danger", "info"])
		.optional(),
	highlight: z.array(z.string().min(1).max(300)).max(100).optional(),
	from: z
		.object({
			x: z.number().min(OS_SLIDE_MIN_X).max(OS_SLIDE_MAX_X),
			y: z.number().min(OS_SLIDE_MIN_Y).max(OS_SLIDE_MAX_Y),
		})
		.optional(),
	to: z
		.object({
			x: z.number().min(OS_SLIDE_MIN_X).max(OS_SLIDE_MAX_X),
			y: z.number().min(OS_SLIDE_MIN_Y).max(OS_SLIDE_MAX_Y),
		})
		.optional(),
	label: z.string().max(300).optional(),
	dashed: z.boolean().optional(),
	strokeWidth: z.number().min(0.5).max(24).optional(),
	color: z.string().max(32).optional(),
	kind: z.enum(["rectangle", "ellipse"]).default("rectangle").optional(),
	radius: z.number().min(0).max(600).optional(),
	compact: z.boolean().optional(),
	autoHeight: z
		.boolean()
		.optional()
		.describe(
			"Text that grows or shrinks with its content; `height` then records the last measured height. Omitted for a fixed height",
		),
	topStripe: z
		.boolean()
		.optional()
		.describe("A card's colored stripe along its top edge; omitted for none"),
	focalPoint: z
		.object({
			x: z.number().min(0).max(1),
			y: z.number().min(0).max(1),
		})
		.optional()
		.describe(
			"The point of an image or SVG that stays in view inside its frame, as a 0-1 fraction from the top-left; omitted for centered",
		),
});
export type OsPresentationElementProps = z.infer<
	typeof OsPresentationElementPropsSchema
>;

export const OsPresentationElementSchema = z.object({
	id: z.string().min(1).max(80),
	type: OsPresentationElementTypeSchema,
	x: z
		.number()
		.min(OS_SLIDE_MIN_X)
		.max(OS_SLIDE_MAX_X)
		.describe(
			"Left edge on the 1200-wide slide; up to 100 past either edge lets an element bleed off the slide",
		),
	y: z
		.number()
		.min(OS_SLIDE_MIN_Y)
		.max(OS_SLIDE_MAX_Y)
		.describe(
			"Top edge on the 675-high slide; up to 100 past either edge lets an element bleed off the slide",
		),
	width: z
		.number()
		.min(1)
		.max(OS_SLIDE_MAX_X - OS_SLIDE_MIN_X),
	height: z
		.number()
		.min(1)
		.max(OS_SLIDE_MAX_Y - OS_SLIDE_MIN_Y),
	text: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe(
			"Visible or accessible text; omitted for purely graphical elements",
		),
	src: z
		.string()
		.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
		.optional()
		.describe(
			"Image source: an https link, a `tedix-asset:<sha256>` reference to an image stored with the file, or an embedded data:image URL, which a save stores with the file and replaces with its reference. Omitted for non-image elements",
		),
	props: OsPresentationElementPropsSchema.optional(),
	style: z
		.object({
			fontFamily: z
				.string()
				.max(120)
				.optional()
				.describe("Font override; omitted for the presentation default"),
			fontSize: z
				.number()
				.min(8)
				.max(180)
				.optional()
				.describe("Font size override; omitted for the element-type default"),
			fontWeight: z
				.enum(["light", "normal", "medium", "semibold", "bold"])
				.optional()
				.describe("Font weight override; omitted for the element-type default"),
			lineHeight: z
				.number()
				.positive()
				.optional()
				.describe(
					"Line height multiplier; omitted for the font-size-based default",
				),
			letterSpacing: z
				.number()
				.optional()
				.describe(
					"Letter spacing in pixels on the 1200-wide canvas; omitted for normal spacing",
				),
			padding: z
				.number()
				.min(0)
				.max(200)
				.optional()
				.describe("Inner padding in canvas pixels; omitted for no padding"),
			verticalAlign: z
				.enum(["top", "middle", "bottom"])
				.optional()
				.describe("Vertical text alignment; omitted for top alignment"),
			color: z
				.string()
				.max(32)
				.optional()
				.describe("Foreground color override; omitted for the slide default"),
			background: z
				.string()
				.max(512)
				.optional()
				.describe("Element background override; omitted for transparent"),
			borderColor: z
				.string()
				.max(32)
				.optional()
				.describe("Border color override; omitted when no border is drawn"),
			borderWidth: z
				.number()
				.min(0)
				.max(24)
				.optional()
				.describe("Border width override; omitted when no border is drawn"),
			borderStyle: z
				.enum(["solid", "dashed", "dotted"])
				.optional()
				.describe("Border pattern; omitted for solid when a border is drawn"),
			borderRadius: z
				.number()
				.min(0)
				.max(200)
				.optional()
				.describe("Corner radius override; omitted for square corners"),
			textAlign: z
				.enum(["left", "center", "right"])
				.optional()
				.describe("Text alignment override; omitted for left alignment"),
			opacity: z
				.number()
				.min(0)
				.max(1)
				.optional()
				.describe("Element opacity override; omitted for fully opaque"),
			rotation: z
				.number()
				.min(-360)
				.max(360)
				.optional()
				.describe("Rotation in degrees; omitted for no rotation"),
			fit: z
				.enum(["contain", "cover"])
				.optional()
				.describe(
					"How an image or SVG fills its box: cover crops to fill; omitted for contain",
				),
		})
		.default({}),
});

export const OsPresentationCanvasSlideSchema = z.object({
	id: z.string().min(1).max(80),
	name: z.string().min(1).max(200),
	layout: z
		.enum(["blank", "title", "title-content", "two-column", "four-card"])
		.default("blank"),
	background: z.string().max(2_000).default("#ffffff"),
	backgroundImage: z
		.string()
		.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
		.optional()
		.describe(
			"Background image, in the same forms as an element's image source; omitted for none",
		),
	dotGridOpacity: z.number().min(0).max(1).optional(),
	insetSurface: z
		.object({
			color: z.string().max(32).default("#ffffff"),
			inset: z.number().min(0).max(200).default(24),
			radius: z.number().min(0).max(200).default(8),
		})
		.optional(),
	elements: z
		.array(OsPresentationElementSchema)
		.max(OS_SLIDE_MAX_ELEMENTS)
		.default([]),
	notes: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe("Speaker notes; omitted when the author added none"),
});

/** All the text one slide carries: its elements' text and its notes. */
export function presentationSlideTextLength(slide: {
	elements?: ReadonlyArray<{
		text?: string;
		props?: {
			eyebrow?: string;
			title?: string;
			body?: string;
			label?: string;
			highlight?: readonly string[];
		};
	}>;
	notes?: string;
}): number {
	let total = slide.notes?.length ?? 0;
	for (const element of slide.elements ?? []) {
		const props = element.props;
		total +=
			(element.text?.length ?? 0) +
			(props?.eyebrow?.length ?? 0) +
			(props?.title?.length ?? 0) +
			(props?.body?.length ?? 0) +
			(props?.label?.length ?? 0);
		for (const item of props?.highlight ?? []) total += item.length;
	}
	return total;
}

/**
 * Deck-level typography: the font stacks a whole deck falls back to, named the
 * way PowerPoint's theme splits them — one for titles, one for everything
 * else. An element's own `style.fontFamily` always wins over these.
 */
export const OsPresentationThemeSchema = z
	.object({
		headingFont: z
			.string()
			.max(120)
			.optional()
			.describe(
				"CSS font stack applied to title and subtitle elements; omitted for the presentation default",
			),
		bodyFont: z
			.string()
			.max(120)
			.optional()
			.describe(
				"CSS font stack applied to every other text element; omitted for the presentation default",
			),
	})
	.strict();

/** A logo drawn in one corner of every slide. */
export const OsPresentationLogoSchema = z
	.object({
		src: z
			.string()
			.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
			.describe(
				"Logo image: an https link, a `tedix-asset:<sha256>` reference or an embedded data:image URL, stored with the file on save",
			),
		position: z
			.enum(["top-left", "top-right", "bottom-left", "bottom-right"])
			.default("top-right"),
		showOnCover: z
			.boolean()
			.default(false)
			.describe("Whether the first slide shows the logo too"),
		alt: z.string().max(300).optional(),
	})
	.strict();
export type OsPresentationLogo = z.infer<typeof OsPresentationLogoSchema>;

export const OsPresentationDeckSchema = z.object({
	width: z.literal(1_200).default(1_200),
	height: z.literal(675).default(675),
	activeSlideId: z.string().min(1).max(80),
	theme: OsPresentationThemeSchema.optional().describe(
		"Deck-level font defaults shared by every slide; omitted for the presentation default",
	),
	logo: OsPresentationLogoSchema.optional().describe(
		"A logo in one corner of every slide; omitted for none",
	),
	slides: z
		.array(
			OsPresentationCanvasSlideSchema.refine(
				(slide) =>
					presentationSlideTextLength(slide) <= OS_SLIDE_MAX_TEXT_CHARS,
				`A slide holds at most ${OS_SLIDE_MAX_TEXT_CHARS} characters of text in all`,
			),
		)
		.max(OS_DECK_MAX_SLIDES),
});

/** An outline is laid out automatically unless the agent supplies canvas overrides. */
export const OsPresentationSlideOutlineSchema = z.object({
	title: z.string().min(1).max(300),
	bullets: z.array(z.string().max(2_000)).max(30).default([]),
	canvas: z
		.object({
			layout: OsPresentationCanvasSlideSchema.shape.layout.unwrap().optional(),
			background: OsPresentationCanvasSlideSchema.shape.background
				.unwrap()
				.optional(),
			backgroundImage: OsPresentationCanvasSlideSchema.shape.backgroundImage,
			dotGridOpacity: OsPresentationCanvasSlideSchema.shape.dotGridOpacity,
			insetSurface: OsPresentationCanvasSlideSchema.shape.insetSurface,
			elements: z
				.array(OsPresentationElementSchema)
				.max(OS_SLIDE_MAX_ELEMENTS)
				.optional(),
		})
		.optional()
		.describe(
			"Optional visual slide overrides, including elements and backgrounds; omitted for automatic outline layout",
		),
	notes: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe(
			"Speaker notes; omitted when the caller has none to set, matching OsPresentationSlideSchema. A replace that omits it clears the slide notes.",
		),
});

/**
 * One patch operation over a presentation output's slide list. Operations
 * apply in order against the evolving list: `insert` accepts indices
 * 0..length (appending at length); `replace`, `delete` and `move` require
 * existing indices.
 */
export const OsPresentationPatchOpSchema = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("insert"),
		index: z.number().int().nonnegative(),
		slide: OsPresentationSlideOutlineSchema,
	}),
	z.object({
		op: z.literal("replace"),
		index: z.number().int().nonnegative(),
		slide: OsPresentationSlideOutlineSchema,
	}),
	z.object({
		op: z.literal("delete"),
		index: z.number().int().nonnegative(),
	}),
	z.object({
		op: z.literal("move"),
		from: z.number().int().nonnegative(),
		to: z.number().int().nonnegative(),
	}),
]);

/**
 * One patch operation over a document output's block list. Operations apply
 * in order against the evolving list: `insert` accepts indices 0..length
 * (appending at length), `replace` and `delete` require an existing index.
 */
export const OsDocumentPatchOpSchema = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("insert"),
		index: z.number().int().nonnegative(),
		block: OsDocumentBlockSchema,
	}),
	z.object({
		op: z.literal("replace"),
		index: z.number().int().nonnegative(),
		block: OsDocumentBlockSchema,
	}),
	z.object({
		op: z.literal("delete"),
		index: z.number().int().nonnegative(),
	}),
]);

/**
 * An in-place edit a workspace app asks for through `outputs.patch`. The kind
 * must match the granted Output; `expectedRevision` is required, so an edit
 * made against a stale read fails as a conflict instead of landing.
 */
export const OsOutputPatchSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("document"),
		ops: z.array(OsDocumentPatchOpSchema).min(1).max(100),
		expectedRevision: z.number().int().positive(),
	}),
	z.strictObject({
		kind: z.literal("presentation"),
		ops: z.array(OsPresentationPatchOpSchema).min(1).max(100),
		expectedRevision: z.number().int().positive(),
	}),
	z.strictObject({
		kind: z.literal("sheet"),
		startRow: z.number().int().nonnegative(),
		startColumn: z.number().int().nonnegative(),
		cells: z
			.array(z.array(OsSheetCellSchema).min(1).max(OS_SHEET_MAX_COLUMNS))
			.min(1)
			.max(200),
		expectedRevision: z.number().int().positive(),
	}),
]);

/** One slide of a OS presentation output. */
export const OsPresentationSlideSchema = z.object({
	title: z.string().max(300),
	bullets: z.array(z.string().max(2_000)).max(30).default([]),
	notes: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe("Speaker notes; omitted when the author added none"),
});

/**
 * The semantic content body of one output revision, discriminated by the
 * output's kind — a document is typed blocks, a sheet is a bounded
 * columns-and-rows grid, a presentation is a slide outline. Persisted as the
 * JSON text `os_output_revisions.content`; the router refuses a body whose
 * `kind` does not match the output it revises.
 */
export const OsOutputContentSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("document"),
		appearance: OsDocumentAppearanceSchema.optional().describe(
			"Shared document typeface and measure; omitted for the default sans, 700px presentation",
		),
		file: z
			.object({
				workspaceId: z.uuid(),
				resourceId: z.uuid(),
				extract: z
					.array(OsDocumentBlockSchema)
					.max(2_000)
					.optional()
					.describe(
						"Readable text of an uploaded spreadsheet, Word document or slide deck, kept to its start; omitted for other files and earlier uploads",
					),
			})
			.optional()
			.describe(
				"Workspace file to preview; access is checked independently on every read",
			),
		blocks: z.array(OsDocumentBlockSchema).max(OS_DOCUMENT_MAX_BLOCKS),
		richText: OsRichTextDocumentSchema.describe(
			"Rich interactive document body; blocks remain its semantic/headless projection",
		),
	}),
	z.object({
		kind: z.literal("sheet"),
		columns: z.array(z.string().min(1).max(200)).max(OS_SHEET_MAX_COLUMNS),
		rows: z
			.array(z.array(OsSheetCellSchema).max(OS_SHEET_MAX_COLUMNS))
			.max(OS_SHEET_MAX_ROWS),
		workbook: OsWorkbookSchema.describe(
			"Multi-sheet workbook state; columns/rows mirror the active sheet for compatibility",
		),
	}),
	z.object({
		kind: z.literal("presentation"),
		slides: z.array(OsPresentationSlideSchema).max(OS_DECK_MAX_SLIDES),
		deck: OsPresentationDeckSchema.describe(
			"Visual 1200x675 slide canvas; slides remain its semantic/headless projection",
		),
	}),
	z.object({
		kind: z.literal("video"),
		renderId: z
			.uuid()
			.describe(
				"Id of a completed historical video render, served through the authenticated media route",
			),
		mimeType: z.literal("video/mp4"),
		caption: z
			.string()
			.max(2_000)
			.optional()
			.describe("Optional human-readable context for the rendered video"),
		delivery: z
			.object({
				status: z.enum(["candidate", "approved", "rejected"]),
				verdict: z
					.enum(["pass", "revise", "reject"])
					.optional()
					.describe("Absent until an independent quality verdict exists"),
				score: z
					.number()
					.min(0)
					.max(100)
					.optional()
					.describe(
						"Absent when the quality gate did not emit a numeric score",
					),
				productRef: z
					.string()
					.max(300)
					.optional()
					.describe(
						"Absent for video outputs that are not tied to one product SKU",
					),
			})
			.strict()
			.optional()
			.describe(
				"Explicit quality-gate state; only approved videos are official deliverables",
			),
	}),
]);

/**
 * Body accepted when an output is created or revised.
 *
 * Same shape as `OsOutputContentSchema`, but a document body refuses keys it
 * does not know. The lenient schema would strip them, so a body such as
 * `{ kind: "document", blocks: [], markdown: "..." }`, or rich text with
 * `children` instead of `content`, used to be stored as an empty document with
 * no error. Stored revisions are still read with the lenient schema.
 *
 * A document may be sent as `richText` alone: the server always rebuilds
 * `blocks` from rich text, so requiring an empty `blocks` beside it only
 * refused a complete body.
 */
const [
	OsDocumentContentSchema,
	OsSheetContentSchema,
	OsPresentationContentSchema,
	...OsOtherOutputContentSchemas
] = OsOutputContentSchema.options;
export const OsOutputContentInputSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		...OsDocumentContentSchema.shape,
		blocks: OsDocumentContentSchema.shape.blocks
			.default([])
			.describe(
				"Document body as typed blocks. May be left out when richText is sent: blocks are then rebuilt from it.",
			),
		richText: z
			.strictObject(OsRichTextDocumentSchema.shape)
			.optional()
			.describe(
				"Rich interactive document body; blocks remain its semantic/headless projection",
			),
	}),
	OsSheetContentSchema.extend({
		workbook: OsWorkbookSchema.optional().describe(
			"Multi-sheet workbook state; rebuilt from columns/rows when omitted",
		),
	}),
	OsPresentationContentSchema.extend({
		deck: OsPresentationDeckSchema.optional().describe(
			"Visual 1200x675 slide canvas; rebuilt from the slide outline when omitted",
		),
	}),
	...OsOtherOutputContentSchemas,
]);

/** A Tedix OS output: a durable, revisioned deliverable. */
export const OsOutputSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	workspaceId: z
		.string()
		.nullable()
		.describe(
			"Optional workspace grouping context (no FK — outputs are durable deliverables that outlive workspace lifecycle); null for org-level outputs",
		),
	kind: OsOutputKindSchema,
	title: z.string(),
	status: OsOutputStatusSchema,
	currentRevisionId: z
		.string()
		.uuid()
		.describe(
			"Latest revision id, maintained by the revision write batch (plain text, no FK); always set — creation writes revision 1",
		),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	pinnedAt: z
		.string()
		.nullable()
		.optional()
		.describe(
			"When the file was pinned inside its workspace; null for unpinned files, and absent on rows served by a storage version that predates workspace organization",
		),
	folderPath: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Folder-like grouping inside the workspace (slash-separated); null for the workspace root, and absent on rows served by a storage version that predates workspace organization",
		),
});

/**
 * A folder path inside a workspace's file list: slash-separated, non-empty
 * segments, no leading or trailing slashes. Folders exist only through the
 * files placed in them; an empty folder has no record.
 */
export const OsOutputFolderPathSchema = z
	.string()
	.trim()
	.min(1)
	.max(200)
	.regex(
		/^[^/]+(\/[^/]+)*$/,
		"Folder paths are slash-separated names with no empty segments",
	);

/**
 * Which skill run authored an output revision. Carries no FK and is never
 * inferred from the caller principal: it is only ever the lineage the workflow
 * bridge forwarded. The referenced run or skill may have been pruned, so
 * readers must render an orphaned id gracefully.
 */
export const OsOutputProducerSchema = z.object({
	skillRunId: z.string(),
	skillId: z
		.string()
		.nullable()
		.describe("Owning skill; null when only the run id was forwarded"),
});

export const OsDerivedResourceAccessSchema = z
	.object({
		workspaceResourceId: z.string().uuid(),
		workspaceId: z.string().uuid(),
		providerId: z.string().trim().min(1).max(160),
		resourceType: z.string().trim().min(1).max(160),
		providerResourceId: z.string().trim().min(1).max(1000),
		connectionScope: z.enum(["tenant", "user"]),
		personalOwnerUserId: z.string().min(1).optional(),
		connectionInstanceId: z.string().uuid().optional(),
		delegationId: z.string().uuid().optional(),
		toolIds: z.array(z.string().min(1).max(200)).max(50).optional(),
		requiredScopes: z.array(z.string().trim().min(1).max(300)).max(50),
		operations: z.array(z.string().trim().min(1).max(160)).max(50),
	})
	.strict()
	.refine(
		(source) =>
			source.connectionScope !== "user" ||
			Boolean(
				source.personalOwnerUserId &&
				source.connectionInstanceId &&
				source.delegationId &&
				source.toolIds?.length,
			),
		{ message: "Personal source requires exact owner, account and consent" },
	);

/** Immutable, secret-free access requirements inherited by derived bytes. */
export type OsDerivedResourceAccess = z.infer<
	typeof OsDerivedResourceAccessSchema
>;
export const OsDerivedAccessEnvelopeSchema = z
	.object({
		version: z.literal(1),
		sources: z.array(OsDerivedResourceAccessSchema).max(25),
	})
	.strict();
export type OsDerivedAccessEnvelope = z.infer<
	typeof OsDerivedAccessEnvelopeSchema
>;

/** One immutable output revision; `revision` is a per-output 1-based counter. */
export const OsOutputRevisionSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	outputId: z.string().uuid(),
	revision: z.number().int().positive(),
	content: OsOutputContentSchema,
	note: z
		.string()
		.nullable()
		.describe(
			"Optional revision message describing the edit; null when none was given",
		),
	producedBy: OsOutputProducerSchema.nullable().describe(
		"Skill run that authored this revision; null for a human-authored revision and for every revision written before producer lineage was recorded",
	),
	accessEnvelope: OsDerivedAccessEnvelopeSchema.nullable().describe(
		"Immutable source-derived viewer requirements; null means legacy or unverifiable provenance and must fail closed when shared",
	),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
});

/** Compact, inert library previews. No rich HTML, formulas, or image sources are returned. */
export const OsOutputLibraryPreviewSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z
			.literal("metadata")
			.describe("Content is loaded only when the output is opened"),
	}),
	z.object({
		kind: z.literal("unavailable"),
		reason: z.literal("source_access_unavailable"),
	}),
	z.object({
		kind: z.literal("document"),
		lines: z.array(z.string().max(240)).max(6),
		blockCount: z.number().int().nonnegative(),
	}),
	z.object({
		kind: z.literal("sheet"),
		columns: z.array(z.string().max(80)).max(6),
		rows: z.array(z.array(OsSheetCellSchema).max(6)).max(5),
		rowCount: z.number().int().nonnegative(),
		columnCount: z.number().int().nonnegative(),
		sheetCount: z.number().int().positive(),
	}),
	z.object({
		kind: z.literal("presentation"),
		title: z.string().max(300),
		bullets: z.array(z.string().max(240)).max(4),
		slideCount: z.number().int().nonnegative(),
	}),
	z.object({
		kind: z.literal("video"),
		mimeType: z.literal("video/mp4"),
		caption: z
			.string()
			.max(240)
			.optional()
			.describe("Omitted when the video output has no authored caption"),
		delivery: z
			.object({
				status: z.enum(["candidate", "approved", "rejected"]),
				verdict: z
					.enum(["pass", "revise", "reject"])
					.optional()
					.describe("Absent until an independent quality verdict exists"),
				score: z
					.number()
					.min(0)
					.max(100)
					.optional()
					.describe(
						"Absent when the quality gate did not emit a numeric score",
					),
			})
			.strict()
			.optional()
			.describe(
				"Absent for legacy video outputs that predate explicit delivery-state publication",
			),
	}),
]);

/** One Outputs-library card with canonical provenance and a bounded visual preview. */
export const OsOutputLibraryItemSchema = z.object({
	output: OsOutputSchema,
	workspace: z
		.object({
			id: z.string().uuid(),
			name: z.string(),
			status: OsWorkspaceStatusSchema,
		})
		.nullable()
		.describe(
			"Grouping workspace when it still exists; archived workspaces remain visible and org-level outputs are null",
		),
	currentRevision: z.object({
		id: z.string().uuid(),
		revision: z.number().int().positive(),
		createdAt: z.string(),
	}),
	scope: z
		.enum(["mine", "organization"])
		.describe(
			"Caller-relative provenance derived from the canonical creator principal; organization means another authorized org principal created it",
		),
	preview: OsOutputLibraryPreviewSchema,
	fileMediaKind: WorkspaceFileMediaKindSchema.optional(),
	fileKind: WorkspaceUploadKindSchema.optional(),
});

export const OsCollaborationDocumentTypeSchema = z.enum(["gadget", "output"]);
export const OsCollaborationProposalStatusSchema = z.enum([
	"open",
	"accepted",
	"rejected",
	"merged",
]);
export const OsCollaborationSourceKindSchema = z.enum([
	"user",
	"chat",
	"run",
	"agent_session",
]);

/**
 * Durable review record for an agent-authored Canvas proposal. `content` is a
 * preview pinned to `baseRevisionId`; it is never canonical until `merge`
 * appends `resultRevisionId` through the ordinary immutable revision chain.
 */
export const OsCollaborationProposalSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	workspaceId: z.string().uuid(),
	documentType: OsCollaborationDocumentTypeSchema,
	documentId: z.string().uuid(),
	baseRevisionId: z.string().uuid(),
	baseRevision: z.number().int().positive(),
	status: OsCollaborationProposalStatusSchema,
	sourceKind: OsCollaborationSourceKindSchema,
	sourceId: z.string(),
	content: JsonValueSchema,
	sequence: z.number().int().nonnegative(),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	decisionRationale: z
		.string()
		.nullable()
		.describe(
			"Acceptance or rejection rationale; null while the proposal is open",
		),
	decisionEvidenceRefs: z.array(z.string()),
	decidedByKind: OsCreatedByKindSchema.nullable().describe(
		"Accountable decision principal kind; null while the proposal is open",
	),
	decidedById: z
		.string()
		.nullable()
		.describe(
			"Accountable decision principal id; null while the proposal is open",
		),
	decidedAt: z
		.string()
		.nullable()
		.describe("Decision timestamp; null while the proposal is open"),
	mergeRationale: z
		.string()
		.nullable()
		.describe("Immutable merge rationale; null until a merge succeeds"),
	mergeEvidenceRefs: z.array(z.string()),
	mergedByKind: OsCreatedByKindSchema.nullable().describe(
		"Accountable merge principal kind; null until a merge succeeds",
	),
	mergedById: z
		.string()
		.nullable()
		.describe("Accountable merge principal id; null until a merge succeeds"),
	mergedAt: z
		.string()
		.nullable()
		.describe("Immutable merge timestamp; null until a merge succeeds"),
	resultRevisionId: z
		.string()
		.uuid()
		.nullable()
		.describe("Appended immutable revision id; null until a merge succeeds"),
	resultRevision: z
		.number()
		.int()
		.positive()
		.nullable()
		.describe(
			"Appended immutable revision number; null until a merge succeeds",
		),
});

// =============================================================================
// FORK LINEAGE — origin identity that survives an unreachable source org
// =============================================================================

/** How a fork crossed the organization boundary. */
export const OsBlueprintForkChannelSchema = z.enum(["gallery", "export"]);
export type OsBlueprintForkChannel = z.infer<
	typeof OsBlueprintForkChannelSchema
>;

/**
 * One ancestor in a blueprint's fork chain: everything needed to NAME the
 * origin without a live read of the organization that authored it.
 *
 * `organizationId` and `organizationName` are the source's own identity as it
 * stood when the fork was taken — a display name is not stable across renames
 * and an id is not human-readable, so both are recorded and neither is
 * resolved later. `definitionSha256` is the content digest of the exact
 * definition that was forked (canonical JSON of the PARSED definition), which
 * is what makes an ancestor identifiable when its blueprint row is gone.
 *
 * This entry is strictly identity and provenance. It carries no principal id,
 * no requirements, and no definition body — the definition it names is stored
 * on the fork's own revision.
 */
export const OsBlueprintLineageEntrySchema = z
	.object({
		organizationId: z
			.string()
			.min(1)
			.max(200)
			.describe("The organization that owned the forked blueprint"),
		organizationName: z
			.string()
			.min(1)
			.max(200)
			.nullable()
			.describe(
				"That organization's display name when the fork was taken; null when the fork path could not read one",
			),
		blueprintId: z.string().uuid(),
		blueprintName: z.string().min(1).max(200),
		revisionId: z.string().uuid(),
		revision: z.number().int().positive(),
		definitionSha256: Sha256HexSchema.describe(
			"Digest of the canonical JSON of the forked revision's parsed definition",
		),
		forkedAt: z.string(),
		via: OsBlueprintForkChannelSchema,
		attested: z
			.boolean()
			.describe(
				"Whether the PLATFORM verified this ancestor, or the importer merely asserted it. True only for a gallery fork, where the server read the source rows itself. An `export` envelope is caller-supplied: its digest proves the envelope is self-consistent, NOT that the named organization ever published that revision — a tenant can name any org and any real ids. Never read an unattested entry as proof of origin.",
			),
	})
	.strict();
export type OsBlueprintLineageEntry = z.infer<
	typeof OsBlueprintLineageEntrySchema
>;

/** Deepest ancestry a lineage chain carries; older ancestors are dropped and flagged. */
export const OS_BLUEPRINT_LINEAGE_DEPTH = 20;

/**
 * A blueprint's fork ancestry, nearest ancestor first (`chain[0]` is the
 * blueprint this one was forked FROM). Recorded only by the fork paths — a
 * gallery import and an export/import round trip — never by `blueprints.revise`,
 * so it cannot be forged by a caller-supplied definition.
 */
export const OsBlueprintLineageSchema = z
	.object({
		version: z.literal(1),
		chain: z
			.array(OsBlueprintLineageEntrySchema)
			.min(1)
			.max(OS_BLUEPRINT_LINEAGE_DEPTH),
		truncated: z
			.boolean()
			.describe(
				`True when ancestry older than the ${OS_BLUEPRINT_LINEAGE_DEPTH}-entry cap was dropped`,
			),
	})
	.strict();
export type OsBlueprintLineage = z.infer<typeof OsBlueprintLineageSchema>;

/** A Tedix OS blueprint: an org-scoped, versioned workspace template. */
export const OsBlueprintSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	name: z.string(),
	description: z
		.string()
		.nullable()
		.describe("Optional operator-facing summary; null when never set"),
	status: OsBlueprintStatusSchema,
	currentRevisionId: z
		.string()
		.uuid()
		.nullable()
		.describe(
			"Latest revision id, maintained by the revision write batch (plain text, no FK); null until the first revision is recorded",
		),
	lineage: OsBlueprintLineageSchema.nullable().describe(
		"Fork ancestry recorded when this blueprint was imported from another one; null for hand-authored blueprints",
	),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
});

// =============================================================================
// BLUEPRINT REQUIREMENTS — version-pinned, typed dependency declarations
// =============================================================================

/**
 * A version-pinned skill (or flow) dependency.
 *
 * `skillId` + `revision` is the pin. The slug alone is NOT a pin: `slug` is
 * unique per organization, so the same slug names a different skill in every
 * other tenant — a blueprint imported from the gallery that resolved by slug
 * would silently bind to a stranger's code. Preflight therefore resolves the
 * slug inside the caller's organization and then requires the resolved row's
 * id AND revision to equal the pin.
 *
 * `skill_entries.revision` is a mutable in-place counter with no revision
 * history table, so a revision pin is a DRIFT SIGNAL, not a restorable
 * reference: when the skill has moved past the pinned revision the requirement
 * resolves `incompatible` and the blueprint must be re-pinned. `workflowSha256`
 * is the only integrity-grade pin available (a digest over
 * `skill_entries.files["scripts/workflow.ts"]`, the same content-addressing the
 * skill-improvement governance path already uses).
 *
 * `role: "flow"` names the workflow surface rather than the document surface. A
 * flow is not a separate platform object — the workflow definition IS
 * `files["scripts/workflow.ts"]` — so a flow requirement must pin its digest.
 */
export const OsBlueprintSkillRequirementSchema = z
	.object({
		role: z.enum(["skill", "flow"]).default("skill"),
		skillId: z.string().uuid(),
		slug: z.string().min(1).max(200),
		revision: z.number().int().positive(),
		workflowSha256: Sha256HexSchema.nullable()
			.default(null)
			.describe(
				"Integrity pin over files['scripts/workflow.ts']; required when role is 'flow'",
			),
	})
	.strict()
	.superRefine((value, ctx) => {
		if (value.role === "flow" && !value.workflowSha256) {
			ctx.addIssue({
				code: "custom",
				path: ["workflowSha256"],
				message:
					"a flow requirement must pin workflowSha256: a flow has no revision table of its own",
			});
		}
	});
export type OsBlueprintSkillRequirement = z.infer<
	typeof OsBlueprintSkillRequirementSchema
>;

/**
 * A version-pinned policy-pack constraint.
 *
 * `policy_packs` is unique on `(scope, slug)` GLOBALLY, so an org-scoped slug
 * is owned by exactly one tenant — a resolver that looked it up without an
 * `organization_id` predicate would read the OWNING tenant's private pack for
 * whoever imported the blueprint. Scope is part of the declaration and the
 * resolver binds the caller's organization for `scope: "organization"`.
 *
 * `policy_packs.version` is a mutable in-place counter (same caveat as skill
 * revisions), so a version mismatch resolves `incompatible`.
 */
export const OsBlueprintPolicyRequirementSchema = z
	.object({
		scope: z.enum(["system", "organization"]),
		slug: z.string().min(1).max(200),
		version: z.number().int().positive(),
	})
	.strict();
export type OsBlueprintPolicyRequirement = z.infer<
	typeof OsBlueprintPolicyRequirementSchema
>;

/**
 * Model/runtime compatibility the blueprint's gadgets need. Resolved against a
 * TARGET TEDI's runtime profile (`runtime_profiles.config.modelPolicy`), so a
 * blueprint declaring runtime requirements needs a `tediId` at preflight —
 * without one nothing can be resolved and the requirement stays `missing`
 * rather than being assumed satisfied.
 */
export const OsBlueprintRuntimeRequirementSchema = z
	.object({
		modelRef: ModelRefSchema.nullable()
			.default(null)
			.describe(
				"Exact `provider/model-id` the blueprint pins; null leaves the model open to the tier/reasoning constraints",
			),
		minTier: z
			.enum(["economy", "balanced", "frontier"])
			.nullable()
			.default(null)
			.describe("Lowest cognition-catalog tier that can serve this blueprint"),
		requiresReasoning: z.boolean().default(false),
	})
	.strict();
export type OsBlueprintRuntimeRequirement = z.infer<
	typeof OsBlueprintRuntimeRequirementSchema
>;

/**
 * What instantiation needs to create a steward tedi in an organization that
 * has none with the declared slug. Only presentation travels: the new tedi
 * gets the installing organization's default runtime profile, policy pack and
 * a standard capability profile, never the publisher's identity or grants.
 */
export const OsBlueprintTediTemplateSchema = z
	.object({
		name: z.string().trim().min(1).max(100),
		displayName: z.string().trim().min(1).max(100).optional(),
		personality: z.string().max(5000).optional(),
	})
	.strict();
export type OsBlueprintTediTemplate = z.infer<
	typeof OsBlueprintTediTemplateSchema
>;

/**
 * The tedi accountable for operating an instance of this blueprint, named by
 * slug and resolved inside the CALLER's organization. Preflight also resolves
 * the runtime requirement against this tedi when the caller names no other, so
 * a factory's model constraint is checked against the worker that will run it.
 *
 * With a `template`, instantiation creates the tedi when the organization has
 * none with this slug; without one, a missing steward is a configuration gap.
 */
export const OsBlueprintStewardRequirementSchema = z
	.object({
		tediSlug: z.string().min(1).max(100),
		template: OsBlueprintTediTemplateSchema.optional().describe(
			"Creates the steward tedi on instantiate when no tedi has this slug",
		),
	})
	.strict()
	.refine(
		(steward) =>
			!steward.template || /^[a-z0-9-]{1,50}$/.test(steward.tediSlug),
		{
			path: ["tediSlug"],
			message:
				"A steward with a template needs a tedi slug of at most 50 lowercase letters, digits and hyphens",
		},
	);
export type OsBlueprintStewardRequirement = z.infer<
	typeof OsBlueprintStewardRequirementSchema
>;

/**
 * An existing tedi of the installing organization the installer binds as the
 * blueprint's steward, in place of the slug it declares. It must be active and
 * an organization tedi or the caller's own personal tedi. It owns the carried
 * skills recorded as drafts, gets the workspace's executor role, and its runs
 * use its own identity, runtime profile and grants; nothing of the publisher's
 * tedi is copied.
 */
export const OsBlueprintStewardTediIdSchema = z
	.string()
	.uuid()
	.optional()
	.describe(
		"An existing organization tedi, or your own personal tedi, to steward this instance in place of the steward the blueprint names by slug; it owns the carried skills and runs with its own identity and grants",
	);

/** One gadget's placement on the blueprint's declared grid. */
export const OsBlueprintLayoutPlacementSchema = z
	.object({
		gadget: z
			.string()
			.min(1)
			.max(120)
			.describe("Name of an app the same revision declares"),
		column: z.number().int().min(1).max(12),
		row: z.number().int().min(1).max(64),
		width: z.number().int().min(1).max(12).default(1),
		height: z.number().int().min(1).max(64).default(1),
	})
	.strict();

/**
 * A checkable surface layout: a column grid plus non-overlapping placements
 * that must name gadgets the SAME revision declares. Replaces the previous
 * free-form `JsonValue` layout, which nothing could validate or render.
 */
export const OsBlueprintLayoutRequirementSchema = z
	.object({
		columns: z.number().int().min(1).max(12).default(12),
		placements: z.array(OsBlueprintLayoutPlacementSchema).max(100).default([]),
	})
	.strict();
export type OsBlueprintLayoutRequirement = z.infer<
	typeof OsBlueprintLayoutRequirementSchema
>;

/**
 * Instantiation creates an empty native output and binds its workspace slot.
 * App resource grants independently control access to the slot.
 */
export const OsBlueprintOutputRequirementSchema = z
	.object({
		gadget: z
			.string()
			.min(1)
			.max(120)
			.describe("Name of the declared app that produces this output"),
		kind: OsOutputKindSchema.exclude(["video"]),
		title: z.string().min(1).max(200),
		slot: OsWorkspaceResourceSlotSchema.optional().describe(
			"Workspace slot; older declarations default to output_1, output_2, etc.",
		),
		columns: z
			.array(z.string().min(1).max(200))
			.max(OS_SHEET_MAX_COLUMNS)
			.optional()
			.describe("Sheet only: header columns the new sheet starts with"),
		rows: z
			.array(z.array(OsSheetCellSchema).max(OS_SHEET_MAX_COLUMNS))
			.max(OS_SHEET_MAX_ROWS)
			.optional()
			.describe("Sheet only: optional starter rows under the columns"),
	})
	.strict()
	.refine(
		(value) =>
			value.kind === "sheet" ||
			(value.columns === undefined && value.rows === undefined),
		{ message: "Only a sheet output can declare columns or rows" },
	);
export type OsBlueprintOutputRequirement = z.infer<
	typeof OsBlueprintOutputRequirementSchema
>;

/**
 * The blueprint's complete typed dependency declaration. Every member is a
 * structured, resolvable reference — there are no free-form requirement
 * strings, and every object is `.strict()`, so a credential (an `accessToken`,
 * a `secret`, an api key) cannot be represented in a blueprint at all and can
 * never ride a gallery export across the tenant boundary.
 *
 * Connections deliberately reuse `WorkItemCapabilityConnectionRefSchema`
 * verbatim rather than inventing a second connection vocabulary: a connection
 * requirement is `(providerId, tokenScope, scopes)` and nothing else. There is
 * no version to pin — `connection_providers` carries none.
 */
export const OsBlueprintRequirementsSchema = z
	.object({
		version: z.literal(1),
		skills: z.array(OsBlueprintSkillRequirementSchema).max(100).default([]),
		connections: z
			.array(WorkItemCapabilityConnectionRefSchema)
			.max(25)
			.default([]),
		resources: z
			.array(OsBlueprintResourceRequirementSchema)
			.max(25)
			.optional()
			.describe(
				"Named concrete-resource slots; absent on Blueprint revisions recorded before resource selection existed",
			),
		policies: z.array(OsBlueprintPolicyRequirementSchema).max(25).default([]),
		runtime: OsBlueprintRuntimeRequirementSchema.nullable()
			.default(null)
			.describe(
				"Null when the blueprint places no model/runtime constraint; preflight then emits no `model` decision at all rather than claiming one was satisfied",
			),
		layout: OsBlueprintLayoutRequirementSchema.nullable()
			.default(null)
			.describe(
				"Null when the blueprint leaves surface layout to the instantiating workspace; preflight then emits no `layout` decision",
			),
		outputs: z.array(OsBlueprintOutputRequirementSchema).max(50).default([]),
		steward: OsBlueprintStewardRequirementSchema.optional().describe(
			"The steward tedi; absent on Blueprint revisions recorded before steward declarations existed",
		),
	})
	.strict()
	.superRefine((value, ctx) => {
		const duplicate = (values: string[]) =>
			values.find((entry, index) => values.indexOf(entry) !== index);
		const duplicateSkill = duplicate(
			value.skills.map((skill) => `${skill.role}:${skill.slug}`),
		);
		if (duplicateSkill) {
			ctx.addIssue({
				code: "custom",
				path: ["skills"],
				message: `Duplicate skill requirement: ${duplicateSkill}`,
			});
		}
		const duplicatePolicy = duplicate(
			value.policies.map((policy) => `${policy.scope}:${policy.slug}`),
		);
		if (duplicatePolicy) {
			ctx.addIssue({
				code: "custom",
				path: ["policies"],
				message: `Duplicate policy requirement: ${duplicatePolicy}`,
			});
		}
		const duplicateConnection = duplicate(
			value.connections.map(
				(connection) => `${connection.providerId}:${connection.tokenScope}`,
			),
		);
		if (duplicateConnection) {
			ctx.addIssue({
				code: "custom",
				path: ["connections"],
				message: `Duplicate connection requirement: ${duplicateConnection}`,
			});
		}
		const duplicateResource = duplicate(
			(value.resources ?? []).map((resource) => resource.slot),
		);
		if (duplicateResource) {
			ctx.addIssue({
				code: "custom",
				path: ["resources"],
				message: `Duplicate resource slot: ${duplicateResource}`,
			});
		}
		const duplicateOutput = duplicate(
			value.outputs.map((output) => output.title),
		);
		if (duplicateOutput) {
			ctx.addIssue({
				code: "custom",
				path: ["outputs"],
				message: `Duplicate output title: ${duplicateOutput}`,
			});
		}
		const duplicateSlot = duplicate([
			...(value.resources ?? []).map((resource) => resource.slot),
			...value.outputs.map(
				(output, index) => output.slot ?? `output_${index + 1}`,
			),
		]);
		if (duplicateSlot) {
			ctx.addIssue({
				code: "custom",
				path: ["outputs"],
				message: `Duplicate output/resource slot: ${duplicateSlot}`,
			});
		}
	});
export type OsBlueprintRequirements = z.infer<
	typeof OsBlueprintRequirementsSchema
>;

/**
 * The declared content of one blueprint revision: the gadgets it instantiates
 * plus its typed, version-pinned dependency declaration. Persisted as the JSON
 * text `os_blueprint_revisions.definition`.
 *
 * `requirements` is nullable: revisions written before pinned requirements
 * existed parse to `null`, which preflight reports as `not_configured` rather
 * than inventing satisfied dependencies for them.
 */
/** One app a blueprint installs: its name, manifest and, for runtime apps, source files. */
export const OsBlueprintGadgetSchema = z
	.object({
		name: z.string().min(1).max(120),
		manifest: OsGadgetManifestSchema,
		files: AppRuntimeFilesSchema.optional().describe(
			"Revision-pinned runtime source files; excludes app storage and workspace content",
		),
	})
	.refine(
		(app) => !app.files || app.manifest.entry.trim() === APP_RUNTIME_ENTRY,
		{
			path: ["files"],
			message: "Only runtime apps carry source files",
		},
	);

export const OS_BLUEPRINT_SKILL_WORKFLOW_FILE = "scripts/workflow.ts";
export const OS_BLUEPRINT_MAX_SKILL_ASSETS = 25;
const OS_BLUEPRINT_SKILL_MAX_BYTES = 512 * 1024;

/**
 * A skill a blueprint carries as source, so another organization can install
 * it. `requirements.skills` pins a skill row by id, which exists only in the
 * organization that recorded it; an asset instead carries SKILL.md and its
 * files. Instantiation records a missing asset as a DRAFT skill owned by the
 * steward tedi, so an owner or admin there must certify and activate it before
 * anything runs it. An existing skill with the same slug is reused only when
 * its SKILL.md and files match the asset exactly; any other same-slug skill
 * blocks instantiation rather than being overwritten or silently bound.
 */
export const OsBlueprintSkillAssetSchema = z
	.object({
		role: z.enum(["skill", "flow"]).default("skill"),
		slug: z
			.string()
			.min(1)
			.max(160)
			.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
		title: z.string().trim().min(1).max(200),
		description: z.string().max(2000).optional(),
		content: z.string().min(1).describe("The skill's SKILL.md text"),
		files: z
			.record(z.string().min(1).max(200), z.string())
			.default({})
			.describe(
				`Supporting files by path; a flow carries its workflow in ${OS_BLUEPRINT_SKILL_WORKFLOW_FILE}`,
			),
	})
	.strict()
	.superRefine((asset, ctx) => {
		if (asset.role === "flow" && !asset.files[OS_BLUEPRINT_SKILL_WORKFLOW_FILE])
			ctx.addIssue({
				code: "custom",
				path: ["files", OS_BLUEPRINT_SKILL_WORKFLOW_FILE],
				message: `A flow carries its workflow in ${OS_BLUEPRINT_SKILL_WORKFLOW_FILE}`,
			});
		if ("SKILL.md" in asset.files)
			ctx.addIssue({
				code: "custom",
				path: ["files", "SKILL.md"],
				message: "SKILL.md goes in content, not files",
			});
		const bytes = [asset.content, ...Object.entries(asset.files).flat()].reduce(
			(total, text) => total + new TextEncoder().encode(text).length,
			0,
		);
		if (bytes > OS_BLUEPRINT_SKILL_MAX_BYTES)
			ctx.addIssue({
				code: "custom",
				path: ["files"],
				message: `A skill's SKILL.md and files together must stay under ${OS_BLUEPRINT_SKILL_MAX_BYTES} bytes`,
			});
	});
export type OsBlueprintSkillAsset = z.infer<typeof OsBlueprintSkillAssetSchema>;

export const OsBlueprintDefinitionSchema = z
	.object({
		provisioning: BlueprintProvisioningSchema.optional(),
		factory: FactoryBlueprintSchema.optional().describe(
			"Optional portable factory operating contract; installation never accepts Work, enables schedules, or grants authority",
		),
		gadgets: z.array(OsBlueprintGadgetSchema).max(100).default([]),
		skills: z
			.array(OsBlueprintSkillAssetSchema)
			.max(OS_BLUEPRINT_MAX_SKILL_ASSETS)
			.optional()
			.describe(
				"Skills carried as source; instantiation records each missing one as a draft for an owner or admin to certify. Absent, not empty, when there are none, so older definitions keep their digests",
			),
		requirements: OsBlueprintRequirementsSchema.nullable()
			.default(null)
			.describe(
				"Version-pinned dependency declaration; null on revisions recorded before pinned requirements existed",
			),
	})
	.superRefine((definition, ctx) => {
		const slugs = (definition.skills ?? []).map((skill) => skill.slug);
		const duplicate = slugs.find(
			(slug, index) => slugs.indexOf(slug) !== index,
		);
		if (duplicate)
			ctx.addIssue({
				code: "custom",
				path: ["skills"],
				message: `Duplicate skill asset: ${duplicate}`,
			});
		const pinned = new Set(
			(definition.requirements?.skills ?? []).map((skill) => skill.slug),
		);
		const both = slugs.find((slug) => pinned.has(slug));
		if (both)
			ctx.addIssue({
				code: "custom",
				path: ["skills"],
				message: `Skill ${both} is both carried as source and pinned by id; keep one`,
			});
	});

/**
 * Parses the stored `os_blueprint_revisions.definition` text. Factory revisions
 * written before 2026-09-10 carry the retired `claims[]` key on each template's
 * acceptance contract; the strict contract schema rejects it, so it is dropped
 * on read exactly as Work Item rows drop it. Revisions recorded before pinned
 * requirements carry free-form `skills` strings, which are not carried skill
 * assets; that array is dropped on read too. The stored row is never
 * rewritten, and new writes still validate against the strict schema.
 */
export function parseStoredOsBlueprintDefinition(
	text: string,
): OsBlueprintDefinition {
	const stored = JSON.parse(text) as {
		factory?: { templates?: unknown };
		skills?: unknown;
	};
	if (
		Array.isArray(stored?.skills) &&
		stored.skills.some((skill) => typeof skill === "string")
	) {
		delete stored.skills;
	}
	const templates = stored?.factory?.templates;
	if (Array.isArray(templates)) {
		for (const template of templates) {
			const contract = (template as { acceptanceContract?: unknown })
				?.acceptanceContract;
			if (contract && typeof contract === "object") {
				delete (contract as { claims?: unknown }).claims;
			}
		}
	}
	return OsBlueprintDefinitionSchema.parse(stored);
}

/** One immutable blueprint revision; `revision` is a per-blueprint 1-based counter. */
export const OsBlueprintRevisionSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	blueprintId: z.string().uuid(),
	revision: z.number().int().positive(),
	definition: OsBlueprintDefinitionSchema,
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	publishedAt: z
		.string()
		.nullable()
		.describe("Set when this exact revision was published; null while draft"),
});

/**
 * Read-only resolution of one pinned blueprint revision's dependencies against
 * the CALLER's organization. It never mints authority and never provisions.
 *
 * `decisions` is the platform's single preflight vocabulary
 * ({@link WorkItemExecutionPreflightDecisionSchema}); the board's per-dependency
 * states map onto its verdicts exactly — `available` is `allowed`, and
 * `missing` / `denied` / `consent_required` / `incompatible` keep their names.
 * A decision is emitted only for a requirement the revision actually DECLARES,
 * so an absent kind means "nothing was declared", never "nothing was checked".
 *
 * Two severities, because they have different consequences:
 * - DEFINITIONAL dependencies (skill, policy_pack, model, layout, output) are
 *   what instantiation reproduces. If one cannot resolve to its exact pin the
 *   status is `blocked` and instantiation refuses.
 * - CONNECTIONS are runtime credentials. Instantiation never copies them, so a
 *   connection gap never blocks creating the workspace — it surfaces as
 *   `needs_consent` with the remediation the operator has to perform.
 */
export const OsBlueprintPreflightSchema = z.object({
	blueprintId: z.string().uuid(),
	revisionId: z.string().uuid(),
	revision: z.number().int().positive(),
	status: z
		.enum([
			"not_configured",
			"ready",
			"needs_consent",
			"needs_configuration",
			"blocked",
		])
		.describe(
			"`not_configured` when the revision declares no requirements at all; `blocked` when a definitional pin failed; `needs_consent` when only connections are unsatisfied",
		),
	instantiateAllowed: z.boolean().describe("True unless status is `blocked`"),
	targetTediId: z
		.string()
		.uuid()
		.nullable()
		.describe(
			"The tedi model/runtime compatibility was resolved against; null when the caller supplied none",
		),
	requirements: OsBlueprintRequirementsSchema.nullable().describe(
		"Exactly what the pinned revision declares; null on a pre-requirements revision",
	),
	decisions: z.array(WorkItemExecutionPreflightDecisionSchema).max(300),
	blockingReasons: z
		.array(z.string())
		.describe("Definitional failures that refuse instantiation"),
	consentReasons: z
		.array(z.string())
		.describe(
			"Connection gaps; recorded and surfaced, never a reason to refuse instantiation",
		),
	configurationReasons: z
		.array(z.string())
		.default([])
		.describe(
			"Missing or denied concrete resource selections or steward tedi that refuse instantiation",
		),
	resolvedAt: z.string(),
});
export type OsBlueprintPreflight = z.infer<typeof OsBlueprintPreflightSchema>;

/** The steward tedi and skills an instantiation created or reused from the blueprint's source. */
export const OsBlueprintInstalledAssetsSchema = z.object({
	stewardTedi: z
		.object({
			id: z.string().uuid(),
			slug: z.string(),
			created: z.boolean(),
		})
		.nullable()
		.describe(
			"The chosen, same-slug or newly created steward; null when the blueprint declares no steward and none was chosen",
		),
	skills: z.array(
		z.object({
			id: z.string().uuid(),
			slug: z.string(),
			tediId: z
				.string()
				.uuid()
				.nullable()
				.describe(
					"The tedi that owns the skill; null for an organization skill",
				),
			revision: z.number().int(),
			lifecycleState: z.string().nullable(),
			created: z
				.boolean()
				.describe(
					"True when this instantiation recorded the skill as a draft; false when a matching skill already existed",
				),
		}),
	),
});
export type OsBlueprintInstalledAssets = z.infer<
	typeof OsBlueprintInstalledAssetsSchema
>;

// =============================================================================
// PORTABLE EXPORT ENVELOPE — a bounded projection, never a row spread
// =============================================================================

export const OS_BLUEPRINT_EXPORT_ENVELOPE_VERSION = 1;

/**
 * The complete, portable form of one blueprint revision.
 *
 * This is an EXPLICIT ALLOWLIST, not a projection of the row: every field below
 * is named, and everything else a blueprint touches is excluded by
 * construction —
 *
 * - `organizationId` of the exporting row and `createdById` of either row: a
 *   principal/tenant identifier, never presentation. Only `createdByKind`
 *   travels, and the origin's organization identity travels once, deliberately,
 *   inside `source` (that IS the lineage record).
 * - credentials: a connection requirement is `(providerId, tokenScope, scopes)`
 *   and every requirement object is `.strict()`, so no token can be represented.
 *   Import re-parses before persisting, so nothing outside the schema survives.
 * - storage refs: `sourceArtifactRef` and R2 export keys are per-tenant object
 *   references; the definition has no field for either.
 * - private artifacts, evidence, receipts, costs: `os_gadget_executions` in
 *   whole. Nothing in this envelope references an execution.
 * - output CONTENT: a blueprint carries only output declarations. Instantiation
 *   creates empty outputs; no source output body travels.
 * - chat, memory, rationale: no reference exists from the blueprint domain.
 * - `instantiationPreflight`: org-specific resolution evidence that lives on a
 *   workspace, not a blueprint, and means nothing in another tenant.
 * - `visibility`: the source organization's catalog decision. Import always
 *   writes `org`, so an import can never republish someone else's blueprint.
 */
export const OsBlueprintExportSchema = z
	.object({
		envelopeVersion: z.literal(OS_BLUEPRINT_EXPORT_ENVELOPE_VERSION),
		exportedAt: z.string(),
		exportedByKind: OsCreatedByKindSchema.describe(
			"Principal KIND that exported; the principal's id is deliberately not carried",
		),
		source: OsBlueprintLineageEntrySchema.describe(
			"Identity of the exported blueprint revision — on import this becomes the head of the importing copy's lineage chain",
		),
		blueprint: z
			.object({
				name: z.string().min(1).max(200),
				description: z
					.string()
					.max(4000)
					.nullable()
					.describe(
						"The source blueprint's description; null when it carried none — a blueprint is never required to have one",
					),
				status: OsBlueprintStatusSchema.describe(
					"Lifecycle of the blueprint in the SOURCE organization; informational — an import always lands as `draft`",
				),
			})
			.strict(),
		revision: z
			.object({
				revision: z.number().int().positive(),
				createdAt: z.string(),
				publishedAt: z
					.string()
					.nullable()
					.describe(
						"When the source organization published this revision; null when it was still a draft there — an import lands as `draft` either way",
					),
				createdByKind: OsCreatedByKindSchema,
			})
			.strict(),
		definition: OsBlueprintDefinitionSchema,
		lineage: OsBlueprintLineageSchema.nullable().describe(
			"The exported blueprint's OWN ancestry, so a fork of a fork keeps its chain; null when the exported blueprint was hand-authored",
		),
	})
	.strict();
export type OsBlueprintExport = z.infer<typeof OsBlueprintExportSchema>;

// =============================================================================
// UPGRADE COMPATIBILITY — the same preflight vocabulary, diffed
// =============================================================================

const preflightKind = WorkItemExecutionPreflightDecisionSchema.shape.kind;
const preflightVerdict = WorkItemExecutionPreflightDecisionSchema.shape.verdict;

/**
 * One requirement's fate across a candidate upgrade, keyed by the preflight
 * vocabulary's `(kind, subject)` identity. There is no second comparison
 * vocabulary here: every verdict on this row came out of
 * {@link OsBlueprintPreflightSchema}.
 *
 * Three verdict columns, because two of them answer different questions:
 * `verdictAtInstantiation` is what the stored envelope recorded, `pinnedVerdict`
 * is what the SAME pinned declaration resolves to today, and `candidateVerdict`
 * is the candidate revision resolved today. Skills and policy packs version in
 * place, so a difference between the first two is TENANT DRIFT under an
 * unchanged pin — reporting it as an effect of the upgrade would be a lie.
 */
export const OsBlueprintRequirementChangeSchema = z
	.object({
		kind: preflightKind,
		subject: z.string().min(1).max(400),
		change: z
			.enum(["added", "removed", "repinned", "unchanged"])
			.describe(
				"Declaration-level diff: `repinned` means both revisions declare the subject with different declared pins",
			),
		verdictAtInstantiation: preflightVerdict
			.nullable()
			.describe(
				"Verdict recorded in the workspace's instantiation envelope; null when no envelope was stored or it never covered this subject",
			),
		pinnedVerdict: preflightVerdict
			.nullable()
			.describe(
				"The currently pinned revision's declaration resolved against this organization NOW; null when the pinned revision does not declare it",
			),
		candidateVerdict: preflightVerdict
			.nullable()
			.describe(
				"The candidate revision's declaration resolved against this organization NOW; null when the candidate drops it",
			),
		driftedSinceInstantiation: z
			.boolean()
			.describe(
				"True when pinnedVerdict differs from verdictAtInstantiation — drift under the unchanged pin, not an effect of the upgrade",
			),
		pinnedDeclaredPin: ExecutionPreflightPinSchema.nullable().describe(
			"The version the PINNED revision declares for this subject; null when the pinned revision does not declare it (the row is an `added` requirement) or declares it without a pin",
		),
		candidateDeclaredPin: ExecutionPreflightPinSchema.nullable().describe(
			"The version the CANDIDATE revision declares for this subject; null when the candidate drops it (the row is `removed`) or declares it without a pin",
		),
		candidateResolvedPin: ExecutionPreflightPinSchema.nullable().describe(
			"What actually resolved for the candidate from a real read; null when nothing resolved or the candidate drops the subject",
		),
		reason: z
			.string()
			.min(1)
			.max(2000)
			.describe(
				"Reason text of the decision this row reports: the candidate's when the candidate declares the subject, otherwise the pinned revision's",
			),
	})
	.strict();
export type OsBlueprintRequirementChange = z.infer<
	typeof OsBlueprintRequirementChangeSchema
>;

/** One declared gadget's fate across a candidate upgrade; `changed` means the manifest differs. */
export const OsBlueprintGadgetChangeSchema = z
	.object({
		name: z.string().min(1).max(120),
		change: z.enum(["added", "removed", "changed", "unchanged"]),
	})
	.strict();
export type OsBlueprintGadgetChange = z.infer<
	typeof OsBlueprintGadgetChangeSchema
>;

export const OsBlueprintAppUpdatePreviewSchema = z.discriminatedUnion(
	"status",
	[
		z.object({ status: z.literal("no_change") }),
		z.object({
			status: z.enum(["ready", "base_missing"]),
			releaseId: z.string().uuid(),
			appRevisionId: z.string().uuid(),
			conflicts: z.array(z.string()),
		}),
	],
);

/**
 * The compatibility report behind an apply-or-stay-pinned decision: what the
 * candidate revision changes, and whether it resolves in THIS organization.
 * Every claim here is backed by a real read — three preflight resolutions and a
 * definition diff — so "compatible" never means "nothing was checked".
 */
export const OsBlueprintUpgradeReportSchema = z
	.object({
		workspaceId: z.string().uuid(),
		blueprintId: z.string().uuid(),
		pinnedRevisionId: z.string().uuid(),
		pinnedRevision: z.number().int().positive(),
		candidateRevisionId: z.string().uuid(),
		candidateRevision: z.number().int().positive(),
		upToDate: z
			.boolean()
			.describe("True when the candidate IS the currently pinned revision"),
		preflightAtInstantiation: OsBlueprintPreflightSchema.nullable().describe(
			"The envelope stored on the workspace; null when the row predates it or the stored JSON no longer parses",
		),
		pinnedPreflightNow: OsBlueprintPreflightSchema.describe(
			"The currently pinned revision re-resolved now — the drift baseline",
		),
		candidatePreflightNow: OsBlueprintPreflightSchema.describe(
			"The candidate revision resolved now; this is what an apply would record",
		),
		requirementChanges: z.array(OsBlueprintRequirementChangeSchema).max(500),
		gadgetChanges: z.array(OsBlueprintGadgetChangeSchema).max(200),
		applyAllowed: z
			.boolean()
			.describe(
				"Mirrors candidatePreflightNow.instantiateAllowed: false when a definitional pin fails, which refuses an apply",
			),
		blockingReasons: z.array(z.string()),
		consentReasons: z.array(z.string()),
		resolvedAt: z.string(),
	})
	.strict();
export type OsBlueprintUpgradeReport = z.infer<
	typeof OsBlueprintUpgradeReportSchema
>;

/** The bounded evidence summary persisted beside a decision; every count comes from the report that was actually resolved. */
export const OsBlueprintUpgradeDecisionSummarySchema = z
	.object({
		candidateStatus: OsBlueprintPreflightSchema.shape.status,
		applyAllowed: z.boolean(),
		requirementsChanged: z
			.number()
			.int()
			.nonnegative()
			.describe("Requirement rows whose change is not `unchanged`"),
		gadgetsAdded: z.number().int().nonnegative(),
		gadgetsChanged: z.number().int().nonnegative(),
		gadgetsRemoved: z.number().int().nonnegative(),
		blockingReasons: z.array(z.string().max(2000)).max(50),
		consentReasons: z.array(z.string().max(2000)).max(50),
		resolvedAt: z.string(),
	})
	.strict();
export type OsBlueprintUpgradeDecisionSummary = z.infer<
	typeof OsBlueprintUpgradeDecisionSummarySchema
>;

/**
 * The recorded outcome of one upgrade review. `stay_pinned` is a real, durable
 * decision — a reader can tell "we looked at revision N and chose not to move"
 * from "nobody looked", which the absence of an upgrade alone can never say.
 */
export const OsWorkspaceBlueprintDecisionSchema = z
	.object({
		version: z.literal(1),
		decision: z.enum(["applied", "stay_pinned"]),
		decidedAt: z.string(),
		decidedByKind: OsCreatedByKindSchema,
		reviewedRevisionId: z
			.string()
			.uuid()
			.describe("The candidate revision the operator reviewed"),
		reviewedRevision: z.number().int().positive(),
		pinnedRevisionId: z
			.string()
			.uuid()
			.describe("The revision the workspace is pinned to AFTER this decision"),
		pinnedRevision: z.number().int().positive(),
		reason: z
			.string()
			.max(2000)
			.nullable()
			.describe("Operator's stated reason; null when none was given"),
		summary: OsBlueprintUpgradeDecisionSummarySchema,
	})
	.strict();
export type OsWorkspaceBlueprintDecision = z.infer<
	typeof OsWorkspaceBlueprintDecisionSchema
>;

/** The revision an applied upgrade would return to, named by the workspace itself. */
export const OsWorkspaceRollbackReferenceSchema = z
	.object({
		revisionId: z.string().uuid(),
		revision: z.number().int().positive(),
		preflight: OsBlueprintPreflightSchema.nullable().describe(
			"The dependency evidence recorded while the workspace was pinned there; null when that pin carried none",
		),
	})
	.strict();
export type OsWorkspaceRollbackReference = z.infer<
	typeof OsWorkspaceRollbackReferenceSchema
>;

export type OsCreatedByKind = z.infer<typeof OsCreatedByKindSchema>;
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
export type OsOutputKind = z.infer<typeof OsOutputKindSchema>;
export type OsOutputStatus = z.infer<typeof OsOutputStatusSchema>;
export type OsOutputExportFormat = z.infer<typeof OsOutputExportFormatSchema>;
export type OsDocumentBlock = z.infer<typeof OsDocumentBlockSchema>;
export type OsRichTextDocument = z.infer<typeof OsRichTextDocumentSchema>;
export type OsDocumentPatchOp = z.infer<typeof OsDocumentPatchOpSchema>;
export type OsSheetCell = z.infer<typeof OsSheetCellSchema>;
export type OsWorkbookCellFormat = z.infer<typeof OsWorkbookCellFormatSchema>;
export type OsWorkbookCell = z.infer<typeof OsWorkbookCellSchema>;
export type OsWorkbookColumn = z.infer<typeof OsWorkbookColumnSchema>;
export type OsWorkbookChart = z.infer<typeof OsWorkbookChartSchema>;
export type OsWorkbookPivot = z.infer<typeof OsWorkbookPivotSchema>;
export type OsWorkbookSheet = z.infer<typeof OsWorkbookSheetSchema>;
export type OsWorkbook = z.infer<typeof OsWorkbookSchema>;
export type OsPresentationSlide = z.infer<typeof OsPresentationSlideSchema>;
export type OsPresentationElementType = z.infer<
	typeof OsPresentationElementTypeSchema
>;
export type OsPresentationElement = z.infer<typeof OsPresentationElementSchema>;
export type OsPresentationCanvasSlide = z.infer<
	typeof OsPresentationCanvasSlideSchema
>;
export type OsPresentationDeck = z.infer<typeof OsPresentationDeckSchema>;
export type OsPresentationTheme = z.infer<typeof OsPresentationThemeSchema>;
export type OsOutputContent = z.infer<typeof OsOutputContentSchema>;
export type OsOutputContentInput = z.input<typeof OsOutputContentInputSchema>;
export type OsOutput = z.infer<typeof OsOutputSchema>;
export type OsOutputRevision = z.infer<typeof OsOutputRevisionSchema>;
export type OsOutputLibraryPreview = z.infer<
	typeof OsOutputLibraryPreviewSchema
>;
export type OsOutputLibraryItem = z.infer<typeof OsOutputLibraryItemSchema>;
export type OsCollaborationDocumentType = z.infer<
	typeof OsCollaborationDocumentTypeSchema
>;
export type OsCollaborationProposalStatus = z.infer<
	typeof OsCollaborationProposalStatusSchema
>;
export type OsCollaborationSourceKind = z.infer<
	typeof OsCollaborationSourceKindSchema
>;
export type OsCollaborationProposal = z.infer<
	typeof OsCollaborationProposalSchema
>;
export type OsWorkspaceStatus = z.infer<typeof OsWorkspaceStatusSchema>;
export type OsWorkspacePreference = z.infer<typeof OsWorkspacePreferenceSchema>;
export type OsGadgetStatus = z.infer<typeof OsGadgetStatusSchema>;
export type OsBlueprintStatus = z.infer<typeof OsBlueprintStatusSchema>;
export type OsWorkspace = z.infer<typeof OsWorkspaceSchema>;
export type OsGadget = z.infer<typeof OsGadgetSchema>;
export type OsGadgetManifest = z.infer<typeof OsGadgetManifestSchema>;

/**
 * A proposed edit to a runtime app (`tedix:runtime/v1`): the next manifest and
 * the complete set of source files. Merging writes the manifest to the gadget
 * revision and the files to `os_gadget_code`, never the files into the
 * manifest. A proposal for any other app is the bare manifest.
 */
export const OsAppDraftContentSchema = z.strictObject({
	manifest: OsGadgetManifestSchema,
	files: AppRuntimeFilesSchema,
	sourceBlueprintRevisionId: z.string().uuid().optional(),
});
export type OsAppDraftContent = z.infer<typeof OsAppDraftContentSchema>;
export const OsBlueprintAppUpdateDraftInputSchema = z.object({
	releaseId: z.string().uuid(),
	appRevisionId: z.string().uuid(),
	mode: z.enum(["merge", "replace"]),
	resolution: OsAppDraftContentSchema.optional(),
});
export const OsBlueprintAppUpdateDraftResultSchema = z.discriminatedUnion(
	"status",
	[
		z.object({
			status: z.literal("created"),
			proposal: OsCollaborationProposalSchema,
		}),
		z.object({
			status: z.literal("conflicts"),
			conflicts: z.array(z.string()),
			manifest: z.string(),
			files: z.record(z.string(), z.string()),
		}),
	],
);
export type OsGadgetExportDescriptor = z.infer<
	typeof OsGadgetExportDescriptorSchema
>;
export type OsGadgetRevision = z.infer<typeof OsGadgetRevisionSchema>;
export type OsBlueprint = z.infer<typeof OsBlueprintSchema>;
export type OsBlueprintDefinition = z.infer<typeof OsBlueprintDefinitionSchema>;
export type OsBlueprintRevision = z.infer<typeof OsBlueprintRevisionSchema>;

/** What `purge_archived_os_items` can permanently delete. */
export const OsArchivedPurgeKindSchema = z.enum([
	"workspaces",
	"outputs",
	"conversations",
]);
export type OsArchivedPurgeKind = z.infer<typeof OsArchivedPurgeKindSchema>;

/** Why an archived item was left in place. Each mirrors a per-item delete rule. */
export const OsArchivedPurgeSkipReasonSchema = z.enum([
	"not_archived",
	"not_visible",
	"partner_installation",
	"collaboration_history",
	"active_share_links",
	"pinned",
	"main_thread",
	"active_run",
	"no_access",
	"failed",
]);
export type OsArchivedPurgeSkipReason = z.infer<
	typeof OsArchivedPurgeSkipReasonSchema
>;

export const OsArchivedPurgeInputSchema = z.object({
	kinds: z
		.array(OsArchivedPurgeKindSchema)
		.min(1)
		.max(3)
		.describe(
			"Which archived items to permanently delete: workspaces, outputs (files), conversations (Home chats)",
		),
	archivedBefore: z.iso
		.datetime({ offset: true })
		.optional()
		.describe(
			"Only items archived before this time. Workspaces and outputs use their last change time; conversations use when they were archived or deleted",
		),
	dryRun: z
		.boolean()
		.default(true)
		.describe(
			"Default true: check every rule and report counts and sample ids without deleting anything",
		),
	resumeAfter: z
		.object({
			workspaces: z.string().min(1).optional(),
			outputs: z.string().min(1).optional(),
			conversations: z.string().min(1).optional(),
		})
		.optional()
		.describe(
			"Continue after these ids, one per kind, from a previous result's `nextAfterId`. Only narrows what is checked. An approved purge that stops at its budget sets this itself when it continues",
		),
});
export type OsArchivedPurgeInput = z.infer<typeof OsArchivedPurgeInputSchema>;

export const OsArchivedPurgeKindResultSchema = z.object({
	examined: z.number().int().nonnegative(),
	eligible: z
		.number()
		.int()
		.nonnegative()
		.describe(
			"Items that passed every rule; deleted unless this was a dry run",
		),
	deleted: z.number().int().nonnegative(),
	skipped: z.number().int().nonnegative(),
	skippedByReason: z.record(z.string(), z.number().int().nonnegative()),
	sampleIds: z
		.array(z.string())
		.describe("Up to 20 ids that were deleted, or would be in a dry run"),
	sampleSkipped: z.array(
		z.object({ id: z.string(), reason: OsArchivedPurgeSkipReasonSchema }),
	),
	remaining: z
		.number()
		.int()
		.nonnegative()
		.describe(
			"Archived items this call did not reach. Call again to continue; skipped items are checked again every call unless `resumeAfter` is passed",
		),
	nextAfterId: z
		.string()
		.optional()
		.describe(
			"Present when `remaining` is above zero and this call examined at least one item: pass it as `resumeAfter` to continue after it",
		),
});
export type OsArchivedPurgeKindResult = z.infer<
	typeof OsArchivedPurgeKindResultSchema
>;

export const OsArchivedPurgeResultSchema = z.object({
	purgeId: z
		.string()
		.describe("Id of this call's audit record; every deletion row carries it"),
	dryRun: z.boolean(),
	complete: z
		.boolean()
		.describe("True when every requested kind was fully examined"),
	stoppedBy: z
		.enum(["finished", "time_budget", "work_budget", "database_busy"])
		.describe(
			"Why the call stopped; database_busy means the database was overloaded and the next call continues where this one stopped",
		),
	workspaces: OsArchivedPurgeKindResultSchema.optional(),
	outputs: OsArchivedPurgeKindResultSchema.optional(),
	conversations: OsArchivedPurgeKindResultSchema.optional(),
});
export type OsArchivedPurgeResult = z.infer<typeof OsArchivedPurgeResultSchema>;

export const WorkspaceConversationChargesInputSchema = z.object({
	workspaceId: z.uuid(),
	conversationId: z.string().min(1).max(256),
});

export const WorkspaceConversationChargesSchema = z.object({
	periodStart: z.string().nullable(),
	credits: z.number().int().nonnegative(),
	chargeCount: z.number().int().nonnegative(),
});
