/**
 * Role Templates Router (reusable role primitive)
 *
 * A config-driven role template provisions the four ingredients a tedi's role
 * is otherwise hand-assembled from — persona (SOUL), standing objectives,
 * app-assignment tags, and capability profile — as one unit.
 *
 * REST Endpoints:
 * POST /role-templates        - Create an org-scoped role template
 * GET  /role-templates        - List org + platform-wide templates
 * POST /role-templates/apply  - Apply a template onto an existing tedi
 * PATCH /role-templates/{id}  - Edit an org-scoped template
 * POST /role-templates/{id}/archive | /restore - Retire or revive one
 *
 * `apply` reuses the canonical writers (updateTedi + createObjective) via the
 * `applyRoleTemplate` query. It does NOT run managed app-assignment reconcile —
 * setting `tedis.tags` is the trigger, and reconcile runs separately.
 */

import { osAudit } from "../os-audit";
import { ROLE_TEMPLATES_AUDIT } from "../settings-audit";
import { implement } from "@orpc/server";
import { roleTemplatesContract } from "@tedix/api-contract/contracts/role-templates";
import { applyRoleTemplate } from "@tedix/db/queries/role-templates/apply";
import {
	archiveRoleTemplate,
	copyPlatformRoleTemplate,
	createRoleTemplate,
	getRoleTemplateByIdForOrganization,
	getRoleTemplateByKey,
	listRoleTemplates,
	restoreRoleTemplate,
	updateRoleTemplate,
} from "@tedix/db/queries/role-templates/crud";
import { RoleTemplateError } from "@tedix/db/queries/role-templates/types";
import { toJsonRecord } from "@tedix/db/utils/json";
import { requireOrgId, requireOrgIdOrInput } from "../org-scope";
import { AUTHZ } from "../orpc-authorization";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	skipOutputValidation,
} from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { hasEarnedDelegationGovernanceAuthority } from "./earned-delegation-access";

const roleTemplatesOs = implement(
	roleTemplatesContract,
).$context<BaseContext>();
const authOs = roleTemplatesOs
	.use(withAuth)
	.use(osAudit(ROLE_TEMPLATES_AUDIT, roleTemplatesContract));

/** Map a typed `RoleTemplateError` from the query layer onto an oRPC error. */
function rethrowRoleTemplateError(error: unknown): never {
	if (error instanceof RoleTemplateError) {
		if (error.reason === "tedi_out_of_scope") {
			throw createError(ErrorCodes.FORBIDDEN, error.message);
		}
		if (error.reason === "template_not_found") {
			throw createError(ErrorCodes.NOT_FOUND, error.message);
		}
		throw createError(ErrorCodes.BAD_REQUEST, error.message);
	}
	throw error;
}

const createProcedure = authOs.create
	.use(AUTHZ.delegationGovern)
	.handler(async ({ input, context }) => {
		if (!hasEarnedDelegationGovernanceAuthority(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Creating a role template requires earned-delegation governance authority",
			);
		}
		const orgId = requireOrgIdOrInput(context, input.organizationId);

		const existing = await getRoleTemplateByKey(context.db, {
			key: input.key,
			orgId,
		});
		if (existing) {
			throw createError(
				ErrorCodes.CONFLICT,
				`Role template "${input.key}" already exists in this organization`,
			);
		}

		return createRoleTemplate(context.db, {
			orgId,
			key: input.key,
			name: input.name,
			description: input.description,
			persona: input.persona,
			standingObjectives: input.standingObjectives,
			tags: input.tags,
			capabilityProfile: input.capabilityProfile,
			cronTemplateNames: input.cronTemplateNames,
			metadata:
				input.metadata === undefined ? undefined : toJsonRecord(input.metadata),
			createdAt: new Date().toISOString(),
		});
	});

/**
 * Shared guard for update/archive/restore: governance authority, caller org,
 * and the target must be an org-owned template of that org. Platform-wide
 * (org null) templates stay read-only; other orgs' templates look absent.
 */
async function requireEditableTemplate(
	context: BaseContext,
	id: string,
	organizationId: string | undefined,
	verb: string,
): Promise<string> {
	if (!hasEarnedDelegationGovernanceAuthority(context)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			`${verb} a role template requires earned-delegation governance authority`,
		);
	}
	const orgId = requireOrgIdOrInput(context, organizationId);
	const template = await getRoleTemplateByIdForOrganization(
		context.db,
		id,
		orgId,
	);
	if (!template) {
		throw createError(ErrorCodes.NOT_FOUND, "Role template not found");
	}
	if (template.orgId === null) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Platform role templates are read-only; copy one into your organization first",
		);
	}
	return orgId;
}

const updateProcedure = authOs.update
	.use(AUTHZ.delegationGovern)
	.handler(async ({ input, context }) => {
		const orgId = await requireEditableTemplate(
			context,
			input.id,
			input.organizationId,
			"Updating",
		);
		const updated = await updateRoleTemplate(context.db, {
			id: input.id,
			orgId,
			name: input.name,
			description: input.description,
			persona: input.persona,
			standingObjectives: input.standingObjectives,
			tags: input.tags,
			capabilityProfile: input.capabilityProfile,
			cronTemplateNames: input.cronTemplateNames,
			metadata:
				input.metadata === undefined ? undefined : toJsonRecord(input.metadata),
			updatedAt: new Date().toISOString(),
		});
		if (!updated) {
			throw createError(ErrorCodes.NOT_FOUND, "Role template not found");
		}
		return updated;
	});

const archiveProcedure = authOs.archive
	.use(AUTHZ.delegationGovern)
	.handler(async ({ input, context }) => {
		const orgId = await requireEditableTemplate(
			context,
			input.id,
			input.organizationId,
			"Archiving",
		);
		const archived = await archiveRoleTemplate(
			context.db,
			input.id,
			new Date().toISOString(),
			orgId,
		);
		if (!archived) {
			throw createError(ErrorCodes.NOT_FOUND, "Role template not found");
		}
		return archived;
	});

const restoreProcedure = authOs.restore
	.use(AUTHZ.delegationGovern)
	.handler(async ({ input, context }) => {
		const orgId = await requireEditableTemplate(
			context,
			input.id,
			input.organizationId,
			"Restoring",
		);
		const restored = await restoreRoleTemplate(context.db, {
			id: input.id,
			orgId,
		});
		if (!restored) {
			throw createError(ErrorCodes.NOT_FOUND, "Role template not found");
		}
		return restored;
	});

const listProcedure = authOs.list
	.use(AUTHZ.tedisRead)
	.handler(async ({ input, context }) => {
		const orgId = requireOrgIdOrInput(context, input?.organizationId);
		const limit = input?.limit ?? 50;
		const offset = input?.offset ?? 0;
		const { data, total } = await listRoleTemplates(context.db, {
			orgId,
			includeArchived: input?.includeArchived,
			limit,
			offset,
		});
		return {
			data,
			pagination: { limit, offset, total, hasMore: offset + limit < total },
		};
	});

const copyPlatformProcedure = authOs.copyPlatform
	.use(AUTHZ.delegationGovern)
	.handler(async ({ input, context }) => {
		if (
			context.authType !== "user" ||
			(context.userRole !== "owner" && context.userRole !== "admin")
		) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Copying a role template requires an organization owner or admin",
			);
		}
		const orgId = requireOrgId(context);
		if (input.organizationId && input.organizationId !== orgId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Organization access denied for this resource",
			);
		}
		const result = await copyPlatformRoleTemplate(context.db, {
			sourceId: input.sourceTemplateId,
			orgId,
		});
		if (!result) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The platform template is unavailable or an organization template already exists",
			);
		}
		return result;
	});

const applyProcedure = authOs.apply
	.use(AUTHZ.delegationGovern)
	.handler(async ({ input, context }) => {
		if (!hasEarnedDelegationGovernanceAuthority(context)) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Applying a role template requires earned-delegation governance authority",
			);
		}
		const orgId = requireOrgIdOrInput(context, input.organizationId);
		try {
			return await applyRoleTemplate(context.db, {
				tediId: input.tediId,
				templateKey: input.templateKey,
				orgId,
			});
		} catch (error) {
			rethrowRoleTemplateError(error);
		}
	});

export const roleTemplatesContractRouter = roleTemplatesOs.router({
	create: createProcedure,
	update: updateProcedure,
	archive: archiveProcedure,
	restore: restoreProcedure,
	list: skipOutputValidation(listProcedure),
	copyPlatform: skipOutputValidation(copyPlatformProcedure),
	apply: applyProcedure,
});
