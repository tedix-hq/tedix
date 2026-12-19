import { and, eq, ne, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type TediMemoryStorePlane,
	tediMemoryStoreRoutes as schemaTediMemoryStoreRoutes,
} from "../../schema/tedi-memory";
import { batchNonEmpty } from "../../utils/batch";

/** Thrown, and sent across the owner RPC, while an organization's memory moves stores. */
export const TEDI_MEMORY_MOVING_MESSAGE =
	"This tedi memory is moving between stores. Try again shortly.";

/**
 * On Postgres, shared document writes hold the organization's route lock in
 * shared mode and route changes hold it alone. A change therefore waits for
 * writes that already passed their route check, and later writes see the new
 * route. D1 runs one batch at a time, so it needs no lock.
 */
export function routeLock(
	db: DbQueryClient,
	organizationId: string,
	mode: "write" | "move",
) {
	if (coreStore(db) !== "postgres") return [];
	const lock = sql.raw(
		mode === "move" ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared",
	);
	const key = `tedi-memory-route:${organizationId}`;
	return [
		db
			.select({
				routeLock: sql`${lock}(hashtextextended(${key}, 0))`.as("route_lock"),
			})
			.from(sql`(select 1) as route_lock_scope`),
	];
}

/** Shared writes are fenced once the organization leaves the shared plane. */
export function movedOffShared(db: DbQueryClient, organizationId: string) {
	const routes = coreTable(db, schemaTediMemoryStoreRoutes);
	return db
		.select({ fenced: sql`1`.as("fenced") })
		.from(routes)
		.where(
			and(
				eq(routes.organizationId, organizationId),
				ne(routes.plane, "shared"),
			),
		);
}

/**
 * Where an organization's tedi memory is authoritative, and the move that
 * holds it. `claim` is the route's updatedAt: each move takes the route with
 * a later time and checks it at every later step. No row is the shared store.
 */
export interface TediMemoryStoreRoute {
	plane: TediMemoryStorePlane;
	claim: string | null;
}

export async function readTediMemoryStoreRoute(
	db: DbQueryClient,
	organizationId: string,
): Promise<TediMemoryStoreRoute> {
	const routes = coreTable(db, schemaTediMemoryStoreRoutes);
	const [row] = await db
		.select({ plane: routes.plane, claim: routes.updatedAt })
		.from(routes)
		.where(eq(routes.organizationId, organizationId))
		.limit(1);
	return row ?? { plane: "shared", claim: null };
}

export async function getTediMemoryStoreRoute(
	db: DbQueryClient,
	organizationId: string,
): Promise<TediMemoryStorePlane> {
	return (await readTediMemoryStoreRoute(db, organizationId)).plane;
}

/**
 * Compare-and-set the route; false when it is no longer at `from` with
 * `fromClaim`. Leaving the shared plane needs no claim: only one move can.
 * The new claim is `updatedAt`. On Postgres the change waits for shared
 * writes in flight.
 */
export async function moveTediMemoryStoreRoute(
	db: DbQueryClient,
	params: {
		organizationId: string;
		from: TediMemoryStorePlane;
		fromClaim: string | null;
		to: TediMemoryStorePlane;
		updatedBy: string;
		updatedAt: string;
		parityDigest?: string | null;
	},
): Promise<boolean> {
	const routes = coreTable(db, schemaTediMemoryStoreRoutes);
	const values = {
		plane: params.to,
		updatedBy: params.updatedBy,
		updatedAt: params.updatedAt,
		parityDigest: params.parityDigest ?? null,
	};
	if (params.from !== "shared" && params.fromClaim === null) return false;
	const change =
		params.from !== "shared"
			? db
					.update(routes)
					.set(values)
					.where(
						and(
							eq(routes.organizationId, params.organizationId),
							eq(routes.plane, params.from),
							eq(routes.updatedAt, params.fromClaim!),
						),
					)
					.returning({ organizationId: routes.organizationId })
			: // No row is the shared plane, so only a move from it may create one.
				db
					.insert(routes)
					.values({ organizationId: params.organizationId, ...values })
					.onConflictDoUpdate({
						target: routes.organizationId,
						set: values,
						setWhere: eq(routes.plane, "shared"),
					})
					.returning({ organizationId: routes.organizationId });
	const results = await db.batch(
		batchNonEmpty([...routeLock(db, params.organizationId, "move"), change]),
	);
	return (results.at(-1) as unknown[]).length === 1;
}
