/**
 * Choose where one tedi's memory documents are read and written. The shared
 * store serves until an operator moves the organization; the route row, not
 * the request, decides. While a move is in progress writes are refused.
 */

import type { MemoryOwnerAccess } from "@tedix/db/tenant-store/memory-owner";
import { getTediMemoryStoreRoute } from "@tedix/db/queries/tedi-memory";
import { TEDI_MEMORY_MOVING_MESSAGE } from "@tedix/db/queries/tedi-memory";
import {
	isTediMemoryWrite,
	sharedTediMemoryStore,
	type OrganizationMemoryOwner,
	type TediMemoryQuery,
	type TediMemoryStore,
	type TediMemoryStoreScope,
} from "@tedix/db/queries/tedi-memory-store";
import { auditActor } from "../rpc/audit-helpers";
import { createError, ErrorCodes, type BaseContext } from "../rpc/orpc";

/** The workspace runtime's tedi memory port (`InternalEntrypoint.ownedTediMemory`). */
export interface TediMemoryRuntime {
	ownedTediMemory(
		owner: OrganizationMemoryOwner,
		access: MemoryOwnerAccess,
		tediId: string,
		query: TediMemoryQuery,
	): Promise<unknown>;
}

const moving = () =>
	createError(ErrorCodes.CONFLICT, TEDI_MEMORY_MOVING_MESSAGE);

function surfaceMoves(
	store: TediMemoryStore,
	readOnly: boolean,
): TediMemoryStore {
	const guarded = async (query: TediMemoryQuery) => {
		if (readOnly && isTediMemoryWrite(query)) throw moving();
		try {
			return await store(query);
		} catch (error) {
			if (
				error instanceof Error &&
				error.message.includes(TEDI_MEMORY_MOVING_MESSAGE)
			)
				throw moving();
			throw error;
		}
	};
	return guarded as TediMemoryStore;
}

/** Call after the caller is authorized for this organization's tedi. */
export async function tediMemoryStore(
	context: BaseContext,
	scope: TediMemoryStoreScope,
): Promise<TediMemoryStore> {
	const plane = await getTediMemoryStoreRoute(context.db, scope.organizationId);
	if (plane === "shared" || plane === "importing")
		return surfaceMoves(
			sharedTediMemoryStore(context.db, scope),
			plane === "importing",
		);
	const runtime = context.env.WORKSPACE_RUNTIME as unknown as
		| TediMemoryRuntime
		| undefined;
	// The organization's memory lives only in its owner store now; never fall back.
	if (!runtime)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The organization memory store is unavailable",
		);
	const { actorType, actorId } = auditActor(context);
	const owner = {
		kind: "organization",
		organizationId: scope.organizationId,
	} as const;
	const access = {
		organizationId: scope.organizationId,
		principalId: `${actorType}:${actorId}`,
		workspaceIds: [],
	};
	const store = ((query: TediMemoryQuery) =>
		runtime.ownedTediMemory(
			owner,
			access,
			scope.tediId,
			query,
		)) as TediMemoryStore;
	return surfaceMoves(store, plane === "restoring");
}
