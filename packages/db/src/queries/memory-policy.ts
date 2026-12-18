import type { MemoryPolicyOverrides } from "@tedix/api-contract/schemas/memory-policy";
import { and, desc, eq } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	memoryPolicyRevisions,
	type MemoryPolicyRevisionRow,
} from "../schema/memory-policy";

export type MemoryPolicyScopeKind = MemoryPolicyRevisionRow["scopeKind"];

export interface MemoryPolicyScopeParams {
	organizationId: string;
	scopeKind: MemoryPolicyScopeKind;
	scopeId: string;
}

const HISTORY_LIMIT = 20;

function scopeWhere(
	table: typeof memoryPolicyRevisions,
	params: MemoryPolicyScopeParams,
) {
	return and(
		eq(table.organizationId, params.organizationId),
		eq(table.scopeKind, params.scopeKind),
		eq(table.scopeId, params.scopeId),
	);
}

/** A scope's revisions, newest first; the first is its current setting. */
export async function listMemoryPolicyRevisions(
	db: DbQueryClient,
	params: MemoryPolicyScopeParams & { limit?: number },
): Promise<MemoryPolicyRevisionRow[]> {
	const table = coreTable(db, memoryPolicyRevisions);
	return db
		.select()
		.from(table)
		.where(scopeWhere(table, params))
		.orderBy(desc(table.revision))
		.limit(Math.min(params.limit ?? HISTORY_LIMIT, HISTORY_LIMIT));
}

/** The current revision of each given scope that has one. */
export async function readMemoryPolicyHeads(
	db: DbQueryClient,
	scopes: MemoryPolicyScopeParams[],
): Promise<MemoryPolicyRevisionRow[]> {
	const heads = await Promise.all(
		scopes.map((scope) =>
			listMemoryPolicyRevisions(db, { ...scope, limit: 1 }).then(
				([head]) => head,
			),
		),
	);
	return heads.filter((head) => head !== undefined);
}

export async function getMemoryPolicyRevision(
	db: DbQueryClient,
	params: MemoryPolicyScopeParams & { revisionId: string },
): Promise<MemoryPolicyRevisionRow | undefined> {
	const table = coreTable(db, memoryPolicyRevisions);
	const [row] = await db
		.select()
		.from(table)
		.where(and(scopeWhere(table, params), eq(table.id, params.revisionId)))
		.limit(1);
	return row;
}

/**
 * Append the next revision of a scope. Returns null when another change
 * already took that revision number, so the caller can report a conflict.
 */
export async function appendMemoryPolicyRevision(
	db: DbQueryClient,
	params: MemoryPolicyScopeParams & {
		revision: number;
		overrides: MemoryPolicyOverrides;
		changeSummary: string | null;
		rollbackOfRevisionId: string | null;
		createdBy: string;
		now: string;
	},
): Promise<MemoryPolicyRevisionRow | null> {
	const table = coreTable(db, memoryPolicyRevisions);
	const row: MemoryPolicyRevisionRow = {
		id: crypto.randomUUID(),
		organizationId: params.organizationId,
		scopeKind: params.scopeKind,
		scopeId: params.scopeId,
		revision: params.revision,
		overrides: params.overrides,
		changeSummary: params.changeSummary,
		rollbackOfRevisionId: params.rollbackOfRevisionId,
		createdBy: params.createdBy,
		createdAt: params.now,
	};
	const inserted = await db
		.insert(table)
		.values(row)
		.onConflictDoNothing()
		.returning({ id: table.id });
	return inserted.length ? row : null;
}
