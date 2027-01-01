import { call } from "@orpc/server";
import { isTenantGrantablePermission } from "@tedix/auth/rbac";
import {
	WorkspaceFileRequestSchema,
	type WorkspaceFileActionResult,
	type WorkspaceFileState,
} from "@tedix/api-contract/schemas/workspace-file-action";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import {
	OS_OUTPUT_BATCH_LIMIT,
	singleOutputResult,
} from "@tedix/api-contract/schemas/os-output-bulk";
import {
	OS_WORKSPACE_ICON_CONTENT_TYPES,
	OS_WORKSPACE_ICON_MAX_BYTES,
} from "@tedix/api-contract/schemas/os-workspaces";
import { readWorkspaceFileManifest } from "../lib/workspace-file-manifest";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import { createContext } from "../rpc/context";
import { createError, ErrorCodes } from "../rpc/orpc";
import {
	requireGadget,
	requireOutput,
	requireWorkspace,
} from "../rpc/routers/workspace-guards";
import { queryDb } from "../rpc/routers/workspace-request-context";
import { bytesToBase64 } from "../rpc/routers/tedi-email-payload";
import {
	openFieldsOfCopy,
	outputsDuplicate,
} from "../rpc/routers/os-output-content-writes";
import {
	outputsArchive,
	outputsMove,
	outputsNameRevision,
	outputsRename,
	outputsRestore,
} from "../rpc/routers/os-output-metadata";
import { applyOutputBatch } from "../rpc/routers/os-output-batch";
import {
	outputsDeleteFolder,
	outputsListFolders,
	outputsPreviewArchivedFolder,
	outputsPin,
	outputsRenameFolder,
	outputsSetFolder,
} from "../rpc/routers/os-output-folders";
import {
	osWorkspaceResourceProcedures,
	requireResource,
} from "../rpc/routers/os-workspace-resources";
import { queryWorkspaceResource } from "./workspace-resource-storage";
import {
	agrees,
	inverse,
	namedState,
	outputState,
} from "./workspace-file-action-state";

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

	if (action.kind === "outputZip") {
		if (request.phase !== "apply")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A ZIP download does not change files",
			);
		const { outputsDownloadZip } = await import("../rpc/routers/os-output-zip");
		const { download } = await call(
			outputsDownloadZip,
			{
				...action.selection,
				workspaceId: sourceId,
			},
			{ context },
		);
		const { pathname, search } = new URL(download);
		return {
			item: namedState({
				id: sourceId,
				workspaceId: sourceId,
				name: "ZIP download",
				status: "active",
			}),
			download: `/api${pathname}${search}`,
		};
	}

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
		return workspace;
	}
	const current = await requireBuild(workspaceId);
	const source =
		sourceId === workspaceId ? current : await requireBuild(sourceId);
	const destination =
		action.method === "move"
			? action.workspaceId === sourceId
				? source
				: await requireBuild(action.workspaceId)
			: undefined;
	const moveLabel = destination ? { destinationName: destination.name } : {};

	const rpc = { context };
	if (action.kind === "folderRestore") {
		const folder = { ...action.folder, workspaceId: sourceId };
		if (request.phase === "undo")
			throw createError(ErrorCodes.BAD_REQUEST, "A folder restore has no undo");
		if (request.phase === "prepare") {
			const count = new Set(folder.files.map(({ id }) => id)).size;
			const preview = await call(
				outputsPreviewArchivedFolder,
				{ workspaceId: sourceId, archiveId: folder.archiveId },
				rpc,
			);
			return {
				item: namedState({
					id: sourceId,
					workspaceId: sourceId,
					name: `${preview.folder.path} (${count} ${count === 1 ? "file" : "files"})`,
					status: "archived",
				}),
			};
		}
		const result = await call(outputsRestore, { folder }, rpc);
		if (!("applied" in result))
			throw new Error("Expected folder restore results");
		return {
			item: {
				...expected,
				id: sourceId,
				workspaceId: sourceId,
				name: expected?.name ?? "Archived folder",
				status: result.refused.length ? "archived" : "active",
			},
			batch: {
				applied: result.applied.map(({ output }) => outputState(output)),
				refused: result.refused,
			},
		};
	}
	if (action.kind === "folderArchive") {
		if (action.method === "restore") {
			const versions = new Map(
				action.files.map((file) => [file.id, file.updatedAt]),
			);
			const checked = await applyOutputBatch(
				[...versions.keys()],
				async (id) => {
					const row = await requireOutput(context, id, undefined, sourceId);
					if (row.status === "archived" && row.updatedAt !== versions.get(id))
						throw createError(
							ErrorCodes.CONFLICT,
							"This file changed after it was archived. Restore it from Files if it is still needed.",
						);
					return row.status === "archived" ? id : null;
				},
			);
			const outputIds = checked.applied.filter((id) => id !== null);
			const refused = checked.refused;
			for (
				let offset = 0;
				offset < outputIds.length;
				offset += OS_OUTPUT_BATCH_LIMIT
			) {
				const result = await call(
					outputsRestore,
					{
						outputIds: outputIds.slice(offset, offset + OS_OUTPUT_BATCH_LIMIT),
					},
					rpc,
				);
				if ("refused" in result) refused.push(...result.refused);
			}
			if (refused.length)
				throw createError(
					ErrorCodes.CONFLICT,
					`Could not restore ${refused.length} files. ${refused[0]!.message}`,
				);
			return { item: { ...expected!, status: "active" } };
		}
		const { path, expectedCount } = action.folder;
		const item = namedState({
			id: sourceId,
			workspaceId: sourceId,
			name: path,
			status: "active",
		});
		if (request.phase === "prepare") {
			const { fileCount } = await call(
				outputsListFolders,
				{ workspaceId: sourceId, path },
				rpc,
			);
			if (fileCount !== expectedCount)
				throw createError(
					ErrorCodes.CONFLICT,
					`The folder now has ${fileCount} active files. Review the new count before archiving.`,
				);
			return { item };
		}
		const result = await call(
			outputsArchive,
			{ folder: { workspaceId: sourceId, ...action.folder } },
			rpc,
		);
		if (!("applied" in result))
			throw new Error("Expected folder archive results");
		const applied = result.applied.map(({ output }) => outputState(output));
		const archived = { ...item, status: "archived" as const };
		const refused = result.refused.length;
		return {
			item: applied.length && !refused ? archived : item,
			batch: { applied, refused: result.refused },
			...(refused && {
				taskResultWarning: `${applied.length} archived; ${refused} ${refused === 1 ? "file stayed" : "files stayed"} in the folder. ${result.refused[0]!.message}`,
			}),
			...(applied.length && {
				undo: {
					action: {
						kind: "folderArchive",
						method: "restore",
						files: result.applied.map(({ output: { id, updatedAt } }) => ({
							id,
							updatedAt,
						})),
					},
					expected: archived,
				},
			}),
		};
	}
	if (action.kind === "outputBatch") {
		const outputIds = [...new Set(action.outputIds)];
		const item = namedState({
			id: sourceId,
			workspaceId: sourceId,
			name: `${outputIds.length} selected files`,
			status: "active",
		});
		if (request.phase === "prepare") return { item, ...moveLabel };
		if (request.phase === "undo")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Use file actions to reverse individual changes in a batch",
			);
		const result =
			action.method === "move"
				? await call(
						outputsMove,
						{ outputIds, workspaceId: action.workspaceId },
						rpc,
					)
				: action.method === "setFolder"
					? await call(
							outputsSetFolder,
							{ outputIds, folderPath: action.folderPath },
							rpc,
						)
					: action.method === "archive"
						? await call(outputsArchive, { outputIds }, rpc)
						: await call(outputsRestore, { outputIds }, rpc);
		if (!("applied" in result))
			throw new Error("Expected a batch of file results");
		return {
			item,
			batch: {
				applied: result.applied.map(({ output }) => outputState(output)),
				refused: result.refused,
			},
		};
	}
	if (action.kind === "workspace") {
		const workspace = await requireWorkspace(context, sourceId);
		const before = namedState({
			...workspace,
			workspaceId: workspace.id,
			status: "active",
		});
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
		if (request.phase === "prepare") return { item: before };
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
				fileData: bytesToBase64(new Uint8Array(await object.arrayBuffer())),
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
	if (action.kind === "folder") {
		const before = namedState({
			id: sourceId,
			workspaceId: sourceId,
			name: action.method === "rename" ? action.from : action.path,
			status: "active",
		});
		if (request.phase === "prepare") return { item: before };
		const { moved } =
			action.method === "rename"
				? await call(
						outputsRenameFolder,
						{ workspaceId: sourceId, from: action.from, to: action.to },
						rpc,
					)
				: await call(
						outputsDeleteFolder,
						{ workspaceId: sourceId, path: action.path },
						rpc,
					);
		return {
			item:
				action.method === "rename"
					? { ...before, name: action.to }
					: { ...before, status: "removed" },
			moved,
		};
	}
	if (action.kind === "chatFile") {
		const { chat, resourceId, versionOfOutputId } = action;
		if (!chat)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"That file is not attached to this chat",
			);
		const manifest = await readWorkspaceFileManifest(
			env,
			organizationId,
			sourceId,
			resourceId,
		);
		if (!manifest)
			throw createError(ErrorCodes.NOT_FOUND, "Chat attachment not found");
		const item = versionOfOutputId
			? outputState(
					await requireOutput(context, versionOfOutputId, undefined, sourceId),
				)
			: namedState({
					id: resourceId,
					workspaceId: sourceId,
					name: manifest.filename,
					status: "active",
				});
		if (request.phase === "prepare") return { item };
		if (
			versionOfOutputId &&
			expected &&
			item.revisionId !== expected.revisionId
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"The file changed since this action was recorded",
			);
		const { saveChatFile } = await import("../rpc/routers/os-workspace-files");
		await call(
			saveChatFile,
			{ workspaceId: sourceId, resourceId, chat, versionOfOutputId },
			rpc,
		);
		return {
			item: versionOfOutputId
				? outputState(
						await requireOutput(
							context,
							versionOfOutputId,
							undefined,
							sourceId,
						),
					)
				: item,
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
	if (request.phase === "prepare") {
		const openFields =
			action.kind === "output" && action.method === "duplicate"
				? await openFieldsOfCopy(context, id, action)
				: [];
		return {
			item: before,
			...moveLabel,
			...(openFields.length && { openFields }),
		};
	}

	let item: WorkspaceFileState;
	let openFields: string[] | undefined;
	let download: string | undefined;
	let commentCounts: WorkspaceFileActionResult["commentCounts"];
	switch (action.kind) {
		case "output": {
			const args = { outputId: id };
			switch (action.method) {
				case "nameRevision": {
					const { revision, name } = action;
					const namedVersion = await call(
						outputsNameRevision,
						{ ...args, revision, name },
						rpc,
					);
					return { item: before, namedVersion };
				}
				case "rename":
					item = outputState(
						(await call(outputsRename, { ...args, title: action.title }, rpc))
							.output,
					);
					break;
				case "archive":
					item = outputState(
						singleOutputResult(
							await call(
								outputsArchive,
								{
									...args,
									expectedRevisionId:
										request.phase === "undo"
											? (expected?.revisionId ?? undefined)
											: undefined,
									acknowledgeDependents:
										request.phase === "undo"
											? request.acknowledgeDependents
											: undefined,
								},
								rpc,
							),
						).output,
					);
					break;
				case "restore":
					item = outputState(
						singleOutputResult(await call(outputsRestore, args, rpc)).output,
					);
					break;
				case "move":
					item = outputState(
						singleOutputResult(
							await call(
								outputsMove,
								{ ...args, workspaceId: action.workspaceId },
								rpc,
							),
						).output,
					);
					break;
				case "duplicate": {
					const {
						title,
						fields,
						lookOutputId,
						savedAs,
						translation,
						yearCopy,
					} = action;
					const copy = await call(
						outputsDuplicate,
						{
							...args,
							title,
							fields,
							lookOutputId,
							savedAs,
							translation,
							yearCopy,
						},
						rpc,
					);
					item = outputState(copy.output);
					if (copy.openFields.length) openFields = copy.openFields;
					break;
				}
				case "draftAgenda": {
					const { outputsCreate } =
						await import("../rpc/routers/os-output-content-writes");
					const agenda = await call(
						outputsCreate,
						{
							kind: "document",
							title: action.title ?? "Next meeting agenda",
							workspaceId: sourceId,
							agendaFromDocumentId: id,
						},
						rpc,
					);
					item = outputState(agenda.output);
					break;
				}
				case "setFolder":
					item = outputState(
						singleOutputResult(
							await call(
								outputsSetFolder,
								{ ...args, folderPath: action.folderPath },
								rpc,
							),
						).output,
					);
					break;
				case "pin":
					item = outputState(
						(await call(outputsPin, { ...args, pinned: action.pinned }, rpc))
							.output,
					);
					break;
				case "delete": {
					const { osOutputLifecycleProcedures } =
						await import("../rpc/routers/os-resource-lifecycle");
					await call(osOutputLifecycleProcedures.delete, args, rpc);
					item = { ...before, status: "removed" };
					break;
				}
				case "export": {
					const { outputsExport } =
						await import("../rpc/routers/os-output-export");
					const file = await call(
						outputsExport,
						{
							...args,
							format: action.format,
							includeComments: action.includeComments,
							includeSuggestions: action.includeSuggestions,
							expectedWorkspaceId: sourceId,
						},
						rpc,
					);
					// The OS origin proxies `/api/*` with the person's session.
					download = `/api${new URL(file.url).pathname}`;
					commentCounts = file.commentCounts;
					item = before;
					break;
				}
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
					const row = await queryWorkspaceResource(
						queryDb(context),
						"restore",
						{
							...scope,
							resourceId: id,
							now: new Date().toISOString(),
						},
					);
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
	return {
		item,
		...(openFields && { openFields }),
		...(download ? { download } : {}),
		...(commentCounts ? { commentCounts } : {}),
		...(undo ? { undo: { action: undo, expected: item } } : {}),
	};
}
