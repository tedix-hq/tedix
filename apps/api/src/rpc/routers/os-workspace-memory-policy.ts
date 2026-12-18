import {
	MEMORY_POLICY_DEFAULTS,
	MemoryPolicyOverridesSchema,
	type MemoryPolicyLayer,
	type MemoryPolicyRevision,
	type MemoryPolicyView,
} from "@tedix/api-contract/schemas/memory-policy";
import {
	memoryPolicyProblem,
	resolveMemoryPolicy,
	sanitizeMemoryPolicyOverrides,
} from "@tedix/api-contract/utils/memory-policy";
import {
	appendMemoryPolicyRevision,
	getMemoryPolicyRevision,
	listMemoryPolicyRevisions,
	type MemoryPolicyScopeParams,
} from "@tedix/db/queries/memory-policy";
import { getTediById } from "@tedix/db/queries/tedi-reads";
import type { MemoryPolicyRevisionRow } from "@tedix/db/schema/memory-policy";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { isActiveOwnerOrAdmin } from "../org-membership";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { authorOs, queryDb, readOs } from "./workspace-library-guards";

type Target = { workspaceId: string; tediId?: string };

/**
 * Only a signed-in person changes how a workspace learns. Agents, browser
 * seats and external principals can read the policy through the runtime but
 * never edit it.
 */
function requirePerson(context: BaseContext) {
	if (
		context.authType !== "user" ||
		context.browserAgentSeat ||
		context.externalAgentPrincipalId
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Memory policy requires a signed-in person.",
		);
}

async function policyAccess(context: BaseContext, target: Target) {
	requirePerson(context);
	const access = await requireWorkspaceCollaboratorAccess(
		context,
		target.workspaceId,
		"app.chat",
	);
	const organizationId = requireOrgId(context);
	if (access.workspace.organizationId !== organizationId)
		throw createError(ErrorCodes.FORBIDDEN, "Workspace not in organization.");
	const tedi = target.tediId
		? await getTediById(context.db, target.tediId)
		: undefined;
	if (target.tediId && tedi?.organizationId !== organizationId)
		throw createError(ErrorCodes.NOT_FOUND, "Tedi not found.");
	const orgAdmin = await isActiveOwnerOrAdmin(
		context,
		organizationId,
		access.callerId,
	);
	const scopes: Array<MemoryPolicyScopeParams & { canEdit: boolean }> = [
		{
			organizationId,
			scopeKind: "organization",
			scopeId: organizationId,
			canEdit: orgAdmin,
		},
		{
			organizationId,
			scopeKind: "workspace",
			scopeId: access.workspace.id,
			canEdit: access.canAdminister,
		},
		...(tedi
			? [
					{
						organizationId,
						scopeKind: "tedi" as const,
						scopeId: tedi.id,
						canEdit: orgAdmin || tedi.ownerUserId === access.callerId,
					},
				]
			: []),
	];
	return { scopes, callerId: access.callerId };
}

function revisionView(row: MemoryPolicyRevisionRow): MemoryPolicyRevision {
	return {
		revisionId: row.id,
		revision: row.revision,
		overrides: sanitizeMemoryPolicyOverrides(row.overrides),
		changeSummary: row.changeSummary,
		rollbackOfRevisionId: row.rollbackOfRevisionId,
		createdBy: row.createdBy,
		createdAt: row.createdAt,
	};
}

export const readMemoryPolicy = readOs.workspaces.readMemoryPolicy.handler(
	async ({ context, input }): Promise<MemoryPolicyView> => {
		const { scopes } = await policyAccess(context, input);
		const db = queryDb(context);
		const layers = await Promise.all(
			scopes.map(async (scope) => {
				const history = await listMemoryPolicyRevisions(db, scope);
				const head = history[0];
				return {
					layer: scope.scopeKind,
					scopeId: scope.scopeId,
					revision: head?.revision ?? 0,
					overrides: head ? sanitizeMemoryPolicyOverrides(head.overrides) : {},
					canEdit: scope.canEdit,
					history: history.map(revisionView),
				};
			}),
		);
		const { policy, sources } = resolveMemoryPolicy(layers);
		return {
			defaults: MEMORY_POLICY_DEFAULTS,
			effective: policy,
			sources,
			layers,
		};
	},
);

async function saveLayer(
	context: BaseContext,
	input: Target & { layer: MemoryPolicyLayer; expectedRevision: number },
	change: {
		overrides: unknown;
		changeSummary: string | null;
		rollbackOfRevisionId: string | null;
	},
) {
	const { scopes, callerId } = await policyAccess(context, input);
	const scope = scopes.find((entry) => entry.scopeKind === input.layer);
	if (!scope)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Choose a tedi to change its memory preferences.",
		);
	if (!scope.canEdit)
		throw createError(
			ErrorCodes.FORBIDDEN,
			{
				organization:
					"Only an organization owner or admin can change the organization's memory policy.",
				workspace:
					"Only the workspace owner or an organization admin can change this workspace's memory policy.",
				tedi: "Only the tedi's owner or an organization admin can change its memory preferences.",
			}[input.layer],
		);
	const parsed = MemoryPolicyOverridesSchema.safeParse(change.overrides);
	if (!parsed.success)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A memory policy value is outside what the platform allows.",
		);
	const db = queryDb(context);
	const [current] = await listMemoryPolicyRevisions(db, { ...scope, limit: 1 });
	if ((current?.revision ?? 0) !== input.expectedRevision)
		throw createError(
			ErrorCodes.CONFLICT,
			"Someone changed this memory policy. Reload it before saving.",
		);
	// Check the chain this layer resolves in: a tedi's preferences apply in
	// any workspace, so they are checked against the organization alone.
	const chain = await Promise.all(
		scopes
			.filter(
				(entry) =>
					entry !== scope &&
					(entry.scopeKind === "organization" ||
						(entry.scopeKind === "workspace" && input.layer !== "tedi")),
			)
			.map(async (entry) => ({
				layer: entry.scopeKind,
				overrides:
					(await listMemoryPolicyRevisions(db, { ...entry, limit: 1 }))[0]
						?.overrides ?? {},
			})),
	);
	const problem = memoryPolicyProblem([
		...chain,
		{ layer: input.layer, overrides: parsed.data },
	]);
	if (problem) throw createError(ErrorCodes.BAD_REQUEST, problem);
	const saved = await appendMemoryPolicyRevision(db, {
		...scope,
		revision: input.expectedRevision + 1,
		overrides: parsed.data,
		changeSummary: change.changeSummary,
		rollbackOfRevisionId: change.rollbackOfRevisionId,
		createdBy: callerId,
		now: new Date().toISOString(),
	});
	if (!saved)
		throw createError(
			ErrorCodes.CONFLICT,
			"Someone changed this memory policy. Reload it before saving.",
		);
	return {
		layer: input.layer,
		scopeId: saved.scopeId,
		revisionId: saved.id,
		revision: saved.revision,
	};
}

export const saveMemoryPolicy = authorOs.workspaces.saveMemoryPolicy.handler(
	({ context, input }) =>
		saveLayer(context, input, {
			overrides: input.overrides,
			changeSummary: input.changeSummary || null,
			rollbackOfRevisionId: null,
		}),
);

export const rollbackMemoryPolicy =
	authorOs.workspaces.rollbackMemoryPolicy.handler(
		async ({ context, input }) => {
			const { scopes } = await policyAccess(context, input);
			const scope = scopes.find((entry) => entry.scopeKind === input.layer);
			const target = scope
				? await getMemoryPolicyRevision(queryDb(context), {
						...scope,
						revisionId: input.revisionId,
					})
				: undefined;
			if (!target)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"That memory policy revision is not part of this layer.",
				);
			return saveLayer(context, input, {
				overrides: sanitizeMemoryPolicyOverrides(target.overrides),
				changeSummary: `Restored revision ${target.revision}.`,
				rollbackOfRevisionId: target.id,
			});
		},
	);

export const osWorkspaceMemoryPolicyProcedures = {
	readMemoryPolicy,
	saveMemoryPolicy,
	rollbackMemoryPolicy,
};
