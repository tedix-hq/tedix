/**
 * Tedi memory inside an organization's owner object. The object's move state
 * decides what it serves: nothing while documents are copied in, everything
 * once it is the owner, and reads only while documents are copied back.
 */

import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { eq } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import type { TediMemoryDocumentRow } from "../schema/tedi-memory";
import {
	authorizeMemoryOwner,
	memoryStoreName,
	type MemoryOwnerAccess,
} from "../tenant-store/memory-owner";
import { tediMemoryOwnerState } from "../tenant-store/memory-schema/tedi-memory";
import type { TenantStore } from "../tenant-store/store";
import {
	deleteTediMemoryDocumentsForOrganization,
	insertTediMemoryDocumentRows,
	listTediMemoryDocumentPage,
	TEDI_MEMORY_MOVING_MESSAGE,
} from "./tedi-memory";
import {
	executeTediMemoryQuery,
	isTediMemoryWrite,
	type OrganizationMemoryOwner,
	type TediMemoryQuery,
} from "./tedi-memory-store";

export type TediMemoryOwnerState = "importing" | "owner" | "released";
/** Rows per copy call. */
export const TEDI_MEMORY_MOVE_PAGE = 100;

async function ownerState(db: DbQueryClient) {
	const [row] = await db
		.select({ state: tediMemoryOwnerState.state })
		.from(tediMemoryOwnerState)
		.where(eq(tediMemoryOwnerState.slot, 1));
	return row?.state ?? null;
}

/** Gateway reads and writes, served only by the authoritative owner. */
export async function executeOwnedTediMemory(
	db: DbQueryClient,
	organizationId: string,
	tediId: string,
	query: TediMemoryQuery,
): Promise<unknown> {
	const state = await ownerState(db);
	if (state !== "owner" && (state !== "released" || isTediMemoryWrite(query)))
		throw new Error(TEDI_MEMORY_MOVING_MESSAGE);
	return executeTediMemoryQuery(
		{ db, scope: { organizationId, tediId }, fenced: false },
		query,
	);
}

export type TediMemoryMoveOperation =
	| { kind: "state" }
	| { kind: "setState"; state: TediMemoryOwnerState }
	| { kind: "clear" }
	| { kind: "put"; rows: TediMemoryDocumentRow[] }
	| { kind: "page"; afterId?: string }
	| { kind: "read"; tediId: string; query: TediMemoryQuery };

/** Operator copy port; the caller holds the shared route fence first. */
export async function executeTediMemoryMove(
	db: DbQueryClient,
	organizationId: string,
	operation: TediMemoryMoveOperation,
): Promise<unknown> {
	switch (operation.kind) {
		case "state":
			return ownerState(db);
		case "setState": {
			const updatedAt = new Date().toISOString();
			await db
				.insert(tediMemoryOwnerState)
				.values({ slot: 1, state: operation.state, updatedAt })
				.onConflictDoUpdate({
					target: tediMemoryOwnerState.slot,
					set: { state: operation.state, updatedAt },
				});
			return operation.state;
		}
		case "clear":
		case "put": {
			if ((await ownerState(db)) === "owner")
				throw new Error("The owner store is serving; release it first");
			if (operation.kind === "clear")
				return deleteTediMemoryDocumentsForOrganization(db, organizationId);
			if (operation.rows.length > TEDI_MEMORY_MOVE_PAGE)
				throw new Error(`Copy at most ${TEDI_MEMORY_MOVE_PAGE} rows per call`);
			if (operation.rows.some((row) => row.organizationId !== organizationId))
				throw new Error("Tedi memory row is outside this organization");
			return insertTediMemoryDocumentRows(db, operation.rows);
		}
		case "page":
			return listTediMemoryDocumentPage(db, {
				organizationId,
				afterId: operation.afterId,
				limit: TEDI_MEMORY_MOVE_PAGE,
			});
		case "read":
			// Parity reads compare a store before it serves, so they skip the state check.
			if (isTediMemoryWrite(operation.query))
				throw new Error("The copy port only reads documents");
			return executeTediMemoryQuery(
				{
					db,
					scope: { organizationId, tediId: operation.tediId },
					fenced: false,
				},
				operation.query,
			);
		default:
			throw new Error("Unknown tedi memory move operation");
	}
}

export async function queryTediMemoryMove(
	config: { namespace: DurableObjectNamespace<TenantStore>; env: unknown },
	requested: OrganizationMemoryOwner,
	access: MemoryOwnerAccess,
	operation: TediMemoryMoveOperation,
): Promise<unknown> {
	const owner = authorizeMemoryOwner(requested, access);
	const store = durableObjectStubByName(
		config.namespace,
		config.env,
		memoryStoreName(owner),
	);
	return store.ownedTediMemoryMove(owner, operation);
}
