import {
	TASK_FILE_PROVIDER,
	type TaskFile,
} from "@tedix/api-contract/schemas/task-files";
import {
	TASK_FILE_READ_ACTION,
	workspaceFileKey,
	type WorkspaceFileManifest,
} from "@tedix/api-contract/schemas/workspace-files";
import { attachWorkItemSource } from "@tedix/db/queries/work-item-sources/attach";
import { findSource } from "@tedix/db/queries/work-item-sources/reads";
import { removeTaskFileSource } from "@tedix/db/queries/work-item-sources/reconcile";
import { readWorkspaceFileManifest } from "../../../lib/workspace-file-manifest";
import { workspaceFileSignature } from "../../../lib/workspace-file-validation";
import { createError, ErrorCodes, type BaseContext } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import {
	createWorkspaceFileUpload,
	validateUploadedFile,
} from "../os-workspace-file-upload";
import { verifiedWorkItemCommentAuthor } from "../work-items-principal";
import { resolveCreator } from "../workspace-request-context";
import {
	assertWorkItemAccess,
	requireOwnerAdminWorkItemAuthor,
} from "./access-guards";
import { authOs } from "./work-authorization";
import { describeSourceAttribution } from "./work-graph-reads";

/**
 * A file on a task is stored like a workspace file, with the Work Item in
 * place of the workspace. Every read checks access to that task again, so a
 * copied link opens nothing for someone who cannot open the task.
 */
type TaskScope = { orgId: string; id: string };

const writeOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Whoever may comment on the task may add a file; only its uploader or an organization owner or admin may delete one",
		},
		"mcp:work.write",
	),
);

function missingTaskFile(): never {
	throw createError(ErrorCodes.NOT_FOUND, "File not found on this task");
}

async function readManifest(
	context: BaseContext,
	task: TaskScope,
	fileId: string,
) {
	const manifest = await readWorkspaceFileManifest(
		context.env,
		task.orgId,
		task.id,
		fileId,
	);
	return manifest?.taskFile ? manifest : null;
}

function uploadedByCaller(
	context: BaseContext,
	manifest: WorkspaceFileManifest,
) {
	const caller = resolveCreator(context);
	return (
		manifest.createdByKind === caller.kind && manifest.createdById === caller.id
	);
}

async function requireFileRemover(
	context: BaseContext,
	task: TaskScope,
	manifest: WorkspaceFileManifest,
) {
	if (!uploadedByCaller(context, manifest))
		await requireOwnerAdminWorkItemAuthor(
			context,
			task.orgId,
			"Deleting a file someone else added",
		);
}

function findTaskFileSource(
	context: BaseContext,
	task: TaskScope,
	fileId: string,
) {
	return findSource(context.db, {
		orgId: task.orgId,
		provider: TASK_FILE_PROVIDER,
		externalId: fileId,
		projectId: null,
		workItemId: task.id,
	});
}

const taskFile = (manifest: WorkspaceFileManifest): TaskFile => ({
	fileId: manifest.resourceId,
	filename: manifest.filename,
	mimeType: manifest.mimeValidated
		? manifest.mimeType
		: "application/octet-stream",
	size: manifest.size,
});

/** The caller must first check access to the task. */
async function requireTaskFile(
	context: BaseContext,
	task: TaskScope,
	fileId: string,
): Promise<WorkspaceFileManifest> {
	const [source, manifest] = await Promise.all([
		findTaskFileSource(context, task, fileId),
		readManifest(context, task, fileId),
	]);
	if (!source || source.state === "tombstoned" || !manifest) missingTaskFile();
	return manifest;
}

/** The files a new comment names, in order. Each has to be on its task. */
export function requireTaskFiles(
	context: BaseContext,
	task: TaskScope,
	fileIds: readonly string[],
) {
	return Promise.all(
		[...new Set(fileIds)].map(async (fileId) =>
			taskFile(await requireTaskFile(context, task, fileId)),
		),
	);
}

async function deleteTaskFile(
	context: BaseContext,
	task: TaskScope,
	fileId: string,
) {
	const removed = await removeTaskFileSource(context.db, {
		orgId: task.orgId,
		workItemId: task.id,
		fileId,
		now: new Date().toISOString(),
	});
	const key = workspaceFileKey(task.orgId, task.id, fileId);
	const bucket = context.env.SKILL_ARTIFACTS;
	const smaller = await bucket.list({ prefix: `${key}.renditions/` });
	await bucket.delete([
		key,
		...smaller.objects.map((object) => object.key),
		`${key}.json`,
	]);
	return removed;
}

/** Deletes the caller's own files with the comment they were posted in. */
export async function deleteCommentTaskFiles(
	context: BaseContext,
	task: TaskScope,
	files: readonly TaskFile[],
) {
	await Promise.all(
		files.map(async ({ fileId }) => {
			const manifest = await readManifest(context, task, fileId);
			if (manifest && uploadedByCaller(context, manifest))
				await deleteTaskFile(context, task, fileId);
		}),
	);
}

export const requestTaskFileUploadProcedure =
	writeOs.requestTaskFileUpload.handler(async ({ input, context }) => {
		const { workItemId, ...metadata } = input;
		const task = await assertWorkItemAccess(context, workItemId);
		await verifiedWorkItemCommentAuthor(context, task.orgId, undefined);
		const { resourceId, ...upload } = await createWorkspaceFileUpload(
			context,
			{ organizationId: task.orgId, id: task.id },
			{ ...metadata, workspaceId: task.id, taskFile: true },
		);
		return { fileId: resourceId, ...upload };
	});

export const confirmTaskFileUploadProcedure =
	writeOs.confirmTaskFileUpload.handler(async ({ input, context }) => {
		const task = await assertWorkItemAccess(context, input.workItemId);
		await verifiedWorkItemCommentAuthor(context, task.orgId, undefined);
		const manifest = await readManifest(context, task, input.fileId);
		if (!manifest || !uploadedByCaller(context, manifest)) missingTaskFile();
		const saved = await findTaskFileSource(context, task, input.fileId);
		if (saved?.state === "tombstoned") missingTaskFile();
		if (!saved) {
			await validateUploadedFile(context, manifest, input.parts);
			const { mimeType, size } = taskFile(manifest);
			await attachWorkItemSource(context.db, {
				id: crypto.randomUUID(),
				orgId: task.orgId,
				workItemId: task.id,
				provider: TASK_FILE_PROVIDER,
				externalId: input.fileId,
				kind: "file",
				title: manifest.filename,
				attributedTo: describeSourceAttribution(context),
				metadata: { mimeType, size },
				now: new Date().toISOString(),
			});
		}
		return taskFile(manifest);
	});

export const getTaskFileProcedure = authOs
	.use(withAuthorization("tedis:read", "mcp:work.read"))
	.getTaskFile.handler(async ({ input, context }) => {
		const task = await assertWorkItemAccess(context, input.workItemId);
		const manifest = await requireTaskFile(context, task, input.fileId);
		const file = taskFile(manifest);
		const exp = Math.floor(Date.now() / 1000) + 300;
		const sig = await workspaceFileSignature(
			context.env.SECRETS_MASTER_KEY,
			TASK_FILE_READ_ACTION,
			task.orgId,
			task.id,
			file.fileId,
			exp,
		);
		return {
			...file,
			url: `/api/workspace-files/${encodeURIComponent(task.orgId)}/${task.id}/${file.fileId}/media?${new URLSearchParams({ task: "1", exp: String(exp), sig })}`,
			expiresAt: new Date(exp * 1000).toISOString(),
			canRemove: await requireFileRemover(context, task, manifest).then(
				() => true,
				() => false,
			),
		};
	});

export const removeTaskFileProcedure = writeOs.removeTaskFile.handler(
	async ({ input, context }) => {
		const task = await assertWorkItemAccess(context, input.workItemId);
		await verifiedWorkItemCommentAuthor(context, task.orgId, undefined);
		const manifest = await readManifest(context, task, input.fileId);
		if (!manifest) return { removed: false };
		await requireFileRemover(context, task, manifest);
		return { removed: await deleteTaskFile(context, task, input.fileId) };
	},
);
