import * as z from "zod";
import { BlueprintApplyReceiptSchema } from "@tedix/api-contract/schemas/blueprint-provisioning";
import {
	OsBlueprintDefinitionSchema,
	OsBlueprintPreflightSchema,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { OsBlueprintWithVisibilitySchema } from "@tedix/api-contract/schemas/os-blueprint-gallery";
import { OsBlueprintStewardTediIdSchema } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import {
	OsBlueprintInstalledAssetsSchema,
	OsBlueprintRevisionSchema,
} from "@tedix/api-contract/schemas/os-blueprints";
import {
	OsGadgetRevisionSchema,
	OsGadgetSchema,
} from "@tedix/api-contract/schemas/os-gadgets";
import {
	blueprintIdInput,
	descriptionSchema,
	nameSchema,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";
import {
	OsBlueprintResourceBindingSchema,
	OsWorkspaceResourceSchema,
	OsWorkspaceResourceSlotSchema,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import { OsWorkspaceSchema } from "@tedix/api-contract/schemas/os-workspaces";
import { OsBlueprintStarterSetupSchema } from "./os-blueprint-starter-content";

const dependencyInput = {
	stewardTediId: OsBlueprintStewardTediIdSchema,
	resourceBindings: z
		.array(OsBlueprintResourceBindingSchema)
		.max(25)
		.default([]),
};

const workspaceName = nameSchema.describe(
	"Name for the new workspace; unique per organization",
);

export const previewBlueprintApplyOutput = z.object({
	definition: OsBlueprintDefinitionSchema,
	receipt: BlueprintApplyReceiptSchema,
	preflight: OsBlueprintPreflightSchema,
});

export const applyBlueprintOutput = previewBlueprintApplyOutput.omit({
	definition: true,
});

export const blueprintPreflightInput = blueprintIdInput.extend({
	tediId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"Tedi whose runtime profile model/runtime compatibility resolves against; without it a declared runtime requirement resolves `missing`, never assumed satisfied",
		),
	...dependencyInput,
});

export const blueprintPreflightOutput = z.object({
	preflight: OsBlueprintPreflightSchema,
});

export const instantiateBlueprintInput = blueprintIdInput.extend({
	workspaceName,
	description: descriptionSchema,
	starterSetup: OsBlueprintStarterSetupSchema.optional(),
	tediId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"Tedi to resolve model/runtime compatibility against; required in practice whenever the revision declares runtime requirements",
		),
	...dependencyInput,
});

export const instantiateGalleryBlueprintInput = blueprintIdInput.extend({
	workspaceName,
	starterSetup: OsBlueprintStarterSetupSchema.optional(),
	sheetInputs: z
		.array(
			z.strictObject({
				slot: OsWorkspaceResourceSlotSchema,
				source: z
					.union([z.literal("sample"), z.string().uuid()])
					.describe(
						"Create sample rows or copy the current revision of this organization-visible sheet into the new workspace",
					),
			}),
		)
		.max(25)
		.default([]),
	tediId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"Tedi to resolve model/runtime compatibility against; without it a declared runtime requirement resolves `missing`",
		),
	...dependencyInput,
});

export const instantiateBlueprintOutput = z.object({
	workspace: OsWorkspaceSchema,
	/** The materialized blueprint, copied into the caller's organization for gallery installs. */
	blueprint: OsBlueprintWithVisibilitySchema,
	/** The exact blueprint revision that was materialized. */
	revision: OsBlueprintRevisionSchema,
	/** The dependency resolution recorded on the workspace. */
	preflight: OsBlueprintPreflightSchema,
	/** The steward tedi and draft skills installed from the blueprint's source. */
	installed: OsBlueprintInstalledAssetsSchema,
	resources: z.array(OsWorkspaceResourceSchema),
	gadgets: z.array(
		z.object({
			gadget: OsGadgetSchema,
			revision: OsGadgetRevisionSchema,
		}),
	),
});
