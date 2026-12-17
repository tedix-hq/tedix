import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { personalResourceScopesCover } from "@tedix/api-contract/utils/personal-resource-tool-binding";
import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type OsBlueprintDefinition,
	type OsBlueprintPreflight,
	parseStoredOsBlueprintDefinition,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { type OsBlueprintResourceBinding } from "@tedix/api-contract/schemas/os-workspace-resources";
import { getOsBlueprintRevision } from "@tedix/db/queries/os-workspaces/blueprints";
import type { OsBlueprintRevisionRow } from "@tedix/db/schema/os-workspaces";
import { resolveOsBlueprintPreflight } from "../../services/os-blueprint-preflight";
import * as workspaceResources from "./os-workspace-resources";
import { queryDb } from "./workspace-request-context";
import { requireBlueprint } from "./workspace-guards";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";

const osWorkspacesOs = implement(osWorkspacesContract).$context<BaseContext>();
const authed = osWorkspacesOs.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);

/**
 * Resolve the pinned dependency declaration of one blueprint revision against
 * the CALLER's organization. Every instantiation path goes through this, so a
 * gallery import is resolved in the importing tenant — never the publisher's.
 */
export async function verifiedBlueprintResourceBindings(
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

export async function resolveBlueprintPreflight(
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
export function requireInstantiablePreflight(
	preflight: OsBlueprintPreflight,
): void {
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
