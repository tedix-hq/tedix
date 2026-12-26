import type {
	WorkspaceBrief,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import type { listOsWorkApps } from "@tedix/db/queries/os-workspaces/work-apps";
import { requireWorkspaceCollaboratorAccess } from "../../services/workspace-collaborator-access";
import { getRequestOrganizationMembership } from "../org-membership";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { isPersonInTedix } from "../orpc-authorization";
import { requireWorkspace } from "./workspace-guards";
import { mapGadget, mapGadgetRevision } from "./workspace-mappers";

export async function requireChangeRecordsAccess(
	context: BaseContext,
	workspaceId: string,
) {
	const workspace = await requireWorkspace(context, workspaceId);
	const subject =
		context.authType === "user" ? context.user?.sub : context.descopeUserId;
	const membership = subject
		? await getRequestOrganizationMembership(
				context,
				workspace.organizationId,
				subject,
			)
		: null;
	if (membership?.status !== "active")
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Active workspace membership required",
		);
	return {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
	};
}

export async function briefAccess(context: BaseContext, workspaceId: string) {
	if (!isPersonInTedix(context))
		throw createError(
			ErrorCodes.FORBIDDEN,
			"A person opens the workspace brief in Tedix OS.",
		);
	const { workspace, callerId } = await requireWorkspaceCollaboratorAccess(
		context,
		workspaceId,
		"app.chat",
	);
	const organizationId = requireOrgId(context);
	if (workspace.organizationId !== organizationId)
		throw createError(ErrorCodes.FORBIDDEN, "Workspace not in organization.");
	const scope = { organizationId, workspaceId: workspace.id };
	const runtime = (
		context.env as unknown as {
			WORKSPACE_RUNTIME?: {
				readBrief(
					scope: {
						organizationId: string;
						workspaceId: string;
					},
					userId: string,
				): Promise<WorkspaceBrief>;
				setMemoryMode(
					scope: { organizationId: string; workspaceId: string },
					userId: string,
					mode: WorkspaceMemoryMode,
				): Promise<{ mode: WorkspaceMemoryMode } | null>;
				reviewBriefMemory(
					scope: { organizationId: string; workspaceId: string },
					revisionId: string,
					decision: "approve" | "reject",
					userId: string,
				): Promise<{ reviewed: boolean }>;
			};
		}
	).WORKSPACE_RUNTIME;
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Workspace runtime unavailable.",
		);
	return { runtime, scope, callerId };
}

export async function requireFileActionUndoAccess(
	context: BaseContext,
	workspaceId: string,
) {
	const userId = isPersonInTedix(context) ? context.user?.sub : undefined;
	if (!userId)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only a person can undo a chat file action",
		);
	const workspace = await requireWorkspace(context, workspaceId);
	const scope = {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
	};
	await requireWorkspaceCollaboratorAccess(
		context,
		workspace.id,
		"files.write",
	);
	return { scope, userId };
}

export function projectWorkAppsPage(
	rows: Awaited<ReturnType<typeof listOsWorkApps>>,
	limit: number,
) {
	return {
		items: rows.slice(0, limit).map((row) => ({
			gadget: mapGadget(row.gadget),
			currentRevision: mapGadgetRevision(row.revision),
		})),
		truncated: rows.length > limit,
	};
}
