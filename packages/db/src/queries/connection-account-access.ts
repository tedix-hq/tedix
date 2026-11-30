import {
	CONNECTION_ACCOUNT_RESOURCE,
	CONNECTION_ACCOUNT_USED,
} from "@tedix/api-contract/utils/connection-account-audit";
import { and, eq, isNotNull, isNull, max } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { auditEvents as d1AuditEvents } from "../schema/audit-events";
import { connectionInstances as d1ConnectionInstances } from "../schema/connection-instances";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import { users as d1Users } from "../schema/users";

export async function listOrganizationAccountAccessFacts(
	db: DbQueryClient,
	organizationId: string,
) {
	const members = coreTable(db, d1OrganizationMembers);
	const users = coreTable(db, d1Users);
	const accounts = coreTable(db, d1ConnectionInstances);
	const audit = coreTable(db, d1AuditEvents);
	const [owners, instances, usage] = await db.batch([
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
		db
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
			.groupBy(audit.resourceId),
	]);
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
