import {
	asc,
	eq,
	getColumns,
	gt,
	min,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import { auditDeliveryOutbox, auditEvents } from "../../schema/audit-events";
import { chunkForBoundParams } from "../../utils/batch";
import type { OrganizationAuditEvent } from "../durable-sqlite/organization-log-rpc";

export const DRAIN_PAGE_LIMIT = 500;

/**
 * One organization can hold at most this many slots in a drain page, so a
 * persistently failing tenant cannot fill the page and starve healthy tenants.
 * At the two-minute drain cadence the share still delivers up to 3,000 rows an
 * hour per organization.
 */
export const DRAIN_ORGANIZATION_SHARE = 100;

export function transport(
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
export async function organizationSharePage(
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
