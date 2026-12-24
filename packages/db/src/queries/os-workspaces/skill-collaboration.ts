/** Skill collaboration for a workspace whose rows still live in core Postgres. */
import { and, asc, eq, isNull, sql, type SQLWrapper } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	osShareSkillReadGrants,
	osWorkspaceSkillDraftGrants,
	osWorkspaceSkillDraftProposals,
	osWorkspaces,
} from "../../schema-pg/core";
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
	checkSkillCollaborationPilotLimit,
	runSkillCollaborationQuery,
	SKILL_GRANT_PILOT_LIMIT,
	SKILL_PROPOSAL_PILOT_LIMIT,
	type SkillCollaborationOperation,
	type SkillCollaborationOperations,
	SkillCollaborationPilotLimitError,
	type SkillCollaborationQuery,
	submitSkillDraftProposal,
	type WorkspaceSkillCollaborationSnapshot,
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
					workspacePredicate(osShareSkillReadGrants, params),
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

function workspacePredicate(
	table: { organizationId: SQLWrapper; workspaceId: SQLWrapper },
	scope: OsWorkspaceScopeParams,
) {
	return and(
		eq(table.organizationId, scope.organizationId),
		eq(table.workspaceId, scope.workspaceId),
	);
}

export async function readWorkspaceSkillCollaborationSource(
	source: DbQueryClient,
	scope: OsWorkspaceScopeParams,
): Promise<WorkspaceSkillCollaborationSnapshot> {
	// A pilot is deliberately bounded. Larger workspaces need a paged migration.
	const [grantRows, proposalRows, shareRows] = await source.batch([
		source
			.select()
			.from(osWorkspaceSkillDraftGrants)
			.where(workspacePredicate(osWorkspaceSkillDraftGrants, scope))
			.limit(SKILL_GRANT_PILOT_LIMIT + 1),
		source
			.select()
			.from(osWorkspaceSkillDraftProposals)
			.where(workspacePredicate(osWorkspaceSkillDraftProposals, scope))
			.limit(SKILL_PROPOSAL_PILOT_LIMIT + 1),
		source
			.select()
			.from(osShareSkillReadGrants)
			.where(workspacePredicate(osShareSkillReadGrants, scope))
			.limit(SKILL_GRANT_PILOT_LIMIT + 1),
	]);
	const snapshot = { grantRows, proposalRows, shareRows };
	checkSkillCollaborationPilotLimit(snapshot);
	return snapshot;
}

/**
 * Restore statements that copy owner rows back into core, owner wins by
 * primary key. Core rows absent from the owner are left for parity to report.
 */
export function buildRestoreWorkspaceSkillCollaborationStatements(
	source: DbQueryClient,
	snapshot: WorkspaceSkillCollaborationSnapshot,
) {
	return [
		...snapshot.grantRows.map((row) =>
			source
				.insert(osWorkspaceSkillDraftGrants)
				.values(row)
				.onConflictDoUpdate({
					target: [
						osWorkspaceSkillDraftGrants.organizationId,
						osWorkspaceSkillDraftGrants.memberId,
						osWorkspaceSkillDraftGrants.workspaceId,
						osWorkspaceSkillDraftGrants.resourceId,
					],
					set: row,
				}),
		),
		...snapshot.proposalRows.map((row) =>
			source
				.insert(osWorkspaceSkillDraftProposals)
				.values(row)
				.onConflictDoUpdate({
					target: osWorkspaceSkillDraftProposals.id,
					set: row,
				}),
		),
		...snapshot.shareRows.map((row) =>
			source
				.insert(osShareSkillReadGrants)
				.values(row)
				.onConflictDoUpdate({ target: osShareSkillReadGrants.id, set: row }),
		),
	];
}

/** Every workspace of the organization, for an organization-wide parity run. */
export async function listSkillCollaborationPilotWorkspaceIds(
	source: DbQueryClient,
	organizationId: string,
) {
	const rows = await source
		.select({ id: osWorkspaces.id })
		.from(osWorkspaces)
		.where(eq(osWorkspaces.organizationId, organizationId))
		.orderBy(asc(osWorkspaces.id))
		.limit(501);
	if (rows.length > 500)
		throw new SkillCollaborationPilotLimitError(
			"Organization exceeds the skill collaboration pilot limit",
		);
	return rows.map((row) => row.id);
}
