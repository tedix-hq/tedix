import { isMemberSubject, memberSubject } from "./member-subject";
import {
	CONNECTION_ACCOUNT_RESOURCE,
	CONNECTION_ACCOUNT_USED,
} from "@tedix/api-contract/utils/connection-account-audit";
import { and, eq, isNotNull, isNull, max, sql } from "drizzle-orm";
import { organizationMembers } from "../schema-pg/tables/access";
import { connectionInstances } from "../schema-pg/tables/connections";
import { users } from "../schema-pg/tables/organizations";
import { pgTextArray } from "../core-store/pg-sql";
import type { DbQueryClient } from "../query-client";
import { readAuditStores } from "./audit-delivery/read";
import { auditReadTable } from "./audit-delivery/tables";

async function listAccountUsage(db: DbQueryClient, organizationId: string) {
	const read = (store: DbQueryClient) => {
		const audit = auditReadTable(store);
		return store
			.select({
				resourceId: audit.resourceId,
				lastUsedAt: max(audit.timestamp).as("last_used_at"),
			})
			.from(audit)
			.where(
				and(
					eq(audit.organizationId, organizationId),
					eq(audit.resourceType, CONNECTION_ACCOUNT_RESOURCE),
					eq(audit.action, CONNECTION_ACCOUNT_USED),
				),
			)
			.groupBy(audit.resourceId);
	};
	const pages = await readAuditStores(db, async (store) => await read(store));
	if (!pages) return read(db);

	const latest = new Map<string, { resourceId: string; lastUsedAt: Date }>();
	for (const { resourceId, lastUsedAt } of pages.flat()) {
		if (!resourceId || !lastUsedAt) continue;
		const previous = latest.get(resourceId);
		if (!previous || previous.lastUsedAt < lastUsedAt)
			latest.set(resourceId, { resourceId, lastUsedAt });
	}
	return [...latest.values()];
}

export async function listOrganizationAccountAccessFacts(
	db: DbQueryClient,
	organizationId: string,
) {
	const members = organizationMembers;
	const accounts = connectionInstances;
	const [owners, instances] = await db.batch([
		db
			.select({
				userId: users.id,
				subject: memberSubject<string>(members.userId).as("member_subject"),
				consumerGrants: sql`${users.metadata} -> 'connectionConsumerGrants'`.as(
					"consumer_grants",
				),
			})
			.from(members)
			.innerJoin(users, eq(users.id, members.userId))
			.where(
				and(
					eq(members.organizationId, organizationId),
					eq(members.kind, "human"),
					eq(members.status, "active"),
				),
			),
		db
			.select({
				id: accounts.id,
				providerId: accounts.providerId,
				label: accounts.label,
				tokenIds: accounts.tokenIds,
			})
			.from(accounts)
			.where(
				and(
					eq(accounts.organizationId, organizationId),
					isNotNull(accounts.tokenSub),
				),
			),
	]);
	const usage = await listAccountUsage(db, organizationId);
	return { owners, instances, usage };
}

export async function listMemberAccountSlots(
	db: DbQueryClient,
	organizationId: string,
	accountIds: string[],
) {
	if (!accountIds.length) return [];
	const members = organizationMembers;
	const accounts = connectionInstances;
	return db
		.select({
			id: accounts.id,
			providerId: accounts.providerId,
			subject: accounts.ownerUserId,
			label: accounts.label,
			tokenIds: accounts.tokenIds,
		})
		.from(accounts)
		.innerJoin(members, isMemberSubject(members.userId, accounts.ownerUserId))
		.where(
			and(
				eq(members.organizationId, organizationId),
				eq(members.kind, "human"),
				eq(members.status, "active"),
				isNull(accounts.organizationId),
				isNotNull(accounts.tokenSub),
				sql`${accounts.id} = ANY(${pgTextArray(accountIds)}::text[])`,
			),
		);
}
