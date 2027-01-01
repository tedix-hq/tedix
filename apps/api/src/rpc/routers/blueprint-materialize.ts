import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsBlueprintDefinition,
	type OsBlueprintPreflight,
	parseStoredOsBlueprintDefinition,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { type OsBlueprintResourceBinding } from "@tedix/api-contract/schemas/os-workspace-resources";
import { getOsBlueprintRevision } from "@tedix/db/queries/os-workspaces/blueprints";
import {
	appRuntimeCodeLength,
	isAppRuntimeManifest,
} from "@tedix/api-contract/utils/app-runtime";
import { instantiateOsBlueprint } from "../../services/os-workspace-outputs";
import {
	buildBlueprintOutputRows,
	type BlueprintInputSheet,
} from "../../services/blueprint-outputs";
import type {
	OsBlueprintRevisionRow,
	OsBlueprintRow,
} from "@tedix/db/schema/os-blueprints";
import {
	installBlueprintPortableAssets,
	linkBlueprintPortableAssets,
} from "../../services/os-blueprint-portable-assets";
import { verifyWorkspaceResourceSelection } from "./os-workspace-resource-selection";
import { mapWorkspaceResource } from "./os-workspace-resources";
import {
	mapBlueprint,
	mapBlueprintRevision,
	mapGadget,
	mapGadgetRevision,
	mapWorkspace,
} from "./workspace-mappers";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { rethrowNameConflict } from "./workspace-errors";
import { requireBlueprint } from "./workspace-guards";
import {
	requireInstantiablePreflight,
	resolveBlueprintPreflight,
} from "./blueprint-preflight";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import type { OsBlueprintStarterSetup } from "@tedix/api-contract/schemas/os-blueprint-starter-content";
import {
	buildBlueprintStarterRows,
	requireStarterSetup,
} from "./blueprint-starter-content";
import { acceptWorkItem } from "@tedix/db/queries/work-items/work-item-accept";
import {
	assertActiveWorkItemOwner,
	requireOwnerAdminWorkItemAuthor,
} from "./work-items/access-guards";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const publishOs = authed.use(AUTHZ.osPublish);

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
export async function materializeBlueprintWorkspace(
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
		inputSheets: BlueprintInputSheet[];
	},
	starterSetup?: OsBlueprintStarterSetup,
) {
	if (definition.provisioning)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This blueprint declares project/Work provisioning; import it into your organization, then use blueprints.previewApply and blueprints.apply with an instance key and parameters",
		);
	// Checked before anything is written: only an owner or admin may hand a
	// member accepted tasks, the same rule as bringing in a task list.
	let listOwner: { memberUserId: string; adminUserId: string } | undefined;
	if (starterSetup?.memberUserId) {
		const adminUserId = await requireOwnerAdminWorkItemAuthor(
			context,
			blueprint.organizationId,
			"Starting a list for a member",
		);
		await assertActiveWorkItemOwner(
			context.db,
			blueprint.organizationId,
			"user",
			starterSetup.memberUserId,
		);
		listOwner = { memberUserId: starterSetup.memberUserId, adminUserId };
	}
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
			const verified = await verifyWorkspaceResourceSelection(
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
			note: "First version, from a template.",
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
		blueprintCopy?.inputSheets,
	);
	const workspace = {
		...accountability,
		id: workspaceId,
		name: workspaceName,
		description,
		status: "active" as const,
		sourceBlueprintId: blueprint.id,
		sourceBlueprintRevisionId: revisionRow.id,
		sourceBlueprintRevisionNumber: revisionRow.revision,
		instantiationPreflight: JSON.stringify(preflight),
		updatedAt: now,
	};
	const starterRows =
		definition.starterContent && starterSetup
			? buildBlueprintStarterRows(
					workspace,
					definition.starterContent,
					starterSetup,
				)
			: undefined;
	const result = await instantiateOsBlueprint(queryDb(context), {
		blueprintCopy,
		workspace,
		discardOnFailure: Boolean(starterSetup),
		provisioning: starterRows,
		...outputRows,
		resources: [...resourceRows, ...outputRows.resources],
		code: codeRows,
		gadgets: gadgetRows,
		revisions: revisionRows,
	});
	// Accepted tasks appear under the member's "Your tasks", where they can
	// finish them. A task that cannot be accepted stays proposed in the list.
	if (listOwner)
		for (const item of starterRows?.items ?? [])
			await acceptWorkItem(context.db, {
				orgId: blueprint.organizationId,
				workItemId: item.id,
				acceptanceContract: { version: 1, doneLooksLike: item.title },
				actor: { type: "user", id: listOwner.adminUserId },
				expectedWorkItemVersion: 1,
				applyHumanAcceptanceDefaults: true,
				imported: true,
			}).catch((error: unknown) =>
				console.warn("blueprint_starter_task_not_accepted", {
					workspaceId,
					workItemId: item.id,
					error: error instanceof Error ? error.message : String(error),
				}),
			);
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
		resources: result.resources.map(mapWorkspaceResource),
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

export const blueprintsInstantiate = publishOs.blueprints.instantiate.handler(
	async ({ input, context }) => {
		const blueprint = await requireBlueprint(context, input.blueprintId);
		if (blueprint.status !== "published" || !blueprint.currentRevisionId) {
			throw createError(
				ErrorCodes.CONFLICT,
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
		requireStarterSetup(
			definition.starterContent,
			input.starterSetup,
			revisionRow.id,
		);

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
				undefined,
				input.starterSetup,
			);
		} catch (error) {
			rethrowNameConflict(
				error,
				"A workspace with this name already exists in the organization",
			);
		}
	},
);
