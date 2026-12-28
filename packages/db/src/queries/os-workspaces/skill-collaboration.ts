/** Skill collaboration for a workspace, on core Postgres. */
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { osShareSkillReadGrants } from "../../schema-pg/tables/workspaces";
import {
	getOsShareSkillReadGrant,
	setOsShareSkillReadGrants,
} from "../os-shares";
import {
	createOsWorkspaceSkillDraftProposal,
	getOsWorkspaceSkillDraftGrant,
	getOsWorkspaceSkillDraftProposal,
	listOsWorkspaceSkillDraftProposals,
	setOsWorkspaceSkillDraftGrant,
	withdrawOsWorkspaceSkillDraftProposal,
} from "./resources";
import {
	runSkillCollaborationQuery,
	type SkillCollaborationOperation,
	type SkillCollaborationOperations,
	type SkillCollaborationQuery,
	submitSkillDraftProposal,
} from "./skill-collaboration-rpc";
import type { OsWorkspaceScopeParams } from "./workspaces";

const operations: SkillCollaborationOperations<DbQueryClient> = {
	getGrant: getOsWorkspaceSkillDraftGrant,
	setGrant: setOsWorkspaceSkillDraftGrant,
	getProposal: getOsWorkspaceSkillDraftProposal,
	listProposals: listOsWorkspaceSkillDraftProposals,
	withdrawProposal: withdrawOsWorkspaceSkillDraftProposal,
	submitProposal: (db, params) =>
		submitSkillDraftProposal(
			{
				getGrant: getOsWorkspaceSkillDraftGrant,
				getProposal: getOsWorkspaceSkillDraftProposal,
				createProposal: createOsWorkspaceSkillDraftProposal,
			},
			db,
			params,
		),
	getShareGrant: getOsShareSkillReadGrant,
	countShareGrants: async (db, params) => {
		const [row] = await db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osShareSkillReadGrants)
			.where(
				and(
					eq(osShareSkillReadGrants.organizationId, params.organizationId),
					eq(osShareSkillReadGrants.workspaceId, params.workspaceId),
					eq(osShareSkillReadGrants.gadgetId, params.gadgetId),
					isNull(osShareSkillReadGrants.revokedAt),
				),
			);
		return row?.count ?? 0;
	},
	setShareGrants: setOsShareSkillReadGrants,
};

export function executeCoreSkillCollaboration<
	K extends SkillCollaborationOperation,
>(
	db: DbQueryClient,
	scope: OsWorkspaceScopeParams,
	query: SkillCollaborationQuery<K>,
) {
	return runSkillCollaborationQuery(operations, db, scope, query);
}
