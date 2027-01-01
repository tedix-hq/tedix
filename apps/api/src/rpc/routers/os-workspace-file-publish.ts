import type { OsDocumentBlock } from "@tedix/api-contract/schemas/os-output-document";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import {
	workspaceFileMediaKind,
	workspaceFileKey,
	type WorkspaceFileManifest,
	type WorkspaceFilePart,
} from "@tedix/api-contract/schemas/workspace-files";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { attachOutputEditor } from "../../services/os-output-editor";
import {
	indexWorkspaceFileRevision,
	readWorkspaceFilePreview,
} from "../../services/os-workspace-file-text";
import { confirmOsWorkspaceFile } from "../../services/os-workspace-outputs";
import { saveOutputRevision } from "../../services/workspace-output-revisions";
import {
	getOsOutput,
	readOutputRevisionRow,
} from "../../services/workspace-output-storage-reads";
import {
	ensureResourceProjection,
	queryWorkspaceResource,
	retryResourceProjection,
} from "../../services/workspace-resource-storage";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { resolveAccessEnvelope } from "./os-output-access";
import { requireCurrentOutputRevision } from "./os-output-edit-revisions";
import {
	missingWorkspaceFile,
	requireWorkspaceFileVersionTarget,
	validateUploadedFile,
} from "./os-workspace-file-upload";
import { mapWorkspaceResource } from "./os-workspace-resources";
import {
	queryDb,
	resolveCreator,
	resolveProducer,
} from "./workspace-request-context";

function fileDocumentContent(
	workspaceId: string,
	resourceId: string,
	extract: OsDocumentBlock[],
) {
	return JSON.stringify({
		kind: "document",
		blocks: [],
		file: { workspaceId, resourceId, ...(extract.length ? { extract } : {}) },
	});
}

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
	note = "Uploaded workspace file",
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
			content: fileDocumentContent(workspaceId, resourceId, extract),
			note,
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
	outputId = manifest.resourceId,
) {
	const { organizationId, workspaceId, resourceId } = manifest;
	const indexing = indexWorkspaceFileRevision(
		context.env,
		queryDb(context),
		{ organizationId, workspaceId, outputId, id: resourceId, resourceId },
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

async function publishWorkspaceFileVersion(
	context: BaseContext,
	manifest: WorkspaceFileManifest,
	outputId: string,
	prepare: () => Promise<void>,
) {
	const { organizationId, workspaceId, resourceId } = manifest;
	const db = queryDb(context);
	const creator = resolveCreator(context);
	let content: string | undefined;
	let preview: Awaited<ReturnType<typeof readWorkspaceFilePreview>>;
	for (let attempt = 0; attempt < 4; attempt++) {
		const { output, resource } = await requireWorkspaceFileVersionTarget(
			context,
			workspaceId,
			outputId,
		);
		const base = await requireCurrentOutputRevision(context, output);
		const result = { resource: mapWorkspaceResource(resource), outputId };
		// The upload UUID is also the revision UUID. A retry after a later
		// upload or restore must not append this upload again.
		const saved = await readOutputRevisionRow(db, {
			organizationId,
			workspaceId,
			revisionId: resourceId,
		});
		if (saved?.outputId === outputId) return result;

		const previous = OsOutputContentSchema.parse(JSON.parse(base.content));
		if (
			previous.kind !== "document" ||
			!previous.file ||
			previous.file.workspaceId !== workspaceId
		)
			missingWorkspaceFile();
		if (content === undefined) {
			await prepare();
			preview = await readWorkspaceFilePreview(context.env, manifest);
			content = fileDocumentContent(
				workspaceId,
				resourceId,
				preview?.blocks ?? [],
			);
		}
		const committed = await saveOutputRevision(
			db,
			{
				id: resourceId,
				organizationId,
				outputId,
				expectedWorkspaceId: workspaceId,
				expectedRevision: base.revision,
				content,
				note: "Uploaded workspace file",
				createdByKind: creator.kind,
				createdById: creator.id,
				...resolveProducer(context),
				accessEnvelope: await resolveAccessEnvelope(context),
			},
			undefined,
			base,
		);
		if (committed.ok) {
			await indexUploadedFile(context, manifest, preview, outputId);
			return result;
		}
	}
	throw createError(
		ErrorCodes.SERVICE_UNAVAILABLE,
		"The file changed while saving. Retry this upload.",
	);
}

export async function publishWorkspaceChatFileVersion(
	context: BaseContext,
	attachment: WorkspaceFileManifest,
	outputId: string,
) {
	const { organizationId, workspaceId } = attachment;
	// A chat attachment can also be saved on its own. Use a separate,
	// repeatable ID for publishing it as a version of any particular file.
	const hash = await sha256Hex(
		`workspace-chat-file-version:${attachment.resourceId}:${outputId}`,
	);
	const resourceId = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-5${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
	const creator = resolveCreator(context);
	const manifest: WorkspaceFileManifest = {
		organizationId,
		workspaceId,
		resourceId,
		versionOfOutputId: outputId,
		filename: attachment.filename,
		mimeType: attachment.mimeType,
		mimeValidated: true,
		size: attachment.size,
		source: attachment.source,
		createdAt: new Date().toISOString(),
		expiresAt: attachment.expiresAt,
		createdByKind: creator.kind,
		createdById: creator.id,
	};
	await publishWorkspaceFileVersion(context, manifest, outputId, async () => {
		const bucket = context.env.SKILL_ARTIFACTS;
		const key = workspaceFileKey(organizationId, workspaceId, resourceId);
		if (!(await bucket.head(key))) {
			const uploaded = await bucket.get(
				workspaceFileKey(organizationId, workspaceId, attachment.resourceId),
			);
			if (!uploaded || uploaded.size !== manifest.size) missingWorkspaceFile();
			const stream = new FixedLengthStream(uploaded.size);
			await Promise.all([
				uploaded.body.pipeTo(stream.writable),
				bucket.put(key, stream.readable, {
					httpMetadata: { contentType: manifest.mimeType },
				}),
			]);
		}
		await bucket.put(`${key}.json`, JSON.stringify(manifest));
	});
	return { outputId };
}

export async function publishWorkspaceFile(
	context: BaseContext,
	manifest: WorkspaceFileManifest,
	document: boolean,
	parts?: WorkspaceFilePart[],
	folderPath?: string,
	/** The first version's history line, such as the mail a file came from. */
	note?: string,
) {
	if (manifest.versionOfOutputId && parts) {
		const creator = resolveCreator(context);
		if (
			creator.id !== manifest.createdById ||
			creator.kind !== manifest.createdByKind
		)
			missingWorkspaceFile();
		return publishWorkspaceFileVersion(
			context,
			manifest,
			manifest.versionOfOutputId,
			() => validateUploadedFile(context, manifest, parts),
		);
	}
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
					note,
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
