import * as z from "zod";
import { BlueprintProvisioningSchema } from "./blueprint-provisioning";
import { FactoryBlueprintSchema } from "./factory-blueprints";
import { APP_RUNTIME_ENTRY, AppRuntimeFilesSchema } from "./os-app-runtime";
import { ModelRefSchema } from "./model-catalog";
import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "../utils/os-output-limits";
import {
	ExecutionPreflightPinSchema,
	WorkItemCapabilityConnectionRefSchema,
	WorkItemExecutionPreflightDecisionSchema,
} from "@tedix/api-contract/schemas/work-execution";
import {
	OsWorkspaceResourceSlotSchema,
	OsBlueprintResourceRequirementSchema,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { OsCollaborationSourceKindSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsOutputKindSchema } from "@tedix/api-contract/schemas/os-output-content";
import { OsSheetCellSchema } from "@tedix/api-contract/schemas/os-output-workbook";
import {
	OsCreatedByKindSchema,
	OsCollaborationProposalSchema,
} from "@tedix/api-contract/schemas/os-collaboration";
import { Sha256HexSchema } from "./common";

export const OsBlueprintStatusSchema = z.enum([
	"draft",
	"published",
	"archived",
]);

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

export type OsBlueprintStatus = z.infer<typeof OsBlueprintStatusSchema>;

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

export type OsBlueprint = z.infer<typeof OsBlueprintSchema>;
export type OsBlueprintDefinition = z.infer<typeof OsBlueprintDefinitionSchema>;
export type OsBlueprintRevision = z.infer<typeof OsBlueprintRevisionSchema>;
