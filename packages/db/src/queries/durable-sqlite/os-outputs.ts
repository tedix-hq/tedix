/** Workspace-owned documents with R2 bodies and atomic SQLite writes. */

import {
	and,
	desc,
	eq,
	inArray,
	isNull,
	notInArray,
	or,
	type SQL,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { type OsWorkspaceRow, osWorkspaces } from "../../schema/os-workspaces";
import {
	type NewOsOutputRevisionRow,
	type NewOsOutputRow,
	type OsOutputRevisionRow,
	type OsOutputRow,
	osOutputRevisions,
	osOutputs,
	tenantOsWorkspaceResources,
} from "../../tenant-store/outputs-schema";
import { prefixedColumns } from "../../utils/select";
import type { OsWorkspaceViewer } from "../os-workspaces/workspaces";
import type { TenantStoreDb } from "./tenant-store";

const inIds = (column: SQLWrapper, ids: readonly string[]) =>
	sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/**
 * The object's copy of `osWorkspaceChildVisibleToPredicate`: true unless the
 * file belongs to a private workspace the viewer cannot see.
 */
function workspaceChildVisibleToPredicate(
	db: TenantStoreDb,
	organizationId: string,
	viewer: OsWorkspaceViewer,
): SQL | undefined {
	const workspaceId = osOutputs.workspaceId;
	if (viewer.onlyWorkspaceIds)
		return or(isNull(workspaceId), inIds(workspaceId, viewer.onlyWorkspaceIds));
	const hidden = db
		.select({ id: osWorkspaces.id })
		.from(osWorkspaces)
		.where(
			and(
				eq(osWorkspaces.organizationId, organizationId),
				eq(osWorkspaces.visibility, "private"),
				viewer.userIds.length
					? or(
							isNull(osWorkspaces.ownerUserId),
							sql`NOT (${inIds(osWorkspaces.ownerUserId, viewer.userIds)})`,
						)
					: undefined,
				viewer.workspaceIds?.length
					? sql`NOT (${inIds(osWorkspaces.id, viewer.workspaceIds)})`
					: undefined,
			),
		);
	return or(isNull(workspaceId), notInArray(workspaceId, hidden));
}

/** The directory row and authority marker commit together in WorkspaceDO. */
export function initializeWorkspaceDirectory(
	db: TenantStoreDb,
	workspace: OsWorkspaceRow,
) {
	db.insert(osWorkspaces).values(workspace).onConflictDoNothing().run();
}

/** Only the creating revision counts. A chat may also edit existing files. */
export function listOutputIdsCreatedByWorkspaceConversation(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
	conversationId: string,
): string[] {
	const createdHere = db
		.select({ outputId: osOutputRevisions.outputId })
		.from(osOutputRevisions)
		.where(
			and(
				eq(osOutputRevisions.outputId, osOutputs.id),
				eq(osOutputRevisions.revision, 1),
				// bound-params: The SQLite subquery binds only the conversation ID.
				inArray(
					osOutputRevisions.agentTurnId,
					sql`(select turn_id from turns where conversation_id = ${conversationId})`,
				),
			),
		);
	return db
		.select({ outputId: osOutputs.id })
		.from(osOutputs)
		.where(
			and(
				eq(osOutputs.organizationId, scope.organizationId),
				eq(osOutputs.workspaceId, scope.workspaceId),
				sql`exists ${createdHere}`,
			),
		)
		.orderBy(osOutputs.id)
		.all()
		.map(({ outputId }) => outputId);
}

export interface OsOutputScopeParams {
	organizationId: string;
	outputId: string;
}

export interface ListOsOutputsOptions {
	workspaceId?: string;
	kind?: OsOutputRow["kind"];
	status?: OsOutputRow["status"];
	savedAs?: OsOutputRow["savedAs"];
	limit?: number;
	offset?: number;
}

export type ListWorkspaceOutputSummariesOptions = Pick<
	ListOsOutputsOptions,
	"status"
> & {
	includeSources?: boolean;
	folderPath?: string;
	inFolders?: boolean;
	outputIds?: readonly string[];
	folderArchiveId?: string;
	nativeOnly?: boolean;
};

export type ExpectedActiveOutput = { folderPath?: string; revisionId: string };
export type ExpectedArchivedOutput = {
	archiveId: string;
	updatedAt: string;
	revisionId: string;
};

export interface UpdateOsOutputPatch {
	title?: string;
	status?: OsOutputRow["status"];
	workspaceId?: string;
	pinnedAt?: string | null;
	folderPath?: string | null;
	folderArchive?: OsOutputRow["folderArchive"];
}

/**
 * The path a file gets when a folder that reads the same already holds files.
 * A Mac can save "ü" as two characters, and a new upload sends one: the file
 * joins the folder as stored, so no twin appears and no folder is renamed.
 */
function folderAsStored(
	db: TenantStoreDb,
	organizationId: string,
	path: string,
): string {
	// ASCII has one spelling only.
	// oxlint-disable-next-line no-control-regex
	if (/^[\x00-\x7f]*$/.test(path)) return path;
	const typed = path.split("/");
	const wanted = typed.map((part) => part.normalize("NFC"));
	let stored: string[] = [];
	for (const { folderPath } of db
		.selectDistinct({ folderPath: osOutputs.folderPath })
		.from(osOutputs)
		.where(
			and(
				eq(osOutputs.organizationId, organizationId),
				eq(osOutputs.status, "active"),
				outputFileNotRemoved(),
			),
		)
		.all()) {
		const parts = folderPath?.split("/") ?? [];
		let same = 0;
		while (
			same < wanted.length &&
			parts[same]?.normalize("NFC") === wanted[same]
		)
			same++;
		const exact =
			parts.slice(0, same).join("/") === typed.slice(0, same).join("/");
		if (same > stored.length || (same === stored.length && exact))
			stored = parts.slice(0, same);
	}
	return [...stored, ...typed.slice(stored.length)].join("/");
}

/**
 * Create an output with its revision-1 pointer in one `transactionSync`.
 * `revision.bodyR2Key` is required: bodies stay in R2 on this plane, so the
 * stored `content` is always the empty string.
 */
export async function createOsOutput(
	db: TenantStoreDb,
	output: NewOsOutputRow,
	revision: NewOsOutputRevisionRow,
): Promise<{ output: OsOutputRow; revision: OsOutputRevisionRow }> {
	if (!revision.bodyR2Key) {
		throw new Error(
			"TENANT_STORE_OUTPUT_BODY_INLINE: revision bodies live in R2; bodyR2Key is required.",
		);
	}
	const row = output.folderPath
		? {
				...output,
				folderPath: folderAsStored(
					db,
					output.organizationId,
					output.folderPath,
				),
			}
		: output;
	const { outputRow, revisionRow } = db.transaction((tx) => {
		const outputRows = tx.insert(osOutputs).values(row).returning().all();
		const revisionRows = tx
			.insert(osOutputRevisions)
			.values({ ...revision, content: "" })
			.returning()
			.all();
		return { outputRow: outputRows[0], revisionRow: revisionRows[0] };
	});
	if (!outputRow || !revisionRow) {
		throw new Error("OS output insert returned no row");
	}
	return { output: outputRow, revision: revisionRow };
}

export function getOsOutput(
	db: TenantStoreDb,
	params: OsOutputScopeParams & { hideRemovedFile?: boolean },
): OsOutputRow | undefined {
	return db
		.select()
		.from(osOutputs)
		.where(
			and(
				eq(osOutputs.organizationId, params.organizationId),
				eq(osOutputs.id, params.outputId),
				params.hideRemovedFile ? outputFileNotRemoved() : undefined,
			),
		)
		.get();
}

/**
 * A workspace's newest active sheet with exactly this title, with its current
 * revision. Server jobs use it to find a configured sheet by name, such as a
 * factory source's rules sheet.
 */
export async function getActiveSheetByTitle(
	db: TenantStoreDb,
	params: { organizationId: string; workspaceId: string; title: string },
): Promise<{ output: OsOutputRow; revision: OsOutputRevisionRow } | undefined> {
	const rows = db
		.select({
			output: prefixedColumns(osOutputs, "output"),
			revision: prefixedColumns(osOutputRevisions, "revision"),
		})
		.from(osOutputs)
		.innerJoin(
			osOutputRevisions,
			and(
				eq(osOutputRevisions.id, osOutputs.currentRevisionId),
				eq(osOutputRevisions.organizationId, params.organizationId),
				eq(osOutputRevisions.outputId, osOutputs.id),
			),
		)
		.where(
			and(
				eq(osOutputs.organizationId, params.organizationId),
				eq(osOutputs.workspaceId, params.workspaceId),
				eq(osOutputs.kind, "sheet"),
				eq(osOutputs.status, "active"),
				eq(osOutputs.title, params.title),
			),
		)
		.orderBy(desc(osOutputs.updatedAt), desc(osOutputs.id))
		.limit(1)
		.all();
	return rows[0];
}

/** A published upload and its document share an id. Removing the file leaves
 * its revision history intact. Ordinary documents have no matching file. */
export function outputFileNotRemoved() {
	const file = tenantOsWorkspaceResources;
	return sql`not exists (
		select 1 from ${file}
		where ${file.id} = ${osOutputs.id}
		and ${file.organizationId} = ${osOutputs.organizationId}
		and ${file.workspaceId} = ${osOutputs.workspaceId}
		and ${file.providerId} = 'tedix'
		and ${file.resourceType} = 'file'
		and ${file.status} = 'removed'
	)`;
}

/** A literal, case-sensitive subtree match; folder names can contain % and _. */
export function folderPathOrDescendant(path: string) {
	return sql`(${osOutputs.folderPath} = ${path} or substr(${osOutputs.folderPath}, 1, length(${path}) + 1) = ${`${path}/`})`;
}

export async function listOsOutputs(
	db: TenantStoreDb,
	organizationId: string,
	viewer: OsWorkspaceViewer,
	options: ListOsOutputsOptions = {},
): Promise<OsOutputRow[]> {
	const conditions = [
		eq(osOutputs.organizationId, organizationId),
		outputFileNotRemoved(),
		workspaceChildVisibleToPredicate(db, organizationId, viewer),
	];
	if (options.workspaceId) {
		conditions.push(eq(osOutputs.workspaceId, options.workspaceId));
	}
	if (options.kind) {
		conditions.push(eq(osOutputs.kind, options.kind));
	}
	if (options.status) {
		conditions.push(eq(osOutputs.status, options.status));
	}
	if (options.savedAs) {
		conditions.push(eq(osOutputs.savedAs, options.savedAs));
	}
	return db
		.select()
		.from(osOutputs)
		.where(and(...conditions))
		.orderBy(...outputListOrder)
		.limit(Math.min(Math.max(options.limit ?? 100, 1), 500))
		.offset(options.offset ?? 0);
}

const outputListOrder = [
	desc(sql`${osOutputs.pinnedAt} is not null`),
	desc(osOutputs.updatedAt),
	desc(osOutputs.id),
];

/** Read the whole workspace list and, when requested, each current revision's
 * access envelope in the same snapshot. No revision bodies are selected. */
export function listWorkspaceOutputSummaries(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
	options: ListWorkspaceOutputSummariesOptions = {},
) {
	const files = db
		.select({
			id: osOutputs.id,
			title: osOutputs.title,
			kind: osOutputs.kind,
			folderPath: osOutputs.folderPath,
			folderArchive: osOutputs.folderArchive,
			updatedAt: osOutputs.updatedAt,
			revisionId: osOutputs.currentRevisionId,
			accessEnvelope: options.includeSources
				? osOutputRevisions.accessEnvelope
				: sql<null>`null`.as("access_envelope"),
		})
		.from(osOutputs);
	const query = options.includeSources
		? files.leftJoin(
				osOutputRevisions,
				and(
					eq(osOutputRevisions.id, osOutputs.currentRevisionId),
					eq(osOutputRevisions.organizationId, osOutputs.organizationId),
					eq(osOutputRevisions.outputId, osOutputs.id),
				),
			)
		: files;
	return query
		.where(
			and(
				eq(osOutputs.organizationId, scope.organizationId),
				eq(osOutputs.workspaceId, scope.workspaceId),
				options.status ? eq(osOutputs.status, options.status) : undefined,
				options.folderPath
					? folderPathOrDescendant(options.folderPath)
					: undefined,
				options.inFolders
					? sql`${osOutputs.folderPath} is not null`
					: undefined,
				options.outputIds
					? sql`${osOutputs.id} in (select value from json_each(${JSON.stringify(options.outputIds)}))`
					: undefined,
				options.folderArchiveId
					? sql`json_extract(${osOutputs.folderArchive}, '$.id') = ${options.folderArchiveId}`
					: undefined,
				options.nativeOnly
					? sql`${osOutputs.kind} in ('document', 'sheet', 'presentation') and not exists (
						select 1 from ${tenantOsWorkspaceResources} as upload
						where upload.id = ${osOutputs.id}
						and upload.organization_id = ${osOutputs.organizationId}
						and upload.workspace_id = ${osOutputs.workspaceId}
						and upload.provider_id = 'tedix' and upload.resource_type = 'file'
					)`
					: undefined,
				outputFileNotRemoved(),
			),
		)
		.orderBy(...outputListOrder)
		.all();
}

export function updateOsOutput(
	db: TenantStoreDb,
	params: OsOutputScopeParams,
	patch: UpdateOsOutputPatch,
	expectedActive?: ExpectedActiveOutput,
	expectedArchived?: ExpectedArchivedOutput,
): OsOutputRow | undefined {
	return db
		.update(osOutputs)
		.set({
			...patch,
			...(patch.folderPath
				? {
						folderPath: folderAsStored(
							db,
							params.organizationId,
							patch.folderPath,
						),
					}
				: {}),
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(osOutputs.organizationId, params.organizationId),
				eq(osOutputs.id, params.outputId),
				expectedActive
					? and(
							eq(osOutputs.status, "active"),
							expectedActive.folderPath === undefined
								? undefined
								: eq(osOutputs.folderPath, expectedActive.folderPath),
							eq(osOutputs.currentRevisionId, expectedActive.revisionId),
							outputFileNotRemoved(),
						)
					: undefined,
				expectedArchived
					? and(
							eq(osOutputs.status, "archived"),
							sql`json_extract(${osOutputs.folderArchive}, '$.id') = ${expectedArchived.archiveId}`,
							eq(osOutputs.updatedAt, expectedArchived.updatedAt),
							eq(osOutputs.currentRevisionId, expectedArchived.revisionId),
							outputFileNotRemoved(),
						)
					: undefined,
			),
		)
		.returning()
		.get();
}

export function setOsOutputsFolder(
	db: TenantStoreDb,
	scope: { organizationId: string; workspaceId: string },
	outputIds: string[],
	folderPath: string | null,
) {
	return db
		.update(osOutputs)
		.set({
			folderPath:
				folderPath && folderAsStored(db, scope.organizationId, folderPath),
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(osOutputs.organizationId, scope.organizationId),
				eq(osOutputs.workspaceId, scope.workspaceId),
				inIds(osOutputs.id, outputIds),
				outputFileNotRemoved(),
			),
		)
		.returning()
		.all();
}

/**
 * Delete the output and its revisions in one transaction. Revisions are
 * deleted explicitly: DO SQLite does not enforce foreign keys by default, so
 * the cascade the platform plane relies on is expressed here as the second
 * statement.
 */
export async function deleteOsOutput(
	db: TenantStoreDb,
	params: OsOutputScopeParams,
): Promise<boolean> {
	return db.transaction((tx) => {
		tx.delete(osOutputRevisions)
			.where(
				and(
					eq(osOutputRevisions.organizationId, params.organizationId),
					eq(osOutputRevisions.outputId, params.outputId),
				),
			)
			.run();
		const deleted = tx
			.delete(osOutputs)
			.where(
				and(
					eq(osOutputs.organizationId, params.organizationId),
					eq(osOutputs.id, params.outputId),
				),
			)
			.returning({ id: osOutputs.id })
			.all();
		return deleted.length > 0;
	});
}
