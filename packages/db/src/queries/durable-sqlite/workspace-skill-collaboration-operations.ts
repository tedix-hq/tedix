import { and, eq, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { osShareSkillReadGrants } from "../../schema/os-shares";
import {
	buildSetOsShareSkillReadGrantStatements,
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
} from "../os-workspaces/resources";
import type { OsWorkspaceScopeParams } from "../os-workspaces/workspaces";
import type { TenantStoreDb } from "./tenant-store";

type Db = DbQueryClient | TenantStoreDb;
type Scope = OsWorkspaceScopeParams;

export function workspacePredicate(
	table: { organizationId: SQLWrapper; workspaceId: SQLWrapper },
	scope: Scope,
) {
	return and(
		eq(table.organizationId, scope.organizationId),
		eq(table.workspaceId, scope.workspaceId),
	);
}

async function countWorkspaceShareSkillReadGrants(
	db: Db,
	params: Scope & { gadgetId: string },
) {
	const table = coreTable(db, osShareSkillReadGrants);
	const fields = { count: sql<number>`count(*)`.mapWith(Number) };
	const select = "batch" in db ? db.select(fields) : db.select(fields);
	const [row] = await select
		.from(table)
		.where(
			and(
				workspacePredicate(table, params),
				eq(table.gadgetId, params.gadgetId),
				isNull(table.revokedAt),
			),
		);
	return row?.count ?? 0;
}

async function submitDraftProposal(
	db: Db,
	params: Parameters<typeof getOsWorkspaceSkillDraftProposal>[1] & {
		memberId: string;
		skillId: string;
		newProposal?: Parameters<typeof createOsWorkspaceSkillDraftProposal>[1];
	},
) {
	const { newProposal } = params;
	if (
		newProposal &&
		(newProposal.organizationId !== params.organizationId ||
			newProposal.workspaceId !== params.workspaceId ||
			newProposal.resourceId !== params.resourceId ||
			newProposal.memberId !== params.memberId ||
			newProposal.skillId !== params.skillId ||
			newProposal.id !== params.proposalId)
	)
		throw new Error("Draft proposal identity mismatch");

	// This read and the proposal commit are serialized with grant changes.
	const grant = await getOsWorkspaceSkillDraftGrant(db, params);
	if (!(
		grant?.enabled &&
		grant.skillId === params.skillId &&
		Date.parse(grant.expiresAt) > Date.now()
	))
		return { allowed: false as const };
	const proposal = newProposal
		? await createOsWorkspaceSkillDraftProposal(db, newProposal)
		: await getOsWorkspaceSkillDraftProposal(db, params);
	return { allowed: true as const, proposal };
}

async function setWorkspaceShareSkillReadGrants(
	db: Db,
	params: Parameters<typeof setOsShareSkillReadGrants>[1] & {
		gadgetId: string;
	},
	grants: Parameters<typeof setOsShareSkillReadGrants>[2],
) {
	if (grants.some((grant) => grant.gadgetId !== params.gadgetId))
		throw new Error("Share approval gadget mismatch");
	if ("batch" in db) return setOsShareSkillReadGrants(db, params, grants);

	const statements = buildSetOsShareSkillReadGrantStatements(
		db,
		params,
		grants,
	);
	db.transaction(() => {
		for (const statement of statements) statement.run();
	});
}

export const operations = {
	getGrant: getOsWorkspaceSkillDraftGrant,
	setGrant: setOsWorkspaceSkillDraftGrant,
	getProposal: getOsWorkspaceSkillDraftProposal,
	listProposals: listOsWorkspaceSkillDraftProposals,
	withdrawProposal: withdrawOsWorkspaceSkillDraftProposal,
	submitProposal: submitDraftProposal,
	getShareGrant: getOsShareSkillReadGrant,
	countShareGrants: countWorkspaceShareSkillReadGrants,
	setShareGrants: setWorkspaceShareSkillReadGrants,
};
