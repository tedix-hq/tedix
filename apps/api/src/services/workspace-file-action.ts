import { call } from "@orpc/server";
import { isTenantGrantablePermission } from "@tedix/auth/rbac";
import {
	WorkspaceFileRequestSchema,
	type WorkspaceFileActionResult,
	type WorkspaceFileState,
	type WorkspaceFileUndo,
} from "@tedix/api-contract/schemas/workspace-file-action";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import {
	OS_WORKSPACE_ICON_CONTENT_TYPES,
	OS_WORKSPACE_ICON_MAX_BYTES,
} from "@tedix/api-contract/schemas/os-workspaces";
import { readWorkspaceFileManifest } from "../lib/workspace-files";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access";
import { createContext } from "../rpc/context";
import { createError, ErrorCodes } from "../rpc/orpc";
import {
	requireGadget,
	requireOutput,
	requireWorkspace,
} from "../rpc/routers/workspace-guards";
import { queryDb } from "../rpc/routers/workspace-request-context";
import { osOutputProcedures } from "../rpc/routers/os-workspace-outputs";
import {
	osWorkspaceResourceProcedures,
	requireResource,
} from "../rpc/routers/os-workspace-resources";
import { restoreOsWorkspaceResource } from "./workspace-resource-storage";

type Action = WorkspaceFileUndo["action"];

function outputState(row: {
	id: string;
	workspaceId: string | null;
	title: string;
	status: "active" | "archived";
	currentRevisionId: string | null;
}): WorkspaceFileState {
	if (!row.workspaceId)
		throw createError(ErrorCodes.NOT_FOUND, "File is not in a workspace");
	return {
		id: row.id,
		workspaceId: row.workspaceId,
		name: row.title,
		status: row.status,
		revisionId: row.currentRevisionId,
	};
}

function namedState(row: {
	id: string;
	workspaceId: string;
	name: string;
	status: WorkspaceFileState["status"];
	currentRevisionId?: string | null;
}): WorkspaceFileState {
	return {
		id: row.id,
		workspaceId: row.workspaceId,
		name: row.name,
		status: row.status,
		revisionId: row.currentRevisionId,
	};
}

function agrees(
	action: Action,
	current: WorkspaceFileState,
	expected: WorkspaceFileState,
) {
	if (
		current.id !== expected.id ||
		current.workspaceId !== expected.workspaceId
	)
		return false;
	switch (action.method) {
		case "rename":
			return (
				current.name === expected.name &&
				(action.kind !== "resource" || current.status === expected.status)
			);
		case "duplicate":
			return (
				current.revisionId === expected.revisionId &&
				current.status === expected.status
			);
		case "archive":
		case "restore":
		case "remove":
			return current.status === expected.status;
		case "move":
		case "setIcon":
			return true;
	}
}

function inverse(
	action: Action,
	before: WorkspaceFileState,
	after: WorkspaceFileState,
): Action | undefined {
	const { id } = after;
	switch (action.kind) {
		case "output":
			switch (action.method) {
				case "rename":
					return after.name === before.name
						? undefined
						: { kind: "output", method: "rename", id, title: before.name };
				case "archive":
				case "restore":
					return after.status === before.status
						? undefined
						: {
								kind: "output",
								method: before.status === "archived" ? "archive" : "restore",
								id,
							};
				case "move":
					return after.workspaceId === before.workspaceId
						? undefined
						: {
								kind: "output",
								method: "move",
								id,
								workspaceId: before.workspaceId,
							};
				case "duplicate":
					return { kind: "output", method: "archive", id };
			}
			break;
		case "app":
			if (action.method === "rename")
				return after.name === before.name
					? undefined
					: { kind: "app", method: "rename", id, name: before.name };
			return after.status === before.status
				? undefined
				: {
						kind: "app",
						method: before.status === "archived" ? "archive" : "restore",
						id,
					};
		case "workspace":
			return undefined;
		case "resource":
			if (action.method === "rename")
				return after.name === before.name
					? undefined
					: { kind: "resource", method: "rename", id, name: before.name };
			return after.status === before.status
				? undefined
				: {
						kind: "resource",
						method: before.status === "removed" ? "remove" : "restore",
						id,
					};
	}
}

export async function workspaceFileAction(
	env: CloudflareEnv,
	input: unknown,
): Promise<WorkspaceFileActionResult> {
	const request = WorkspaceFileRequestSchema.parse(input);
	const { organizationId, workspaceId, userId } = request;
	const action =
		request.phase === "undo" ? request.undo.action : request.action;
	const sourceId =
		request.phase === "undo" ? request.undo.expected.workspaceId : workspaceId;
	const expected =
		request.phase === "undo"
			? request.undo.expected
			: request.phase === "apply"
				? request.expected
				: undefined;
	const context = createContext(
		new Request("https://api.internal/workspace-file-action"),
		env,
	);
	const member = await getMemberByUserId(context.db, organizationId, userId);
	if (
		member?.status !== "active" ||
		member.kind === "external_agent" ||
		member.kind === "browser_agent"
	)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"An active person must send the turn",
		);
	context.organizationId = organizationId;
	context.authType = "user";
	context.user = {
		sub: userId,
		iss: "workspace-store",
		aud: "api.internal",
		iat: 0,
		exp: 0,
	};
	context.userRole = member.role;
	context.userPermissionOverrides = (member.customPermissions ?? []).filter(
		isTenantGrantablePermission,
	);
	context.workspaceFileSourceId = sourceId;
	if (request.phase === "apply") context.workspaceAgentTurnId = request.turnId;

	const actor = { actorKind: "user" as const, actorId: userId };
	async function requireBuild(id: string) {
		const workspace = await requireWorkspace(context, id);
		if (
			workspace.status !== "active" ||
			(await readWorkspaceRuntimeRole(
				context.db,
				{ organizationId, workspaceId: id },
				actor,
			)) !== "build"
		)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"Workspace not found or unavailable for changes",
			);
	}
	await requireBuild(workspaceId);
	if (sourceId !== workspaceId) await requireBuild(sourceId);
	if (action.method === "move" && action.workspaceId !== sourceId)
		await requireBuild(action.workspaceId);

	const rpc = { context };
	if (action.kind === "workspace") {
		const workspace = await requireWorkspace(context, sourceId);
		const before = namedState({
			...workspace,
			workspaceId: workspace.id,
			status: "active",
		});
		if (request.phase === "prepare") return { item: before };
		if (request.phase === "undo")
			throw createError(ErrorCodes.BAD_REQUEST, "The icon change has no undo");
		const manifest = await readWorkspaceFileManifest(
			env,
			organizationId,
			sourceId,
			action.resourceId,
		);
		const contentType = manifest?.mimeType;
		if (
			!manifest?.chatOnly ||
			!manifest.mimeValidated ||
			!OS_WORKSPACE_ICON_CONTENT_TYPES.some((type) => type === contentType)
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Attach a PNG, JPEG, WebP or SVG image to this chat to use as the icon",
			);
		if (manifest.size > OS_WORKSPACE_ICON_MAX_BYTES)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"The icon must be 1 MB or less",
			);
		const object = await env.SKILL_ARTIFACTS.get(
			workspaceFileKey(organizationId, sourceId, action.resourceId),
		);
		if (!object)
			throw createError(ErrorCodes.NOT_FOUND, "The attached image is missing");
		const { osWorkspacesContractRouter } =
			await import("../rpc/routers/os-workspaces");
		const { workspace: updated } = await call(
			osWorkspacesContractRouter.workspaces.setIcon,
			{
				workspaceId: sourceId,
				contentType:
					contentType as (typeof OS_WORKSPACE_ICON_CONTENT_TYPES)[number],
				fileData: new Uint8Array(await object.arrayBuffer()).toBase64(),
			},
			rpc,
		);
		return {
			item: namedState({
				...updated,
				workspaceId: updated.id,
				status: "active",
			}),
		};
	}
	const scope = { organizationId, workspaceId: sourceId };
	const { id } = action;
	const resource =
		action.kind === "resource"
			? await requireResource(context, sourceId, id)
			: undefined;
	const before = resource
		? namedState(resource)
		: action.kind === "app"
			? namedState(await requireGadget(context, sourceId, id))
			: outputState(await requireOutput(context, id));
	if (
		expected &&
		(!agrees(action, before, expected) ||
			(request.phase === "undo" && before.revisionId !== expected.revisionId))
	)
		throw createError(
			ErrorCodes.CONFLICT,
			"The item changed since this action was recorded",
		);
	if (request.phase === "prepare") return { item: before };

	let item: WorkspaceFileState;
	switch (action.kind) {
		case "output": {
			const args = { outputId: id };
			switch (action.method) {
				case "rename":
					item = outputState(
						(
							await call(
								osOutputProcedures.rename,
								{ ...args, title: action.title },
								rpc,
							)
						).output,
					);
					break;
				case "archive":
					item = outputState(
						(await call(osOutputProcedures.archive, args, rpc)).output,
					);
					break;
				case "restore":
					item = outputState(
						(await call(osOutputProcedures.restore, args, rpc)).output,
					);
					break;
				case "move":
					item = outputState(
						(
							await call(
								osOutputProcedures.move,
								{ ...args, workspaceId: action.workspaceId },
								rpc,
							)
						).output,
					);
					break;
				case "duplicate":
					item = outputState(
						(
							await call(
								osOutputProcedures.duplicate,
								{ ...args, title: action.title },
								rpc,
							)
						).output,
					);
					break;
			}
			break;
		}
		case "app": {
			const { osWorkspacesContractRouter } =
				await import("../rpc/routers/os-workspaces");
			const apps = osWorkspacesContractRouter.gadgets;
			const args = { workspaceId: sourceId, gadgetId: id };
			switch (action.method) {
				case "rename":
					item = namedState(
						(await call(apps.rename, { ...args, name: action.name }, rpc))
							.gadget,
					);
					break;
				case "archive":
					item = namedState((await call(apps.archive, args, rpc)).gadget);
					break;
				case "restore":
					item = namedState((await call(apps.restore, args, rpc)).gadget);
					break;
			}
			break;
		}
		case "resource": {
			if (!resource)
				throw createError(ErrorCodes.NOT_FOUND, "Workspace resource not found");
			const args = {
				workspaceId: sourceId,
				resourceId: id,
				expectedUpdatedAt: resource.updatedAt,
			};
			switch (action.method) {
				case "rename":
					item = namedState(
						(
							await call(
								osWorkspaceResourceProcedures.rename,
								{ ...args, name: action.name },
								rpc,
							)
						).resource,
					);
					break;
				case "remove":
					item = namedState(
						(await call(osWorkspaceResourceProcedures.remove, args, rpc))
							.resource,
					);
					break;
				case "restore": {
					const row = await restoreOsWorkspaceResource(queryDb(context), {
						...scope,
						resourceId: id,
						now: new Date().toISOString(),
					});
					if (!row)
						throw createError(
							ErrorCodes.CONFLICT,
							"The resource is no longer removed",
						);
					return { item: namedState(row) };
				}
			}
			break;
		}
	}
	const undo =
		request.phase === "apply" ? inverse(action, before, item) : undefined;
	return { item, ...(undo ? { undo: { action: undo, expected: item } } : {}) };
}
