import { singleAppStarter } from "@tedix/api-contract/utils/os-app-starter";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { personalResourceScopesCover } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsBlueprintDefinition,
	type OsBlueprintPreflight,
	type OsBlueprintUpgradeReport,
	type OsWorkspaceBlueprintDecision,
	parseStoredOsBlueprintDefinition,
} from "@tedix/api-contract/schemas/os-blueprints";
import { type OsBlueprintResourceBinding } from "@tedix/api-contract/schemas/os-workspace-resources";
import { OsGadgetManifestSchema } from "@tedix/api-contract/schemas/os-gadgets";
import {
	CATALOG_PREVIEW_APP_LIMIT,
	createOsBlueprint,
	createOsBlueprintRevision,
	getCatalogOsBlueprint,
	getOsBlueprint,
	getOsBlueprintRevision,
	importOsBlueprint,
	listCatalogOsBlueprints,
	setCatalogOsBlueprintFeatured,
	listOsBlueprintRevisions,
	listOsBlueprints,
	publishOsBlueprintRevision,
	setOsBlueprintVisibility,
} from "@tedix/db/queries/os-workspaces/blueprints";
import {
	applyOsBlueprintUpgrade,
	type OsBlueprintUpgradeGadgetInsert,
	type OsBlueprintUpgradeGadgetSync,
	recordOsWorkspaceBlueprintDecision,
} from "@tedix/db/queries/os-workspaces/upgrade";
import { getOrganizationDisplayName } from "@tedix/db/queries/organizations";
import {
	getOsGadgetRevision,
	listOsGadgets,
} from "@tedix/db/queries/os-workspaces/gadgets";
import {
	appRuntimeCodeLength,
	isAppRuntimeManifest,
} from "@tedix/api-contract/utils/app-runtime";
import { instantiateOsBlueprint } from "../../services/os-workspace-outputs";
import { buildBlueprintOutputRows } from "../../services/blueprint-outputs";
import type {
	OsBlueprintRevisionRow,
	OsBlueprintRow,
	OsWorkspaceRow,
} from "@tedix/db/schema/os-workspaces";
import { canonicalDigest, canonicalJson } from "../../lib/blueprint-digest";
import {
	chosenStewardTediId,
	resolveOsBlueprintPreflight,
} from "../../services/os-blueprint-preflight";
import {
	installBlueprintPortableAssets,
	linkBlueprintPortableAssets,
} from "../../services/os-blueprint-portable-assets";
import {
	buildForkLineage,
	buildOsBlueprintExport,
	parseBlueprintLineage,
	verifyOsBlueprintExport,
} from "../../services/os-blueprint-portability";
import {
	resolveOsBlueprintUpgradeReport,
	summarizeOsBlueprintUpgradeReport,
} from "../../services/os-blueprint-upgrade";
import * as workspaceResources from "./os-workspace-resources";
import {
	mapBlueprint,
	mapBlueprintRevision,
	mapGadget,
	mapGadgetRevision,
	mapWorkspace,
	parseInstantiationPreflight,
	queryDb,
	rethrowNameConflict,
	requireBlueprint,
	requireWorkspace,
	isUniqueConstraintError,
	uniqueConstraintTable,
	revisionConflict,
	resolveCreator,
} from "./os-workspaces-shared";
import { requireOrgId } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { OS_WORKSPACES_AUDIT, osAudit } from "../os-audit";
import { readGalleryBlueprintPage } from "../../lib/blueprint-landing";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

const publishOs = authed.use(AUTHZ.osPublish);

export const blueprintsList = readOs.blueprints.list.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const rows = await listOsBlueprints(queryDb(context), organizationId, {
			status: input.status,
			limit: input.limit + 1,
		});
		return {
			items: rows.slice(0, input.limit).map(mapBlueprint),
			truncated: rows.length > input.limit,
		};
	},
);

export const blueprintsCreate = authorOs.blueprints.create.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		try {
			const row = await createOsBlueprint(queryDb(context), {
				id: crypto.randomUUID(),
				organizationId,
				name: input.name,
				description: input.description ?? null,
				status: "draft",
				currentRevisionId: null,
				createdByKind: creator.kind,
				createdById: creator.id,
				createdAt: now,
				updatedAt: now,
			});
			return { blueprint: mapBlueprint(row) };
		} catch (error) {
			rethrowNameConflict(
				error,
				"A blueprint with this name already exists in the organization",
			);
		}
	},
);

export const blueprintsGet = readOs.blueprints.get.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const currentRevision = blueprint.currentRevisionId
			? await getOsBlueprintRevision(queryDb(context), {
					organizationId: blueprint.organizationId,
					revisionId: blueprint.currentRevisionId,
				})
			: undefined;
		return {
			blueprint: mapBlueprint(blueprint),
			currentRevision: currentRevision
				? mapBlueprintRevision(currentRevision)
				: null,
		};
	},
);

export const blueprintsRevisions = readOs.blueprints.revisions.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const rows = await listOsBlueprintRevisions(queryDb(context), {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
		});
		return {
			currentRevisionId: blueprint.currentRevisionId ?? null,
			revisions: rows.map((row) => {
				const { definition: _definition, ...summary } =
					mapBlueprintRevision(row);
				return summary;
			}),
		};
	},
);

export const blueprintsRevise = authorOs.blueprints.revise.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const creator = resolveCreator(context);
		const db = queryDb(context);
		const result = await createOsBlueprintRevision(db, {
			id: crypto.randomUUID(),
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
			definition: JSON.stringify(input.definition),
			createdByKind: creator.kind,
			createdById: creator.id,
			expectedRevision: input.expectedRevision,
		});
		if (!result.ok) {
			if (result.reason === "blueprint_not_found") {
				throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
			}
			const [latest] = await listOsBlueprintRevisions(
				db,
				{ organizationId: blueprint.organizationId, blueprintId: blueprint.id },
				{ limit: 1 },
			);
			throw revisionConflict(
				"Blueprint",
				input.expectedRevision ?? 0,
				latest?.revision ?? null,
			);
		}
		const advanced = await getOsBlueprint(db, {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
		});
		return {
			blueprint: mapBlueprint(advanced ?? blueprint),
			revision: mapBlueprintRevision(result.revision),
		};
	},
);

export const blueprintsPublish = publishOs.blueprints.publish.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (!blueprint.currentRevisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Blueprint has no revision to publish; record one with blueprints.revise first",
			);
		}
		const db = queryDb(context);
		const result = await publishOsBlueprintRevision(db, {
			organizationId: blueprint.organizationId,
			blueprintId: blueprint.id,
			revisionId: blueprint.currentRevisionId,
		});
		if (!result.ok) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Blueprint revision changed concurrently; re-read and publish again",
			);
		}
		const revision = await getOsBlueprintRevision(db, {
			organizationId: blueprint.organizationId,
			revisionId: blueprint.currentRevisionId,
		});
		if (!revision) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Published revision was not observable after the publish batch",
			);
		}
		return {
			blueprint: mapBlueprint(result.blueprint),
			revision: mapBlueprintRevision(revision),
		};
	},
);

/**
 * Resolve the pinned dependency declaration of one blueprint revision against
 * the CALLER's organization. Every instantiation path goes through this, so a
 * gallery import is resolved in the importing tenant — never the publisher's.
 */
async function verifiedBlueprintResourceBindings(
	context: BaseContext,
	definition: OsBlueprintDefinition,
	bindings: OsBlueprintResourceBinding[],
) {
	return Promise.all(
		bindings.map(async (binding) => {
			const verified =
				await workspaceResources.verifyWorkspaceResourceSelection(
					context,
					binding.selection,
				);
			const requirement = definition.requirements?.resources?.find(
				(requirement) => requirement.slot === binding.slot,
			);
			const provenScopes = verified.requiredScopes;
			// Preflight's existing literal requirement check receives only provider-proven implications.
			const implied =
				requirement &&
				personalResourceScopesCover(provenScopes, requirement.scopes)
					? requirement.scopes
					: [];
			return {
				...binding,
				selection: {
					...binding.selection,
					requiredScopes: [...new Set([...provenScopes, ...implied])],
				},
			};
		}),
	);
}

async function resolveBlueprintPreflight(
	context: BaseContext,
	organizationId: string,
	blueprintId: string,
	revisionRow: OsBlueprintRevisionRow,
	definition: OsBlueprintDefinition,
	tediId: string | undefined,
	stewardTediId: string | undefined,
	resourceBindings: OsBlueprintResourceBinding[],
): Promise<OsBlueprintPreflight> {
	return resolveOsBlueprintPreflight({
		db: context.db,
		env: context.env,
		organizationId,
		blueprintId,
		revisionId: revisionRow.id,
		revision: revisionRow.revision,
		definition,
		tediId: tediId ?? null,
		stewardTediId: stewardTediId ?? null,
		ownerUserId:
			context.authType === "user" ? (context.user?.sub ?? null) : null,
		resourceBindings: await verifiedBlueprintResourceBindings(
			context,
			definition,
			resourceBindings,
		),
	});
}

/** Refuse instantiation when a definitional pin did not resolve; nothing has been written yet. */
function requireInstantiablePreflight(preflight: OsBlueprintPreflight): void {
	if (preflight.instantiateAllowed) return;
	const reasons = [
		...preflight.blockingReasons,
		...preflight.configurationReasons,
	];
	throw baseErrorConstructors.UNPROCESSABLE_CONTENT({
		message: `Blueprint dependencies did not resolve in this organization: ${reasons.join("; ")}`,
		data: { preflight },
	});
}

/**
 * Materialize a blueprint revision's definition as a new workspace with every
 * declared gadget at revision 1, plus — for a gallery import — the blueprint
 * copy itself, all in one D1 batch.
 *
 * `blueprint` and `revisionRow` describe the row set the workspace is pinned
 * to; for a gallery import they are the not-yet-written copy, and
 * `blueprintCopy` carries the insert rows so the copy cannot survive a failed
 * workspace insert. Nothing here reads or writes a credential: the declared
 * manifests and runtime source files are copied, and the requirement declaration is
 * `.strict()`, so no token can be represented in one.
 */
async function materializeBlueprintWorkspace(
	context: BaseContext,
	blueprint: OsBlueprintRow,
	revisionRow: OsBlueprintRevisionRow,
	definition: OsBlueprintDefinition,
	preflight: OsBlueprintPreflight,
	resourceBindings: OsBlueprintResourceBinding[],
	workspaceName: string,
	description: string | null,
	stewardTediId: string | undefined,
	blueprintCopy?: {
		blueprint: OsBlueprintRow;
		revision: OsBlueprintRevisionRow;
	},
) {
	if (definition.provisioning)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This blueprint declares project/Work provisioning; import it into your organization, then use blueprints.previewApply and blueprints.apply with an instance key and parameters",
		);
	const declaredNames = new Set<string>();
	for (const declared of definition.gadgets) {
		if (declaredNames.has(declared.name)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Blueprint revision declares the app name twice: ${declared.name}`,
			);
		}
		declaredNames.add(declared.name);
	}
	// Preflight passed, so a chosen steward may steward the instance, a
	// missing one has a template, and every missing skill asset is free to
	// record. Reused on retry; never in the D1 batch.
	const installed = await installBlueprintPortableAssets(
		context,
		blueprint.organizationId,
		definition,
		{ stewardTediId },
	);
	const creator = resolveCreator(context);
	const now = new Date().toISOString();
	const workspaceId = crypto.randomUUID();
	const accountability = {
		organizationId: blueprint.organizationId,
		createdByKind: creator.kind,
		createdById: creator.id,
		createdAt: now,
	};
	const gadgetRows = [];
	const revisionRows = [];
	const codeRows = [];
	const resourceRows = await Promise.all(
		resourceBindings.map(async (binding) => {
			const verified =
				await workspaceResources.verifyWorkspaceResourceSelection(
					context,
					binding.selection,
				);
			return {
				...accountability,
				id: crypto.randomUUID(),
				workspaceId,
				slot: binding.slot,
				providerId: binding.selection.providerId,
				connectionScope: binding.selection.connectionScope,
				...verified,
				requiredScopes: JSON.stringify(verified.requiredScopes),
				resourceType: binding.selection.resourceType,
				providerResourceId: binding.selection.providerResourceId,
				name: binding.selection.name,
				metadata: JSON.stringify(binding.selection.metadata),
				status: "active" as const,
				updatedAt: now,
				removedAt: null,
			};
		}),
	);
	for (const declared of definition.gadgets) {
		const gadgetId = crypto.randomUUID();
		const gadgetRevisionId = crypto.randomUUID();
		if (isAppRuntimeManifest(declared.manifest)) {
			if (!declared.files)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Runtime app ${declared.name} has no source files`,
				);
			codeRows.push({
				...accountability,
				revisionId: gadgetRevisionId,
				gadgetId,
				files: JSON.stringify(declared.files),
				codeLength: appRuntimeCodeLength(declared.files),
			});
		}
		gadgetRows.push({
			...accountability,
			id: gadgetId,
			workspaceId,
			name: declared.name,
			description: null,
			status: "active" as const,
			currentRevisionId: gadgetRevisionId,
			sourceBlueprintRevisionId: revisionRow.id,
			updatedAt: now,
		});
		revisionRows.push({
			...accountability,
			id: gadgetRevisionId,
			gadgetId,
			revision: 1,
			manifest: JSON.stringify(declared.manifest),
			sourceArtifactRef: null,
		});
	}
	const outputRows = await buildBlueprintOutputRows(
		definition,
		{
			...accountability,
			id: workspaceId,
			name: workspaceName,
			updatedAt: now,
		},
		gadgetRows,
	);
	const result = await instantiateOsBlueprint(queryDb(context), {
		blueprintCopy,
		workspace: {
			...accountability,
			id: workspaceId,
			name: workspaceName,
			description,
			status: "active",
			sourceBlueprintId: blueprint.id,
			sourceBlueprintRevisionId: revisionRow.id,
			sourceBlueprintRevisionNumber: revisionRow.revision,
			instantiationPreflight: JSON.stringify(preflight),
			updatedAt: now,
		},
		...outputRows,
		resources: [...resourceRows, ...outputRows.resources],
		code: codeRows,
		gadgets: gadgetRows,
		revisions: revisionRows,
	});
	await linkBlueprintPortableAssets(context, {
		organizationId: blueprint.organizationId,
		workspaceId: result.workspace.id,
		definition,
		installed,
	});
	const revisionsByGadget = new Map(
		result.revisions.map((row) => [row.gadgetId, row]),
	);
	return {
		workspace: mapWorkspace(result.workspace),
		blueprint: mapBlueprint(result.blueprintCopy?.blueprint ?? blueprint),
		revision: mapBlueprintRevision(
			result.blueprintCopy?.revision ?? revisionRow,
		),
		preflight,
		installed,
		resources: result.resources.map(workspaceResources.mapWorkspaceResource),
		gadgets: result.gadgets.map((gadgetRow) => {
			const gadgetRevision = revisionsByGadget.get(gadgetRow.id);
			if (!gadgetRevision) {
				throw createError(
					ErrorCodes.INTERNAL_SERVER_ERROR,
					"Instantiated app was returned without its revision",
				);
			}
			return {
				gadget: mapGadget(gadgetRow),
				revision: mapGadgetRevision(gadgetRevision),
			};
		}),
	};
}

export const blueprintsPreflight = readOs.blueprints.preflight.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (!blueprint.currentRevisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Blueprint has no revision to preflight; record one with blueprints.revise first",
			);
		}
		const revisionRow = await getOsBlueprintRevision(queryDb(context), {
			organizationId: blueprint.organizationId,
			revisionId: blueprint.currentRevisionId,
		});
		if (!revisionRow) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Current blueprint revision was not readable",
			);
		}
		const definition = parseStoredOsBlueprintDefinition(revisionRow.definition);
		return {
			preflight: await resolveBlueprintPreflight(
				context,
				blueprint.organizationId,
				blueprint.id,
				revisionRow,
				definition,
				input.tediId,
				input.stewardTediId,
				input.resourceBindings,
			),
		};
	},
);

export const blueprintsInstantiate = publishOs.blueprints.instantiate.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (blueprint.status !== "published" || !blueprint.currentRevisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a published blueprint can be instantiated; publish it first",
			);
		}
		const revisionRow = await getOsBlueprintRevision(queryDb(context), {
			organizationId: blueprint.organizationId,
			revisionId: blueprint.currentRevisionId,
		});
		if (!revisionRow) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Published blueprint revision was not readable",
			);
		}
		const definition = parseStoredOsBlueprintDefinition(revisionRow.definition);

		const preflight = await resolveBlueprintPreflight(
			context,
			blueprint.organizationId,
			blueprint.id,
			revisionRow,
			definition,
			input.tediId,
			input.stewardTediId,
			input.resourceBindings,
		);
		requireInstantiablePreflight(preflight);
		try {
			return await materializeBlueprintWorkspace(
				context,
				blueprint,
				revisionRow,
				definition,
				preflight,
				input.resourceBindings,
				input.workspaceName,
				input.description ?? null,
				input.stewardTediId,
			);
		} catch (error) {
			rethrowNameConflict(
				error,
				"A workspace with this name already exists in the organization",
			);
		}
	},
);

export const blueprintsSetVisibility =
	publishOs.blueprints.setVisibility.handler(async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (blueprint.status !== "published") {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Only a published blueprint can change catalog visibility; publish it first",
			);
		}
		const row = await setOsBlueprintVisibility(
			queryDb(context),
			{ organizationId: blueprint.organizationId, blueprintId: blueprint.id },
			input.visibility,
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS blueprint not found");
		}
		return { blueprint: mapBlueprint(row) };
	});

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
					resourceBindings: await verifiedBlueprintResourceBindings(
						context,
						definition,
						input.resourceBindings,
					),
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
						{ blueprint: copyBlueprint, revision: copyRevision },
					);
				} catch (error) {
					if (!isUniqueConstraintError(error)) throw error;
					// One batch writes both rows, so either name can lose the race.
					// Only a blueprint-name collision is renumberable; a taken
					// workspace name is the caller's to resolve, and the batch rolled
					// the copy back with it.
					if (uniqueConstraintTable(error) === "os_workspaces") {
						throw createError(
							ErrorCodes.CONFLICT,
							"A workspace with this name already exists in the organization",
							error,
						);
					}
				}
			}
			throw createError(
				ErrorCodes.CONFLICT,
				`Blueprint name "${source.blueprint.name}" and its numbered variants already exist in this organization`,
			);
		},
	);

/** Read one revision of a blueprint the caller's organization owns, bound to that blueprint. */
async function requireBlueprintRevision(
	context: BaseContext,
	blueprint: OsBlueprintRow,
	revisionId: string,
): Promise<OsBlueprintRevisionRow> {
	const revisionRow = await getOsBlueprintRevision(queryDb(context), {
		organizationId: blueprint.organizationId,
		revisionId,
	});
	// Org-scoped by the query AND pinned to this blueprint: a revision id that
	// belongs to a different blueprint of the same tenant is not this
	// blueprint's revision, and must not resolve here.
	if (!revisionRow || revisionRow.blueprintId !== blueprint.id) {
		throw createError(ErrorCodes.NOT_FOUND, "OS blueprint revision not found");
	}
	return revisionRow;
}

export const blueprintsExport = readOs.blueprints.export.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		const revisionId = input.revisionId ?? blueprint.currentRevisionId;
		if (!revisionId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Blueprint has no revision to export; record one with blueprints.revise first",
			);
		}
		const revisionRow = await requireBlueprintRevision(
			context,
			blueprint,
			revisionId,
		);
		return {
			export: await buildOsBlueprintExport({
				blueprint,
				revision: revisionRow,
				// The PARSED definition: the envelope carries the declared schema, not
				// whatever bytes the column happens to hold.
				definition: parseStoredOsBlueprintDefinition(revisionRow.definition),
				organizationName:
					(await getOrganizationDisplayName(
						context.db,
						blueprint.organizationId,
					)) ?? null,
				exportedByKind: resolveCreator(context).kind,
				exportedAt: new Date().toISOString(),
			}),
		};
	},
);

export const blueprintsImport = authorOs.blueprints.import.handler(
	async ({ input, context }) => {
		const organizationId = requireOrgId(context);
		const envelope = input.export;
		// Validate BEFORE persisting: the contract already rejected an envelope
		// with unknown keys, and this proves the recorded digest actually
		// describes the definition the envelope carries — without it the lineage
		// digest would name an ancestor whose content is not present.
		const verified = await verifyOsBlueprintExport(envelope);
		if (!verified.ok) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Export envelope digest does not match its definition (declared ${verified.expected}, computed ${verified.actual})`,
			);
		}
		const creator = resolveCreator(context);
		const now = new Date().toISOString();
		const blueprintId = crypto.randomUUID();
		const revisionId = crypto.randomUUID();
		try {
			const result = await importOsBlueprint(queryDb(context), {
				blueprint: {
					id: blueprintId,
					organizationId,
					name: input.name ?? envelope.blueprint.name,
					description: envelope.blueprint.description,
					// An import never inherits the source's lifecycle or catalog
					// decision: it lands as a private draft the importer reviews and
					// publishes, so it can never republish another org's blueprint.
					status: "draft",
					visibility: "org",
					currentRevisionId: revisionId,
					// The envelope's `source` is CALLER-SUPPLIED. Its digest proves the
					// envelope is self-consistent, not that the named organization ever
					// published that revision — an importer can name any org and any
					// real ids. Recorded as an assertion, never as proof.
					lineage: JSON.stringify(
						buildForkLineage(
							{ ...envelope.source, attested: false },
							envelope.lineage,
						),
					),
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					updatedAt: now,
				},
				revision: {
					id: revisionId,
					organizationId,
					blueprintId,
					revision: 1,
					// The PARSED definition, re-serialized — never the submitted bytes.
					// Copying raw bytes is how unvalidated keys previously crossed a
					// tenant boundary and landed persisted while being invisible in the
					// response (zod strips them on the way out).
					definition: JSON.stringify(envelope.definition),
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
					publishedAt: null,
				},
			});
			return {
				blueprint: mapBlueprint(result.blueprint),
				revision: mapBlueprintRevision(result.revision),
			};
		} catch (error) {
			rethrowNameConflict(
				error,
				"A blueprint with this name already exists in the organization; import it under a different name",
			);
		}
	},
);

/**
 * Everything an upgrade preview or decision needs, resolved read-only: the
 * workspace, the blueprint it came from, the revision it is pinned to, the
 * candidate revision, and the compatibility report between them.
 *
 * Every read binds `organizationId` — the CALLER's, passed in explicitly rather
 * than read back off the workspace row, so the tenant fence never depends on a
 * column of the record being fenced. The revisions are additionally pinned to
 * the blueprint the workspace records, so a hand-created workspace, a deleted
 * blueprint, or a revision belonging to some other blueprint all fail here
 * rather than producing a comparison that was never made.
 */
async function resolveWorkspaceUpgrade(
	context: BaseContext,
	organizationId: string,
	input: {
		workspaceId: string;
		candidateRevisionId?: string;
		tediId?: string;
		stewardTediId?: string;
	},
): Promise<{
	workspace: OsWorkspaceRow;
	blueprint: OsBlueprintRow;
	pinnedRevision: OsBlueprintRevisionRow;
	pinnedDefinition: OsBlueprintDefinition;
	candidateRevision: OsBlueprintRevisionRow;
	candidateDefinition: OsBlueprintDefinition;
	report: OsBlueprintUpgradeReport;
	stewardTediId: string | null;
}> {
	const workspace = await requireWorkspace(context, input.workspaceId);
	if (
		!workspace.sourceBlueprintId ||
		!workspace.sourceBlueprintRevisionId ||
		workspace.sourceBlueprintRevisionNumber === null
	) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This workspace was not instantiated from a blueprint, so there is no pinned revision to upgrade from",
		);
	}
	const blueprint = await getOsBlueprint(queryDb(context), {
		organizationId,
		blueprintId: workspace.sourceBlueprintId,
	});
	if (!blueprint) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The blueprint this workspace was instantiated from no longer exists in this organization; there is nothing to compare against",
		);
	}
	const pinnedRevision = await requireBlueprintRevision(
		context,
		blueprint,
		workspace.sourceBlueprintRevisionId,
	);
	if (!blueprint.currentRevisionId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The source blueprint has no current revision to compare against",
		);
	}
	const candidateRevision = await requireBlueprintRevision(
		context,
		blueprint,
		input.candidateRevisionId ?? blueprint.currentRevisionId,
	);
	const pinnedDefinition = parseStoredOsBlueprintDefinition(
		pinnedRevision.definition,
	);
	const candidateDefinition = parseStoredOsBlueprintDefinition(
		candidateRevision.definition,
	);
	const preflightAtInstantiation = parseInstantiationPreflight(
		workspace.instantiationPreflight,
	);
	// A workspace keeps the steward it was bound to unless the caller names
	// another; a slug lookup could otherwise create or pick a different tedi.
	const stewardTediId =
		input.stewardTediId ?? chosenStewardTediId(preflightAtInstantiation);
	const report = await resolveOsBlueprintUpgradeReport({
		db: context.db,
		env: context.env,
		organizationId,
		workspaceId: workspace.id,
		blueprintId: blueprint.id,
		pinned: {
			id: pinnedRevision.id,
			revision: pinnedRevision.revision,
			definition: pinnedDefinition,
		},
		candidate: {
			id: candidateRevision.id,
			revision: candidateRevision.revision,
			definition: candidateDefinition,
		},
		preflightAtInstantiation,
		tediId: input.tediId ?? null,
		stewardTediId,
		ownerUserId:
			context.authType === "user" ? (context.user?.sub ?? null) : null,
	});
	return {
		workspace,
		blueprint,
		pinnedRevision,
		pinnedDefinition,
		candidateRevision,
		candidateDefinition,
		report,
		stewardTediId,
	};
}

export const workspacesPreviewBlueprintUpgrade =
	readOs.workspaces.previewBlueprintUpgrade.handler(
		async ({ input, context }) => {
			const { report } = await resolveWorkspaceUpgrade(
				context,
				requireOrgId(context),
				input,
			);
			return { report };
		},
	);

/**
 * D1 executes a batch as one transaction; an upgrade whose reconcile plan needs
 * more statements than this is not an upgrade, it is a re-instantiation. Two
 * statements per added gadget, up to two per synced gadget, one per archived
 * gadget, plus the workspace re-pin.
 */
const MAX_UPGRADE_STATEMENTS = 120;

/**
 * How many of a workspace's gadgets the reconcile reads. It matches the cap
 * `listOsGadgets` enforces, so a full page means the read was truncated — see
 * the refusal at the call site.
 */
const WORKSPACE_GADGET_READ_LIMIT = 500;

export const workspacesDecideBlueprintUpgrade =
	publishOs.workspaces.decideBlueprintUpgrade.handler(
		async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const resolved = await resolveWorkspaceUpgrade(
				context,
				organizationId,
				input,
			);
			const { workspace, report, candidateRevision } = resolved;
			const creator = resolveCreator(context);
			const now = new Date().toISOString();
			const summary = summarizeOsBlueprintUpgradeReport(report);
			const pinnedRevisionId = workspace.sourceBlueprintRevisionId as string;
			const pinnedRevisionNumber =
				workspace.sourceBlueprintRevisionNumber as number;
			const db = queryDb(context);

			if (input.decision === "stay_pinned") {
				// A recorded review that moves nothing. This is the whole point of the
				// branch: "we looked at revision N and chose to stay" is a fact a
				// reader can find, which the absence of an upgrade can never state.
				const decision: OsWorkspaceBlueprintDecision = {
					version: 1,
					decision: "stay_pinned",
					decidedAt: now,
					decidedByKind: creator.kind,
					reviewedRevisionId: candidateRevision.id,
					reviewedRevision: candidateRevision.revision,
					pinnedRevisionId,
					pinnedRevision: pinnedRevisionNumber,
					reason: input.reason ?? null,
					summary,
				};
				const row = await recordOsWorkspaceBlueprintDecision(db, {
					organizationId,
					workspaceId: workspace.id,
					expectedRevisionId: pinnedRevisionId,
					blueprintDecision: JSON.stringify(decision),
					now,
				});
				if (!row) {
					throw createError(
						ErrorCodes.CONFLICT,
						"The workspace moved to a different blueprint revision while the decision was being recorded; re-read the preview and decide again",
					);
				}
				return {
					workspace: mapWorkspace(row),
					report,
					decision,
					installed: null,
				};
			}

			if (report.upToDate) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"The workspace is already pinned to this revision; record a stay_pinned decision to note the review instead",
				);
			}
			// The same gate instantiation uses, against the candidate resolved in
			// THIS organization — an upgrade may not materialize a pin that does not
			// resolve here.
			requireInstantiablePreflight(report.candidatePreflightNow);
			if (!report.applyAllowed) {
				throw createError(
					ErrorCodes.UNPROCESSABLE_CONTENT,
					`This upgrade cannot be applied: ${report.blockingReasons.join("; ")}`,
				);
			}

			const existing = await listOsGadgets(db, organizationId, {
				workspaceId: workspace.id,
				limit: WORKSPACE_GADGET_READ_LIMIT,
			});
			if (existing.length >= WORKSPACE_GADGET_READ_LIMIT) {
				// The reconcile decides which gadgets are new and which the candidate
				// dropped by comparing the declaration against THIS list. A truncated
				// list would make it archive gadgets it simply did not read, so refuse
				// rather than act on a partial view.
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`This workspace carries at least ${WORKSPACE_GADGET_READ_LIMIT} apps, more than an upgrade can reconcile in one pass; instantiate the revision as a new workspace instead`,
				);
			}
			const existingByName = new Map(existing.map((row) => [row.name, row]));
			const declaredNames = new Set<string>();
			const added: OsBlueprintUpgradeGadgetInsert[] = [];
			const synced: OsBlueprintUpgradeGadgetSync[] = [];
			for (const declared of resolved.candidateDefinition.gadgets) {
				if (declaredNames.has(declared.name)) {
					throw createError(
						ErrorCodes.BAD_REQUEST,
						`Blueprint revision declares the app name twice: ${declared.name}`,
					);
				}
				declaredNames.add(declared.name);
				const current = existingByName.get(declared.name);
				const accountability = {
					organizationId,
					createdByKind: creator.kind,
					createdById: creator.id,
					createdAt: now,
				};
				if (!current) {
					const gadgetId = crypto.randomUUID();
					const gadgetRevisionId = crypto.randomUUID();
					added.push({
						gadget: {
							...accountability,
							id: gadgetId,
							workspaceId: workspace.id,
							name: declared.name,
							description: null,
							status: "active",
							currentRevisionId: gadgetRevisionId,
							sourceBlueprintRevisionId: candidateRevision.id,
							updatedAt: now,
						},
						revision: {
							...accountability,
							id: gadgetRevisionId,
							gadgetId,
							revision: 1,
							manifest: JSON.stringify(declared.manifest),
							sourceArtifactRef: null,
						},
					});
					continue;
				}
				const currentRevision = current.currentRevisionId
					? await getOsGadgetRevision(db, {
							organizationId,
							revisionId: current.currentRevisionId,
						})
					: undefined;
				// A manifest counts as changed only when its canonical JSON differs
				// from what the gadget actually serves — never assumed from the
				// blueprint diff alone.
				const servedManifest = currentRevision
					? canonicalJson(
							OsGadgetManifestSchema.parse(
								JSON.parse(currentRevision.manifest),
							),
						)
					: null;
				const nextManifest = canonicalJson(declared.manifest);
				synced.push({
					gadgetId: current.id,
					append:
						servedManifest === nextManifest
							? null
							: {
									revisionId: crypto.randomUUID(),
									manifest: JSON.stringify(declared.manifest),
									createdByKind: creator.kind,
									createdById: creator.id,
								},
				});
			}
			const archivedGadgetIds = existing
				.filter(
					(row) => !declaredNames.has(row.name) && row.status === "active",
				)
				.map((row) => row.id);

			const statements =
				added.length * 2 +
				synced.reduce((total, sync) => total + (sync.append ? 2 : 1), 0) +
				archivedGadgetIds.length +
				1;
			if (statements > MAX_UPGRADE_STATEMENTS) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`This upgrade would reconcile ${added.length + synced.length + archivedGadgetIds.length} apps in one transaction, beyond what a single D1 batch should carry; instantiate the revision as a new workspace instead`,
				);
			}

			// The candidate's preflight reported a missing carried skill or steward
			// as installable, so install them exactly as instantiation does: before
			// the batch, idempotent, reused when a retry follows a failed apply.
			const installed = await installBlueprintPortableAssets(
				context,
				organizationId,
				resolved.candidateDefinition,
				{ stewardTediId: resolved.stewardTediId },
			);
			const decision: OsWorkspaceBlueprintDecision = {
				version: 1,
				decision: "applied",
				decidedAt: now,
				decidedByKind: creator.kind,
				reviewedRevisionId: candidateRevision.id,
				reviewedRevision: candidateRevision.revision,
				pinnedRevisionId: candidateRevision.id,
				pinnedRevision: candidateRevision.revision,
				reason: input.reason ?? null,
				summary,
			};
			const result = await applyOsBlueprintUpgrade(db, {
				organizationId,
				workspaceId: workspace.id,
				expectedRevisionId: pinnedRevisionId,
				expectedRevisionNumber: pinnedRevisionNumber,
				// Retained, not overwritten: skills and policy packs version in place,
				// so the envelope recorded on the old pin cannot be reconstructed.
				expectedInstantiationPreflight: workspace.instantiationPreflight,
				nextRevisionId: candidateRevision.id,
				nextRevisionNumber: candidateRevision.revision,
				nextInstantiationPreflight: JSON.stringify(
					report.candidatePreflightNow,
				),
				blueprintDecision: JSON.stringify(decision),
				added,
				synced,
				archivedGadgetIds,
				now,
			});
			if (!result.ok) {
				throw createError(
					ErrorCodes.CONFLICT,
					"The workspace moved to a different blueprint revision while the upgrade was being applied; nothing was written — re-read the preview and decide again",
				);
			}
			await linkBlueprintPortableAssets(context, {
				organizationId,
				workspaceId: workspace.id,
				definition: resolved.candidateDefinition,
				installed,
			});
			return {
				workspace: mapWorkspace(result.workspace),
				report,
				decision,
				installed,
			};
		},
	);
