import * as z from "zod";
import { ModelRefSchema } from "./model-catalog";
import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "../utils/os-output-limits";
import { WorkItemCapabilityConnectionRefSchema } from "@tedix/api-contract/schemas/work-execution";
import {
	OsWorkspaceResourceSlotSchema,
	OsBlueprintResourceRequirementSchema,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import { OsOutputKindSchema } from "@tedix/api-contract/schemas/os-output-content";
import { OsSheetCellSchema } from "@tedix/api-contract/schemas/os-output-workbook";
import { Sha256HexSchema } from "./common";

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
