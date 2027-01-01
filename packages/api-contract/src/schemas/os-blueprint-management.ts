import * as z from "zod";
import { OsBlueprintDefinitionSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { OsBlueprintExportSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import {
	OsBlueprintGalleryItemSchema,
	OsBlueprintGalleryPageSchema,
	OsBlueprintGalleryStarterSchema,
	OsBlueprintVisibilitySchema,
	OsBlueprintWithVisibilitySchema,
} from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { OsBlueprintStatusSchema } from "@tedix/api-contract/schemas/os-blueprint-lineage";
import { OsBlueprintRevisionSchema } from "@tedix/api-contract/schemas/os-blueprints";
import { OsBlueprintStarterContentSchema } from "./os-blueprint-starter-content";
import { OsWorkspaceResourceSlotSchema } from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	blueprintIdInput,
	descriptionSchema,
	listLimitSchema,
	nameSchema,
	workspaceIdInput,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";

export const saveWorkspaceBlueprintInput = workspaceIdInput.extend({
	name: nameSchema,
	description: descriptionSchema,
	starterContent: OsBlueprintStarterContentSchema.optional(),
	seedSheetSlots: z
		.array(OsWorkspaceResourceSlotSchema)
		.max(50)
		.optional()
		.describe(
			"Slots of declared sheets whose current rows are public starter values to copy into the blueprint. Other sheets keep only their columns. A sheet built from connected or private sources cannot be seeded.",
		),
});

export const listBlueprintsInput = z.strictObject({
	status: OsBlueprintStatusSchema.optional().describe(
		"Filter by lifecycle status; omitted returns all statuses",
	),
	limit: listLimitSchema,
});

export const listBlueprintsOutput = z.object({
	items: z.array(OsBlueprintWithVisibilitySchema),
	/** True when more rows exist beyond `limit`. */
	truncated: z.boolean(),
});

export const listAppStartersInput = z.strictObject({
	after: z.uuid().optional(),
});

export const AppStarterSummarySchema = z.object({
	id: z.uuid(),
	name: z.string(),
	appName: z.string(),
	description: z.string().nullable(),
	templateDescription: z.string().nullable(),
	from: z.enum(["organization", "gallery"]),
	/** Catalog sources already represented by this organization's copy. */
	sourceIds: z.array(z.uuid()),
});

export type AppStarterSummary = z.infer<typeof AppStarterSummarySchema>;

export const listAppStartersOutput = z.object({
	items: z.array(AppStarterSummarySchema),
	next: z.uuid().optional(),
});

export const createBlueprintInput = z.object({
	name: nameSchema,
	description: descriptionSchema,
});

export const blueprintOutput = z.object({
	blueprint: OsBlueprintWithVisibilitySchema,
});

export const getBlueprintOutput = blueprintOutput.extend({
	currentRevision: OsBlueprintRevisionSchema.nullable().describe(
		"Null until the first revision is recorded",
	),
});

export const listBlueprintRevisionsOutput = z.object({
	currentRevisionId: z.string().uuid().nullable(),
	revisions: z.array(OsBlueprintRevisionSchema.omit({ definition: true })),
});

export const reviseBlueprintInput = blueprintIdInput.extend({
	definition: OsBlueprintDefinitionSchema,
	expectedRevision: z
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe(
			"Optimistic-concurrency guard: the current revision number the caller last read (0 for a blueprint with no revisions). Omitted writes append unconditionally.",
		),
});

export const blueprintRevisionOutput = blueprintOutput.extend({
	revision: OsBlueprintRevisionSchema,
});

export const deleteBlueprintOutput = z.object({ deleted: z.literal(true) });

export const exportBlueprintInput = blueprintIdInput.extend({
	revisionId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"Revision to export; defaults to the blueprint's current revision",
		),
});

export const exportBlueprintOutput = z.object({
	export: OsBlueprintExportSchema,
});

export const importBlueprintInput = exportBlueprintOutput.extend({
	name: nameSchema
		.optional()
		.describe(
			"Name for the imported blueprint; defaults to the envelope's name. A taken name fails CONFLICT",
		),
});

export const setBlueprintVisibilityInput = blueprintIdInput.extend({
	visibility: OsBlueprintVisibilitySchema,
});

export const listBlueprintGalleryInput = z.object({ limit: listLimitSchema });
export const listBlueprintGalleryOutput = z.object({
	items: z.array(OsBlueprintGalleryItemSchema),
});
export const blueprintGalleryPageOutput = z.object({
	blueprint: OsBlueprintGalleryPageSchema,
});
export const blueprintGalleryStarterOutput = z.object({
	starter: OsBlueprintGalleryStarterSchema,
});
export const setBlueprintFeaturedInput = blueprintIdInput.extend({
	featured: z.boolean(),
});
export const setBlueprintFeaturedOutput = z.object({
	item: OsBlueprintGalleryItemSchema,
});
