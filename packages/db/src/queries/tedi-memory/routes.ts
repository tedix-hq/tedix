import { and, eq, ne, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { TediMemoryStorePlane } from "../../schema/tedi-memory";
import { batchNonEmpty } from "../../utils/batch";
import { tediMemoryStoreRoutes } from "../../schema-pg/tables/tedis";

/** Thrown, and sent across the owner RPC, while an organization's memory moves stores. */
export const TEDI_MEMORY_MOVING_MESSAGE =
	"This tedi memory is moving between stores. Try again shortly.";

/**
 * On Postgres, shared document writes hold the organization's route lock in
 * shared mode and route changes hold it alone. A change therefore waits for
 * writes that already passed their route check, and later writes see the new
 * route.
 */
export function routeLock(
	db: DbQueryClient,
	organizationId: string,
	mode: "write" | "move",
) {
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
	return db
		.select({ fenced: sql`1`.as("fenced") })
		.from(tediMemoryStoreRoutes)
		.where(
			and(
				eq(tediMemoryStoreRoutes.organizationId, organizationId),
				ne(tediMemoryStoreRoutes.plane, "shared"),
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
	const [row] = await db
		.select({
			plane: tediMemoryStoreRoutes.plane,
			claim: tediMemoryStoreRoutes.updatedAt,
		})
		.from(tediMemoryStoreRoutes)
		.where(eq(tediMemoryStoreRoutes.organizationId, organizationId))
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
					.update(tediMemoryStoreRoutes)
					.set(values)
					.where(
						and(
							eq(tediMemoryStoreRoutes.organizationId, params.organizationId),
							eq(tediMemoryStoreRoutes.plane, params.from),
							eq(tediMemoryStoreRoutes.updatedAt, params.fromClaim!),
						),
					)
					.returning({ organizationId: tediMemoryStoreRoutes.organizationId })
			: // No row is the shared plane, so only a move from it may create one.
				db
					.insert(tediMemoryStoreRoutes)
					.values({ organizationId: params.organizationId, ...values })
					.onConflictDoUpdate({
						target: tediMemoryStoreRoutes.organizationId,
						set: values,
						setWhere: eq(tediMemoryStoreRoutes.plane, "shared"),
					})
					.returning({ organizationId: tediMemoryStoreRoutes.organizationId });
	const results = await db.batch(
		batchNonEmpty([...routeLock(db, params.organizationId, "move"), change]),
	);
	return (results.at(-1) as unknown[]).length === 1;
}
