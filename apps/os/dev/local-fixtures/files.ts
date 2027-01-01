import { TASK_FILE_PROVIDER } from "@tedix/api-contract/schemas/task-files";
import {
	WorkspaceFileMetadataSchema,
	type WorkspaceFilePart,
} from "@tedix/api-contract/schemas/workspace-files";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import { now, ORG_ID, RpcError } from "./core";
import { findWorkspace } from "./lookups";
import { state } from "./state";

type LocalFile = {
	workspaceId: string;
	filename: string;
	mimeType: string;
	size: number;
	bytes: Buffer;
};

const files = new Map<string, LocalFile>();
/** Files on sample tasks, by file ID. `workspaceId` holds the task's ID. */
const taskFiles = new Map<string, LocalFile & { createdAt: string }>();
const uploads = new Map<
	string,
	Omit<LocalFile, "bytes"> & {
		expires: number;
		part?: { etag: string; bytes: Buffer };
		taskFile?: true;
		result?: { resource?: OsWorkspaceResource; outputId?: string };
	}
>();

export function resetLocalFiles() {
	files.clear();
	taskFiles.clear();
	uploads.clear();
}

export function readLocalFile(workspaceId: string, resourceId: string) {
	const onTask = taskFiles.get(resourceId);
	if (onTask?.workspaceId === workspaceId) return onTask;
	const file = files.get(resourceId);
	if (file?.workspaceId !== workspaceId) return undefined;
	return state.workspaceResources.some(
		(row) => row.id === resourceId && row.status === "active",
	)
		? file
		: undefined;
}

export async function putLocalFile(
	resourceId: string,
	body: AsyncIterable<Buffer>,
) {
	const upload = uploads.get(resourceId);
	if (!upload || upload.expires <= Date.now() || upload.result) return;
	const chunks: Buffer[] = [];
	let length = 0;
	for await (const chunk of body) {
		length += chunk.length;
		if (length > upload.size) return;
		chunks.push(chunk);
	}
	if (
		length !== upload.size ||
		upload.expires <= Date.now() ||
		uploads.get(resourceId) !== upload ||
		upload.result
	)
		return;
	const etag = crypto.randomUUID();
	upload.part = { etag, bytes: Buffer.concat(chunks) };
	return { partNumber: 1, etag };
}

export function publishLocalFile(
	resourceId: string,
	file: LocalFile,
	createdById: string,
	createdAt: string,
	document: boolean,
	folderPath?: string,
) {
	const { workspaceId, filename, mimeType, size, bytes } = file;
	const creator = { createdByKind: "user" as const, createdById, createdAt };
	const resource: OsWorkspaceResource = {
		...creator,
		id: resourceId,
		organizationId: ORG_ID,
		workspaceId,
		slot: null,
		providerId: "tedix",
		connectionScope: "tenant",
		requiredScopes: [],
		resourceType: "file",
		providerResourceId: resourceId,
		name: filename,
		metadata: { filename, mimeType, size },
		status: "active",
		personalOwnerUserId: null,
		connectionInstanceId: null,
		providerAccess: null,
		updatedAt: createdAt,
		removedAt: null,
	};
	const text =
		mimeType.startsWith("text/") || /\.txt$/i.test(filename)
			? bytes.subarray(0, 64 * 1024).toString("utf8")
			: "";
	const content = document
		? canonicalizeOutputContent({
				kind: "document",
				blocks: [],
				file: {
					workspaceId,
					resourceId,
					...(text ? { extract: [{ type: "paragraph", text }] } : {}),
				},
			})
		: null;
	files.set(resourceId, file);
	state.workspaceResources.push(resource);
	if (!content) return { resource };
	state.outputs.push({
		...creator,
		id: resourceId,
		organizationId: ORG_ID,
		workspaceId,
		kind: "document",
		title: filename,
		status: "active",
		currentRevisionId: resourceId,
		updatedAt: createdAt,
		pinnedAt: null,
		folderPath: folderPath ?? null,
	});
	state.outputRevisions.push({
		...creator,
		id: resourceId,
		organizationId: ORG_ID,
		outputId: resourceId,
		revision: 1,
		content,
		note: "Uploaded workspace file",
		producedBy: null,
		accessEnvelope: null,
	});
	return { resource, outputId: resourceId };
}

function startUpload(
	holderId: string,
	input: unknown,
	origin: string,
	taskFile?: true,
) {
	const metadata = WorkspaceFileMetadataSchema.safeParse(input);
	if (!metadata.success)
		throw new RpcError("BAD_REQUEST", "Invalid file metadata.");
	// Keep the sample server's in-memory uploads small.
	if (metadata.data.size > 10 * 1024 * 1024)
		throw new RpcError("BAD_REQUEST", "Sample uploads are limited to 10 MiB.");
	for (const [id, upload] of uploads) {
		if (!upload.result && upload.expires <= Date.now()) uploads.delete(id);
	}
	const resourceId = crypto.randomUUID();
	const expires = Date.now() + 15 * 60_000;
	const { size } = metadata.data;
	uploads.set(resourceId, {
		...metadata.data,
		workspaceId: holderId,
		taskFile,
		expires,
	});
	return {
		resourceId,
		expiresAt: new Date(expires).toISOString(),
		partSize: size,
		parts: [
			{
				partNumber: 1,
				size,
				url: `${origin}/api/local-files/upload/${resourceId}`,
			},
		],
	};
}

/** The bytes an upload sent, once its receipt matches. */
function receivedPart(
	upload: NonNullable<ReturnType<typeof uploads.get>>,
	parts: WorkspaceFilePart[],
) {
	const [part] = parts;
	if (
		upload.expires <= Date.now() ||
		!upload.part ||
		parts.length !== 1 ||
		part?.partNumber !== 1 ||
		part.etag !== upload.part.etag
	)
		throw new RpcError(
			"BAD_REQUEST",
			"The sample upload has no matching receipt.",
		);
	return upload.part.bytes;
}

type TaskFileInput = { workItemId: string; fileId: string };

export function localTaskFile({ workItemId, fileId }: TaskFileInput) {
	const file = taskFiles.get(fileId);
	if (file?.workspaceId !== workItemId)
		throw new RpcError("NOT_FOUND", "File not found on this task");
	const { filename, mimeType, size } = file;
	return { fileId, filename, mimeType, size };
}

export const localTaskFileSources = (workItemId: string) =>
	[...taskFiles].flatMap(([fileId, file]) =>
		file.workspaceId === workItemId
			? [
					{
						id: fileId,
						orgId: ORG_ID,
						projectId: null,
						workItemId,
						provider: TASK_FILE_PROVIDER,
						externalId: fileId,
						kind: "file",
						externalUrl: null,
						title: file.filename,
						contentHash: null,
						state: "current",
						lastCheckedAt: null,
						lastChangedAt: null,
						missingSinceAt: null,
						tombstonedAt: null,
						attributedTo: null,
						metadata: { mimeType: file.mimeType, size: file.size },
						createdAt: file.createdAt,
						updatedAt: null,
					},
				]
			: [],
	);

export const fileHandlers = {
	"workItems/requestTaskFileUpload": (
		{ workItemId, ...metadata }: { workItemId: string },
		origin: string,
	) => {
		const { resourceId, ...upload } = startUpload(
			workItemId,
			metadata,
			origin,
			true,
		);
		return { fileId: resourceId, ...upload };
	},
	"workItems/confirmTaskFileUpload": (
		input: TaskFileInput & { parts: WorkspaceFilePart[] },
	) => {
		const upload = uploads.get(input.fileId);
		if (!upload?.taskFile || upload.workspaceId !== input.workItemId)
			throw new RpcError("NOT_FOUND", "File not found on this task");
		if (!upload.result) {
			const { filename, mimeType, size, workspaceId } = upload;
			taskFiles.set(input.fileId, {
				workspaceId,
				filename,
				mimeType,
				size,
				bytes: receivedPart(upload, input.parts),
				createdAt: now(),
			});
			upload.result = {};
			delete upload.part;
		}
		return localTaskFile(input);
	},
	"workItems/getTaskFile": (input: TaskFileInput) => ({
		...localTaskFile(input),
		url: `/api/local-files/media/${input.workItemId}/${input.fileId}?task=1`,
		expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
		canRemove: true,
	}),
	"workItems/removeTaskFile": (input: TaskFileInput) => {
		localTaskFile(input);
		return { removed: taskFiles.delete(input.fileId) };
	},
	"osWorkspaces/resources/requestFileUpload": (
		input: {
			workspaceId: string;
			filename: string;
			mimeType: string;
			size: number;
			chatOnly?: true;
			versionOfOutputId?: string;
		},
		origin: string,
	) => {
		findWorkspace(input.workspaceId);
		if (input.chatOnly || input.versionOfOutputId)
			throw new RpcError(
				"BAD_REQUEST",
				"Sample uploads create new workspace files only.",
			);
		return startUpload(input.workspaceId, input, origin);
	},
	"osWorkspaces/resources/confirmFileUpload": (input: {
		workspaceId: string;
		resourceId: string;
		parts: WorkspaceFilePart[];
		document?: boolean;
		folderPath?: string;
	}) => {
		const upload = uploads.get(input.resourceId);
		if (!upload || upload.workspaceId !== input.workspaceId)
			throw new RpcError("NOT_FOUND", "Sample upload not found.");
		if (upload.result) return upload.result;
		findWorkspace(input.workspaceId);
		const bytes = receivedPart(upload, input.parts);
		upload.result = publishLocalFile(
			input.resourceId,
			{ ...upload, bytes },
			"dev-operator",
			now(),
			input.document === true,
			input.folderPath,
		);
		delete upload.part;
		return upload.result;
	},
	"osWorkspaces/resources/getFile": (input: {
		workspaceId: string;
		resourceId: string;
	}) => {
		const file = readLocalFile(input.workspaceId, input.resourceId);
		if (!file) throw new RpcError("NOT_FOUND", "Sample file not found.");
		const { filename, mimeType, size } = file;
		return {
			filename,
			mimeType,
			size,
			url: `/api/local-files/media/${input.workspaceId}/${input.resourceId}`,
			expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
		};
	},
};
