/** Skill draft and share grants held in one workspace object's SQLite store. */
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import {
	osWorkspaceSkillDraftGrants,
	osWorkspaceSkillDraftProposals,
	tenantShareSkillReadGrants,
} from "../../tenant-store/skill-collaboration-schema";
import type { NewOsShareSkillReadGrantRow } from "../../schema/os-shares";
import { chunkForBoundParams } from "../../utils/batch";
import {
	type OsShareLinkScopeParams,
	uniqueOsShareSkillReadGrants,
} from "../os-shares";
import type {
	OsWorkspaceResourceIdentity,
	OsWorkspaceSkillDraftGrantIdentity,
} from "../os-workspaces/resources";
import type { OsWorkspaceScopeParams } from "../os-workspaces/workspaces";
import type { TenantStoreDb } from "./tenant-store";

export async function getOsWorkspaceSkillDraftGrant(
	db: TenantStoreDb,
	params: OsWorkspaceSkillDraftGrantIdentity,
) {
	const [row] = await db
		.select()
		.from(osWorkspaceSkillDraftGrants)
		.where(
			and(
				eq(osWorkspaceSkillDraftGrants.organizationId, params.organizationId),
				eq(osWorkspaceSkillDraftGrants.memberId, params.memberId),
				eq(osWorkspaceSkillDraftGrants.workspaceId, params.workspaceId),
				eq(osWorkspaceSkillDraftGrants.resourceId, params.resourceId),
			),
		)
		.limit(1);
	return row;
}

export async function setOsWorkspaceSkillDraftGrant(
	db: TenantStoreDb,
	grant: typeof osWorkspaceSkillDraftGrants.$inferInsert,
) {
	const [row] = await db
		.insert(osWorkspaceSkillDraftGrants)
		.values(grant)
		.onConflictDoUpdate({
			target: [
				osWorkspaceSkillDraftGrants.organizationId,
				osWorkspaceSkillDraftGrants.memberId,
				osWorkspaceSkillDraftGrants.workspaceId,
				osWorkspaceSkillDraftGrants.resourceId,
			],
			set: {
				skillId: grant.skillId,
				enabled: grant.enabled,
				expiresAt: grant.expiresAt,
				grantedBy: grant.grantedBy,
				updatedAt: grant.updatedAt,
			},
		})
		.returning();
	if (!row)
		throw new Error("Workspace skill draft grant write returned no row");
	return row;
}

export async function getOsWorkspaceSkillDraftProposal(
	db: TenantStoreDb,
	input: OsWorkspaceResourceIdentity & {
		proposalId: string;
		memberId?: string;
	},
) {
	const [row] = await db
		.select()
		.from(osWorkspaceSkillDraftProposals)
		.where(
			and(
				eq(osWorkspaceSkillDraftProposals.organizationId, input.organizationId),
				eq(osWorkspaceSkillDraftProposals.workspaceId, input.workspaceId),
				eq(osWorkspaceSkillDraftProposals.resourceId, input.resourceId),
				eq(osWorkspaceSkillDraftProposals.id, input.proposalId),
				input.memberId === undefined
					? undefined
					: eq(osWorkspaceSkillDraftProposals.memberId, input.memberId),
			),
		)
		.limit(1);
	return row;
}

export async function createOsWorkspaceSkillDraftProposal(
	db: TenantStoreDb,
	proposal: typeof osWorkspaceSkillDraftProposals.$inferInsert,
) {
	await db
		.insert(osWorkspaceSkillDraftProposals)
		.values(proposal)
		.onConflictDoNothing({ target: osWorkspaceSkillDraftProposals.id });
	return getOsWorkspaceSkillDraftProposal(db, {
		...proposal,
		proposalId: proposal.id,
	});
}

export async function listOsWorkspaceSkillDraftProposals(
	db: TenantStoreDb,
	input: OsWorkspaceResourceIdentity & { memberId?: string },
) {
	const fields = {
		id: osWorkspaceSkillDraftProposals.id,
		memberId: osWorkspaceSkillDraftProposals.memberId,
		sourceRevision: osWorkspaceSkillDraftProposals.sourceRevision,
		reason: osWorkspaceSkillDraftProposals.reason,
		createdAt: osWorkspaceSkillDraftProposals.createdAt,
		status: osWorkspaceSkillDraftProposals.status,
	};
	return db
		.select(fields)
		.from(osWorkspaceSkillDraftProposals)
		.where(
			and(
				eq(osWorkspaceSkillDraftProposals.organizationId, input.organizationId),
				eq(osWorkspaceSkillDraftProposals.workspaceId, input.workspaceId),
				eq(osWorkspaceSkillDraftProposals.resourceId, input.resourceId),
				input.memberId
					? eq(osWorkspaceSkillDraftProposals.memberId, input.memberId)
					: undefined,
			),
		)
		.orderBy(
			desc(osWorkspaceSkillDraftProposals.createdAt),
			desc(osWorkspaceSkillDraftProposals.id),
		)
		.limit(50);
}

export async function withdrawOsWorkspaceSkillDraftProposal(
	db: TenantStoreDb,
	input: OsWorkspaceSkillDraftGrantIdentity & {
		proposalId: string;
		now: string;
	},
) {
	await db
		.update(osWorkspaceSkillDraftProposals)
		.set({ status: "withdrawn", withdrawnAt: input.now })
		.where(
			and(
				eq(osWorkspaceSkillDraftProposals.organizationId, input.organizationId),
				eq(osWorkspaceSkillDraftProposals.workspaceId, input.workspaceId),
				eq(osWorkspaceSkillDraftProposals.resourceId, input.resourceId),
				eq(osWorkspaceSkillDraftProposals.memberId, input.memberId),
				eq(osWorkspaceSkillDraftProposals.id, input.proposalId),
				eq(osWorkspaceSkillDraftProposals.status, "pending"),
			),
		);
	return getOsWorkspaceSkillDraftProposal(db, input);
}

export async function getOsShareSkillReadGrant(
	db: TenantStoreDb,
	params: OsShareLinkScopeParams & {
		workspaceId?: string;
		gadgetId: string;
		slot: string;
	},
) {
	const [row] = await db
		.select()
		.from(tenantShareSkillReadGrants)
		.where(
			and(
				eq(tenantShareSkillReadGrants.organizationId, params.organizationId),
				eq(tenantShareSkillReadGrants.shareLinkId, params.shareLinkId),
				eq(tenantShareSkillReadGrants.gadgetId, params.gadgetId),
				params.workspaceId === undefined
					? undefined
					: eq(tenantShareSkillReadGrants.workspaceId, params.workspaceId),
				eq(tenantShareSkillReadGrants.slot, params.slot),
				isNull(tenantShareSkillReadGrants.revokedAt),
			),
		)
		.limit(1);
	return row;
}

export async function countWorkspaceShareSkillReadGrants(
	db: TenantStoreDb,
	params: OsWorkspaceScopeParams & { gadgetId: string },
) {
	const [row] = await db
		.select({ count: sql<number>`count(*)`.mapWith(Number) })
		.from(tenantShareSkillReadGrants)
		.where(
			and(
				eq(tenantShareSkillReadGrants.organizationId, params.organizationId),
				eq(tenantShareSkillReadGrants.workspaceId, params.workspaceId),
				eq(tenantShareSkillReadGrants.gadgetId, params.gadgetId),
				isNull(tenantShareSkillReadGrants.revokedAt),
			),
		);
	return row?.count ?? 0;
}

export async function setOsShareSkillReadGrants(
	db: TenantStoreDb,
	scope: OsShareLinkScopeParams & { workspaceId?: string },
	grants: readonly NewOsShareSkillReadGrantRow[],
) {
	const unique = uniqueOsShareSkillReadGrants(scope, grants);
	db.transaction(() => {
		db.update(tenantShareSkillReadGrants)
			.set({ revokedAt: new Date().toISOString() })
			.where(
				and(
					eq(tenantShareSkillReadGrants.organizationId, scope.organizationId),
					eq(tenantShareSkillReadGrants.shareLinkId, scope.shareLinkId),
					scope.workspaceId === undefined
						? undefined
						: eq(tenantShareSkillReadGrants.workspaceId, scope.workspaceId),
				),
			)
			.run();
		// Six rows of twelve columns stay within SQLite's bound parameter limit.
		for (const rows of chunkForBoundParams(unique, 6))
			db.insert(tenantShareSkillReadGrants)
				.values(rows)
				.onConflictDoUpdate({
					target: [
						tenantShareSkillReadGrants.organizationId,
						tenantShareSkillReadGrants.shareLinkId,
						tenantShareSkillReadGrants.revisionId,
						tenantShareSkillReadGrants.slot,
					],
					set: {
						resourceId: sql`excluded.resource_id`,
						providerResourceId: sql`excluded.provider_resource_id`,
						approvedByUserId: sql`excluded.approved_by_user_id`,
						approvedAt: sql`excluded.approved_at`,
						revokedAt: null,
					},
				})
				.run();
	});
}
