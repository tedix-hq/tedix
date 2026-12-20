/** Workspace-owned documents with R2 bodies and atomic SQLite writes. */

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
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
import {
	type OsWorkspaceViewer,
	osWorkspaceChildVisibleToPredicate,
} from "../os-workspaces/workspaces";
import type { TenantStoreDb } from "./tenant-store";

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
	limit?: number;
	offset?: number;
}

export interface UpdateOsOutputPatch {
	title?: string;
	status?: OsOutputRow["status"];
	workspaceId?: string;
	pinnedAt?: string | null;
	folderPath?: string | null;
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
	const { outputRow, revisionRow } = db.transaction((tx) => {
		const outputRows = tx.insert(osOutputs).values(output).returning().all();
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

export async function getOsOutput(
	db: TenantStoreDb,
	params: OsOutputScopeParams & { hideRemovedFile?: boolean },
): Promise<OsOutputRow | undefined> {
	const [row] = await db
		.select()
		.from(osOutputs)
		.where(
			and(
				eq(osOutputs.organizationId, params.organizationId),
				eq(osOutputs.id, params.outputId),
				params.hideRemovedFile ? outputFileNotRemoved() : undefined,
			),
		)
		.limit(1);
	return row;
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

export async function listOsOutputs(
	db: TenantStoreDb,
	organizationId: string,
	viewer: OsWorkspaceViewer,
	options: ListOsOutputsOptions = {},
): Promise<OsOutputRow[]> {
	const conditions = [
		eq(osOutputs.organizationId, organizationId),
		outputFileNotRemoved(),
		// The db argument only constructs the hidden-workspace subquery; the SQL
		// it emits is client-agnostic, so the platform predicate signature is
		// satisfied with this module's client.
		osWorkspaceChildVisibleToPredicate(
			db as unknown as DbQueryClient,
			organizationId,
			osOutputs.workspaceId,
			viewer,
		),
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
	return db
		.select()
		.from(osOutputs)
		.where(and(...conditions))
		.orderBy(
			desc(sql`${osOutputs.pinnedAt} is not null`),
			desc(osOutputs.updatedAt),
			desc(osOutputs.id),
		)
		.limit(Math.min(Math.max(options.limit ?? 100, 1), 500))
		.offset(options.offset ?? 0);
}

export async function updateOsOutput(
	db: TenantStoreDb,
	params: OsOutputScopeParams,
	patch: UpdateOsOutputPatch,
): Promise<OsOutputRow | undefined> {
	const [row] = await db
		.update(osOutputs)
		.set({ ...patch, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(osOutputs.organizationId, params.organizationId),
				eq(osOutputs.id, params.outputId),
			),
		)
		.returning();
	return row;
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
