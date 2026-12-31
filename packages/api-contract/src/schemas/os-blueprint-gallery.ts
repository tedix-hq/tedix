import * as z from "zod";
import {
	OsAppStarterSlotSchema,
	OsWorkspaceResourceSlotSchema,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import { OsBlueprintGadgetSchema } from "@tedix/api-contract/schemas/os-blueprint-definition";
import { OsBlueprintSchema } from "@tedix/api-contract/schemas/os-blueprints";

/**
 * Catalog visibility of a blueprint: `org` keeps it private to its
 * organization; `catalog` lists a PUBLISHED blueprint in the
 * cross-organization gallery.
 */
export const OsBlueprintVisibilitySchema = z.enum(["org", "catalog"]);
export type OsBlueprintVisibility = z.infer<typeof OsBlueprintVisibilitySchema>;

/** Blueprint wire shape including catalog visibility (D1 `os_blueprints.visibility`). */
export const OsBlueprintWithVisibilitySchema = OsBlueprintSchema.extend({
	visibility: OsBlueprintVisibilitySchema.describe(
		"Catalog visibility: `catalog` lists the published blueprint in the cross-organization gallery; `org` keeps it private",
	),
});
export type OsBlueprintWithVisibility = z.infer<
	typeof OsBlueprintWithVisibilitySchema
>;

/**
 * One cross-organization gallery listing. These fields are the ONLY blueprint
 * data that crosses the organization boundary — no definition, no creator
 * identity, no revision ids.
 */
export const OsBlueprintGalleryItemSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	description: z
		.string()
		.nullable()
		.describe("Operator-facing summary; null when never set"),
	gadgetCount: z
		.number()
		.int()
		.nonnegative()
		.describe("App count declared by the published revision's definition"),
	previewApps: z
		.array(z.object({ name: z.string() }).strict())
		.max(6)
		.describe(
			"The first apps the blueprint installs, in declared order, for the card preview; the same names its landing page lists",
		),
	organizationName: z
		.string()
		.describe("Display name of the organization that published the blueprint"),
	publishedAt: z
		.string()
		.nullable()
		.describe("When the served revision was published"),
	featured: z
		.boolean()
		.describe("True when a platform admin added it to the Featured set"),
});
export type OsBlueprintGalleryItem = z.infer<
	typeof OsBlueprintGalleryItemSchema
>;

/**
 * What one gallery blueprint's landing page shows, and the ONLY shape the
 * signed-out public read returns. Strict: no organization id or name, no
 * creator, no revision or skill ids, no app source, no policy or steward pins.
 * The "needs" lists name what an installer must connect or bring, nothing an
 * installer could use against the publishing organization.
 */
export const OsBlueprintPublicPageSchema = z
	.object({
		id: z.string().uuid(),
		name: z.string(),
		description: z.string().nullable(),
		publishedAt: z.string().nullable(),
		featured: z.boolean(),
		apps: z
			.array(z.object({ name: z.string() }).strict())
			.describe("Apps the blueprint installs"),
		needs: z
			.object({
				connections: z
					.array(z.object({ providerId: z.string() }).strict())
					.describe("Connected accounts the installer must provide"),
				resources: z
					.array(
						z.object({ label: z.string(), providerId: z.string() }).strict(),
					)
					.describe("Concrete resources the installer picks"),
				skills: z
					.array(z.object({ slug: z.string() }).strict())
					.describe("Skills that must exist in the installing organization"),
				outputs: z
					.array(z.object({ title: z.string(), kind: z.string() }).strict())
					.describe("Deliverables the apps produce"),
			})
			.strict(),
	})
	.strict();
export type OsBlueprintPublicPage = z.infer<typeof OsBlueprintPublicPageSchema>;

/** The signed-in landing page: the public page plus the publisher's display name. */
export const OsBlueprintGalleryPageSchema = OsBlueprintPublicPageSchema.extend({
	starterPreview: z
		.strictObject({
			revisionId: z.uuid(),
			documents: z.array(z.string()),
			tasks: z.array(z.string()),
		})
		.optional(),
	organizationName: z
		.string()
		.describe("Display name of the organization that published the blueprint"),
	sheetInputs: z
		.array(
			z.strictObject({
				slot: OsWorkspaceResourceSlotSchema,
				label: z.string(),
				sampleAvailable: z.boolean(),
			}),
		)
		.default([]),
});
export type OsBlueprintGalleryPage = z.infer<
	typeof OsBlueprintGalleryPageSchema
>;

/**
 * A catalog blueprint that adds one app to an existing workspace: the gallery
 * item fields plus the app's manifest, source and declared resource slots.
 */
export const OsBlueprintGalleryStarterSchema = z.object({
	id: z.string().uuid(),
	name: z.string(),
	description: z.string().nullable(),
	organizationName: z
		.string()
		.describe("Display name of the organization that published the blueprint"),
	featured: z.boolean(),
	publishedAt: z.string().nullable(),
	app: OsBlueprintGadgetSchema,
	resources: z
		.array(OsAppStarterSlotSchema)
		.describe("Workspace sheet and linked Work area slots, in declared order"),
});
export type OsBlueprintGalleryStarter = z.infer<
	typeof OsBlueprintGalleryStarterSchema
>;
