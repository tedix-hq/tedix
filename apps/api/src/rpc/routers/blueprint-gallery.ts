import { singleAppStarter } from "@tedix/api-contract/utils/os-app-starter";
import { requireStarterSetup } from "./blueprint-starter-content";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { parseStoredOsBlueprintDefinition } from "@tedix/api-contract/schemas/os-blueprint-definition";
import {
	CATALOG_PREVIEW_APP_LIMIT,
	findOsBlueprintIdByName,
	getCatalogOsBlueprint,
	getOsBlueprintRevision,
	listCatalogOsBlueprints,
	listOsBlueprintStarterCandidates,
	setCatalogOsBlueprintFeatured,
} from "@tedix/db/queries/os-workspaces/blueprints";
import type {
	OsBlueprintRevisionRow,
	OsBlueprintRow,
} from "@tedix/db/schema/os-blueprints";
import { canonicalDigest } from "../../lib/blueprint-digest";
import { resolveOsBlueprintPreflight } from "../../services/os-blueprint-preflight";
import {
	buildForkLineage,
	parseBlueprintLineage,
} from "../../services/os-blueprint-portability";
import { isUniqueConstraintError } from "@tedix/db/utils/unique-constraint";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { uniqueConstraintTable } from "./workspace-errors";
import {
	requireInstantiablePreflight,
	verifiedBlueprintResourceBindings,
} from "./blueprint-preflight";
import { materializeBlueprintWorkspace } from "./blueprint-materialize";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { readGalleryBlueprintPage } from "../../lib/blueprint-landing";
import { resolveGallerySheets } from "./blueprint-gallery-sheets";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const publishOs = authed.use(AUTHZ.osPublish);

export const blueprintsGallery = readOs.blueprints.gallery.handler(
	async ({ input, context }) => {
		// Deliberately org-agnostic (still two-plane authenticated): the query
		// itself fences the listing to catalog-visible published blueprints, and
		// only the gallery-item fields leave this handler.
		const listings = await listCatalogOsBlueprints(queryDb(context), {
			limit: input.limit,
		});
		return {
			items: listings.map((listing) => ({
				id: listing.blueprint.id,
				name: listing.blueprint.name,
				description: listing.blueprint.description,
				gadgetCount: listing.gadgetCount,
				previewApps: listing.previewAppNames.map((name) => ({ name })),
				organizationName: listing.organizationName,
				publishedAt: listing.publishedAt,
				featured: listing.blueprint.featuredAt !== null,
			})),
		};
	},
);

export const blueprintsGalleryPage = readOs.blueprints.galleryPage.handler(
	async ({ input, context }) => {
		// Cross-organization by design, like the gallery list: the catalog
		// predicate inside the read is the boundary, and the page is an allowlist.
		const blueprint = await readGalleryBlueprintPage(
			queryDb(context),
			input.blueprintId,
		);
		if (!blueprint) {
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		}
		return { blueprint };
	},
);

export const blueprintsGalleryStarter =
	readOs.blueprints.galleryStarter.handler(async ({ input, context }) => {
		// Cross-organization like the gallery page: the catalog predicate in
		// getCatalogOsBlueprint is the boundary. Only the app and its
		// resource slots leave, parsed so no unvalidated key crosses.
		const db = queryDb(context);
		const source = await getCatalogOsBlueprint(db, input.blueprintId);
		if (!source || !source.blueprint.currentRevisionId) {
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		}
		const sourceRevision = await getOsBlueprintRevision(db, {
			organizationId: source.blueprint.organizationId,
			revisionId: source.blueprint.currentRevisionId,
		});
		if (!sourceRevision) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Gallery blueprint revision was not readable",
			);
		}
		const definition = parseStoredOsBlueprintDefinition(
			sourceRevision.definition,
		);
		const starter = singleAppStarter(definition);
		if (!starter) {
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				"This template sets up a whole workspace; install it from Templates",
			);
		}
		return {
			starter: {
				id: source.blueprint.id,
				name: source.blueprint.name,
				description: source.blueprint.description,
				organizationName: source.organizationName,
				featured: source.blueprint.featuredAt !== null,
				publishedAt: sourceRevision.publishedAt,
				...starter,
			},
		};
	});

const APP_STARTER_PAGE_SIZE = 50;

export const blueprintsAppStarters = readOs.blueprints.appStarters.handler(
	async ({ input, context }) => {
		const candidates = await listOsBlueprintStarterCandidates(
			queryDb(context),
			requireOrgId(context),
			APP_STARTER_PAGE_SIZE + 1,
			input.after,
		);
		const page = candidates.slice(0, APP_STARTER_PAGE_SIZE);
		const items = page.flatMap((row) => {
			const starter = singleAppStarter(
				parseStoredOsBlueprintDefinition(row.definition),
			);
			if (!starter) return [];
			return [
				{
					id: row.id,
					name: row.name,
					appName: starter.app.name,
					description: starter.app.manifest.description ?? row.description,
					templateDescription: row.description,
					from: row.own ? ("organization" as const) : ("gallery" as const),
					sourceIds:
						parseBlueprintLineage(row.lineage)?.chain.map(
							(ancestor) => ancestor.blueprintId,
						) ?? [],
				},
			];
		});
		return {
			items,
			next: candidates.length > page.length ? page.at(-1)?.id : undefined,
		};
	},
);

// Featured is platform curation across every organization's catalog
// blueprints, so it takes the platform-admin guard rather than an os:* verb.
export const blueprintsSetFeatured = authed
	.use(AUTHZ.platformAdmin)
	.blueprints.setFeatured.handler(async ({ input, context }) => {
		const db = queryDb(context);
		const row = await setCatalogOsBlueprintFeatured(
			db,
			input.blueprintId,
			input.featured,
		);
		const page = row
			? await readGalleryBlueprintPage(db, input.blueprintId)
			: undefined;
		if (!page) {
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		}
		return {
			item: {
				id: page.id,
				name: page.name,
				description: page.description,
				gadgetCount: page.apps.length,
				previewApps: page.apps.slice(0, CATALOG_PREVIEW_APP_LIMIT),
				organizationName: page.organizationName,
				publishedAt: page.publishedAt,
				featured: page.featured,
			},
		};
	});

/** Name attempts for the copied blueprint when the source name is taken in the caller's organization. */
const GALLERY_COPY_NAME_ATTEMPTS = 3;

export const blueprintsInstantiateFromGallery =
	publishOs.blueprints.instantiateFromGallery.handler(
		async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const db = queryDb(context);
			// Cross-organization resolution is fenced inside the query to
			// catalog-visible + published sources; anything else resolves exactly
			// like a missing id.
			const source = await getCatalogOsBlueprint(db, input.blueprintId);
			if (!source || !source.blueprint.currentRevisionId) {
				throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
			}
			const sourceRevision = await getOsBlueprintRevision(db, {
				organizationId: source.blueprint.organizationId,
				revisionId: source.blueprint.currentRevisionId,
			});
			if (!sourceRevision) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Gallery blueprint revision was not readable",
				);
			}
			const definition = parseStoredOsBlueprintDefinition(
				sourceRevision.definition,
			);
			requireStarterSetup(
				definition.starterContent,
				input.starterSetup,
				sourceRevision.id,
			);
			const inputSheets = await resolveGallerySheets(
				context,
				definition,
				input,
			);
			const resourceBindings = await verifiedBlueprintResourceBindings(
				context,
				definition,
				input.resourceBindings,
			);
			// Preflight checks the slot contract. The actual sheet IDs are made
			// and bound inside the new workspace.
			for (const { slot, title } of inputSheets)
				resourceBindings.push({
					slot,
					selection: {
						providerId: "tedix",
						connectionScope: "tenant",
						requiredScopes: [],
						resourceType: "output",
						providerResourceId: slot,
						name: title,
						metadata: {},
					},
				});
			const creator = resolveCreator(context);
			const now = new Date().toISOString();
			const provenance = `Imported from the blueprint gallery: "${source.blueprint.name}" by ${source.organizationName} (blueprint ${source.blueprint.id}, revision ${sourceRevision.revision}).`;
			const description = source.blueprint.description
				? `${source.blueprint.description}\n\n${provenance}`
				: provenance;
			// Structured lineage beside the prose: the description is free text a
			// later edit rewrites and no reader can parse, and it cannot express a
			// fork of a fork. This chain names the origin — organization, blueprint,
			// revision, and a digest of the exact definition forked — without ever
			// needing to read the source organization again.
			const lineage = JSON.stringify(
				buildForkLineage(
					{
						organizationId: source.blueprint.organizationId,
						organizationName: source.organizationName,
						blueprintId: source.blueprint.id,
						blueprintName: source.blueprint.name,
						revisionId: sourceRevision.id,
						revision: sourceRevision.revision,
						definitionSha256: await canonicalDigest(definition),
						forkedAt: now,
						via: "gallery",
						// The platform read the source blueprint and revision rows to
						// build this entry, so it is verified.
						attested: true,
					},
					parseBlueprintLineage(source.blueprint.lineage),
				),
			);
			for (
				let attempt = 0;
				attempt < GALLERY_COPY_NAME_ATTEMPTS;
				attempt += 1
			) {
				const blueprintId = crypto.randomUUID();
				const revisionId = crypto.randomUUID();
				const name =
					attempt === 0
						? source.blueprint.name
						: `${source.blueprint.name} (${attempt + 1})`;
				if (
					inputSheets.length &&
					(await findOsBlueprintIdByName(db, { organizationId, name }))
				)
					continue;
				const copyBlueprint: OsBlueprintRow = {
					archivedFrom: null,
					id: blueprintId,
					organizationId,
					name,
					description,
					status: "published",
					visibility: "org",
					currentRevisionId: revisionId,
					lineage,
					featuredAt: null,
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					updatedAt: now,
				};
				const copyRevision: OsBlueprintRevisionRow = {
					id: revisionId,
					organizationId,
					blueprintId,
					revision: 1,
					// The PARSED definition, re-serialized — never the source bytes.
					// `.strict()` on the requirement schemas is not the guarantee it
					// looks like: it governs `requirements` only, and copying the raw
					// string let unvalidated keys planted by the SOURCE org cross the
					// tenant boundary and land persisted in the IMPORTING org's D1.
					// They were invisible in the response (zod strips them on the way
					// out), so a wire-level assertion could never see them — only the
					// row could. Serializing the parsed object is what actually makes
					// the copied bytes match the declared schema.
					definition: JSON.stringify(definition),
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					publishedAt: now,
				};
				// Resolved in the IMPORTING organization against the copy's own
				// identity, before a single row is written. A skill id or org-scoped
				// policy pack pinned by the publisher is not reachable here, so this
				// reports missing/denied rather than binding to a same-slug local row.
				const preflight = await resolveOsBlueprintPreflight({
					db: context.db,
					env: context.env,
					organizationId,
					blueprintId,
					revisionId,
					revision: 1,
					definition,
					tediId: input.tediId ?? null,
					stewardTediId: input.stewardTediId ?? null,
					ownerUserId:
						context.authType === "user" ? (context.user?.sub ?? null) : null,
					resourceBindings,
				});
				requireInstantiablePreflight(preflight);
				try {
					return await materializeBlueprintWorkspace(
						context,
						copyBlueprint,
						copyRevision,
						definition,
						preflight,
						input.resourceBindings,
						input.workspaceName,
						null,
						input.stewardTediId,
						{ blueprint: copyBlueprint, revision: copyRevision, inputSheets },
						input.starterSetup,
					);
				} catch (error) {
					if (!isUniqueConstraintError(error)) throw error;
					// One batch writes both rows, so either name can lose the race.
					// Only a blueprint-name collision is renumberable; a taken
					// workspace name is the caller's to resolve, and the batch rolled
					// the copy back with it. Any other unique violation is not a name
					// clash and must surface as-is.
					const table = uniqueConstraintTable(error);
					if (table === "os_workspaces") {
						throw createError(
							ErrorCodes.CONFLICT,
							"A workspace with this name already exists in the organization",
							error,
						);
					}
					if (table !== "os_blueprints") throw error;
				}
			}
			throw createError(
				ErrorCodes.CONFLICT,
				`Blueprint name "${source.blueprint.name}" and its numbered variants already exist in this organization`,
			);
		},
	);
