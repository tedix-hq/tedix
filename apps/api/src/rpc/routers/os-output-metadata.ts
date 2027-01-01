import { requireSavableText } from "../../lib/savable-text";
import { implement, ORPCError } from "@orpc/server";
import { osWorkspacesContract } from "@tedix/api-contract/contracts/os-workspaces";
import {
	type MoveOsOutputResult,
	moveOsOutput,
	updateOsOutput,
} from "../../services/workspace-output-storage-writes";
import { listOsOutputRevisions } from "../../services/workspace-output-storage-reads";
import { getWorkspaceOutputRuntime } from "../../services/workspace-output-storage-runtime";
import type { OsOutputRow } from "@tedix/db/tenant-store/outputs-schema";
import { mapOsOutputRow } from "../../services/os-output-library";
import {
	moveOutputEditor,
	setOutputEditorArchived,
} from "../../services/os-output-editor";
import { assertRowDependentsClear } from "../row-dependents";
import {
	outputMetadataChange,
	publishWorkspaceChangeSafely,
} from "../../services/workspace-feed";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";
import { osAudit } from "../os-audit";
import { OS_WORKSPACES_AUDIT } from "../os-audit-workspaces";
import {
	outputMetadataActivity,
	queryDb,
	resolveCreator,
} from "./workspace-request-context";
import { requireOutput, requireWorkspace } from "./workspace-guards";
import { applyOutputBatch } from "./os-output-batch";
import {
	listFolderArchiveFiles,
	readArchivedFolderFiles,
} from "./os-output-folders";
import { requireDerivedRevisionAccess } from "./os-output-access";
import type {
	ExpectedActiveOutput,
	ExpectedArchivedOutput,
} from "@tedix/db/queries/durable-sqlite/os-outputs";

const os = implement(osWorkspacesContract).$context<BaseContext>();
const authed = os.use(withAuth).use(osAudit(OS_WORKSPACES_AUDIT));
const authorOs = authed.use(AUTHZ.osAuthor);

/** Publish the destination entry for a transfer between workspaces. */
async function publishOutputTransfer(
	context: BaseContext,
	row: OsOutputRow,
): Promise<void> {
	const db = queryDb(context);
	const [current] = await listOsOutputRevisions(
		db,
		{ organizationId: row.organizationId, outputId: row.id },
		{ limit: 1 },
	);
	if (!current) return;
	await publishWorkspaceChangeSafely(
		{ db, queue: context.env.AUTOMATION_EVENTS },
		outputMetadataChange(row, current, resolveCreator(context), row.updatedAt),
	);
}

export const outputsRename = authorOs.outputs.rename.handler(
	async ({ input, context }) => {
		requireSavableText(input);
		const output = await requireOutput(context, input.outputId);
		const row = await updateOsOutput(
			queryDb(context),
			{
				organizationId: output.organizationId,
				workspaceId: context.workspaceFileSourceId,
				outputId: output.id,
			},
			{ title: input.title },
			{ activity: outputMetadataActivity(context) },
		);
		if (!row) throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
		return { output: mapOsOutputRow(row) };
	},
);

export const outputsNameRevision = authorOs
	.use(AUTHZ.osRead)
	.outputs.nameRevision.handler(async ({ input, context }) => {
		requireSavableText(input);
		const { outputId, revision, name } = input;
		const output = await requireOutput(context, outputId);
		if (
			output.kind !== "sheet" ||
			output.status !== "active" ||
			!output.workspaceId
		)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Open an active Sheet to name a version.",
			);
		const scope = {
			organizationId: output.organizationId,
			workspaceId: output.workspaceId,
		};
		const store = getWorkspaceOutputRuntime();
		const row = await store.outputQuery(scope, {
			op: "revisionByNumber",
			outputId,
			revision,
		});
		const unavailable = () =>
			createError(
				ErrorCodes.NOT_FOUND,
				"That Sheet version is no longer available.",
			);
		if (!row) throw unavailable();
		await requireDerivedRevisionAccess(context, row);
		const saved = await store.outputQuery(scope, {
			op: "nameRevision",
			outputId,
			revisionId: row.id,
			name,
		});
		if (!saved) throw unavailable();
		return { revision, name };
	});

/** Each reason a file was not moved, in words the caller can act on. */
function moveRefusal(
	reason: Extract<MoveOsOutputResult, { ok: false }>["reason"],
) {
	switch (reason) {
		case "not_found":
			return createError(
				ErrorCodes.NOT_FOUND,
				"The file is no longer in its workspace: it was deleted or already moved. Read it again to see where it is.",
			);
		case "conflict":
			return createError(
				ErrorCodes.CONFLICT,
				"Another move of this file is still in progress. Wait for it to finish, then read the file to see which workspace it is in.",
			);
		case "source_not_ready":
			return createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The file has no workspace, so it cannot be moved.",
			);
	}
}

export const outputsMove = authorOs.outputs.move.handler(
	async ({ input, context }) => {
		const target = () =>
			requireWorkspace(context, input.workspaceId).catch((error: unknown) => {
				// A missing workspace and one the caller cannot open answer alike,
				// so the answer does not reveal which workspaces exist.
				if (error instanceof ORPCError && error.code === ErrorCodes.NOT_FOUND)
					throw createError(
						ErrorCodes.NOT_FOUND,
						"The target workspace was not found, or you cannot open it. The file was not moved.",
					);
				throw error;
			});
		if (input.outputIds) {
			let destination: ReturnType<typeof target> | undefined;
			return applyOutputBatch(input.outputIds, async (id) => {
				const output = await requireOutput(context, id);
				return moveOutput(
					context,
					output,
					(await (destination ??= target())).id,
				);
			});
		}
		const output = await requireOutput(context, input.outputId!);
		return moveOutput(context, output, (await target()).id);
	},
);

async function moveOutput(
	context: BaseContext,
	output: OsOutputRow,
	workspaceId: string,
) {
	if (output.workspaceId === workspaceId)
		return { output: mapOsOutputRow(output), previousWorkspaceId: workspaceId };
	let moved;
	try {
		moved = await moveOsOutput(queryDb(context), output, workspaceId);
	} catch (error) {
		// The store keeps a started move and finishes it on its own or on
		// the next request, so the file may be in either workspace.
		console.error("OS output move did not finish", error);
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The move did not finish. Read the file to see which workspace it is in, then move it again if needed.",
		);
	}
	if (!moved.ok) throw moveRefusal(moved.reason);
	const row = moved.output;
	await publishOutputTransfer(context, row);
	// Editor bindings are per workspace: the target needs its own.
	await moveOutputEditor(context, row, output.workspaceId);
	return {
		output: mapOsOutputRow(row),
		previousWorkspaceId: output.workspaceId,
	};
}

export const outputsArchive = authorOs.outputs.archive.handler(
	async ({ input, context }) => {
		if (input.folder) {
			const { workspaceId, path, expectedCount } = input.folder;
			await requireWorkspace(context, workspaceId);
			const files = await listFolderArchiveFiles(context, workspaceId, path);
			if (files.size !== expectedCount)
				throw createError(
					ErrorCodes.CONFLICT,
					"The number of files changed. Review the new count before archiving.",
				);
			const folderArchive = { id: crypto.randomUUID(), path };
			return applyOutputBatch([...files.keys()], (id) =>
				setOutputArchived(context, id, true, undefined, {
					workspaceId,
					expectedActive: files.get(id)!,
					folderArchive,
				}),
			);
		}
		if (input.outputIds)
			return applyOutputBatch(input.outputIds, (id) =>
				setOutputArchived(context, id, true),
			);
		return setOutputArchived(
			context,
			input.outputId!,
			true,
			input.acknowledgeDependents,
			input.expectedRevisionId
				? { expectedActive: { revisionId: input.expectedRevisionId } }
				: undefined,
		);
	},
);

export const outputsRestore = authorOs.outputs.restore.handler(
	async ({ input, context }) => {
		if (input.folder) {
			const { workspaceId, archiveId, files } = input.folder;
			const workspace = await requireWorkspace(context, workspaceId);
			const readable = await readArchivedFolderFiles(context, {
				workspaceId,
				archiveId,
				organizationId: workspace.organizationId,
			});
			const byId = new Map(readable.map((file) => [file.id, file]));
			const reviewed = new Map(files.map((file) => [file.id, file]));
			return applyOutputBatch([...reviewed.keys()], (id) => {
				const current = byId.get(id);
				const expectedArchived = reviewed.get(id)!;
				if (!current)
					throw createError(
						ErrorCodes.NOT_FOUND,
						"This file is no longer available to you in this archive.",
					);
				if (
					current.updatedAt !== expectedArchived.updatedAt ||
					current.revisionId !== expectedArchived.revisionId
				)
					throw changedArchivedFile();
				return setOutputArchived(context, id, false, undefined, {
					workspaceId,
					expectedArchived: { ...expectedArchived, archiveId },
				});
			});
		}
		if (input.outputIds)
			return applyOutputBatch(input.outputIds, (id) =>
				setOutputArchived(context, id, false),
			);
		return setOutputArchived(context, input.outputId!, false);
	},
);

function changedArchivedFile() {
	return createError(
		ErrorCodes.CONFLICT,
		"This file changed after the preview. Review the archive again before restoring it.",
	);
}

export async function setOutputArchived(
	context: BaseContext,
	outputId: string,
	archived: boolean,
	acknowledgeDependents?: readonly string[],
	folder?: {
		workspaceId?: string;
		expectedActive?: ExpectedActiveOutput;
		expectedArchived?: ExpectedArchivedOutput;
		folderArchive?: OsOutputRow["folderArchive"];
	},
) {
	const output = await requireOutput(
		context,
		outputId,
		undefined,
		folder?.workspaceId,
	);
	if (!archived && output.status === "active") {
		if (folder?.expectedArchived) throw changedArchivedFile();
		return { output: mapOsOutputRow(output) };
	}
	if (archived)
		await assertRowDependentsClear(
			context,
			{
				kind: "output",
				id: output.id,
				orgId: output.organizationId,
				noun: "output",
				action: "archived",
			},
			acknowledgeDependents,
			queryDb(context),
		);
	if (archived && !folder && output.status === "archived") {
		await setOutputEditorArchived(context, output, true);
		return { output: mapOsOutputRow(output) };
	}
	const row = await updateOsOutput(
		queryDb(context),
		{
			organizationId: output.organizationId,
			workspaceId:
				context.workspaceFileSourceId ?? output.workspaceId ?? undefined,
			outputId: output.id,
		},
		{
			status: archived ? "archived" : "active",
			folderArchive: folder?.folderArchive ?? null,
		},
		{
			expectedActive: folder?.expectedActive,
			expectedArchived: folder?.expectedArchived,
			activity: outputMetadataActivity(context),
		},
	);
	if (!row) {
		if (folder?.expectedArchived) throw changedArchivedFile();
		if (folder?.expectedActive)
			throw createError(
				ErrorCodes.CONFLICT,
				"The file changed before it could be archived.",
			);
		throw createError(ErrorCodes.NOT_FOUND, "OS output not found");
	}
	await setOutputEditorArchived(context, row, archived);
	return { output: mapOsOutputRow(row) };
}
