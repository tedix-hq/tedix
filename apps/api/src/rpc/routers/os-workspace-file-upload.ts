import {
	WORKSPACE_FILE_PART_BYTES,
	WORKSPACE_FILE_IMAGE_TYPES,
	workspaceFileKey,
	type WorkspaceFileManifest,
	type WorkspaceFilePart,
} from "@tedix/api-contract/schemas/workspace-files";
import { getOsWorkspaceResourceCopy } from "@tedix/db/queries/os-workspaces/resources";
import { readWorkspaceRuntimeRole } from "@tedix/db/queries/os-workspace-access/roles";
import {
	validatedWorkspaceFileMime,
	workspaceFileSignature,
} from "../../lib/workspace-file-validation";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { queryDb, resolveCreator } from "./workspace-request-context";
import { requireOutput } from "./workspace-guards";

export function missingWorkspaceFile(): never {
	throw createError(ErrorCodes.NOT_FOUND, "Workspace file not found");
}

export async function requireWorkspaceFileVersionTarget(
	context: BaseContext,
	workspaceId: string,
	outputId: string,
) {
	const output = await requireOutput(context, outputId, undefined, workspaceId);
	const db = queryDb(context);
	const scope = { organizationId: output.organizationId, workspaceId };
	if (
		context.authType === "user" &&
		(!context.user?.sub ||
			(await readWorkspaceRuntimeRole(db, scope, {
				actorKind: "user",
				actorId: context.user.sub,
			})) !== "build")
	)
		missingWorkspaceFile();
	const resource = await getOsWorkspaceResourceCopy(db, {
		...scope,
		resourceId: outputId,
	});
	if (
		output.status !== "active" ||
		output.kind !== "document" ||
		!resource ||
		resource.status !== "active" ||
		resource.providerId !== "tedix" ||
		resource.resourceType !== "file"
	)
		missingWorkspaceFile();
	return { output, resource };
}

export async function createWorkspaceFileUpload(
	context: BaseContext,
	workspace: { organizationId: string; id: string },
	input: Pick<
		WorkspaceFileManifest,
		| "workspaceId"
		| "filename"
		| "mimeType"
		| "size"
		| "chatOnly"
		| "source"
		| "versionOfOutputId"
		| "taskFile"
		| "appPhoto"
	>,
) {
	if (input.versionOfOutputId) {
		if (input.chatOnly)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"A chat attachment cannot replace a workspace file",
			);
		await requireWorkspaceFileVersionTarget(
			context,
			workspace.id,
			input.versionOfOutputId,
		);
	}
	const creator = resolveCreator(context);
	const resourceId = crypto.randomUUID();
	const key = workspaceFileKey(
		workspace.organizationId,
		workspace.id,
		resourceId,
	);
	const upload =
		input.size > WORKSPACE_FILE_PART_BYTES
			? await context.env.SKILL_ARTIFACTS.createMultipartUpload(key, {
					httpMetadata: { contentType: input.mimeType },
				})
			: undefined;
	const now = Date.now();
	const exp = Math.floor(now / 1000) + 900;
	const manifest: WorkspaceFileManifest = {
		...input,
		organizationId: workspace.organizationId,
		resourceId,
		uploadId: upload?.uploadId,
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
		await upload?.abort();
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
	if (!manifest.uploadId) {
		if (!manifest.mimeValidated || manifest.uploadedEtag !== parts[0]?.etag)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Upload receipt does not match",
			);
		return;
	}
	let uploaded: R2Object | null;
	try {
		uploaded = await context.env.SKILL_ARTIFACTS.resumeMultipartUpload(
			key,
			manifest.uploadId,
		).complete(parts);
	} catch (error) {
		// A repeated or concurrent confirmation may have completed the same immutable upload.
		uploaded = await context.env.SKILL_ARTIFACTS.head(key);
		if (!uploaded) throw error;
	}
	if (uploaded.size !== manifest.size)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Uploaded size does not match the requested file",
		);
	const prefix = await context.env.SKILL_ARTIFACTS.get(key, {
		range: { offset: 0, length: Math.min(manifest.size, 512) },
	});
	if (!prefix) missingWorkspaceFile();
	manifest.mimeType = validatedWorkspaceFileMime(
		manifest,
		new Uint8Array(await prefix.arrayBuffer()),
	);
	if (
		manifest.appPhoto &&
		!WORKSPACE_FILE_IMAGE_TYPES.includes(manifest.mimeType)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The upload does not match a supported photo type",
		);
	manifest.mimeValidated = true;
	await context.env.SKILL_ARTIFACTS.put(
		`${key}.json`,
		JSON.stringify(manifest),
	);
}
