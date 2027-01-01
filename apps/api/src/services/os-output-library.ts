import type { OsCreatedByKind } from "@tedix/api-contract/schemas/os-collaboration";
import type {
	OsOutputKind,
	OsOutput,
	OsOutputRevision,
	OsOutputStatus,
} from "@tedix/api-contract/schemas/os-output-content";
import type {
	OsOutputLibraryItem,
	OsOutputMaker,
	OsOutputMakerFilter,
} from "@tedix/api-contract/schemas/os-workspaces";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { isWorkspaceFileMediaKind } from "@tedix/api-contract/schemas/workspace-files";
import { workspaceUploadKind } from "@tedix/api-contract/utils/workspace-file-text";
import { formatWorkbookNumber } from "@tedix/api-contract/utils/workbook-number-format";
import {
	hasWords,
	searchPhraseMatcher,
} from "@tedix/api-contract/utils/search-words";
import type { OsOutputRevisionMetadataRow } from "@tedix/db/queries/durable-sqlite/os-output-revisions";
import {
	listWorkspaceOutputLibrary,
	listWorkspaceOutputMakers,
	indexSheetCells,
	type WorkspaceOutputLibraryRow,
	type ListWorkspaceOutputLibraryOptions,
} from "@tedix/db/queries/workspace-feed/read";
import { workspaceIdOfFeedScope } from "@tedix/api-contract/schemas/workspace-feed";
import type { OsWorkspaceViewer } from "@tedix/db/queries/os-workspaces/workspaces";
import type { DbQueryClient } from "@tedix/db/query-client";
import type {
	OsOutputRevisionRow,
	OsOutputRow,
} from "@tedix/db/tenant-store/outputs-schema";
import { env } from "cloudflare:workers";
import { readWorkspaceFileManifest } from "../lib/workspace-file-manifest";
import { getWorkspaceOutputRuntime } from "./workspace-output-storage-runtime";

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
		...(row.versionName && { versionName: row.versionName }),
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
			folderArchive: null,
			savedAs: null,
		},
		revision: {
			id: index.revisionId,
			organizationId: index.organizationId,
			outputId: index.outputId,
			revision: index.revision,
			note: index.note,
			versionName: null,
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
			suggestionsOnly: null,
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

async function versionFileKind(
	output: OsOutputRow,
	original: WorkspaceOutputLibraryRow["uploadedFile"],
	read: () => Promise<OsOutputRevision>,
) {
	// A restore creates a new revision pointing to an earlier upload.
	const { content } = await read();
	if (
		content.kind !== "document" ||
		!content.file ||
		content.file.workspaceId !== output.workspaceId
	)
		return;
	const { workspaceId, resourceId } = content.file;
	if (resourceId === output.id) return uploadedFileKind(original);
	const file = await readWorkspaceFileManifest(
		env,
		output.organizationId,
		workspaceId,
		resourceId,
	);
	if (file?.versionOfOutputId === output.id)
		return workspaceUploadKind(file.mimeType, file.filename);
}

/** Fill a revision's index on its first authorized search, including pre-index files. */
async function indexVisibleCells(
	db: DbQueryClient,
	saved: OsOutputRevision,
	search: string,
	recoverSearch: boolean | undefined,
) {
	const content = saved.content;
	if (content.kind !== "sheet") throw new Error("Expected a sheet revision");
	const { evaluateWorkbook } =
		await import("@tedix/api-contract/utils/workbook-formulas");
	const workbook = evaluateWorkbook(content.workbook);
	const cells: [string, number, number, number][] = [];
	const seen = new Set<string>();
	let location: string | undefined;
	let approximate: string | undefined;
	const find = recoverSearch ? searchPhraseMatcher(search) : undefined;
	for (const [tab, sheet] of workbook.sheets.entries()) {
		for (const [row, line] of sheet.rows.entries()) {
			for (const [column, cell] of line.entries()) {
				const text = formatWorkbookNumber(cell, workbook).toLowerCase();
				if (!text || seen.has(text)) continue;
				seen.add(text);
				cells.push([text, tab, row, column]);
				if (!location && hasWords(text, search))
					location = `${tab}:${row}:${column}`;
				else if (!location && !approximate && find?.(text))
					approximate = `${tab}:${row}:${column}`;
			}
		}
	}
	await indexSheetCells(db, saved.organizationId, saved.id, cells);
	return { location: location ?? approximate, exact: Boolean(location) };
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
		recoverSearch?: boolean;
		before?: ListWorkspaceOutputLibraryOptions["before"];
		maker?: OsOutputMakerFilter;
		createdFrom?: string;
		createdBefore?: string;
		includeMakers?: boolean;
		limit: number;
		canReadRevision: (
			revision: OsOutputRevisionMetadataRow,
		) => Promise<boolean>;
		readRevision: (
			output: OsOutputRow,
			revision: OsOutputRevisionMetadataRow,
		) => Promise<OsOutputRevision>;
	},
): Promise<{
	items: OsOutputLibraryItem[];
	truncated: boolean;
	makers?: OsOutputMaker[];
}> {
	const items: OsOutputLibraryItem[] = [];
	const versionReads: (() => Promise<void>)[] = [];
	const access = {
		organizationId: params.organizationId,
		viewer: params.viewer,
	};
	const makers = params.includeMakers
		? await listWorkspaceOutputMakers(db, access, params)
		: undefined;
	const pageSize = params.limit + 1;
	let before = params.before;
	do {
		const indexed = await listWorkspaceOutputLibrary(db, access, {
			workspaceId: params.workspaceId,
			kind: params.kind,
			status: params.status,
			search: params.search,
			recoverSearch: params.recoverSearch,
			maker: params.maker,
			createdFrom: params.createdFrom,
			createdBefore: params.createdBefore,
			includeCreatorName: true,
			includeArchive: true,
			limit: pageSize,
			before,
		});
		for (const row of indexed) {
			const { output, revision } = outputLibraryRowsFromIndex(row);
			const canRead = await params.canReadRevision(revision);
			let cellLocation = canRead ? row.cellLocation : undefined;
			let searchExact = row.searchExact;
			if (
				(params.search !== undefined ||
					params.createdFrom ||
					params.createdBefore) &&
				!canRead
			)
				continue;
			if (params.search && row.needsCellIndex && !row.formerTitle) {
				const cell = await indexVisibleCells(
					db,
					await params.readRevision(output, revision),
					params.search,
					params.recoverSearch,
				);
				cellLocation = cell.location;
				const exactTitle = hasWords(output.title, params.search);
				if (
					!cellLocation &&
					!exactTitle &&
					!(
						params.recoverSearch &&
						searchPhraseMatcher(params.search)(output.title)
					)
				)
					continue;
				if (params.recoverSearch) searchExact = cell.exact || exactTitle;
			}
			const item: OsOutputLibraryItem = {
				...(canRead && row.match ? { match: row.match } : {}),
				...(canRead && row.formerTitle ? { formerTitle: row.formerTitle } : {}),
				...(cellLocation ? { cellLocation } : {}),
				...(searchExact === undefined ? {} : { searchExact }),
				output: { ...output, currentRevisionId: revision.id },
				...(row.creatorName ? { creatorName: row.creatorName } : {}),
				...(row.archivedAt ? { archivedAt: row.archivedAt } : {}),
				...(row.archivedByName ? { archivedByName: row.archivedByName } : {}),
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
				...(row.publicLink ? { publicLink: true as const } : {}),
				...(row.shared ? { shared: true as const } : {}),
				preview: !canRead
					? ({
							kind: "unavailable",
							reason: "source_access_unavailable",
						} as const)
					: ({ kind: "metadata" } as const),
			};
			if (canRead && row.uploadedFile && items.length < params.limit) {
				const setKind = (kind: OsOutputLibraryItem["fileKind"]) => {
					if (kind) item.fileKind = kind;
					if (kind === "pdf" && row.pdfMatch) item.pdfMatch = row.pdfMatch;
					if (isWorkspaceFileMediaKind(kind)) item.fileMediaKind = kind;
				};
				if (revision.revision === 1)
					setKind(uploadedFileKind(row.uploadedFile));
				else
					versionReads.push(async () => {
						setKind(
							await versionFileKind(output, row.uploadedFile, () =>
								params.readRevision(output, revision),
							),
						);
					});
			}
			items.push(item);
			if (items.length > params.limit) break;
		}
		if (items.length > params.limit || indexed.length < pageSize) break;
		const last = indexed[indexed.length - 1]!;
		before = {
			archivedAt: last.archivedAt,
			updatedAt: last.index.updatedAt,
			outputId: last.index.outputId,
			searchExact: last.searchExact,
		};
	} while (true);
	const truncated = items.length > params.limit;
	if (truncated) items.pop();
	for (let start = 0; start < versionReads.length; start += 8) {
		// A missing revision body must not hide unrelated files.
		await Promise.allSettled(
			versionReads.slice(start, start + 8).map((read) => read()),
		);
	}

	// The index has already applied workspace visibility. Read current paths
	// only for the returned files, without republishing existing index rows.
	const byWorkspace = new Map<string, OsOutput[]>();
	for (const { output, workspace, preview } of items) {
		if (!workspace || preview.kind === "unavailable") continue;
		const files = byWorkspace.get(workspace.id) ?? [];
		files.push(output);
		byWorkspace.set(workspace.id, files);
	}
	const workspaces = [...byWorkspace];
	for (let start = 0; start < workspaces.length; start += 8) {
		await Promise.all(
			workspaces.slice(start, start + 8).map(async ([workspaceId, files]) => {
				const rows = await getWorkspaceOutputRuntime().outputQuery(
					{ organizationId: params.organizationId, workspaceId },
					{
						op: "listSummaries",
						options: { outputIds: files.map(({ id }) => id) },
					},
				);
				const summaries = new Map(rows.map((row) => [row.id, row]));
				for (const file of files) {
					const row = summaries.get(file.id);
					file.folderPath = row?.folderPath ?? null;
					file.folderArchive = row?.folderArchive ?? null;
				}
			}),
		);
	}
	return { items, truncated, ...(makers ? { makers } : {}) };
}
