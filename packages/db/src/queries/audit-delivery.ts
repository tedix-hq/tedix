import type { DbQueryClient } from "../query-client";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	and,
	asc,
	eq,
	getColumns,
	gt,
	lte,
	min,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import {
	configureLogStore,
	createDbClient,
	getLogStores,
	type DbClient,
} from "../client";
import { coreTable, postgresClientView } from "../core-store/client";
import { anyIds, coreStore } from "../core-store/dialect";
import { auditDeliveryOutbox, auditEvents } from "../schema/audit-events";
import { chunkForBoundParams } from "../utils/batch";
import { readLogStores, type ReadLogStoresOptions } from "../utils/log-store";
import { auditDeliveryBindings } from "./audit-delivery-context";
import type {
	OrganizationAuditEvent,
	OrganizationAuditRuntime,
} from "./durable-sqlite/organization-log-rpc";

const reading = new WeakSet<object>();
const pending = new WeakSet<object>();

const DRAIN_PAGE_LIMIT = 500;
/**
 * One organization can hold at most this many slots in a drain page, so a
 * persistently failing tenant cannot fill the page and starve healthy tenants.
 * At the two-minute drain cadence the share still delivers up to 3,000 rows an
 * hour per organization.
 */
const DRAIN_ORGANIZATION_SHARE = 100;
/**
 * Rows the D1 ordered probe may scan to assemble one drain page. Past this
 * bound D1 fills the page by ranking the whole queue, which reads every row.
 */
const DRAIN_PROBE_LIMIT = DRAIN_PAGE_LIMIT * 10;

export function auditWriteTable(db: object): typeof auditEvents {
	return auditDeliveryBindings(db)
		? (coreTable(db, auditDeliveryOutbox) as unknown as typeof auditEvents)
		: coreTable(db, auditEvents);
}

export function auditReadTable(db: object): typeof auditEvents {
	return pending.has(db)
		? (coreTable(db, auditDeliveryOutbox) as unknown as typeof auditEvents)
		: coreTable(db, auditEvents);
}

/** Exclude delivery bookkeeping from audit reader rows. */
export function auditReadColumns(db: object) {
	const {
		id,
		organizationId,
		actorId,
		actorType,
		action,
		resourceType,
		resourceId,
		metadata,
		ipAddress,
		userAgent,
		timestamp,
		traceId,
	} = auditReadTable(db);
	return {
		id,
		organizationId,
		actorId,
		actorType,
		action,
		resourceType,
		resourceId,
		metadata,
		ipAddress,
		userAgent,
		timestamp,
		traceId: traceId ?? sql<string | null>`NULL`.as("trace_id"),
	};
}

/** Existing historical stores plus pending delivery, visible before the next drain. */
export async function readAuditStores<T>(
	db: object,
	read: (store: DbClient) => Promise<T>,
	options: ReadLogStoresOptions = {},
): Promise<T[] | null> {
	if (reading.has(db)) return null;
	const bindings = auditDeliveryBindings(db);
	let queued: T[] = [];
	if (bindings && coreStore(db) === "d1") {
		configureLogStore(db as DbClient, bindings);
		const outbox = createDbClient((db as DbClient).$client);
		reading.add(outbox);
		pending.add(outbox);
		// Read pending first: delivery may remove it after writing the projection.
		queued = [await read(outbox)];
	} else if (coreStore(db) === "postgres") {
		// Rows still queued at the switch were copied into the Postgres outbox.
		const outbox = postgresClientView(db as DbClient);
		reading.add(outbox);
		pending.add(outbox);
		queued = [await read(outbox)];
	}
	const pages = await readLogStores(
		db,
		(store) => {
			reading.add(store);
			return read(store);
		},
		options,
	);
	if (!queued.length) return pages;
	if (pages) return [...pages, ...queued];
	const main =
		coreStore(db) === "postgres"
			? postgresClientView(db as DbClient)
			: createDbClient((db as DbClient).$client);
	reading.add(main);
	return [await read(main), ...queued];
}

export async function readAuditEventById(
	db: DbQueryClient,
	organizationId: string,
	id: string,
) {
	const read = async (store: DbQueryClient) => {
		const table = auditReadTable(store);
		return store
			.select(auditReadColumns(store))
			.from(table)
			.where(and(eq(table.organizationId, organizationId), eq(table.id, id)))
			.limit(1);
	};
	const pages = await readAuditStores(db, read);
	const found = pages ? pages.flat()[0] : (await read(db))[0];
	if (found) return found;
	const archives = getLogStores(db)?.archives ?? [];
	for (const source of archives) {
		const page = await source.readPage<typeof auditEvents.$inferSelect>({
			table: "audit_events",
			ownerId: organizationId,
			limit: 1000,
			order: "desc",
		});
		const match = page.rows.find((row) => row.id === id);
		if (match) return match;
	}
	return undefined;
}

function transport(
	row: typeof auditEvents.$inferSelect,
): OrganizationAuditEvent {
	return {
		id: row.id,
		organizationId: row.organizationId,
		actorId: row.actorId,
		actorType: row.actorType,
		action: row.action,
		resourceType: row.resourceType,
		resourceId: row.resourceId,
		metadata: row.metadata,
		ipAddress: row.ipAddress,
		userAgent: row.userAgent,
		timestamp: Math.floor(row.timestamp.getTime() / 1000),
	};
}

/**
 * The next drain page: queue order, but at most DRAIN_ORGANIZATION_SHARE rows
 * per organization, then the first DRAIN_PAGE_LIMIT rows in queue order.
 */
export async function readAuditDrainPage(db: DbClient) {
	const store = coreStore(db);
	const outbox = coreTable(db, auditDeliveryOutbox);
	// IDs include deterministic receipts; on D1 rowid order keeps new UUIDs from
	// starving them. Postgres has no rowid, so oldest event time drains first.
	const ordering =
		store === "postgres" ? sql`${outbox.timestamp}, ${outbox.id}` : sql`rowid`;
	const orderKey =
		store === "postgres"
			? sql`${outbox.timestamp}`.mapWith(outbox.timestamp).as("drain_order")
			: sql<number>`rowid`.as("drain_order");
	const orderedPage = (limit: number, after?: SQL) =>
		db
			.select({ ...getColumns(outbox), orderKey })
			.from(outbox)
			.where(after)
			.orderBy(ordering)
			.limit(limit);
	// Rank each organization's pending rows in delivery order as the page is
	// scanned; an organization admits only its oldest share. A prefix page that
	// fills or reaches the end of the queue is the exact ranked result.
	const counts = new Map<string, number>();
	const kept: Awaited<ReturnType<typeof orderedPage>> = [];
	const admit = (row: (typeof kept)[number]) => {
		const count = counts.get(row.organizationId) ?? 0;
		counts.set(row.organizationId, count + 1);
		if (count < DRAIN_ORGANIZATION_SHARE) kept.push(row);
	};
	const fetched = await orderedPage(DRAIN_PAGE_LIMIT);
	if (!fetched.length) return [];
	for (const row of fetched) admit(row);
	if (fetched.length < DRAIN_PAGE_LIMIT || kept.length === DRAIN_PAGE_LIMIT)
		return kept;
	// Postgres reads each organization's oldest share through the organization
	// index, so the cost follows organizations × share, not the queue size.
	if (store === "postgres") return organizationSharePage(db, orderKey);
	// Capped tenants hold part of the head page; rows of tenants still under
	// their share may fill the rest of the page deeper in the queue. Probe
	// further only while the uncapped share of the head could plausibly
	// complete the page inside the scan bound — a bulk backlog or a queue that
	// cannot fill goes straight to the ranking plan.
	let uncapped = 0;
	for (const count of counts.values())
		if (count < DRAIN_ORGANIZATION_SHARE) uncapped += count;
	let exhausted = false;
	if (
		uncapped * (DRAIN_PROBE_LIMIT - fetched.length) >=
		(DRAIN_PAGE_LIMIT - kept.length) * fetched.length
	) {
		const last = fetched[fetched.length - 1]!;
		const rest = await orderedPage(
			DRAIN_PROBE_LIMIT - fetched.length,
			sql`rowid > ${last.orderKey}`,
		);
		for (const row of rest) admit(row);
		exhausted = rest.length < DRAIN_PROBE_LIMIT - fetched.length;
	}
	if (kept.length === DRAIN_PAGE_LIMIT || exhausted)
		return kept.slice(0, DRAIN_PAGE_LIMIT);
	const ranked = db
		.select({
			...getColumns(outbox),
			position:
				sql<number>`ROW_NUMBER() OVER (PARTITION BY ${outbox.organizationId} ORDER BY ${ordering})`.as(
					"drain_position",
				),
			orderKey,
		})
		.from(outbox)
		.as("audit_delivery_page");
	return db
		.select()
		.from(ranked)
		.where(lte(ranked.position, DRAIN_ORGANIZATION_SHARE))
		.orderBy(asc(ranked.orderKey), asc(ranked.id))
		.limit(DRAIN_PAGE_LIMIT);
}

/**
 * Organizations probed per skip-scan round trip, and organizations per share
 * statement: the builders nest each CTE and UNION ALL arm, so both stay small.
 */
const SKIP_SCAN_STEPS = 32;

/**
 * Postgres drain page through `idx_audit_delivery_outbox_org_timestamp_id`:
 * a skip scan lists the queued organizations (one index probe each), then each
 * organization contributes its oldest share and the page keeps the oldest rows.
 * Equivalent to ranking the queue per organization with ROW_NUMBER().
 */
async function organizationSharePage(
	db: DbClient,
	orderKey: SQL.Aliased<Date | number>,
) {
	const outbox = coreTable(db, auditDeliveryOutbox);
	const organizations: string[] = [];
	for (let found = SKIP_SCAN_STEPS; found === SKIP_SCAN_STEPS;) {
		const next = await queuedOrganizations(db, organizations.at(-1));
		organizations.push(...next);
		found = next.length;
	}
	const columns = { ...getColumns(outbox), orderKey };
	const [firstPage, ...restPages] = chunkForBoundParams(
		organizations,
		SKIP_SCAN_STEPS,
	).map((group) => {
		const [first, ...rest] = group.map((organizationId) =>
			db
				.select(columns)
				.from(outbox)
				.where(eq(outbox.organizationId, organizationId))
				.orderBy(asc(outbox.timestamp), asc(outbox.id))
				.limit(DRAIN_ORGANIZATION_SHARE)
				.$dynamic(),
		);
		const shares = rest
			.reduce((query, arm) => query.unionAll(arm), first!)
			.as("audit_delivery_page");
		return db
			.select()
			.from(shares)
			.orderBy(asc(shares.orderKey), asc(shares.id))
			.limit(DRAIN_PAGE_LIMIT);
	});
	if (!firstPage) return [];
	const pages = await db.batch([firstPage, ...restPages]);
	if (pages.length === 1) return pages[0]!;
	// The page is the oldest rows among every group's oldest rows; let the
	// database order them so ties on time keep its id collation.
	return db
		.select(columns)
		.from(outbox)
		.where(
			anyIds(
				db,
				outbox.id,
				pages.flat().map((row) => row.id),
			),
		)
		.orderBy(asc(outbox.timestamp), asc(outbox.id))
		.limit(DRAIN_PAGE_LIMIT);
}

/**
 * Up to SKIP_SCAN_STEPS queued organization ids after `after`, in index order.
 * Each step is `min(organization_id) > previous step`, one probe of the
 * organization index; the steps are unrolled CTEs because the query builders
 * have no WITH RECURSIVE.
 */
async function queuedOrganizations(
	db: DbClient,
	after: string | undefined,
): Promise<string[]> {
	const outbox = coreTable(db, auditDeliveryOutbox);
	const step = (index: number, previous?: SQLWrapper | string) =>
		db.$with(`drain_skip_${index}`).as(
			db
				.select({
					step: sql<number>`${index}::int`.as("drain_skip_step"),
					organizationId: min(outbox.organizationId).as(
						"drain_skip_organization_id",
					),
				})
				.from(outbox)
				.where(
					previous === undefined
						? undefined
						: gt(outbox.organizationId, previous),
				),
		);
	const steps = [step(0, after)];
	for (let index = 1; index < SKIP_SCAN_STEPS; index++) {
		const previous = steps[index - 1]!;
		steps.push(
			step(
				index,
				db.select({ organizationId: previous.organizationId }).from(previous),
			),
		);
	}
	const [first, ...rest] = steps.map((cte) =>
		db
			.select({ step: cte.step, organizationId: cte.organizationId })
			.from(cte)
			.$dynamic(),
	);
	const found = await db
		.with(...steps)
		.select()
		.from(
			rest.reduce((query, arm) => query.unionAll(arm), first!).as("drain_skip"),
		);
	const byStep = new Map(found.map((row) => [row.step, row.organizationId]));
	const organizations: string[] = [];
	for (let index = 0; index < SKIP_SCAN_STEPS; index++) {
		const organizationId = byStep.get(index);
		if (organizationId == null) break;
		organizations.push(organizationId);
	}
	return organizations;
}

/** Confirm both the organization's record and the existing read projection before deleting. */
export async function drainAuditDeliveryOutbox(
	db: DbClient,
	bindings: object,
): Promise<number> {
	const store = coreStore(db);
	if (store !== "d1" && store !== "postgres") return 0;
	// The Postgres main handle must stay a client view, not a D1 wrapper of $client.
	configureLogStore(
		db,
		bindings,
		[],
		store === "postgres" ? postgresClientView(db) : undefined,
	);
	const logs = getLogStores(db)?.logs;
	const runtime = (bindings as { WORKSPACE_RUNTIME?: OrganizationAuditRuntime })
		.WORKSPACE_RUNTIME;
	const outbox = coreTable(db, auditDeliveryOutbox);
	const rows = await readAuditDrainPage(db);
	if (!rows.length) return 0;
	if (!logs || !runtime)
		throw new Error("Audit delivery stores are unavailable");
	const ids = rows.map((row) => row.id);
	const existing = await logs
		.select()
		.from(auditEvents)
		.where(anyIds(logs, auditEvents.id, ids));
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
			const copied = await logs
				.select()
				.from(auditEvents)
				.where(anyIds(logs, auditEvents.id, eventIds));
			const projected = new Map(copied.map((row) => [row.id, transport(row)]));
			for (const saved of receipt.value) {
				if (stableStringify(projected.get(saved.id)) !== stableStringify(saved))
					throw new Error(`Audit projection mismatch: ${saved.id}`);
			}
			await db.delete(outbox).where(anyIds(db, outbox.id, eventIds));
			delivered += events.length;
		} catch (error) {
			failures.push(error);
		}
	}
	if (failures.length)
		throw new AggregateError(failures, "Audit delivery remains pending");
	return delivered;
}
