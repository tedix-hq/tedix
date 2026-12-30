import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import {
	workspaceFileMediaKind,
	type WorkspaceFileManifest,
	type WorkspaceFilePart,
} from "@tedix/api-contract/schemas/workspace-files";
import { attachOutputEditor } from "../../services/os-output-editor";
import {
	indexWorkspaceFileRevision,
	readWorkspaceFilePreview,
} from "../../services/os-workspace-file-text";
import { confirmOsWorkspaceFile } from "../../services/os-workspace-outputs";
import { getOsOutput } from "../../services/workspace-output-storage-reads";
import {
	ensureResourceProjection,
	queryWorkspaceResource,
	retryResourceProjection,
} from "../../services/workspace-resource-storage";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	missingWorkspaceFile,
	validateUploadedFile,
} from "./os-workspace-file-upload";
import { mapWorkspaceResource } from "./os-workspace-resources";
import { queryDb } from "./workspace-request-context";

/**
 * The document Output and first revision a confirmed file may publish. The
 * file's readable text rides on its reference, so agents and readers see the
 * contents while the document stays a read-only preview of the file.
 */
function fileDocumentRows(
	creator: {
		organizationId: string;
		createdByKind: WorkspaceFileManifest["createdByKind"];
		createdById: string;
		createdAt: string;
	},
	workspaceId: string,
	resourceId: string,
	title: string,
	extract: OsDocumentBlock[],
	folderPath?: string,
) {
	return {
		output: {
			...creator,
			id: resourceId,
			workspaceId,
			kind: "document" as const,
			title,
			...(folderPath ? { folderPath } : {}),
			status: "active" as const,
			currentRevisionId: resourceId,
			updatedAt: creator.createdAt,
		},
		revision: {
			...creator,
			id: resourceId,
			outputId: resourceId,
			revision: 1,
			content: JSON.stringify({
				kind: "document",
				blocks: [],
				file: {
					workspaceId,
					resourceId,
					...(extract.length ? { extract } : {}),
				},
			}),
			note: "Uploaded workspace file",
			// Uploaded bytes have no connected-source dependencies; file reads check workspace access.
			accessEnvelope: JSON.stringify({ version: 1, sources: [] }),
		},
	};
}

/**
 * Publish the document Output for a resource that was retained without one.
 * The insert is conflict-idempotent, so a parallel confirm stays safe.
 */
async function ensureWorkspaceFileDocument(
	context: BaseContext,
	workspaceId: string,
	manifest: WorkspaceFileManifest,
	resourceId: string,
	folderPath?: string,
): Promise<string> {
	const db = queryDb(context);
	const existing = await getOsOutput(db, {
		organizationId: manifest.organizationId,
		outputId: resourceId,
	});
	if (!existing) {
		const preview = await readWorkspaceFilePreview(context.env, manifest);
		await confirmOsWorkspaceFile(
			db,
			fileDocumentRows(
				{
					organizationId: manifest.organizationId,
					createdByKind: manifest.createdByKind,
					createdById: manifest.createdById,
					createdAt: manifest.createdAt,
				},
				workspaceId,
				resourceId,
				manifest.filename,
				preview?.blocks ?? [],
				folderPath,
			),
		);
		await indexUploadedFile(context, manifest, preview);
	}
	await attachFileDocumentEditor(context, manifest);
	return resourceId;
}

async function indexUploadedFile(
	context: BaseContext,
	manifest: WorkspaceFileManifest,
	preview: Awaited<ReturnType<typeof readWorkspaceFilePreview>>,
) {
	const { organizationId, workspaceId, resourceId } = manifest;
	const indexing = indexWorkspaceFileRevision(
		context.env,
		queryDb(context),
		{ organizationId, workspaceId, outputId: resourceId, id: resourceId },
		manifest,
		preview?.text,
	);
	if (context.waitUntil) context.waitUntil(indexing);
	else await indexing;
}

async function attachFileDocumentEditor(
	context: BaseContext,
	manifest: WorkspaceFileManifest,
) {
	if (workspaceFileMediaKind(manifest.mimeType, manifest.filename)) return;
	// The file preview can open without the editor; install it independently.
	const attached = attachOutputEditor(context, {
		id: manifest.resourceId,
		organizationId: manifest.organizationId,
		workspaceId: manifest.workspaceId,
		kind: "document",
	});
	if (context.waitUntil) context.waitUntil(attached);
	else await attached;
}

export async function publishWorkspaceFile(
	context: BaseContext,
	manifest: WorkspaceFileManifest,
	document: boolean,
	parts?: WorkspaceFilePart[],
	folderPath?: string,
) {
	const { organizationId, workspaceId, resourceId } = manifest;
	const db = queryDb(context);
	let mark = Date.now();
	const lap = (name: string) => {
		const now = Date.now();
		context.serverTiming?.push(`${name};dur=${now - mark}`);
		mark = now;
	};
	const projectionUnavailable = () =>
		createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The file listing is temporarily unavailable. Retry saving this upload.",
		);
	const existing = await queryWorkspaceResource(db, "get", {
		organizationId,
		workspaceId,
		resourceId,
	});
	lap("file-existing");
	if (existing) {
		if (
			existing.status !== "active" ||
			existing.providerId !== "tedix" ||
			existing.resourceType !== "file"
		)
			missingWorkspaceFile();
		if (!(await ensureResourceProjection(db, existing)))
			throw projectionUnavailable();
		const outputId = document
			? await ensureWorkspaceFileDocument(
					context,
					workspaceId,
					manifest,
					existing.id,
					folderPath,
				)
			: undefined;
		return {
			resource: mapWorkspaceResource(existing),
			...(outputId ? { outputId } : {}),
		};
	}
	if (parts) await validateUploadedFile(context, manifest, parts);
	lap("file-validation");
	const preview = document
		? await readWorkspaceFilePreview(context.env, manifest)
		: undefined;
	lap("file-extract");
	const creator = {
		organizationId: organizationId,
		createdByKind: manifest.createdByKind,
		createdById: manifest.createdById,
		createdAt: manifest.createdAt,
	};
	const { resource, pendingProjection } = await confirmOsWorkspaceFile(db, {
		resource: {
			...creator,
			id: resourceId,
			workspaceId: workspaceId,
			providerId: "tedix",
			connectionScope: "tenant",
			requiredScopes: "[]",
			resourceType: "file",
			providerResourceId: resourceId,
			name: manifest.filename,
			metadata: JSON.stringify({
				mimeType: manifest.mimeType,
				size: manifest.size,
				...(manifest.source ? { source: manifest.source } : {}),
			}),
			status: "active",
			updatedAt: manifest.createdAt,
		},
		...(document
			? fileDocumentRows(
					creator,
					workspaceId,
					resourceId,
					manifest.filename,
					preview?.blocks ?? [],
					folderPath,
				)
			: {}),
	});
	lap("file-commit");
	if (
		!resource ||
		resource.status !== "active" ||
		resource.providerId !== "tedix" ||
		resource.resourceType !== "file"
	)
		missingWorkspaceFile();
	if (pendingProjection) {
		context.waitUntil?.(retryResourceProjection(db, pendingProjection));
		throw projectionUnavailable();
	}
	if (document) {
		await indexUploadedFile(context, manifest, preview);
		await attachFileDocumentEditor(context, manifest);
	}
	return {
		resource: mapWorkspaceResource(resource),
		...(document ? { outputId: resourceId } : {}),
	};
}
