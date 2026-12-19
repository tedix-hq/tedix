import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import { interactionJsonType } from "./interaction-store";
import { and, asc, desc, eq, exists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../../query-client";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";

function supportDraftCandidateSource(db: DbQueryClient) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return and(
		sql`${interactionJsonType(db, workInteractions.metadata, ["supportTicketId"])} = 'text'`,
		sql`${interactionJsonType(db, workInteractions.metadata, ["supportVersion"])} = 'integer'`,
		or(
			sql`${workInteractions.source} = 'support-draft'`,
			and(
				sql`${workInteractions.source} = 'night-source-adapter'`,
				sql`${jsonRead(db, workInteractions.metadata, ["originalSource"])} = 'support-work-draft'`,
				sql`${jsonRead(db, workInteractions.metadata, ["sourceKey"])} = 'support-draft:' || (${jsonRead(db, workInteractions.metadata, ["supportTicketId"])}) || ':' || (${jsonRead(db, workInteractions.metadata, ["supportVersion"], "number")})`,
				sql`${jsonRead(db, workInteractions.metadata, ["decisionDeck", "classId"])} = 'support.reply'`,
				sql`${jsonRead(db, workInteractions.metadata, ["decisionDeck", "kind"])} = 'outbound'`,
			),
		),
	);
}

function supportDraftSupersession(
	db: DbQueryClient,
	now: string,
	supersededBy: string,
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	return {
		status: "expired" as const,
		expiredAt: now,
		resolutionFence: crypto.randomUUID(),
		version: sql`${workInteractions.version}+1`,
		metadata: jsonWrite(db, workInteractions.metadata, ["supersession"], {
			reason: "newer_support_draft",
			supersededBy,
			at: now,
		}),
	};
}

/** Retain previous drafts as expired history, without answering for the recipient. */
export async function supersedeSupportDraftInteractions(
	db: DbQueryClient,
	p: { orgId: string; ticketId: string; targetId: string; now: string },
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const sameSource = and(
		eq(workInteractions.orgId, p.orgId),
		eq(workInteractions.targetType, "user"),
		eq(workInteractions.targetId, p.targetId),
		sql`${jsonRead(db, workInteractions.metadata, ["supportTicketId"])} = ${p.ticketId}`,
		supportDraftCandidateSource(db),
	);
	const [latest] = await db
		.select({ id: workInteractions.id, metadata: workInteractions.metadata })
		.from(workInteractions)
		.where(and(sameSource, sql`${workInteractions.source} = 'support-draft'`))
		.orderBy(
			desc(
				sql`${jsonRead(db, workInteractions.metadata, ["supportVersion"], "number")}`,
			),
			desc(workInteractions.id),
		)
		.limit(1);
	if (!latest) return [];
	return db
		.update(workInteractions)
		.set(supportDraftSupersession(db, p.now, latest.id))
		.where(
			and(
				sameSource,
				eq(workInteractions.status, "open"),
				sql`${jsonRead(db, workInteractions.metadata, ["supportVersion"], "number")} < ${latest.metadata.supportVersion}`,
			),
		)
		.returning({ id: workInteractions.id });
}

/** Select only obsolete candidates, so bounded refreshes cannot starve later tickets. */
export async function sweepSupersededSupportDraftInteractions(
	db: DbQueryClient,
	p: {
		orgId: string;
		targetId: string;
		projectId?: string;
		now: string;
		limit: number;
	},
) {
	const workItems = coreTable(db, d1WorkItems);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const newer = alias(workInteractions, "newer_support_draft");
	const replacement = db
		.select({ id: newer.id })
		.from(newer)
		.where(
			and(
				eq(newer.orgId, p.orgId),
				eq(newer.targetType, "user"),
				eq(newer.targetId, p.targetId),
				sql`${newer.source} = 'support-draft'`,
				sql`${interactionJsonType(db, newer.metadata, ["supportVersion"])} = 'integer'`,
				sql`${jsonRead(db, newer.metadata, ["supportTicketId"])} = ${jsonRead(db, workInteractions.metadata, ["supportTicketId"])}`,
				sql`${jsonRead(db, newer.metadata, ["supportVersion"], "number")} > ${jsonRead(db, workInteractions.metadata, ["supportVersion"], "number")}`,
			),
		)
		.orderBy(
			desc(sql`${jsonRead(db, newer.metadata, ["supportVersion"], "number")}`),
			desc(newer.id),
		)
		.limit(1);
	const rows = await db
		.select({
			id: workInteractions.id,
			version: workInteractions.version,
			supersededBy: sql<string>`(${replacement})`.as("superseded_by"),
		})
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				eq(workInteractions.targetType, "user"),
				eq(workInteractions.targetId, p.targetId),
				eq(workInteractions.status, "open"),
				supportDraftCandidateSource(db),
				exists(replacement),
				p.projectId
					? or(
							eq(workInteractions.projectId, p.projectId),
							exists(
								db
									.select({ id: workItems.id })
									.from(workItems)
									.where(
										and(
											eq(workItems.orgId, p.orgId),
											eq(workItems.id, workInteractions.workItemId),
											eq(workItems.projectId, p.projectId),
										),
									),
							),
						)
					: undefined,
			),
		)
		.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
		.limit(p.limit + 1);
	const selected = rows.slice(0, p.limit);
	const [first, ...rest] = selected.map((row) =>
		db
			.update(workInteractions)
			.set(supportDraftSupersession(db, p.now, row.supersededBy))
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.id, row.id),
					eq(workInteractions.version, row.version),
					eq(workInteractions.status, "open"),
				),
			)
			.returning({ id: workInteractions.id }),
	);
	const closed = first ? await db.batch([first, ...rest]) : [];
	return {
		superseded: closed.reduce((count, rows) => count + rows.length, 0),
		scanned: selected.length,
		hasMore: rows.length > p.limit,
	};
}
