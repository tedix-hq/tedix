import {
	CONNECTION_ACCOUNT_RESOURCE,
	CONNECTION_ACCOUNT_USED,
} from "@tedix/api-contract/utils/connection-account-audit";
import { and, eq, isNotNull, isNull, max } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { connectionInstances as d1ConnectionInstances } from "../schema/connection-instances";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import { users as d1Users } from "../schema/users";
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
	const members = coreTable(db, d1OrganizationMembers);
	const users = coreTable(db, d1Users);
	const accounts = coreTable(db, d1ConnectionInstances);
	const [owners, instances] = await db.batch([
		db
			.select({
				userId: users.id,
				subject: members.descopeUserId,
				consumerGrants: jsonRead(
					db,
					users.metadata,
					["connectionConsumerGrants"],
					"json",
				).as("consumer_grants"),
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
	const members = coreTable(db, d1OrganizationMembers);
	const accounts = coreTable(db, d1ConnectionInstances);
	return db
		.select({
			id: accounts.id,
			providerId: accounts.providerId,
			subject: accounts.ownerUserId,
			label: accounts.label,
			tokenIds: accounts.tokenIds,
		})
		.from(accounts)
		.innerJoin(members, eq(members.descopeUserId, accounts.ownerUserId))
		.where(
			and(
				eq(members.organizationId, organizationId),
				eq(members.kind, "human"),
				eq(members.status, "active"),
				isNull(accounts.organizationId),
				isNotNull(accounts.tokenSub),
				anyIds(db, accounts.id, accountIds),
			),
		);
}
