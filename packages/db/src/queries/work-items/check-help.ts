import { and, eq, sql } from "drizzle-orm";
import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { workItems as items } from "../../schema-pg/tables/work";
import { workInteractions as requests } from "../../schema-pg/tables/work-interactions";

const field = (name: string) => jsonRead(items.metadata, ["runBlock", name]);
function pending(orgId: string, workItemId?: string) {
	return and(
		eq(items.orgId, orgId),
		workItemId ? eq(items.id, workItemId) : undefined,
		eq(items.disposition, "accepted"),
		sql`${field("helpDelivery")} = 'pending' AND ${field("version")} = ${items.version}::text`,
	);
}

// Follow the committed pointer, including a question shared by several Checks.
export function pendingCheckHelp(
	db: DbQueryClient,
	orgId: string,
	workItemId?: string,
) {
	return db
		.select({
			id: items.id,
			orgId: items.orgId,
			version: items.version,
			interactionId: sql<string>`${requests.id}`.as("interaction_id"),
			targetId: requests.targetId,
			requestVersion: sql<number>`${requests.version}`
				.mapWith(Number)
				.as("request_version"),
		})
		.from(items)
		.innerJoin(
			requests,
			and(
				eq(requests.orgId, items.orgId),
				sql`${requests.id} = ${field("interactionId")}`,
				sql`${requests.workItemId} = coalesce(${field("capabilityWorkItemId")},${items.id})`,
				eq(requests.status, "open"),
				eq(requests.kind, "question"),
				eq(requests.creatorType, "system"),
				eq(requests.targetType, "tedi"),
				sql`${jsonRead(requests.metadata, ["source"])} = 'work-run-block'`,
			),
		)
		.where(pending(orgId, workItemId))
		.limit(20);
}

export async function recordCheckHelpDelivery(
	db: DbQueryClient,
	row: Awaited<ReturnType<typeof pendingCheckHelp>>[number],
	failure: string | null,
) {
	const metadata = jsonWrite(
		items.metadata,
		["runBlock", "helpDelivery"],
		failure ? "failed" : "sent",
	);
	await db
		.update(items)
		.set({
			metadata: failure
				? jsonWrite(
						metadata,
						["runBlock", "detail"],
						`Unanswered — ${failure}. See request ${row.interactionId}.`,
					)
				: metadata,
		})
		.where(
			and(
				pending(row.orgId, row.id),
				eq(items.version, row.version),
				sql`${field("interactionId")} = ${row.interactionId}`,
			),
		);
}
