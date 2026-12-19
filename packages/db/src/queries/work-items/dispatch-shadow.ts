import { and, eq, exists, gt, inArray, lte, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, sqliteIndexHint } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { organizations } from "../../schema/organizations";
import { workDue } from "../../schema/work-due";
import {
	workResourcePools,
	workResourceReservations,
} from "../../schema/work-factory";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { listDispatchableWorkForShadow } from "./dispatcher-health";
import { listWorkResourcePools } from "./resources";

const LIMIT = 48;
const RESERVATION_LIMIT = 128;
type Scope = { orgId: string; now: string };

function lanePage(db: DbQueryClient, p: Scope) {
	return listWorkItemsPage(db, {
		...p,
		disposition: "accepted",
		dispatchReadyOnly: true,
		limit: LIMIT + 1,
	});
}

function dueRows(db: DbQueryClient, p: Scope, eligibleOnly: boolean) {
	const due = coreTable(db, workDue);
	// SQLite otherwise chooses the global due-time index and visits other tenants.
	const pending =
		coreStore(db) === "d1"
			? sql`${sqliteIndexHint(db, due.status)} = 'pending'`
			: eq(due.status, "pending");
	return db
		.select({
			kind: due.kind,
			objectId: due.objectId,
			dueAt: due.dueAt,
			leaseUntil: due.leaseUntil,
		})
		.from(due)
		.where(
			and(
				eq(due.orgId, p.orgId),
				pending,
				lte(due.dueAt, p.now),
				eligibleOnly ? lte(due.leaseUntil, p.now) : undefined,
			),
		)
		.orderBy(due.dueAt, due.kind, due.objectId)
		.limit(LIMIT + 1);
}

/** Rebuild one bounded organization projection from the current core rows. */
export async function readDispatchShadowSource(db: DbQueryClient, p: Scope) {
	const work = coreTable(db, workItems);
	const attempts = coreTable(db, workAttempts);
	const pools = coreTable(db, workResourcePools);
	const reservations = coreTable(db, workResourceReservations);
	const orgs = coreTable(db, organizations);
	const [org] = await db
		.select({ id: orgs.id })
		.from(orgs)
		.where(eq(orgs.id, p.orgId))
		.limit(1);
	if (!org) throw new Error("Dispatch shadow organization does not exist");
	const [items, due, resources] = await Promise.all([
		db
			.select({
				id: work.id,
				version: work.version,
				createdAt: work.createdAt,
				startAt: work.startAt,
				executorId: work.executorId,
				activeAttempt: sql<number>`CASE WHEN ${exists(
					db
						.select({ one: sql`1` })
						.from(attempts)
						.where(
							and(
								eq(attempts.orgId, p.orgId),
								eq(attempts.workItemId, work.id),
								sql`${attempts.runtimeState} IN ('queued', 'running', 'waiting', 'retrying')`,
							),
						),
				)} THEN 1 ELSE 0 END`
					.mapWith(Number)
					.as("active_attempt"),
			})
			.from(work)
			.where(
				and(
					eq(work.orgId, p.orgId),
					eq(work.disposition, "accepted"),
					sql`${work.dispatchState} = 'ready'`,
				),
			)
			.orderBy(work.executorType, work.executorId, work.createdAt, work.id)
			.limit(LIMIT + 1),
		dueRows(db, p, false),
		db
			.select({ id: pools.id, capacity: pools.capacity })
			.from(pools)
			.where(and(eq(pools.orgId, p.orgId), eq(pools.enabled, true)))
			.orderBy(pools.id)
			.limit(LIMIT + 1),
	]);
	if ([items, due, resources].some((rows) => rows.length > LIMIT)) return null;
	const holders = resources.length
		? await db
				.select({
					id: reservations.id,
					poolId: reservations.poolId,
					quantity: reservations.quantity,
					expiresAt: reservations.expiresAt,
				})
				.from(reservations)
				.where(
					and(
						eq(reservations.orgId, p.orgId),
						// bound-params: resources is the LIMIT 49 pool page above; more than 48 returns early.
						inArray(
							reservations.poolId,
							resources.map((pool) => pool.id),
						),
						eq(reservations.state, "active"),
						gt(reservations.expiresAt, p.now),
					),
				)
				.limit(RESERVATION_LIMIT + 1)
		: [];
	if (holders.length > RESERVATION_LIMIT) return null;
	const lane = await lanePage(db, p);
	if (lane.data.length > LIMIT) return null;
	const ready = new Set(lane.data.map((item) => item.id));
	return {
		items: items.map((item) => ({
			...item,
			laneReady: ready.has(item.id) ? 1 : 0,
		})),
		due,
		resources,
		holders,
	};
}

export async function readDispatchShadowReference(db: DbQueryClient, p: Scope) {
	const [lane, dispatchable, due, resources] = await Promise.all([
		lanePage(db, p),
		listDispatchableWorkForShadow(db, p.orgId, p.now, LIMIT + 1),
		dueRows(db, p, true),
		listWorkResourcePools(db, { orgId: p.orgId, at: p.now, limit: LIMIT + 1 }),
	]);
	if (
		[lane.data, dispatchable, due, resources.data].some(
			(rows) => rows.length > LIMIT,
		)
	)
		return null;
	return {
		ready: lane.data.map((item) => item.id).sort(),
		dispatchable: dispatchable.map((item) => item.id),
		due: due.map(({ kind, objectId }) => [kind, objectId]),
		resources: resources.data.map(({ pool, activeReserved }) => [
			pool.id,
			pool.capacity,
			activeReserved,
		]),
	};
}
