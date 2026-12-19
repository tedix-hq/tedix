import { and, count, desc, eq, inArray, lt, or } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import type { WorkCaseStage } from "../../schema/work-case-status";
import { workCases as d1WorkCases } from "../../schema/work-cases";
import { requireWorkCase, workCaseColumns } from "./factory-validation";

export async function getWorkCase(
	db: DbQueryClient,
	p: { orgId: string; caseId: string },
) {
	return requireWorkCase(db, p.orgId, p.caseId);
}

export async function getProjectWorkGroup(
	db: DbQueryClient,
	p: { orgId: string; projectId: string; epicId: string },
) {
	const cases = coreTable(db, d1WorkCases);
	const [group] = await db
		.select({ id: cases.id, title: cases.title, stage: cases.stage })
		.from(cases)
		.where(
			and(
				eq(cases.orgId, p.orgId),
				eq(cases.projectId, p.projectId),
				eq(cases.id, p.epicId),
			),
		)
		.limit(1);
	return group;
}

export async function listWorkCases(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId?: string;
		stages?: WorkCaseStage[];
		cursor?: { createdAt: string; id: string };
		limit?: number;
	},
) {
	const workCases = coreTable(db, d1WorkCases);
	const limit = Math.min(Math.max(1, Math.trunc(p.limit ?? 50)), 100);
	const scope = and(
		eq(workCases.orgId, p.orgId),
		p.projectId ? eq(workCases.projectId, p.projectId) : undefined,
		// bound-params: stages is a closed five-value Work Case stage enum
		p.stages?.length ? inArray(workCases.stage, p.stages) : undefined,
	);
	const page = db
		.select(workCaseColumns(db))
		.from(workCases)
		.where(
			and(
				scope,
				p.cursor
					? or(
							lt(workCases.createdAt, p.cursor.createdAt),
							and(
								eq(workCases.createdAt, p.cursor.createdAt),
								lt(workCases.id, p.cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(workCases.createdAt), desc(workCases.id))
		.limit(limit + 1);
	const [rows, totals] =
		p.projectId && !p.cursor
			? await db.batch([
					page,
					db.select({ total: count() }).from(workCases).where(scope),
				])
			: [await page];
	const data = rows.slice(0, limit),
		last = data.at(-1);
	return {
		data,
		total: totals?.[0]?.total,
		nextCursor:
			rows.length > limit && last
				? { createdAt: last.createdAt, id: last.id }
				: null,
	};
}
