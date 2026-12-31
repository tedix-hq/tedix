import * as z from "zod";
import { BlueprintProvisioningSchema } from "./blueprint-provisioning";
import { FactoryBlueprintSchema } from "./factory-blueprints";
import { APP_RUNTIME_ENTRY, AppRuntimeFilesSchema } from "./os-app-runtime";
import { OsBlueprintRequirementsSchema } from "./os-blueprint-requirements";
import { WorkItemExecutionPreflightDecisionSchema } from "@tedix/api-contract/schemas/work-execution";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import { OsBlueprintStarterContentSchema } from "./os-blueprint-starter-content";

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
		starterContent: OsBlueprintStarterContentSchema.optional(),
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
		if (definition.starterContent && definition.provisioning)
			ctx.addIssue({
				code: "custom",
				path: ["starterContent"],
				message: "Use either starter content or project provisioning",
			});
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

export type OsBlueprintDefinition = z.infer<typeof OsBlueprintDefinitionSchema>;
