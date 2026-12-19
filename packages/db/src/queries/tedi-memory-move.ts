/**
 * Move one organization's tedi memory documents between the shared store and
 * its owner object, and back. Each move takes the shared route with a new
 * claim, copies every row as stored, and switches only when the parity
 * report passes. The owner object and the shared copy accept a step only
 * from the move holding the latest claim, so a retried or overlapping move
 * stops the earlier one instead of overwriting the store that serves.
 */

import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { DbQueryClient } from "../query-client";
import type {
	TediMemoryDocumentRow,
	TediMemoryStorePlane,
} from "../schema/tedi-memory";
import {
	moveTediMemoryStoreRoute,
	readTediMemoryStoreRoute,
	type TediMemoryStoreRoute,
} from "./tedi-memory/routes";
import {
	clearTediMemoryForRestore,
	insertTediMemoryRowsForRestore,
	listExistingTediIds,
	listTediMemoryDocumentPage,
} from "./tedi-memory/transfer";
import {
	TEDI_MEMORY_MOVE_PAGE,
	type TediMemoryOwnerState,
} from "./tedi-memory-owner";
import {
	localTediMemoryStore,
	type TediMemoryQuery,
} from "./tedi-memory-store";

/** One side of a comparison. `read` runs the gateway's read operations for one tedi. */
export interface TediMemoryCopySide {
	page(afterId?: string): Promise<TediMemoryDocumentRow[]>;
	read(tediId: string, query: TediMemoryQuery): Promise<unknown>;
}

interface TediMemoryCopyTarget extends TediMemoryCopySide {
	clear(): Promise<unknown>;
	put(rows: TediMemoryDocumentRow[]): Promise<unknown>;
}

export interface TediMemoryOwnerPort extends TediMemoryCopySide {
	state(): Promise<TediMemoryOwnerState | null>;
	/** False, with nothing changed, when a move with a later claim holds the owner. */
	setState(state: TediMemoryOwnerState, claim: string): Promise<boolean>;
	/** Refused unless the import holding `claim` holds the owner. */
	clear(claim: string): Promise<unknown>;
	put(rows: TediMemoryDocumentRow[], claim: string): Promise<unknown>;
	/** Resolves true when the owner port refuses another organization's owner. */
	refusesOtherOrganization(): Promise<boolean>;
}

export interface TediMemoryMoveInput {
	organizationId: string;
	/** Recorded on the route, for example `operator:<id>`. */
	actor: string;
	shared: DbQueryClient;
	owner: TediMemoryOwnerPort;
}

export interface TediMemoryParityReport {
	organizationId: string;
	direction: "import" | "restore";
	source: { rows: number; digest: string };
	target: { rows: number; digest: string };
	/** Row ids, at most 50 each. */
	missing: string[];
	unexpected: string[];
	changed: string[];
	/** Rows of tedis deleted from the shared store; they cannot be restored there. */
	skippedTedis: string[];
	queries: {
		compared: number;
		mismatched: { tediId: string; operation: string; name?: string }[];
	};
	denial: { otherTedi: boolean; otherOrganization: boolean };
	ok: boolean;
	digest: string;
}

export type TediMemoryMoveResult =
	| {
			status: "switched" | "parity_failed";
			plane: TediMemoryStorePlane;
			report: TediMemoryParityReport;
	  }
	| {
			status: "unchanged" | "refused";
			plane: TediMemoryStorePlane;
			reason: string;
	  };

const PROBE_TEDI = "tedi-memory-parity-probe";

export function sharedTediMemoryCopySide(
	db: DbQueryClient,
	organizationId: string,
): TediMemoryCopySide {
	return {
		page: (afterId) =>
			listTediMemoryDocumentPage(db, {
				organizationId,
				afterId,
				limit: TEDI_MEMORY_MOVE_PAGE,
			}),
		// Parity reads the shared rows directly; the route fence is for writes.
		read: (tediId, query) =>
			localTediMemoryStore(db, { organizationId, tediId })(query),
	};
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

async function readAll(side: TediMemoryCopySide) {
	const rows: TediMemoryDocumentRow[] = [];
	for (;;) {
		const page = await side.page(rows.at(-1)?.id);
		rows.push(...page);
		if (page.length < TEDI_MEMORY_MOVE_PAGE) return rows;
	}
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

async function rowHashes(rows: TediMemoryDocumentRow[]) {
	const hashes = new Map<string, string>();
	for (const row of rows)
		hashes.set(row.id, await sha256Hex(stableStringify(row)));
	const digest = await sha256Hex(
		[...hashes].map(([id, hash]) => `${id}:${hash}`).join("\n"),
	);
	return { hashes, digest };
}

/** Compare every row and the gateway's read results for each tedi, in order. */
export async function compareTediMemoryStores(input: {
	organizationId: string;
	direction: "import" | "restore";
	source: TediMemoryCopySide;
	target: TediMemoryCopySide;
	owner: TediMemoryOwnerPort;
	skippedTedis?: readonly string[];
}): Promise<TediMemoryParityReport> {
	const skipped = new Set(input.skippedTedis ?? []);
	const sourceRows = (await readAll(input.source)).filter(
		(row) => !skipped.has(row.tediId),
	);
	const targetRows = await readAll(input.target);
	const source = await rowHashes(sourceRows);
	const target = await rowHashes(targetRows);
	const missing = [...source.hashes.keys()].filter(
		(id) => !target.hashes.has(id),
	);
	const unexpected = [...target.hashes.keys()].filter(
		(id) => !source.hashes.has(id),
	);
	const changed = [...source.hashes].filter(
		([id, hash]) => target.hashes.has(id) && target.hashes.get(id) !== hash,
	);

	const mismatched: TediMemoryParityReport["queries"]["mismatched"] = [];
	let compared = 0;
	const same = async (
		tediId: string,
		query: TediMemoryQuery,
		name?: string,
	) => {
		compared++;
		const [a, b] = await Promise.all([
			input.source.read(tediId, query),
			input.target.read(tediId, query),
		]);
		if (stableStringify(a) !== stableStringify(b))
			mismatched.push({ tediId, operation: query.operation, name });
	};
	const tediIds = [...new Set(sourceRows.map((row) => row.tediId))].sort();
	for (const tediId of tediIds) {
		await same(tediId, { operation: "documents", input: {} });
		await same(tediId, { operation: "notes", input: {} });
		const documents = new Map(
			sourceRows
				.filter((row) => row.tediId === tediId)
				.map((row) => [`${row.kind}\u0000${row.name}`, row]),
		);
		for (const { kind, name } of documents.values()) {
			const document = { kind, name };
			await same(tediId, { operation: "current", input: document }, name);
			await same(tediId, { operation: "history", input: document }, name);
			await same(
				tediId,
				{ operation: "versions", input: { ...document, limit: 20 } },
				name,
			);
		}
	}

	// Another tedi sees none of these documents or revisions in the target store.
	let otherTedi =
		(
			(await input.target.read(PROBE_TEDI, {
				operation: "documents",
				input: {},
			})) as unknown[]
		).length === 0;
	for (const row of targetRows.slice(0, 20)) {
		const other = tediIds.find((id) => id !== row.tediId) ?? PROBE_TEDI;
		if (
			(await input.target.read(other, {
				operation: "revision",
				input: { revisionId: row.id },
			})) !== null
		)
			otherTedi = false;
	}
	const otherOrganization = await input.owner.refusesOtherOrganization();

	const body = {
		organizationId: input.organizationId,
		direction: input.direction,
		source: { rows: sourceRows.length, digest: source.digest },
		target: { rows: targetRows.length, digest: target.digest },
		missing: missing.slice(0, 50),
		unexpected: unexpected.slice(0, 50),
		changed: changed.slice(0, 50).map(([id]) => id),
		skippedTedis: [...skipped].sort(),
		queries: { compared, mismatched },
		denial: { otherTedi, otherOrganization },
		ok:
			source.digest === target.digest &&
			sourceRows.length === targetRows.length &&
			mismatched.length === 0 &&
			otherTedi &&
			otherOrganization,
	};
	return { ...body, digest: await sha256Hex(stableStringify(body)) };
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
	const ownerRows = await readAll(owner);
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
