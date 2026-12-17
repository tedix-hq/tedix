import * as z from "zod";
import { OsBlueprintDefinitionSchema } from "./os-blueprint-definition";
import {
	OsBlueprintLineageSchema,
	OsBlueprintStatusSchema,
} from "./os-blueprint-lineage";
import { OsCreatedByKindSchema } from "@tedix/api-contract/schemas/os-collaboration";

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

export type OsBlueprint = z.infer<typeof OsBlueprintSchema>;
export type OsBlueprintRevision = z.infer<typeof OsBlueprintRevisionSchema>;
