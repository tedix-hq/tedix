/**
 * Move one organization's tedi memory documents between the shared store and
 * its owner object, and back. Each move takes the shared route with a new
 * claim, copies every row as stored, and switches only when the parity
 * report passes. The owner object and the shared copy accept a step only
 * from the move holding the latest claim, so a retried or overlapping move
 * stops the earlier one instead of overwriting the store that serves.
 */

import type { DbQueryClient } from "../../query-client";
import type { TediMemoryDocumentRow } from "../../schema/tedi-memory";
import { TEDI_MEMORY_MOVE_PAGE } from "../tedi-memory-owner";
import {
	moveTediMemoryStoreRoute,
	readTediMemoryStoreRoute,
	type TediMemoryStoreRoute,
} from "../tedi-memory/routes";
import {
	clearTediMemoryForRestore,
	insertTediMemoryRowsForRestore,
	listExistingTediIds,
} from "../tedi-memory/transfer";
import { readAllTediMemoryRows, sharedTediMemoryCopySide } from "./copy-side";
import { compareTediMemoryStores } from "./parity";
import type {
	TediMemoryCopySide,
	TediMemoryMoveInput,
	TediMemoryMoveResult,
	TediMemoryOwnerPort,
} from "./types";

interface TediMemoryCopyTarget extends TediMemoryCopySide {
	clear(): Promise<unknown>;
	put(rows: TediMemoryDocumentRow[]): Promise<unknown>;
}

/** The shared rows as a target only the restore holding `claim` may fill. */
function sharedRestoreTarget(
	db: DbQueryClient,
	organizationId: string,
	claim: string,
): TediMemoryCopyTarget {
	const holds = (held: boolean) => {
		if (!held) throw new Error(ROUTE_CHANGED);
	};
	return {
		...sharedTediMemoryCopySide(db, organizationId),
		clear: async () =>
			holds(await clearTediMemoryForRestore(db, { organizationId, claim })),
		put: async (rows) =>
			holds(
				await insertTediMemoryRowsForRestore(db, {
					organizationId,
					claim,
					rows,
				}),
			),
	};
}

function ownerCopyTarget(
	owner: TediMemoryOwnerPort,
	claim: string,
): TediMemoryCopyTarget {
	return {
		page: (afterId) => owner.page(afterId),
		read: (tediId, query) => owner.read(tediId, query),
		clear: () => owner.clear(claim),
		put: (rows) => owner.put(rows, claim),
	};
}

const ROUTE_CHANGED = "Another tedi memory move took the route";

/** A route time later than the current one, so claims are unique and ordered. */
function nextClaim(route: TediMemoryStoreRoute) {
	const after = route.claim === null ? 0 : Date.parse(route.claim) + 1;
	return new Date(Math.max(Date.now(), after)).toISOString();
}

async function copyAll(
	from: TediMemoryCopySide,
	to: TediMemoryCopyTarget,
	keep: (row: TediMemoryDocumentRow) => boolean,
) {
	await to.clear();
	let afterId: string | undefined;
	for (;;) {
		const page = await from.page(afterId);
		const rows = page.filter(keep);
		if (rows.length) await to.put(rows);
		if (page.length < TEDI_MEMORY_MOVE_PAGE) return;
		afterId = page.at(-1)!.id;
	}
}

/**
 * Copy the shared rows into the owner object and switch the route to it.
 * Re-running after a failure, or while another import runs, takes the route
 * again and starts the copy again; the earlier import can no longer change
 * the owner or the route. After a switch it changes nothing.
 */
export async function importTediMemoryToOwner(
	input: TediMemoryMoveInput,
): Promise<TediMemoryMoveResult> {
	const { organizationId, shared, owner } = input;
	const route = await readTediMemoryStoreRoute(shared, organizationId);
	if (route.plane === "owner")
		return {
			status: "unchanged",
			plane: route.plane,
			reason: "The owner store already serves this organization",
		};
	if (route.plane === "restoring")
		return {
			status: "refused",
			plane: route.plane,
			reason: "A restore to the shared store is in progress",
		};
	const claim = nextClaim(route);
	// Once the route is importing, the shared store refuses writes and the
	// owner object serves nothing until the switch.
	if (
		!(await moveTediMemoryStoreRoute(shared, {
			organizationId,
			from: route.plane,
			fromClaim: route.claim,
			to: "importing",
			updatedBy: input.actor,
			updatedAt: claim,
		})) ||
		!(await owner.setState("importing", claim))
	)
		return refused(input, ROUTE_CHANGED);
	const source = sharedTediMemoryCopySide(shared, organizationId);
	await copyAll(source, ownerCopyTarget(owner, claim), () => true);
	const report = await compareTediMemoryStores({
		organizationId,
		direction: "import",
		source,
		target: owner,
		owner,
	});
	if (!report.ok)
		return { status: "parity_failed", plane: "importing", report };
	if (!(await owner.setState("owner", claim)))
		return refused(input, ROUTE_CHANGED);
	if (
		!(await moveTediMemoryStoreRoute(shared, {
			organizationId,
			from: "importing",
			fromClaim: claim,
			to: "owner",
			updatedBy: input.actor,
			updatedAt: nextClaim({ plane: "importing", claim }),
			parityDigest: report.digest,
		}))
	) {
		// The route never reached the owner, so it served no writes.
		await owner.setState("released", claim);
		return refused(input, "The route changed before the switch");
	}
	return { status: "switched", plane: "owner", report };
}

async function refused(
	input: TediMemoryMoveInput,
	reason: string,
): Promise<TediMemoryMoveResult> {
	const route = await readTediMemoryStoreRoute(
		input.shared,
		input.organizationId,
	);
	return { status: "refused", plane: route.plane, reason };
}

/** Leave an unfinished import: the shared store serves again and the owner stops. */
export async function abortTediMemoryImport(
	input: TediMemoryMoveInput,
): Promise<TediMemoryMoveResult> {
	const { organizationId, shared, owner } = input;
	const route = await readTediMemoryStoreRoute(shared, organizationId);
	if (route.plane !== "importing")
		return {
			status: "unchanged",
			plane: route.plane,
			reason: "No import is in progress",
		};
	const claim = nextClaim(route);
	// Taking the route first stops the import from switching to the owner.
	if (
		!(await moveTediMemoryStoreRoute(shared, {
			organizationId,
			from: "importing",
			fromClaim: route.claim,
			to: "shared",
			updatedBy: input.actor,
			updatedAt: claim,
		}))
	)
		return refused(input, "The route changed");
	// False only when a later import already holds the owner again.
	await owner.setState("released", claim);
	return {
		status: "unchanged",
		plane: "shared",
		reason: "The import was stopped; the shared store serves",
	};
}

/**
 * Copy the owner rows back to the shared store and switch the route to it.
 * The owner keeps its rows, read-only, as the restore point. Re-running takes
 * the route again; the earlier restore can then no longer write shared rows.
 */
export async function restoreTediMemoryToShared(
	input: TediMemoryMoveInput,
): Promise<TediMemoryMoveResult> {
	const { organizationId, shared, owner } = input;
	const route = await readTediMemoryStoreRoute(shared, organizationId);
	if (route.plane === "shared")
		return {
			status: "unchanged",
			plane: route.plane,
			reason: "The shared store already serves this organization",
		};
	if (route.plane === "importing")
		return {
			status: "refused",
			plane: route.plane,
			reason: "An import is in progress; stop it instead",
		};
	const claim = nextClaim(route);
	// The owner takes writes until it is released, so read its rows after that.
	if (
		!(await moveTediMemoryStoreRoute(shared, {
			organizationId,
			from: route.plane,
			fromClaim: route.claim,
			to: "restoring",
			updatedBy: input.actor,
			updatedAt: claim,
		})) ||
		!(await owner.setState("released", claim))
	)
		return refused(input, ROUTE_CHANGED);
	const ownerRows = await readAllTediMemoryRows(owner);
	const tediIds = [...new Set(ownerRows.map((row) => row.tediId))];
	const existing = new Set(
		await listExistingTediIds(shared, { organizationId, tediIds }),
	);
	const skippedTedis = tediIds.filter((id) => !existing.has(id));
	const target = sharedRestoreTarget(shared, organizationId, claim);
	await copyAll(owner, target, (row) => existing.has(row.tediId));
	const report = await compareTediMemoryStores({
		organizationId,
		direction: "restore",
		source: owner,
		target,
		owner,
		skippedTedis,
	});
	if (!report.ok)
		return { status: "parity_failed", plane: "restoring", report };
	if (
		!(await moveTediMemoryStoreRoute(shared, {
			organizationId,
			from: "restoring",
			fromClaim: claim,
			to: "shared",
			updatedBy: input.actor,
			updatedAt: nextClaim({ plane: "restoring", claim }),
			parityDigest: report.digest,
		}))
	)
		return refused(input, "The route changed before the switch");
	return { status: "switched", plane: "shared", report };
}
