import { WORKSPACE_TEDI_RESOURCE } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import {
	grantOsWorkspaceAccess,
	removeOsWorkspaceAutomaticAccess,
} from "@tedix/db/queries/os-collaborators/access-grants";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import {
	listOsWorkspaceIdsLinkingSkill,
	listOsWorkspaceSkillResources,
} from "@tedix/db/queries/os-workspaces/resources";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";

import { resolveOsWorkspacePrincipal } from "./os-workspace-visibility";
import { queryWorkspaceResource } from "./workspace-resource-storage";
import type { BaseContext } from "../rpc/orpc";

const LINK_NOTE = "Linked skill executor";
const TRANSFER_NOTE = "Linked skill ownership transfer";

type ExecutorRoleParams = {
	organizationId: string;
	workspaceId: string;
	tediId: string;
	note: string;
};

/** Share with an executor through the current builder's graph edge. */
export async function ensureWorkspaceTediRole(
	context: BaseContext,
	params: ExecutorRoleParams,
): Promise<boolean> {
	const principal = await resolveOsWorkspacePrincipal(context);
	if (!principal || context.organizationId !== params.organizationId)
		return false;
	return grantExecutorRole(context, params, principal);
}

/**
 * After a skill is unlinked: take back the access and the tedi link that
 * linking added, for each tedi no remaining linked skill runs on.
 */
export async function releaseWorkspaceSkillTediRoles(
	context: BaseContext,
	params: { organizationId: string; workspaceId: string; skillId: string },
) {
	const scope = {
		organizationId: params.organizationId,
		workspaceId: params.workspaceId,
	};
	const db = coreQueryDb(context.env);
	const [workspace, unlinked, remaining] = await Promise.all([
		getOsWorkspace(db, scope),
		getSkillEntry(context.db, params.skillId, params.organizationId),
		listOsWorkspaceSkillResources(db, scope),
	]);
	const tediId = unlinked?.tediId;
	if (!tediId || workspace?.defaultTediId === tediId) return;
	for (const resource of remaining) {
		const skill = await getSkillEntry(
			context.db,
			resource.providerResourceId,
			params.organizationId,
		);
		if (skill?.tediId === tediId) return;
	}
	await removeOsWorkspaceAutomaticAccess(db, {
		...scope,
		targetUserId: tediId,
		notes: [LINK_NOTE, TRANSFER_NOTE],
	});
	const link = await queryWorkspaceResource(db, "find", {
		...scope,
		...WORKSPACE_TEDI_RESOURCE,
		providerResourceId: tediId,
	});
	if (link?.status === "active")
		await queryWorkspaceResource(db, "remove", {
			...scope,
			resourceId: link.id,
			expectedUpdatedAt: link.updatedAt,
			now: new Date().toISOString(),
		});
}

/** Called only after skill-move authorization, before handing its schedule to the new executor. */
export async function transferWorkspaceSkillTediRoles(
	context: BaseContext,
	params: {
		organizationId: string;
		skillId: string;
		fromTediId: string | null;
		toTediId: string;
	},
) {
	for (const workspaceId of await listOsWorkspaceIdsLinkingSkill(
		context.db,
		params,
	)) {
		const input = {
			organizationId: params.organizationId,
			workspaceId,
			tediId: params.toTediId,
			note: TRANSFER_NOTE,
		};
		if (params.fromTediId)
			await grantExecutorRole(context, input, {
				actorKind: "tedi",
				actorId: params.fromTediId,
			});
		else await ensureWorkspaceTediRole(context, input);
	}
}

async function grantExecutorRole(
	context: BaseContext,
	params: ExecutorRoleParams,
	principal: { actorKind: "user" | "tedi"; actorId: string },
): Promise<boolean> {
	let sharerUserId = principal.actorId;
	const scope = {
		organizationId: params.organizationId,
		workspaceId: params.workspaceId,
	};
	const db = coreQueryDb(context.env);
	const [workspace, tedi] = await Promise.all([
		getOsWorkspace(db, scope),
		getTediByIdForOrganization(
			context.db,
			params.tediId,
			params.organizationId,
		),
	]);
	if (
		!workspace ||
		workspace.status !== "active" ||
		!tedi ||
		tedi.status !== "active"
	)
		return false;
	const { edges, collaborators } = await loadOsWorkspacePermissionRows(
		db,
		scope,
	);
	// A removed collaborator stays recorded; automatic linking must not restore its access.
	if (
		collaborators.some((row) => row.userId === tedi.id) ||
		edges.some((edge) => edge.targetUserId === tedi.id)
	)
		return false;
	if ((await readWorkspaceRuntimeRole(db, scope, principal)) !== "build")
		return false;
	if (
		principal.actorKind === "tedi" &&
		!edges.some((edge) => edge.targetUserId === principal.actorId)
	) {
		const source = await getTediByIdForOrganization(
			context.db,
			principal.actorId,
			params.organizationId,
		);
		// An inherited personal role depends on the owner's grant, not an absent tedi edge.
		if (source?.scope === "personal" && source.ownerUserId)
			sharerUserId = source.ownerUserId;
	}
	await grantOsWorkspaceAccess(db, {
		...scope,
		now: new Date().toISOString(),
		edges: [
			{
				kind: "tedi",
				targetUserId: tedi.id,
				targetEmail: null,
				targetName: tedi.displayName ?? tedi.name,
				sharerUserId,
				role: "build",
				note: params.note,
			},
		],
	});
	return true;
}
