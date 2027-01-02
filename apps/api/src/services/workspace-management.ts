import { createRouterClient, ORPCError } from "@orpc/server";
import {
	type ManagedWorkspace,
	type WorkspaceManagementAction,
	WorkspaceManagementRequestSchema,
	type WorkspaceManagementResult,
	type WorkspaceManagementValue,
} from "@tedix/api-contract/schemas/workspace-management";
import type { OsWorkspace } from "@tedix/api-contract/schemas/os-workspaces";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { loadOsWorkspacePermissionRows } from "@tedix/db/queries/os-collaborators/permission-graph";
import {
	getOsWorkspaceProject,
	listOsWorkspaceLinkedWorkProjects,
} from "@tedix/db/queries/os-workspaces/projects";
import { CLIENT_ERROR_CODES, createError, ErrorCodes } from "../rpc/orpc";
import { queryDb } from "../rpc/routers/workspace-request-context";
import { workspaceSenderContext } from "./workspace-sender";

const LIST_LIMIT = 50;

/**
 * Create, rename, mark, archive, delete and link the sender's workspaces through the
 * procedures behind the same controls in Tedix OS, so their current access,
 * name rules and audit events apply. Called only by the dedicated
 * WorkerEntrypoint; the store asserts who sent the turn.
 */
export async function manageWorkspace(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceManagementResult> {
	const request = WorkspaceManagementRequestSchema.parse(input);
	try {
		return { status: "ok", value: await run(env, request) };
	} catch (error) {
		// Every client error here is raised before the write it refuses.
		if (error instanceof ORPCError && CLIENT_ERROR_CODES.has(error.code))
			return { status: "refused", message: error.message };
		throw error;
	}
}

async function run(
	env: CloudflareEnv,
	request: {
		organizationId: string;
		workspaceId: string;
		userId: string;
		turnId: string;
		action: WorkspaceManagementAction;
	},
): Promise<WorkspaceManagementValue> {
	const { action, organizationId, userId } = request;
	const { context, workspace: current } = await workspaceSenderContext(
		env,
		request,
		"workspace-management",
	);
	const db = queryDb(context);
	const permissions = await loadOsWorkspacePermissionRows(db, {
		organizationId,
		workspaceId: current.id,
		collaborators: false,
	});
	// Others can read this chat, so it never names the sender's private workspaces.
	const readByOthers = !workspaceOnlyOpenableBy({
		userId,
		workspace: current,
		edges: permissions.edges,
		links: permissions.links,
	});
	const { osWorkspacesContractRouter } =
		await import("../rpc/routers/os-workspaces");
	// A client, not `call`: the audit log finds its rule by procedure path.
	const os = createRouterClient(osWorkspacesContractRouter, { context });
	const hidden = (row: Pick<OsWorkspace, "id" | "visibility">) =>
		readByOthers && row.visibility === "private" && row.id !== current.id;
	const managed = (row: OsWorkspace): ManagedWorkspace => ({
		id: row.id,
		name: row.name,
		description: row.description,
		visibility: row.visibility,
		status: row.status,
		current: row.id === current.id,
	});

	if (action.method === "list") {
		const [page, preferences] = await Promise.all([
			os.workspaces.list({
				status: action.status,
				search: action.search,
				limit: LIST_LIMIT,
				offset: action.offset,
			}),
			readByOthers ? null : os.workspacePreferences.list({}),
		]);
		const favorites = new Set(
			preferences?.items
				.filter((item) => item.favorite)
				.map((item) => item.workspaceId),
		);
		return {
			workspaces: page.items
				.filter((row) => !hidden(row))
				.map((row) => ({
					...managed(row),
					...(preferences ? { favorite: favorites.has(row.id) } : {}),
				})),
			nextOffset: page.truncated ? action.offset + LIST_LIMIT : null,
		};
	}
	if (action.method === "create") {
		if (readByOthers && action.visibility === "private")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Other people can open this chat. Create a private workspace from a private chat or with Create workspace in Tedix OS.",
			);
		const { workspace } = await os.workspaces.create({
			name: action.name,
			...(action.description ? { description: action.description } : {}),
			visibility: action.visibility,
		});
		return { workspace: managed(workspace) };
	}

	const { workspaceId } = action;
	const { workspace: target } = await os.workspaces.get({ workspaceId });
	if (hidden(target))
		throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	switch (action.method) {
		case "get":
			return { workspace: managed(target) };
		case "update": {
			const { workspace } = await os.workspaces.update({
				workspaceId,
				...(action.name !== undefined ? { name: action.name } : {}),
				...(action.description !== undefined
					? { description: action.description || null }
					: {}),
				...(action.visibility ? { visibility: action.visibility } : {}),
			});
			if (action.visibility !== "private")
				return { workspace: managed(workspace) };
			// People invited by name and open links keep their access.
			const access =
				workspaceId === current.id
					? permissions
					: await loadOsWorkspacePermissionRows(db, {
							organizationId,
							workspaceId,
							collaborators: false,
						});
			return {
				workspace: managed(workspace),
				onlyYou: workspaceOnlyOpenableBy({
					userId,
					workspace,
					edges: access.edges,
					links: access.links,
				}),
			};
		}
		case "setFavorite": {
			const { preference } = await os.workspacePreferences.setFavorite({
				workspaceId,
				favorite: action.favorite,
			});
			return { workspaceId, favorite: preference.favorite };
		}
		case "archive": {
			if (target.id === current.id)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"This chat is in that workspace, so it cannot archive it. The person can use Archive in the workspace's menu.",
				);
			const { workspace } = await os.workspaces.archive({ workspaceId });
			return { workspace: managed(workspace) };
		}
		case "restore": {
			const { workspace } = await os.workspaces.restore({ workspaceId });
			return { workspace: managed(workspace) };
		}
		case "delete": {
			await os.workspaces.delete({
				workspaceId,
				acknowledgeDependents: action.acknowledgeDependents,
			});
			return { workspaceId, name: target.name, deleted: true };
		}
		case "listProjects": {
			// The procedure checks Work access; its rows can lag a fresh link.
			await os.work.listProjects({ workspaceId, limit: 1 });
			const projects = await listOsWorkspaceLinkedWorkProjects(db, {
				organizationId,
				workspaceId,
			});
			return {
				workspaceId,
				projects: projects.map(({ id, name }) => ({ id, name })),
			};
		}
		case "linkProject": {
			const { projectId } = action;
			await os.work.attachProject({ workspaceId, projectId });
			return { workspaceId, projectId, linked: true };
		}
		case "unlinkProject": {
			const { projectId } = action;
			const link = await getOsWorkspaceProject(db, {
				organizationId,
				workspaceId,
				projectId,
			});
			if (link?.status !== "active")
				throw createError(
					ErrorCodes.NOT_FOUND,
					"That project is not linked to this workspace.",
				);
			await os.work.removeProject({
				workspaceId,
				projectId,
				expectedUpdatedAt: link.updatedAt,
			});
			return { workspaceId, projectId, linked: false };
		}
	}
}
