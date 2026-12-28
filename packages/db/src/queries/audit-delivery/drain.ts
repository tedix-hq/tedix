import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { asc, getColumns, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { configureLogStore, getLogStores } from "../../log-stores";
import { postgresClientView } from "../../core-store/client";
import { pgTextArray } from "../../core-store/pg-sql";
import { auditDeliveryOutbox as outbox } from "../../schema-pg/tables/access";
import { auditEvents } from "../../schema/audit-events";
import { chunkForBoundParams } from "../../utils/batch";
import type { OrganizationAuditRuntime } from "../durable-sqlite/organization-log-rpc";
import {
	DRAIN_ORGANIZATION_SHARE,
	DRAIN_PAGE_LIMIT,
	organizationSharePage,
	transport,
} from "./drain-paging";
import { readProjectedAuditEventsByIds } from "./read";

/**
 * The next drain page: queue order, but at most DRAIN_ORGANIZATION_SHARE rows
 * per organization, then the first DRAIN_PAGE_LIMIT rows in queue order.
 */
export async function readAuditDrainPage(db: DbClient) {
	const orderKey = sql`${outbox.timestamp}`
		.mapWith(outbox.timestamp)
		.as("drain_order");
	const fetched = await db
		.select({ ...getColumns(outbox), orderKey })
		.from(outbox)
		.orderBy(asc(outbox.timestamp), asc(outbox.id))
		.limit(DRAIN_PAGE_LIMIT);
	// Rank each organization's pending rows in delivery order as the page is
	// scanned; an organization admits only its oldest share. A prefix page that
	// fills or reaches the end of the queue is the exact ranked result.
	const counts = new Map<string, number>();
	const kept: typeof fetched = [];
	const admit = (row: (typeof kept)[number]) => {
		const count = counts.get(row.organizationId) ?? 0;
		counts.set(row.organizationId, count + 1);
		if (count < DRAIN_ORGANIZATION_SHARE) kept.push(row);
	};
	if (!fetched.length) return [];
	for (const row of fetched) admit(row);
	if (fetched.length < DRAIN_PAGE_LIMIT || kept.length === DRAIN_PAGE_LIMIT)
		return kept;
	// Postgres reads each organization's oldest share through the organization
	// index, so the cost follows organizations × share, not the queue size.
	return organizationSharePage(db, orderKey);
}

/** Confirm both the organization's record and the existing read projection before deleting. */
export async function drainAuditDeliveryOutbox(
	db: DbClient,
	bindings: object,
): Promise<number> {
	// Undefined keeps the archives that later reads in this scope use.
	configureLogStore(db, bindings, undefined, postgresClientView(db));
	const logs = getLogStores(db)?.logs;
	const runtime = (bindings as { WORKSPACE_RUNTIME?: OrganizationAuditRuntime })
		.WORKSPACE_RUNTIME;
	const rows = await readAuditDrainPage(db);
	if (!rows.length) return 0;
	if (!logs || !runtime)
		throw new Error("Audit delivery stores are unavailable");
	const ids = rows.map((row) => row.id);
	const existing = await readProjectedAuditEventsByIds(logs, ids);
	const byId = new Map(existing.map((row) => [row.id, row]));
	const groups = new Map<string, typeof rows>();
	for (const row of rows) {
		const group = groups.get(row.organizationId) ?? [];
		group.push(row);
		groups.set(row.organizationId, group);
	}
	let delivered = 0;
	const failures: unknown[] = [];
	for (const [organizationId, events] of groups) {
		try {
			const expected = events.map((row) => {
				const prior = byId.get(row.id);
				if (
					prior &&
					(prior.organizationId !== organizationId ||
						(!row.ignoreDuplicates &&
							stableStringify(transport(prior)) !==
								stableStringify(transport(row))))
				)
					throw new Error(`Audit projection mismatch: ${row.id}`);
				return transport(prior ?? row);
			});
			const ignored = events
				.filter((row) => row.ignoreDuplicates)
				.map((row) => row.id);
			const receipt = await runtime.organizationAuditAppend(
				organizationId,
				expected,
				ignored,
			);
			if (receipt.status !== "live" || receipt.value.length !== events.length)
				throw new Error(
					`Organization audit delivery mismatch: ${organizationId}`,
				);
			for (const [index, saved] of receipt.value.entries()) {
				const input = expected[index]!;
				if (
					saved.id !== input.id ||
					saved.organizationId !== organizationId ||
					(!ignored.includes(saved.id) &&
						stableStringify(saved) !== stableStringify(input))
				)
					throw new Error(`Organization audit delivery mismatch: ${input.id}`);
			}
			const [first, ...rest] = chunkForBoundParams(receipt.value, 8).map(
				(chunk) =>
					logs
						.insert(auditEvents)
						.values(
							chunk.map((row) => ({
								...row,
								timestamp: new Date(row.timestamp * 1000),
							})),
						)
						.onConflictDoNothing(),
			);
			if (first) await logs.batch([first, ...rest]);
			const eventIds = events.map((row) => row.id);
			const copied = await readProjectedAuditEventsByIds(logs, eventIds);
			const projected = new Map(copied.map((row) => [row.id, transport(row)]));
			for (const saved of receipt.value) {
				if (stableStringify(projected.get(saved.id)) !== stableStringify(saved))
					throw new Error(`Audit projection mismatch: ${saved.id}`);
			}
			await db
				.delete(outbox)
				.where(sql`${outbox.id} = ANY(${pgTextArray(eventIds)}::text[])`);
			delivered += events.length;
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length)
		throw new AggregateError(failures, "Audit delivery remains pending");
	return delivered;
}
