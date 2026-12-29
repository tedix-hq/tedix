import type { OsCreatedByKind } from "@tedix/api-contract/schemas/os-collaboration";
import type {
	OsOutputKind,
	OsOutput,
	OsOutputRevision,
	OsOutputStatus,
} from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { isWorkspaceFileMediaKind } from "@tedix/api-contract/schemas/workspace-files";
import { workspaceUploadKind } from "@tedix/api-contract/utils/workspace-file-text";
import { hasWords } from "@tedix/api-contract/utils/search-words";
import type { OsOutputRevisionMetadataRow } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import {
	listWorkspaceOutputLibrary,
	type WorkspaceOutputLibraryRow,
} from "@tedix/db/queries/workspace-feed/read";
import { workspaceIdOfFeedScope } from "@tedix/api-contract/schemas/workspace-feed";
import type { OsWorkspaceViewer } from "@tedix/db/queries/os-workspaces/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";

export function mapOsOutputRow(row: OsOutputRow): OsOutput {
	if (!row.currentRevisionId) {
		throw new Error("OS output row has no current revision pointer");
	}
	return { ...row, currentRevisionId: row.currentRevisionId };
}

export function mapOsOutputRevisionRow(
	row: OsOutputRevisionRow,
): OsOutputRevision {
	return {
		...mapOsOutputRevisionMetadata(row),
		content: OsOutputContentSchema.parse(JSON.parse(row.content)),
	};
}

export function mapOsOutputRevisionMetadata(
	row: OsOutputRevisionMetadataRow,
): Omit<OsOutputRevision, "content"> {
	const { skillRunId, skillId, accessEnvelope } = row;
	// Explicitly omit bodies even when passed a fully hydrated row.
	return {
		id: row.id,
		organizationId: row.organizationId,
		outputId: row.outputId,
		revision: row.revision,
		note: row.note,
		createdByKind: row.createdByKind,
		createdById: row.createdById,
		createdAt: row.createdAt,
		// The run id is the receipt. A skill id without one identifies no
		// authoring event, so the envelope collapses to null rather than
		// reporting half of it.
		producedBy: skillRunId ? { skillRunId, skillId } : null,
		accessEnvelope:
			accessEnvelope == null
				? null
				: OsDerivedAccessEnvelopeSchema.parse(JSON.parse(accessEnvelope)),
	};
}

/**
 * An index row rendered as the output and revision rows the library card
 * and its access check expect. The projection carries every output-level
 * and revision-level column except the body.
 */
export function outputLibraryRowsFromIndex(row: WorkspaceOutputLibraryRow): {
	output: OsOutputRow;
	revision: OsOutputRevisionMetadataRow;
} {
	const index = row.index;
	return {
		output: {
			id: index.outputId,
			organizationId: index.organizationId,
			workspaceId: workspaceIdOfFeedScope(index.workspaceId),
			kind: index.outputKind,
			title: index.title,
			status: index.status,
			currentRevisionId: index.revisionId,
			createdByKind: index.outputCreatedByKind,
			createdById: index.outputCreatedById,
			createdAt: index.outputCreatedAt,
			updatedAt: index.updatedAt,
			// Workspace organization lives only in the per-workspace store; the
			// shared index does not project it.
			pinnedAt: null,
			folderPath: null,
		},
		revision: {
			id: index.revisionId,
			organizationId: index.organizationId,
			outputId: index.outputId,
			revision: index.revision,
			note: index.note,
			createdByKind: index.revisionCreatedByKind,
			createdById: index.revisionCreatedById,
			createdAt: index.revisionCreatedAt,
			skillRunId: index.skillRunId,
			skillId: index.skillId,
			// Only an open editor uses it, to offer undo; library cards do not.
			agentTurnId: null,
			accessEnvelope: index.accessEnvelope,
			contentSha256: index.contentSha256,
			contentBytes: index.contentBytes,
			bodyR2Key: index.bodyR2Key,
		},
	};
}

function uploadedFileKind(file: WorkspaceOutputLibraryRow["uploadedFile"]) {
	if (!file) return;
	try {
		const metadata = JSON.parse(file.metadata) as { mimeType?: unknown } | null;
		return workspaceUploadKind(metadata?.mimeType, file.name);
	} catch {
		// Invalid display metadata cannot prevent the rest of the library loading.
		return;
	}
}

/** Library cards use the workspace output index and uploaded file metadata. */
export async function buildOsOutputLibrary(
	db: DbQueryClient,
	params: {
		organizationId: string;
		viewer: OsWorkspaceViewer;
		creator: { kind: OsCreatedByKind; id: string };
		workspaceId?: string;
		kind?: OsOutputKind;
		status?: OsOutputStatus;
		search?: string;
		limit: number;
		canReadRevision: (
			revision: OsOutputRevisionMetadataRow,
		) => Promise<boolean>;
	},
): Promise<{ items: OsOutputLibraryItem[]; truncated: boolean }> {
	const indexed = await listWorkspaceOutputLibrary(
		db,
		{ organizationId: params.organizationId, viewer: params.viewer },
		{
			workspaceId: params.workspaceId,
			kind: params.kind,
			status: params.status,
			search: params.search,
			limit: params.limit + 1,
		},
	);
	const candidates = params.search ? indexed : indexed.slice(0, params.limit);
	const rows = candidates.map((row) => ({
		...outputLibraryRowsFromIndex(row),
		workspace: row.workspace,
		uploadedFile: row.uploadedFile,
		match: row.match,
	}));
	const matches = (
		await Promise.all(
			rows.map(async (row) => {
				const { output, revision } = row;
				const canRead = await params.canReadRevision(revision);
				if (!canRead && params.search && !hasWords(output.title, params.search))
					return null;
				const fileKind = canRead
					? uploadedFileKind(row.uploadedFile)
					: undefined;
				return {
					output: { ...output, currentRevisionId: revision.id },
					workspace: row.workspace
						? {
								id: row.workspace.id,
								name: row.workspace.name,
								status: row.workspace.status as "active" | "archived",
							}
						: null,
					currentRevision: {
						id: revision.id,
						revision: revision.revision,
						createdAt: revision.createdAt,
					},
					scope:
						output.createdByKind === params.creator.kind &&
						output.createdById === params.creator.id
							? ("mine" as const)
							: ("organization" as const),
					...(fileKind ? { fileKind } : {}),
					...(isWorkspaceFileMediaKind(fileKind)
						? { fileMediaKind: fileKind }
						: {}),
					...(canRead && row.match ? { match: row.match } : {}),
					preview: !canRead
						? ({
								kind: "unavailable",
								reason: "source_access_unavailable",
							} as const)
						: ({ kind: "metadata" } as const),
				};
			}),
		)
	).filter((item) => item !== null);
	return {
		items: matches.slice(0, params.limit),
		truncated: (params.search ? matches.length : indexed.length) > params.limit,
	};
}
