import type { WorkspaceRecoveryDrillResult } from "@tedix/api-contract/schemas/os-workspaces";
import { verifiedExternalAgent } from "./work-items-external-agent-session";
import { deleteWorkspaceWithDocuments } from "../../services/workspace-document-delete";
import { listOsCollaborationProposals } from "@tedix/db/queries/os-workspaces/collaboration";
import { listOsShareLinks } from "@tedix/db/queries/os-shares";
import { hasProviderInstallationForWorkspace } from "@tedix/db/queries/provider-installations";
import { updateOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import type { OsWorkspaceRow } from "@tedix/db/schema/os-workspaces";
import { requireOrgId } from "../org-scope";
import { assertRowDependentsClear } from "../row-dependents";
import { userHoldsPermission } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { resolveOsWorkspaceViewer } from "../../services/os-workspace-visibility";
import { mapWorkspace } from "./workspace-mappers";
import { purgeArchivedOsItems } from "../../services/os-archived-purge";
import {
	adminOs,
	authorOs,
	queryDb,
	requireWorkspace,
} from "./workspace-library-guards";
import { preferenceNamespace } from "./workspace-library-preferences";
import { requireWorkspaceRuntime } from "../../services/workspace-runtime";

export const archive = authorOs.workspaces.archive.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId, {
			ownerOnly: true,
		});
		await assertRowDependentsClear(
			context,
			{
				kind: "workspace",
				id: workspace.id,
				orgId: workspace.organizationId,
				noun: "workspace",
				action: "archived",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		const row = await updateOsWorkspace(
			queryDb(context),
			{
				organizationId: requireOrgId(context),
				workspaceId: input.workspaceId,
			},
			{ status: "archived" },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		}
		return { workspace: mapWorkspace(row) };
	},
);

export const restore = authorOs.workspaces.restore.handler(
	async ({ input, context }) => {
		await requireWorkspace(context, input.workspaceId, { ownerOnly: true });
		const row = await updateOsWorkspace(
			queryDb(context),
			{
				organizationId: requireOrgId(context),
				workspaceId: input.workspaceId,
			},
			{ status: "active" },
		);
		if (!row) {
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		}
		return { workspace: mapWorkspace(row) };
	},
);

/** Agent suggestions are the record of who changed what, so they outlive a delete. */
const WORKSPACE_REVIEW_HISTORY_MESSAGE =
	"Agents suggested changes to documents or apps in this workspace. Tedix keeps those suggestions as a record of who changed what, so this workspace can't be deleted. Keep it archived: it stays hidden from Workspaces.";

/**
 * A signed-in member without os:admin may delete only a private workspace they
 * own. Agents and service calls reach private workspaces only through their
 * owner, which `requireWorkspace` already enforces.
 */
async function requireDeleteAccess(
	context: BaseContext,
	workspace: OsWorkspaceRow,
) {
	if (context.authType !== "user") return;
	if (userHoldsPermission(context, "os:admin")) return;
	const { userIds } = await resolveOsWorkspaceViewer(context);
	if (
		workspace.visibility === "private" &&
		workspace.ownerUserId &&
		userIds.includes(workspace.ownerUserId)
	)
		return;
	throw createError(
		ErrorCodes.FORBIDDEN,
		"You can permanently delete only your own private workspaces. Ask an owner or admin to delete this one.",
	);
}

export const deleteWorkspace = authorOs.workspaces.delete.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId, {
			ownerOnly: true,
		});
		await requireDeleteAccess(context, workspace);
		if (workspace.status !== "archived") {
			throw createError(
				ErrorCodes.CONFLICT,
				"Archive this workspace before you delete it permanently.",
			);
		}
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		const refuseInstallation = () =>
			createError(
				ErrorCodes.CONFLICT,
				"A partner app installation uses this workspace. Move or remove the installation before deleting it. You can keep the workspace archived.",
			);
		if (await hasProviderInstallationForWorkspace(queryDb(context), scope)) {
			throw refuseInstallation();
		}
		const proposals = await listOsCollaborationProposals(
			queryDb(context),
			workspace.organizationId,
			{ workspaceId: workspace.id, limit: 1 },
		);
		if (proposals.length > 0) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				WORKSPACE_REVIEW_HISTORY_MESSAGE,
			);
		}
		const shares = await listOsShareLinks(queryDb(context), {
			organizationId: workspace.organizationId,
			resourceType: "workspace",
			resourceId: workspace.id,
		});
		if (shares.some((share) => share.revokedAt === null)) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"This workspace still has share links. Turn them off, then delete it.",
			);
		}
		await assertRowDependentsClear(
			context,
			{
				kind: "workspace",
				id: workspace.id,
				orgId: workspace.organizationId,
				noun: "workspace",
				action: "deleted",
			},
			input.acknowledgeDependents,
			queryDb(context),
		);
		let removed: boolean;
		try {
			removed = await deleteWorkspaceWithDocuments(
				queryDb(context),
				workspace,
				context.env.SKILL_ARTIFACTS,
				preferenceNamespace(workspace.organizationId),
			);
		} catch (error) {
			// An installation may have been attached after the preflight read.
			if (await hasProviderInstallationForWorkspace(queryDb(context), scope)) {
				throw refuseInstallation();
			}
			throw error;
		}
		if (!removed) {
			throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
		}
		return { deleted: true as const, name: workspace.name };
	},
);

export const purgeArchived = adminOs.workspaces.purgeArchived.handler(
	async ({ input, context }) =>
		purgeArchivedOsItems(context, input, {
			workspacePreferenceNamespace: preferenceNamespace(requireOrgId(context)),
		}),
);

export const previewArchivedCleanup =
	adminOs.workspaces.previewArchivedCleanup.handler(
		async ({ input, context }) =>
			purgeArchivedOsItems(
				context,
				{ ...input, dryRun: true },
				{
					workspacePreferenceNamespace: preferenceNamespace(
						requireOrgId(context),
					),
				},
			),
	);

export const rehearseStorageRecovery =
	authorOs.workspaces.rehearseStorageRecovery.handler(
		async ({ input, context }) => {
			const organizationId = requireOrgId(context);
			const agent = await verifiedExternalAgent(context, organizationId);
			if (!agent || agent.ownerBound) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Workspace recovery requires a machine agent session",
				);
			}
			const runtime = requireWorkspaceRuntime(context.env);
			return runtime.rehearseStorageRecovery(
				organizationId,
				agent.executor.id,
				input.drillId,
				input.phase,
			);
		},
	);
