import {
	WORKSPACE_FILE_PART_BYTES,
	workspaceFileKey,
	workspaceMediaTypeFromFilename,
	type WorkspaceFileManifest,
	type WorkspaceFilePart,
} from "@tedix/api-contract/schemas/workspace-files";
import {
	workspaceFileMimeMatches,
	workspaceFileSignature,
} from "../../lib/workspace-files";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { resolveCreator } from "./workspace-request-context";

export function missingWorkspaceFile(): never {
	throw createError(ErrorCodes.NOT_FOUND, "Workspace file not found");
}

export async function createWorkspaceFileUpload(
	context: BaseContext,
	workspace: { organizationId: string; id: string },
	input: Pick<
		WorkspaceFileManifest,
		"workspaceId" | "filename" | "mimeType" | "size" | "chatOnly" | "source"
	>,
) {
	const creator = resolveCreator(context);
	const resourceId = crypto.randomUUID();
	const key = workspaceFileKey(
		workspace.organizationId,
		workspace.id,
		resourceId,
	);
	const upload = await context.env.SKILL_ARTIFACTS.createMultipartUpload(key, {
		httpMetadata: { contentType: input.mimeType },
	});
	const now = Date.now();
	const exp = Math.floor(now / 1000) + 900;
	const manifest: WorkspaceFileManifest = {
		...input,
		organizationId: workspace.organizationId,
		resourceId,
		uploadId: upload.uploadId,
		createdByKind: creator.kind,
		createdById: creator.id,
		createdAt: new Date(now).toISOString(),
		expiresAt: new Date(exp * 1000).toISOString(),
	};
	try {
		await context.env.SKILL_ARTIFACTS.put(
			`${key}.json`,
			JSON.stringify(manifest),
		);
	} catch (error) {
		await upload.abort();
		throw error;
	}
	const parts = [];
	for (
		let offset = 0, partNumber = 1;
		offset < input.size;
		offset += WORKSPACE_FILE_PART_BYTES, partNumber++
	) {
		const url = new URL(
			`/workspace-file-uploads/${encodeURIComponent(workspace.organizationId)}/${workspace.id}/${resourceId}/${partNumber}`,
			context.env.API_URL,
		);
		url.searchParams.set("exp", String(exp));
		url.searchParams.set(
			"sig",
			await workspaceFileSignature(
				context.env.SECRETS_MASTER_KEY,
				`upload:${partNumber}`,
				workspace.organizationId,
				workspace.id,
				resourceId,
				exp,
			),
		);
		parts.push({
			partNumber,
			url: url.href,
			size: Math.min(WORKSPACE_FILE_PART_BYTES, input.size - offset),
		});
	}
	return {
		resourceId,
		expiresAt: manifest.expiresAt,
		partSize: WORKSPACE_FILE_PART_BYTES,
		parts,
	};
}

export async function validateUploadedFile(
	context: BaseContext,
	manifest: WorkspaceFileManifest,
	parts: WorkspaceFilePart[],
) {
	const key = workspaceFileKey(
		manifest.organizationId,
		manifest.workspaceId,
		manifest.resourceId,
	);
	if (manifest.chatOnly && manifest.mimeValidated) return;
	if (Date.parse(manifest.expiresAt) <= Date.now())
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Upload expired; request a new upload",
		);
	const count = Math.ceil(manifest.size / WORKSPACE_FILE_PART_BYTES);
	if (
		parts.length !== count ||
		parts.some((part, index) => part.partNumber !== index + 1)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Supply one ordered receipt for each part",
		);
	let head = await context.env.SKILL_ARTIFACTS.head(key);
	if (!head) {
		try {
			await context.env.SKILL_ARTIFACTS.resumeMultipartUpload(
				key,
				manifest.uploadId,
			).complete(parts);
		} catch (error) {
			// A concurrent confirmation may have completed the same immutable upload.
			if (!(await context.env.SKILL_ARTIFACTS.head(key))) throw error;
		}
		head = await context.env.SKILL_ARTIFACTS.head(key);
	}
	if (!head || head.size !== manifest.size)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Uploaded size does not match the requested file",
		);
	const prefix = await context.env.SKILL_ARTIFACTS.get(key, {
		range: { offset: 0, length: Math.min(manifest.size, 512) },
	});
	if (!prefix) missingWorkspaceFile();
	const claimedMime = manifest.mimeType.toLowerCase();
	const candidateMime =
		claimedMime === "application/octet-stream"
			? (workspaceMediaTypeFromFilename(manifest.filename) ?? claimedMime)
			: claimedMime;
	manifest.mimeType = workspaceFileMimeMatches(
		candidateMime,
		new Uint8Array(await prefix.arrayBuffer()),
	)
		? candidateMime
		: "application/octet-stream";
	manifest.mimeValidated = true;
	await context.env.SKILL_ARTIFACTS.put(
		`${key}.json`,
		JSON.stringify(manifest),
	);
}
