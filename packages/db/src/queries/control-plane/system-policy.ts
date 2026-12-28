import {
	invalidateD1InvocationRead,
	memoizeD1InvocationRead,
} from "../../d1-invocation-read";
import { and, desc, eq, isNull } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { policyPacks } from "../../schema-pg/tables/organizations";

/** Read an ownerless platform publication; tenant-owned and revoked heads grant nothing. */
export async function getActiveSystemPolicyDefinition(
	db: DbQueryClient,
	slug: string,
) {
	return (await getActiveSystemPolicy(db, slug))?.definition ?? null;
}

export function invalidateSystemPolicySnapshot(db: DbQueryClient): void {
	invalidateD1InvocationRead("system-policy", db.$client);
}

const systemPolicyFields = {
	slug: policyPacks.slug,
	version: policyPacks.version,
	target: policyPacks.target,
	status: policyPacks.status,
	publishedAt: policyPacks.publishedAt,
	publishedBy: policyPacks.publishedBy,
	definition: policyPacks.definition,
};
const ownerless = and(
	eq(policyPacks.scope, "system"),
	isNull(policyPacks.organizationId),
);

/** The rows {@link activeSystemPolicy} needs for one slug. */
export function systemPolicyQuery(db: DbQueryClient, slug: string) {
	return db
		.select(systemPolicyFields)
		.from(policyPacks)
		.where(and(ownerless, eq(policyPacks.slug, slug)))
		.orderBy(desc(policyPacks.version))
		.limit(2);
}

/** Ownerless system heads share a snapshot until a policy write or invocation end. */
export async function getActiveSystemPolicy(db: DbQueryClient, slug: string) {
	const allRows = await memoizeD1InvocationRead(
		"system-policy",
		db.$client,
		() =>
			db
				.select(systemPolicyFields)
				.from(policyPacks)
				.where(ownerless)
				.orderBy(desc(policyPacks.version))
				.then((rows) => rows),
	);
	return activeSystemPolicy(allRows, slug);
}

/** The active head of one slug in rows ordered newest version first. */
export function activeSystemPolicy(
	allRows: Awaited<ReturnType<typeof systemPolicyQuery>>,
	slug: string,
) {
	const rows = allRows.filter((row) => row.slug === slug).slice(0, 2);
	const head = rows[0];
	if (
		!head ||
		rows[1]?.version === head.version ||
		head.target !== "shared" ||
		head.status !== "active" ||
		!Number.isFinite(Date.parse(head.publishedAt)) ||
		!head.publishedBy?.trim()
	)
		return null;
	return { version: head.version, definition: head.definition };
}
