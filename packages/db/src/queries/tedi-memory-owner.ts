/**
 * Tedi memory inside an organization's owner object. The object's move state
 * decides what it serves: nothing while documents are copied in, everything
 * once it is the owner, and reads only while documents are copied back.
 */

import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { eq, lte } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import type { TediMemoryDocumentRow } from "../schema/tedi-memory";
import {
	authorizeMemoryOwner,
	memoryStoreName,
	type MemoryOwnerAccess,
} from "../tenant-store/memory-owner";
import {
	tediMemoryDocuments as ownerDocuments,
	tediMemoryOwnerState,
} from "../tenant-store/memory-schema/tedi-memory";
import type { TenantStore } from "../tenant-store/store";
import {
	deleteTediMemoryDocumentsForOrganization,
	insertTediMemoryDocumentRows,
	listTediMemoryDocumentPage,
} from "./tedi-memory/transfer";
import { TEDI_MEMORY_MOVING_MESSAGE } from "./tedi-memory/routes";
import {
	executeTediMemoryQuery,
	isTediMemoryWrite,
	type OrganizationMemoryOwner,
	type TediMemoryQuery,
} from "./tedi-memory-store";

export type TediMemoryOwnerState = "importing" | "owner" | "released";
/** Rows per copy call. */
export const TEDI_MEMORY_MOVE_PAGE = 100;

/**
 * The owner's move state and the claim of the move that set it. The claim is
 * kept in updatedAt: it is the time that move took the shared route.
 */
async function ownerHold(db: DbQueryClient) {
	const [row] = await db
		.select({
			state: tediMemoryOwnerState.state,
			claim: tediMemoryOwnerState.updatedAt,
		})
		.from(tediMemoryOwnerState)
		.where(eq(tediMemoryOwnerState.slot, 1));
	return row ?? null;
}

async function ownerState(db: DbQueryClient) {
	return (await ownerHold(db))?.state ?? null;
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
		{
			db,
			scope: { organizationId, tediId },
			fenced: false,
			table: ownerDocuments,
		},
		query,
	);
}

/** `claim` names the move; see readTediMemoryStoreRoute. */
export type TediMemoryMoveOperation =
	| { kind: "state" }
	| { kind: "setState"; state: TediMemoryOwnerState; claim: string }
	| { kind: "clear"; claim: string }
	| { kind: "put"; rows: TediMemoryDocumentRow[]; claim: string }
	| { kind: "page"; afterId?: string }
	| { kind: "read"; tediId: string; query: TediMemoryQuery };

/**
 * Operator copy port; the caller takes the shared route first. A state change
 * from an earlier claim than the owner holds is refused (false), and only the
 * import holding the owner may clear or fill it.
 */
export async function executeTediMemoryMove(
	db: DbQueryClient,
	organizationId: string,
	operation: TediMemoryMoveOperation,
): Promise<unknown> {
	switch (operation.kind) {
		case "state":
			return ownerState(db);
		case "setState": {
			const values = { state: operation.state, updatedAt: operation.claim };
			const changed = await db
				.insert(tediMemoryOwnerState)
				.values({ slot: 1, ...values })
				.onConflictDoUpdate({
					target: tediMemoryOwnerState.slot,
					set: values,
					setWhere: lte(tediMemoryOwnerState.updatedAt, operation.claim),
				})
				.returning({ slot: tediMemoryOwnerState.slot });
			return changed.length === 1;
		}
		case "clear":
		case "put": {
			const hold = await ownerHold(db);
			if (hold?.state !== "importing" || hold.claim !== operation.claim)
				throw new Error("Another tedi memory move holds the owner store");
			if (operation.kind === "clear")
				return deleteTediMemoryDocumentsForOrganization(
					db,
					organizationId,
					ownerDocuments,
				);
			if (operation.rows.length > TEDI_MEMORY_MOVE_PAGE)
				throw new Error(`Copy at most ${TEDI_MEMORY_MOVE_PAGE} rows per call`);
			if (operation.rows.some((row) => row.organizationId !== organizationId))
				throw new Error("Tedi memory row is outside this organization");
			return insertTediMemoryDocumentRows(db, operation.rows, ownerDocuments);
		}
		case "page":
			return listTediMemoryDocumentPage(
				db,
				{
					organizationId,
					afterId: operation.afterId,
					limit: TEDI_MEMORY_MOVE_PAGE,
				},
				ownerDocuments,
			);
		case "read":
			// Parity reads compare a store before it serves, so they skip the state check.
			if (isTediMemoryWrite(operation.query))
				throw new Error("The copy port only reads documents");
			return executeTediMemoryQuery(
				{
					db,
					scope: { organizationId, tediId: operation.tediId },
					fenced: false,
					table: ownerDocuments,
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
