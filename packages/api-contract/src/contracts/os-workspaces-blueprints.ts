import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	BlueprintApplyInputSchema,
	BlueprintApplyReceiptSchema,
} from "../schemas/blueprint-provisioning";
import { OsBlueprintStatusSchema } from "@tedix/api-contract/schemas/os-blueprint-lineage";
import { OsBlueprintStewardTediIdSchema } from "@tedix/api-contract/schemas/os-blueprint-requirements";
import {
	OsBlueprintDefinitionSchema,
	OsBlueprintPreflightSchema,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { OsBlueprintExportSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import {
	OsBlueprintInstalledAssetsSchema,
	OsBlueprintRevisionSchema,
} from "@tedix/api-contract/schemas/os-blueprints";
import {
	OsBlueprintResourceBindingSchema,
	OsWorkspaceResourceSchema,
	OsWorkspaceResourceSlotSchema,
} from "@tedix/api-contract/schemas/os-workspace-resources";
import {
	OsGadgetRevisionSchema,
	OsGadgetSchema,
} from "@tedix/api-contract/schemas/os-gadgets";
import { OsWorkspaceSchema } from "../schemas/os-workspaces";
import {
	revisionConflictErrors,
	listLimitSchema,
	workspaceIdInput,
	nameSchema,
	preflightBlockedErrors,
	descriptionSchema,
} from "@tedix/api-contract/schemas/os-workspace-procedure-schemas";
import {
	OsBlueprintVisibilitySchema,
	OsBlueprintWithVisibilitySchema,
	OsBlueprintGalleryItemSchema,
	OsBlueprintGalleryPageSchema,
	OsBlueprintGalleryStarterSchema,
} from "@tedix/api-contract/schemas/os-blueprint-gallery";

const blueprintIdInput = z.object({ blueprintId: z.string().uuid() });

export const blueprintsContract = oc.router({
	saveWorkspace: oc
		.route({
			method: "POST",
			path: "/workspaces/{workspaceId}/save-blueprint",
			summary: "Save a workspace as a blueprint",
			description:
				"Snapshots active apps at their current committed revisions, including runtime files, manifests and unbound resource-slot requirements. Each skill linked to the workspace is carried as source (SKILL.md and files at its current revision) so another organization can install it, and the steward gets a tedi template: the steward inherited from the workspace's source blueprint, otherwise the tedi that owns every carried skill. No skill or tedi row id is saved. A sheet an app reads is saved as a declared output with its current columns; its rows are copied only for slots named in seedSheetSlots. Excludes app storage, other outputs and chats. Creates an organization-only draft with revision 1; publishing is separate.",
		})
		.route({
			mcp: {
				tool: "save_workspace_blueprint",
				renameFrom: "blueprints_save_workspace",
				scope: "mcp:apps.write",
			},
		})
		.input(
			workspaceIdInput.extend({
				name: nameSchema,
				description: descriptionSchema,
				seedSheetSlots: z
					.array(OsWorkspaceResourceSlotSchema)
					.max(50)
					.optional()
					.describe(
						"Slots of declared sheets whose current rows are public starter values to copy into the blueprint. Other sheets keep only their columns. A sheet built from connected or private sources cannot be seeded.",
					),
			}),
		)
		.output(
			z.object({
				blueprint: OsBlueprintWithVisibilitySchema,
				revision: OsBlueprintRevisionSchema,
			}),
		),
	previewApply: oc
		.route({
			method: "POST",
			path: "/blueprints/{blueprintId}/preview-apply",
			summary: "Preview a blueprint provisioning plan without writes",
		})
		.route({
			mcp: {
				tool: "preview_os_blueprint_apply",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(BlueprintApplyInputSchema)
		.output(
			z.object({
				definition: OsBlueprintDefinitionSchema,
				receipt: BlueprintApplyReceiptSchema,
				preflight: OsBlueprintPreflightSchema,
			}),
		),
	apply: oc
		.errors(preflightBlockedErrors)
		.route({
			method: "POST",
			path: "/blueprints/{blueprintId}/apply",
			summary:
				"Apply a blueprint with idempotent project, Work, document and schedule provisioning",
		})
		.route({
			mcp: {
				tool: "apply_os_blueprint",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(BlueprintApplyInputSchema)
		.output(
			z.object({
				receipt: BlueprintApplyReceiptSchema,
				preflight: OsBlueprintPreflightSchema,
			}),
		),
	list: oc
		.route({
			method: "GET",
			path: "/blueprints",
			summary: "List Tedix OS blueprints",
		})
		.route({
			mcp: { tool: "list_os_blueprints", kind: "read", scope: "mcp:apps.read" },
		})
		.input(
			z.strictObject({
				status: OsBlueprintStatusSchema.optional().describe(
					"Filter by lifecycle status; omitted returns all statuses",
				),
				limit: listLimitSchema,
			}),
		)
		.output(
			z.object({
				items: z.array(OsBlueprintWithVisibilitySchema),
				/** True when more rows exist beyond `limit`. */
				truncated: z.boolean(),
			}),
		),
	create: oc
		.route({
			method: "POST",
			path: "/blueprints",
			summary: "Create a Tedix OS blueprint",
			description:
				"Creates the blueprint in draft; the first `blueprints.revise` call records revision 1 and sets currentRevisionId.",
		})
		.route({
			mcp: {
				tool: "create_os_blueprint",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			z.object({
				name: nameSchema,
				description: descriptionSchema,
			}),
		)
		.output(z.object({ blueprint: OsBlueprintWithVisibilitySchema })),
	get: oc
		.route({
			method: "GET",
			path: "/blueprints/{blueprintId}",
			summary: "Get a Tedix OS blueprint with its current revision",
		})
		.route({
			mcp: { tool: "get_os_blueprint", kind: "read", scope: "mcp:apps.read" },
		})
		.input(blueprintIdInput)
		.output(
			z.object({
				blueprint: OsBlueprintWithVisibilitySchema,
				currentRevision: OsBlueprintRevisionSchema.nullable().describe(
					"Null until the first revision is recorded",
				),
			}),
		),
	revisions: oc
		.route({
			method: "GET",
			path: "/blueprints/{blueprintId}/revisions",
			summary: "List a Tedix OS blueprint's saved revisions",
			description:
				"Newest revision first. Each row carries the revision number, saved time, saved-by and published marker, without the definition; pass a row's id as revisionId to blueprints.export to get that version.",
		})
		.route({
			mcp: {
				tool: "list_os_blueprint_revisions",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(blueprintIdInput)
		.output(
			z.object({
				currentRevisionId: z.string().uuid().nullable(),
				revisions: z.array(
					OsBlueprintRevisionSchema.omit({ definition: true }),
				),
			}),
		),
	revise: oc
		.errors(revisionConflictErrors)
		.route({
			method: "POST",
			path: "/blueprints/{blueprintId}/revisions",
			summary: "Record a new Tedix OS blueprint revision",
			description:
				"Appends the next revision (max+1) and advances currentRevisionId in one D1 batch. With expectedRevision set, a concurrent revision write fails as the typed CONFLICT error instead of double-writing.",
		})
		.route({
			mcp: {
				tool: "revise_os_blueprint",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			blueprintIdInput.extend({
				definition: OsBlueprintDefinitionSchema,
				expectedRevision: z
					.number()
					.int()
					.nonnegative()
					.optional()
					.describe(
						"Optimistic-concurrency guard: the current revision number the caller last read (0 for a blueprint with no revisions). Omitted writes append unconditionally.",
					),
			}),
		)
		.output(
			z.object({
				blueprint: OsBlueprintWithVisibilitySchema,
				revision: OsBlueprintRevisionSchema,
			}),
		),
	publish: oc
		.route({
			method: "POST",
			path: "/blueprints/{blueprintId}/publish",
			summary: "Publish a Tedix OS blueprint",
			description:
				"Marks the blueprint published and stamps publishedAt on its current revision. Fails CONFLICT when no revision exists yet or a concurrent change prevents publishing or reading that revision.",
		})
		.route({
			mcp: {
				tool: "publish_os_blueprint",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(blueprintIdInput)
		.output(
			z.object({
				blueprint: OsBlueprintWithVisibilitySchema,
				revision: OsBlueprintRevisionSchema,
			}),
		),
	archive: oc
		.route({
			method: "POST",
			path: "/blueprints/{blueprintId}/archive",
			summary: "Archive a Tedix OS blueprint",
			description:
				"Retracts the Blueprint from use and the cross-organization catalog while preserving its immutable revisions for inspection.",
		})
		.route({
			mcp: {
				tool: "archive_os_blueprint",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(blueprintIdInput)
		.output(z.object({ blueprint: OsBlueprintWithVisibilitySchema })),
	restore: oc
		.route({
			method: "POST",
			path: "/blueprints/{blueprintId}/restore",
			summary: "Restore an archived blueprint",
			description:
				"Owner/admin only. Restore the saved status and catalog visibility. Refuses old archives without saved state.",
		})
		.route({
			mcp: {
				tool: "restore_os_blueprint",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(blueprintIdInput)
		.output(z.object({ blueprint: OsBlueprintWithVisibilitySchema })),
	delete: oc
		.route({
			method: "DELETE",
			path: "/blueprints/{blueprintId}",
			summary: "Permanently delete an archived Tedix OS blueprint",
			description:
				"Requires os:admin and an already-archived Blueprint. Deletes its revision rows; instantiated Workspaces retain denormalized provenance and preflight evidence by stable id.",
		})
		.route({
			mcp: {
				tool: "delete_os_blueprint",
				kind: "destructive",
				scope: "mcp:apps.admin",
			},
		})
		.input(blueprintIdInput)
		.output(z.object({ deleted: z.literal(true) })),
	preflight: oc
		.route({
			method: "GET",
			path: "/blueprints/{blueprintId}/preflight",
			summary: "Resolve a blueprint's pinned dependencies",
			description:
				"Read-only resolution of the blueprint's current revision's version-pinned requirements against the CALLER's organization. It never mints authority and never provisions. Each declared dependency returns one decision in the platform's shared preflight vocabulary: `allowed` (the exact pin resolved — this is the board's `available`), `missing`, `denied`, `incompatible` (the row resolved but the pinned revision/version moved, or the resolved model cannot satisfy the constraint), or `consent_required` (a user-present Descope Adaptive Connect round trip is needed). A kind with no decision was never declared. Pinned skills/policy packs resolve strictly inside the caller's organization, so a blueprint imported from another organization reports `missing`/`denied` instead of silently binding to a same-slug local row.",
		})
		.route({
			mcp: {
				tool: "preflight_os_blueprint",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(
			blueprintIdInput.extend({
				tediId: z
					.string()
					.uuid()
					.optional()
					.describe(
						"Tedi whose runtime profile model/runtime compatibility resolves against; without it a declared runtime requirement resolves `missing`, never assumed satisfied",
					),
				stewardTediId: OsBlueprintStewardTediIdSchema,
				resourceBindings: z
					.array(OsBlueprintResourceBindingSchema)
					.max(25)
					.default([]),
			}),
		)
		.output(z.object({ preflight: OsBlueprintPreflightSchema })),
	instantiate: oc
		.errors(preflightBlockedErrors)
		.route({
			method: "POST",
			path: "/blueprints/{blueprintId}/instantiate",
			summary: "Instantiate a Tedix OS blueprint as a workspace",
			description:
				"Runs the dependency preflight, then materializes the blueprint's current published revision as a new workspace with every declared app at revision 1 — one D1 batch, so a failure creates nothing. Provenance recorded on the workspace is the exact pinned revision id AND number plus the preflight envelope (skills and policy packs version in place, so that evidence is not reconstructible later); each app records the declaring revision id. Only a published blueprint with a current revision instantiates (CONFLICT otherwise); a taken workspace name fails CONFLICT with nothing created; an unresolvable definitional pin fails UNPROCESSABLE_CONTENT carrying the preflight. Unsatisfied CONNECTIONS never block: instantiation copies no credential of any kind, so they surface as `needs_consent` on the recorded preflight for the operator to connect afterwards. Before the workspace batch it installs what the blueprint carries as source: the steward is the tedi named by stewardTediId when given (an existing organization tedi or the caller's own, which keeps its own identity and grants), else the same-slug tedi, else one created from the steward template, and each missing skill asset is recorded as a DRAFT owned by the steward for an owner or admin to certify; these survive a later workspace failure and are reused on retry, and `installed` names them. Creating them needs the caller's tedi-create and skill-write authority.",
		})
		.route({
			mcp: {
				tool: "instantiate_os_blueprint",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			blueprintIdInput.extend({
				workspaceName: nameSchema.describe(
					"Name for the new workspace; unique per organization",
				),
				description: descriptionSchema,
				tediId: z
					.string()
					.uuid()
					.optional()
					.describe(
						"Tedi to resolve model/runtime compatibility against; required in practice whenever the revision declares runtime requirements",
					),
				stewardTediId: OsBlueprintStewardTediIdSchema,
				resourceBindings: z
					.array(OsBlueprintResourceBindingSchema)
					.max(25)
					.default([]),
			}),
		)
		.output(
			z.object({
				workspace: OsWorkspaceSchema,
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
			}),
		),
	export: oc
		.route({
			method: "GET",
			path: "/blueprints/{blueprintId}/export",
			summary: "Export a Tedix OS blueprint revision",
			description:
				"Projects one revision of a blueprint the caller's organization owns into the portable, versioned export envelope. The envelope is an explicit ALLOWLIST — name, description, source lifecycle status, revision metadata, the typed definition (app manifests plus version-pinned requirements), the origin identity that makes the fork nameable later, and the blueprint's own fork ancestry. It carries no credential (requirement objects are `.strict()`, so none can be represented), no storage or artifact reference, no execution receipt, no output content, no chat/memory/rationale, no instantiation evidence, no catalog visibility, and no principal id — only principal KINDS. Nothing is written: this is a read.",
		})
		.route({
			mcp: {
				tool: "export_os_blueprint",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(
			blueprintIdInput.extend({
				revisionId: z
					.string()
					.uuid()
					.optional()
					.describe(
						"Revision to export; defaults to the blueprint's current revision",
					),
			}),
		)
		.output(z.object({ export: OsBlueprintExportSchema })),
	import: oc
		.route({
			method: "POST",
			path: "/blueprints/import",
			summary: "Import a Tedix OS blueprint export envelope",
			description:
				"Validates an export envelope and, only then, persists it as a new DRAFT blueprint in the caller's organization with its revision 1 — blueprint row and revision in ONE D1 batch, so a lost name race leaves nothing behind. Validation is real: the envelope must parse (unknown top-level keys are rejected outright) and its recorded content digest must match the digest of the definition it carries, otherwise BAD_REQUEST. What is persisted is the PARSED definition re-serialized, never the submitted bytes, so nothing outside the declared schema can land in this organization's D1. The import lands as `draft` with `org` visibility regardless of what the envelope says: an import never republishes another organization's blueprint into the gallery. Fork lineage is recorded from the envelope — the exported blueprint becomes the head of the chain, ahead of any ancestry it carried — so the origin stays nameable even when the source organization is unreachable. Pinned dependencies are NOT resolved here; run blueprints.preflight afterwards to see how they resolve in this organization.",
		})
		.route({
			mcp: {
				tool: "import_os_blueprint",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			z.object({
				export: OsBlueprintExportSchema,
				name: nameSchema
					.optional()
					.describe(
						"Name for the imported blueprint; defaults to the envelope's name. A taken name fails CONFLICT",
					),
			}),
		)
		.output(
			z.object({
				blueprint: OsBlueprintWithVisibilitySchema,
				revision: OsBlueprintRevisionSchema,
			}),
		),
	setVisibility: oc
		.route({
			method: "POST",
			path: "/blueprints/{blueprintId}/visibility",
			summary: "Set Tedix OS blueprint catalog visibility",
			description:
				"Changes the visibility of a blueprint owned by the caller's organization. Fails CONFLICT if the blueprint is unpublished. `catalog` lists it in the cross-organization gallery — name, description, app count, and the organization's display name become visible to every authenticated tenant; `org` retracts it.",
		})
		.route({
			mcp: {
				tool: "set_os_blueprint_visibility",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			blueprintIdInput.extend({
				visibility: OsBlueprintVisibilitySchema,
			}),
		)
		.output(z.object({ blueprint: OsBlueprintWithVisibilitySchema })),
	gallery: oc
		.route({
			method: "GET",
			path: "/blueprint-gallery",
			summary: "List the cross-organization Tedix OS blueprint gallery",
			description:
				"Catalog-visible published blueprints across every organization. The item fields are the only blueprint data that crosses the organization boundary; instantiate one with blueprints.instantiateFromGallery.",
		})
		.route({
			mcp: {
				tool: "list_os_blueprint_gallery",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(z.object({ limit: listLimitSchema }))
		.output(z.object({ items: z.array(OsBlueprintGalleryItemSchema) })),
	galleryPage: oc
		.route({
			method: "GET",
			path: "/blueprint-gallery/{blueprintId}",
			summary: "Read one gallery blueprint's landing page",
			description:
				"What one catalog-visible published blueprint does and needs: its apps, the connected accounts, resources and skills an installer must bring, the deliverables it produces, whether it is Featured, and the publisher's display name. Built from an allowlist: no organization id, creator, revision or skill ids, policy or steward pins, or app source. A private, unpublished or missing id fails NOT_FOUND identically. The same page minus the publisher's name is served signed-out at GET /public/blueprints/{blueprintId}.",
		})
		.route({
			mcp: {
				tool: "get_os_gallery_blueprint",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(blueprintIdInput)
		.output(z.object({ blueprint: OsBlueprintGalleryPageSchema })),
	galleryStarter: oc
		.route({
			method: "GET",
			path: "/blueprint-gallery/{blueprintId}/starter",
			summary: "Read one gallery blueprint as an app starter",
			description:
				"The app a catalog-visible published blueprint adds to an existing workspace: its manifest, runtime source files and typed resource slots, plus the gallery item fields. Single-app templates may read workspace sheets and one linked Work area. A template with skills, connections, policies, provisioning or a factory, or one whose app is a built-in output editor or Work view, fails UNPROCESSABLE_CONTENT and still installs through blueprints.instantiateFromGallery. A private, unpublished or missing id fails NOT_FOUND identically.",
		})
		.route({
			mcp: {
				tool: "get_os_gallery_app_starter",
				kind: "read",
				scope: "mcp:apps.read",
			},
		})
		.input(blueprintIdInput)
		.output(z.object({ starter: OsBlueprintGalleryStarterSchema })),
	setFeatured: oc
		.route({
			method: "POST",
			path: "/blueprint-gallery/{blueprintId}/featured",
			summary: "Add a gallery blueprint to the Featured set, or remove it",
			description:
				"Platform-admin curation of the gallery's Featured set. Only a catalog-visible published blueprint can be featured (NOT_FOUND otherwise, indistinguishable from a missing id). Featuring an already-featured blueprint keeps its original stamp; retracting a blueprint from the catalog hides it from the gallery whatever its Featured state.",
		})
		.route({
			mcp: {
				tool: "set_os_gallery_blueprint_featured",
				kind: "write",
				audience: "platform",
			},
		})
		.input(blueprintIdInput.extend({ featured: z.boolean() }))
		.output(z.object({ item: OsBlueprintGalleryItemSchema })),
	instantiateFromGallery: oc
		.errors(preflightBlockedErrors)
		.route({
			method: "POST",
			path: "/blueprint-gallery/{blueprintId}/instantiate",
			summary: "Instantiate a gallery blueprint into the caller's organization",
			description:
				"Copies the gallery blueprint's current published revision into the caller's organization as a new published blueprint — recording gallery provenance in its description — then instantiates that copy as a workspace exactly like blueprints.instantiate. The copy and the workspace are written in ONE D1 batch, so a taken workspace name fails CONFLICT with nothing created, not even an orphan blueprint. The source resolves only while it is catalog-visible and published (NOT_FOUND otherwise, indistinguishable from a missing id). Preflight runs against the CALLER's organization: pinned skill ids and org-scoped policy packs from the publishing organization are not reachable here and fail UNPROCESSABLE_CONTENT rather than binding to a same-slug local row. Skills and a steward the blueprint carries as source are installed in the caller's organization exactly as blueprints.instantiate does.",
		})
		.route({
			mcp: {
				tool: "instantiate_os_gallery_blueprint",
				kind: "write",
				scope: "mcp:apps.write",
			},
		})
		.input(
			blueprintIdInput.extend({
				workspaceName: nameSchema.describe(
					"Name for the new workspace; unique per organization",
				),
				tediId: z
					.string()
					.uuid()
					.optional()
					.describe(
						"Tedi to resolve model/runtime compatibility against; without it a declared runtime requirement resolves `missing`",
					),
				stewardTediId: OsBlueprintStewardTediIdSchema,
				resourceBindings: z
					.array(OsBlueprintResourceBindingSchema)
					.max(25)
					.default([]),
			}),
		)
		.output(
			z.object({
				workspace: OsWorkspaceSchema,
				/** The new published blueprint copied into the caller's organization. */
				blueprint: OsBlueprintWithVisibilitySchema,
				/** The copied revision (revision 1 of the new blueprint). */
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
			}),
		),
});
