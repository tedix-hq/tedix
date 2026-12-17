import * as z from "zod";
import { AppRuntimeFilesSchema } from "./os-app-runtime";
import {
	OsBlueprintLineageEntrySchema,
	OsBlueprintLineageSchema,
	OsBlueprintStatusSchema,
} from "./os-blueprint-lineage";
import {
	OsBlueprintDefinitionSchema,
	OsBlueprintPreflightSchema,
} from "./os-blueprint-definition";
import {
	ExecutionPreflightPinSchema,
	WorkItemExecutionPreflightDecisionSchema,
} from "@tedix/api-contract/schemas/work-execution";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	OsCollaborationProposalSchema,
	OsCollaborationSourceKindSchema,
	OsCreatedByKindSchema,
} from "@tedix/api-contract/schemas/os-collaboration";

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
	/** Paths also edited in a published version since this draft's base. */
	conflictingPaths: z.array(z.string()).optional(),
	/** Set when a workspace chat took this change over from where it was made. */
	takenOver: z
		.strictObject({
			fromSourceKind: OsCollaborationSourceKindSchema,
			at: z.iso.datetime(),
		})
		.optional(),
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
