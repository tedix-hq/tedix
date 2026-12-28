import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import {
	workspaceFileMediaKind,
	type WorkspaceFileManifest,
	type WorkspaceFilePart,
} from "@tedix/api-contract/schemas/workspace-files";
import { attachOutputEditor } from "../../services/os-output-editor";
import { confirmOsWorkspaceFile } from "../../services/os-workspace-outputs";
import { getOsOutput } from "../../services/workspace-output-storage-reads";
import {
	ensureResourceProjection,
	queryWorkspaceResource,
	retryResourceProjection,
} from "../../services/workspace-resource-storage";
import type { BaseContext } from "../orpc";
import { readAndKeepFileText } from "./os-workspace-file-text";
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
	extract: OsDocumentBlock[] = [],
) {
	return {
		output: {
			...creator,
			id: resourceId,
			workspaceId,
			kind: "document" as const,
			title,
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
): Promise<string> {
	const db = queryDb(context);
	const existing = await getOsOutput(db, {
		organizationId: manifest.organizationId,
		outputId: resourceId,
	});
	if (!existing) {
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
				await readAndKeepFileText(
					context,
					{
						organizationId: manifest.organizationId,
						workspaceId,
						resourceId,
					},
					manifest,
				),
			),
		);
	}
	await attachFileDocumentEditor(context, manifest);
	return resourceId;
}

function attachFileDocumentEditor(
	context: BaseContext,
	manifest: WorkspaceFileManifest,
) {
	if (workspaceFileMediaKind(manifest.mimeType, manifest.filename)) return;
	return attachOutputEditor(context, {
		id: manifest.resourceId,
		organizationId: manifest.organizationId,
		workspaceId: manifest.workspaceId,
		kind: "document",
	});
}

export async function publishWorkspaceFile(
	context: BaseContext,
	manifest: WorkspaceFileManifest,
	document: boolean,
	parts?: WorkspaceFilePart[],
) {
	const { organizationId, workspaceId, resourceId } = manifest;
	const existing = await queryWorkspaceResource(queryDb(context), "get", {
		organizationId: organizationId,
		workspaceId: workspaceId,
		resourceId: resourceId,
	});
	if (existing) {
		if (
			existing.status !== "active" ||
			existing.providerId !== "tedix" ||
			existing.resourceType !== "file"
		)
			missingWorkspaceFile();
		await ensureResourceProjection(queryDb(context), existing);
		return {
			resource: mapWorkspaceResource(existing),
			...(document
				? {
						outputId: await ensureWorkspaceFileDocument(
							context,
							workspaceId,
							manifest,
							existing.id,
						),
					}
				: {}),
		};
	}
	if (parts) await validateUploadedFile(context, manifest, parts);
	const creator = {
		organizationId: organizationId,
		createdByKind: manifest.createdByKind,
		createdById: manifest.createdById,
		createdAt: manifest.createdAt,
	};
	const { pendingProjection } = await confirmOsWorkspaceFile(queryDb(context), {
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
					await readAndKeepFileText(
						context,
						{
							organizationId,
							workspaceId: workspaceId,
							resourceId: resourceId,
						},
						manifest,
					),
				)
			: {}),
	});
	const resource = await queryWorkspaceResource(queryDb(context), "get", {
		organizationId: organizationId,
		workspaceId: workspaceId,
		resourceId: resourceId,
	});
	if (!resource) missingWorkspaceFile();
	if (pendingProjection)
		context.waitUntil?.(
			retryResourceProjection(queryDb(context), pendingProjection),
		);
	if (document) await attachFileDocumentEditor(context, manifest);
	return {
		resource: mapWorkspaceResource(resource),
		...(document ? { outputId: resourceId } : {}),
	};
}
