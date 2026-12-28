import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { batchNonEmpty } from "../utils/batch";
import { organizations } from "../schema-pg/tables/access";
import {
	siteReconciliationFindings,
	siteReconciliationRuns,
} from "../schema-pg/tables/cms";
import { pgTextArray } from "../core-store/pg-sql";

export interface SiteFindingInput {
	siteId: string;
	slug: string;
	type: "cms" | "docs";
	code: string;
	severity: "warning" | "error";
	detail: string;
}

export async function listSiteReconciliationOrganizations(
	db: DbClient,
	limit = 100,
	afterId?: string,
) {
	return db
		.select({ id: organizations.id, slug: organizations.slug })
		.from(organizations)
		.where(
			and(
				sql`${organizations.metadata} ->> 'retiredAt' IS NULL`,
				afterId ? gt(organizations.id, afterId) : undefined,
			),
		)
		.orderBy(organizations.id)
		.limit(limit);
}

export async function recordSiteReconciliation(
	db: DbClient,
	input: {
		runId: string;
		organizationId: string;
		source: "manual" | "scheduled";
		startedAt: string;
		completedAt: string;
		sitesChecked: number;
		findings: SiteFindingInput[];
	},
) {
	const open = await db
		.select()
		.from(siteReconciliationFindings)
		.where(
			and(
				eq(siteReconciliationFindings.organizationId, input.organizationId),
				isNull(siteReconciliationFindings.resolvedAt),
			),
		);
	const byKey = new Map(
		open.map((finding) => [`${finding.siteId}:${finding.code}`, finding]),
	);
	const statements: Array<
		| ReturnType<ReturnType<typeof db.insert>["values"]>
		| ReturnType<ReturnType<ReturnType<typeof db.update>["set"]>["where"]>
	> = [
		db.insert(siteReconciliationRuns).values({
			id: input.runId,
			organizationId: input.organizationId,
			source: input.source,
			startedAt: input.startedAt,
			completedAt: input.completedAt,
			sitesChecked: input.sitesChecked,
			issueCount: input.findings.length,
		}),
	];
	const activeIds = input.findings
		.map((finding) => byKey.get(`${finding.siteId}:${finding.code}`)?.id)
		.filter((id): id is string => Boolean(id));
	if (open.length)
		statements.push(
			db
				.update(siteReconciliationFindings)
				.set({ resolvedAt: input.completedAt })
				.where(
					and(
						eq(siteReconciliationFindings.organizationId, input.organizationId),
						isNull(siteReconciliationFindings.resolvedAt),
						sql`${siteReconciliationFindings.id} <> ALL(${pgTextArray(activeIds)}::text[])`,
					),
				),
		);
	for (const finding of input.findings) {
		const current = byKey.get(`${finding.siteId}:${finding.code}`);
		if (current)
			statements.push(
				db
					.update(siteReconciliationFindings)
					.set({
						runId: input.runId,
						siteSlug: finding.slug,
						siteType: finding.type,
						severity: finding.severity,
						detail: finding.detail,
						lastDetectedAt: input.completedAt,
					})
					.where(eq(siteReconciliationFindings.id, current.id)),
			);
		else
			statements.push(
				db.insert(siteReconciliationFindings).values({
					id: crypto.randomUUID(),
					runId: input.runId,
					organizationId: input.organizationId,
					siteId: finding.siteId,
					siteSlug: finding.slug,
					siteType: finding.type,
					code: finding.code,
					severity: finding.severity,
					detail: finding.detail,
					firstDetectedAt: input.completedAt,
					lastDetectedAt: input.completedAt,
				}),
			);
	}

	await db.batch(batchNonEmpty(statements));
}

export async function getLatestSiteReconciliation(
	db: DbClient,
	organizationId: string,
) {
	const [run] = await db
		.select()
		.from(siteReconciliationRuns)
		.where(eq(siteReconciliationRuns.organizationId, organizationId))
		.orderBy(desc(siteReconciliationRuns.completedAt))
		.limit(1);
	if (!run) return null;
	const findings = await db
		.select()
		.from(siteReconciliationFindings)
		.where(
			and(
				eq(siteReconciliationFindings.organizationId, organizationId),
				isNull(siteReconciliationFindings.resolvedAt),
			),
		)
		.orderBy(
			desc(siteReconciliationFindings.severity),
			siteReconciliationFindings.siteSlug,
		);
	return { run, findings };
}
