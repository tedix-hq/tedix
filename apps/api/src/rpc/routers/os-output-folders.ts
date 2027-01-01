import { implement } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import { OS_OUTPUT_FOLDER_PATH_MAX_LENGTH } from "@tedix/api-contract/utils/os-output-limits";
import {
	deleteOsOutputFolder,
	renameOsOutputFolder,
	updateOsOutput,
} from "../../services/workspace-output-storage-writes";
import { listOsOutputFolders } from "../../services/workspace-output-storage-reads";
import { mapOsOutputRow } from "../../services/os-output-library";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import { outputMetadataActivity, queryDb } from "./workspace-request-context";
import {
	OS_OUTPUT_NOT_FOUND_MESSAGE,
	requireOutput,
	requireWorkspace,
} from "./workspace-guards";
import {
	moveOsShareFolderLinks,
	revokeOsShareFolderLinks,
} from "@tedix/db/queries/os-shares";
import { listWorkspaceOutputLocations } from "@tedix/db/queries/workspace-feed/read";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import { requireOrgId } from "../org-scope";
import { getWorkspaceOutputRuntime } from "../../services/workspace-output-storage-runtime";
import { assertOsWorkspaceChildVisible } from "../../services/os-workspace-visibility";
import { mapOutputBatches, outputRefusal } from "./os-output-batch";
import { canReadDerivedRevision } from "./os-output-access";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const readOs = authed.use(AUTHZ.osRead);
const authorOs = authed.use(AUTHZ.osAuthor);

export const outputsPin = authorOs.outputs.pin.handler(
	async ({ input, context }) => {
		const output = await requireOutput(context, input.outputId);
		const row = await updateOsOutput(
			queryDb(context),
			{
				organizationId: output.organizationId,
				workspaceId: context.workspaceFileSourceId,
				outputId: output.id,
			},
			{ pinnedAt: input.pinned ? new Date().toISOString() : null },
		);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		return { output: mapOsOutputRow(row) };
	},
);

export const outputsSetFolder = authorOs.outputs.setFolder.handler(
	async ({ input, context }) => {
		if (input.outputIds)
			return setOutputFolders(context, input.outputIds, input.folderPath);
		const output = await requireOutput(context, input.outputId!);
		const row = await updateOsOutput(
			queryDb(context),
			{
				organizationId: output.organizationId,
				workspaceId: context.workspaceFileSourceId,
				outputId: output.id,
			},
			{ folderPath: input.folderPath },
			{ activity: outputMetadataActivity(context) },
		);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		return { output: mapOsOutputRow(row) };
	},
);

async function setOutputFolders(
	context: BaseContext,
	outputIds: string[],
	folderPath: string | null,
) {
	const db = queryDb(context);
	const organizationId = requireOrgId(context);
	const source = context.workspaceFileSourceId;
	const ids = [...new Set(outputIds)];
	const locations = await listWorkspaceOutputLocations(db, {
		organizationId,
		outputIds: ids,
	});
	const byWorkspace = new Map<string, string[]>();
	const located = new Set<string>();
	const missing = () =>
		createError(ErrorCodes.NOT_FOUND, OS_OUTPUT_NOT_FOUND_MESSAGE);
	for (const { outputId, workspaceId } of locations) {
		if (!workspaceId || (source && workspaceId !== source)) continue;
		const files = byWorkspace.get(workspaceId) ?? [];
		files.push(outputId);
		byWorkspace.set(workspaceId, files);
		located.add(outputId);
	}
	const workspaces = await mapOutputBatches(
		[...byWorkspace.keys()],
		async (workspaceId) => {
			const files = byWorkspace.get(workspaceId)!;
			try {
				await assertOsWorkspaceChildVisible(
					context,
					organizationId,
					workspaceId,
					OS_OUTPUT_NOT_FOUND_MESSAGE,
				);
				const { rows, moving } = await getWorkspaceOutputRuntime().outputQuery(
					{ organizationId, workspaceId },
					{
						op: "setFolders",
						outputIds: files,
						folderPath,
						activity: outputMetadataActivity(context),
					},
				);
				const changed = new Set(rows.map((row) => row.id));
				const inTransfer = new Set(moving);
				return {
					applied: rows.map((row) => ({ output: mapOsOutputRow(row) })),
					refused: files
						.filter((id) => !changed.has(id))
						.map((id) =>
							outputRefusal(
								id,
								inTransfer.has(id)
									? createError(
											ErrorCodes.CONFLICT,
											"This file is being moved to another workspace. Read it again before retrying.",
										)
									: missing(),
							),
						),
				};
			} catch (error) {
				return {
					applied: [],
					refused: files.map((id) => outputRefusal(id, error)),
				};
			}
		},
	);
	const applied = workspaces.flatMap((result) => result.applied);
	await markRowsRead(
		db,
		organizationId,
		"output",
		applied.map(({ output }) => output.id),
	);
	return {
		applied,
		refused: [
			...ids
				.filter((id) => !located.has(id))
				.map((id) => outputRefusal(id, missing())),
			...workspaces.flatMap((result) => result.refused),
		],
	};
}

export const outputsListFolders = readOs.outputs.listFolders.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		if (input.path) {
			const files = await listFolderArchiveFiles(
				context,
				workspace.id,
				input.path,
			);
			return { items: [], fileCount: files.size };
		}
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		if (!input.activeOnly)
			return { items: await listOsOutputFolders(queryDb(context), scope) };

		const files = await getWorkspaceOutputRuntime().outputQuery(scope, {
			op: "listSummaries",
			options: { status: "active", inFolders: true, includeSources: true },
		});
		const access = new Map<string | null, Promise<boolean>>();
		const paths = new Set<string>();
		for (const { folderPath, accessEnvelope } of files) {
			if (!folderPath || paths.has(folderPath)) continue;
			let allowed = access.get(accessEnvelope);
			if (!allowed) {
				allowed = canReadDerivedRevision(context, {
					organizationId: scope.organizationId,
					accessEnvelope,
				});
				access.set(accessEnvelope, allowed);
			}
			if (!(await allowed)) continue;
			for (let path = folderPath; path && !paths.has(path);) {
				paths.add(path);
				path = path.slice(0, Math.max(0, path.lastIndexOf("/")));
			}
		}
		return { items: [...paths].sort((a, b) => a.localeCompare(b)) };
	},
);

async function readableFolderFiles(
	context: BaseContext,
	{
		organizationId,
		workspaceId,
	}: { organizationId: string; workspaceId: string },
	options:
		| { status: "active"; folderPath: string }
		| { status: "archived"; folderArchiveId: string },
) {
	if (
		context.workspaceFileSourceId &&
		context.workspaceFileSourceId !== workspaceId
	)
		throw createError(ErrorCodes.NOT_FOUND, "OS workspace not found");
	const rows = await getWorkspaceOutputRuntime().outputQuery(
		{ organizationId, workspaceId },
		{
			op: "listSummaries",
			options: { ...options, includeSources: true },
		},
	);
	const access = new Map<string | null, boolean>();
	const files = [];
	for (const { revisionId, accessEnvelope, ...file } of rows) {
		if (!revisionId) continue;
		let readable = access.get(accessEnvelope);
		if (readable === undefined) {
			readable = await canReadDerivedRevision(context, {
				organizationId,
				accessEnvelope,
			});
			access.set(accessEnvelope, readable);
		}
		if (readable) files.push({ ...file, revisionId });
	}
	return files;
}

export async function listFolderArchiveFiles(
	context: BaseContext,
	workspaceId: string,
	path: string,
) {
	const rows = await readableFolderFiles(
		context,
		{ organizationId: requireOrgId(context), workspaceId },
		{ status: "active", folderPath: path },
	);
	return new Map(
		rows.flatMap(({ id, folderPath, revisionId }) =>
			folderPath ? [[id, { folderPath, revisionId }]] : [],
		),
	);
}

export async function readArchivedFolderFiles(
	context: BaseContext,
	input: { organizationId: string; workspaceId: string; archiveId: string },
) {
	return readableFolderFiles(context, input, {
		status: "archived",
		folderArchiveId: input.archiveId,
	});
}

export const outputsPreviewArchivedFolder =
	readOs.outputs.previewArchivedFolder.handler(async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const rows = await readArchivedFolderFiles(context, {
			...input,
			organizationId: workspace.organizationId,
		});
		const folder = rows[0]?.folderArchive;
		if (!folder)
			throw createError(
				ErrorCodes.NOT_FOUND,
				"No files in this archive are available to you.",
			);
		return {
			folder,
			files: rows.map(({ id, title, folderPath, revisionId, updatedAt }) => ({
				id,
				title,
				folderPath,
				revisionId,
				updatedAt,
			})),
		};
	});

export const outputsRenameFolder = authorOs.outputs.renameFolder.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		const db = queryDb(context);
		const moved = await renameOsOutputFolder(db, scope, input.from, input.to);
		if (moved === null)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`This rename would make a folder path longer than ${OS_OUTPUT_FOLDER_PATH_MAX_LENGTH} characters.`,
			);
		await moveOsShareFolderLinks(db, scope, input.from, input.to);
		return { moved };
	},
);

export const outputsDeleteFolder = authorOs.outputs.deleteFolder.handler(
	async ({ input, context }) => {
		const workspace = await requireWorkspace(context, input.workspaceId);
		const scope = {
			organizationId: workspace.organizationId,
			workspaceId: workspace.id,
		};
		const db = queryDb(context);
		await revokeOsShareFolderLinks(db, scope, input.path);
		return { moved: await deleteOsOutputFolder(db, scope, input.path) };
	},
);
