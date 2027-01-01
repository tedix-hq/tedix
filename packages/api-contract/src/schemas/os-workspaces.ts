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
import { SearchMakerSchema } from "./search-creation";
import {
	WorkspaceFileMediaKindSchema,
	WorkspaceUploadKindSchema,
} from "./workspace-files";
import { ApprovalModeSchema } from "./workspace-agent-access";
import {
	OsOutputSchema,
	OsOutputLibraryPreviewSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { OsCreatedByKindSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsBlueprintPreflightSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import {
	OsWorkspaceBlueprintDecisionSchema,
	OsWorkspaceRollbackReferenceSchema,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { Sha256HexSchema } from "./common";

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
	sharedWithOthers: z
		.boolean()
		.optional()
		.describe(
			"Listing only: true when a private workspace can be opened by someone besides its owner and their own tedis",
		),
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

export const OsOutputMakerFilterSchema = SearchMakerSchema;
export type OsOutputMakerFilter = z.infer<typeof OsOutputMakerFilterSchema>;

export const OsOutputMakerSchema = OsOutputMakerFilterSchema.extend({
	name: z.string(),
});
export type OsOutputMaker = z.infer<typeof OsOutputMakerSchema>;

/** One Outputs-library card with canonical provenance and a bounded visual preview. */
export const OsOutputLibraryItemSchema = z.object({
	output: OsOutputSchema,
	searchExact: z.boolean().optional(),
	/** The recorded former sheet title that matched the search. */
	formerTitle: z.string().optional(),
	creatorName: z.string().optional(),
	archivedAt: z.string().optional(),
	archivedByName: z.string().optional(),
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
	pdfMatch: z
		.object({ page: z.number().int().min(1).max(99_999), snippet: z.string() })
		.optional(),
	match: z
		.object({
			index: z.number().int().nonnegative(),
			snippet: z.string(),
		})
		.optional(),
	/** Zero-based tab:row:column in the named currentRevision. */
	cellLocation: z
		.string()
		.regex(/^\d{1,2}:\d{1,5}:\d{1,3}$/)
		.optional(),
	fileMediaKind: WorkspaceFileMediaKindSchema.optional(),
	fileKind: WorkspaceUploadKindSchema.optional(),
	publicLink: z
		.literal(true)
		.optional()
		.describe("Anyone with the file's link can open it right now"),
	shared: z
		.literal(true)
		.optional()
		.describe("Someone else can open this file through a current share link"),
});

export type OsOutputLibraryItem = z.infer<typeof OsOutputLibraryItemSchema>;

export type OsWorkspacePreference = z.infer<typeof OsWorkspacePreferenceSchema>;

export type OsWorkspace = z.infer<typeof OsWorkspaceSchema>;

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
