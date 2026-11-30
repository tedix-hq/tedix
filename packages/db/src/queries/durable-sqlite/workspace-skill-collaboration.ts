import { and, eq, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { osShareSkillReadGrants } from "../../schema/os-shares";
import {
	osWorkspaceSkillDraftGrants,
	osWorkspaceSkillDraftProposals,
} from "../../schema/os-workspaces";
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

const operations = {
	getGrant: getOsWorkspaceSkillDraftGrant,
	setGrant: setOsWorkspaceSkillDraftGrant,
	getProposal: getOsWorkspaceSkillDraftProposal,
	listProposals: listOsWorkspaceSkillDraftProposals,
	withdrawProposal: withdrawOsWorkspaceSkillDraftProposal,
	submitProposal: submitDraftProposal,
	getShareGrant: getOsShareSkillReadGrant,
	countShareGrants: countWorkspaceShareSkillReadGrants,
	setShareGrants: setOsShareSkillReadGrants,
};
export type SkillCollaborationOperation = keyof typeof operations;
export type SkillCollaborationQuery<
	K extends SkillCollaborationOperation = SkillCollaborationOperation,
> = {
	[Op in K]: {
		operation: Op;
		params: Parameters<(typeof operations)[Op]>[1] & Scope;
	} & (Op extends "setShareGrants"
		? {
				params: { gadgetId: string };
				grants: Parameters<typeof setOsShareSkillReadGrants>[2];
			}
		: unknown);
}[K];
type SkillCollaborationResults = {
	[Op in SkillCollaborationOperation]: Awaited<
		ReturnType<(typeof operations)[Op]>
	>;
};
export type SkillCollaborationResult<K extends SkillCollaborationOperation> =
	SkillCollaborationResults[K];

export interface WorkspaceSkillCollaborationRuntime {
	workspaceSkillCollaboration<K extends SkillCollaborationOperation>(
		scope: Scope,
		query: SkillCollaborationQuery<K>,
	): Promise<SkillCollaborationResult<K>>;
}

async function submitDraftProposal(
	db: Db,
	params: Parameters<typeof getOsWorkspaceSkillDraftProposal>[1] & {
		memberId: string;
		skillId: string;
		newProposal?: Parameters<typeof createOsWorkspaceSkillDraftProposal>[1];
	},
) {
	// This read and the proposal commit are serialized with grant changes.
	const grant = await getOsWorkspaceSkillDraftGrant(db, params);
	if (
		!(
			grant?.enabled &&
			grant.skillId === params.skillId &&
			Date.parse(grant.expiresAt) > Date.now()
		)
	)
		return { allowed: false as const };
	const proposal = params.newProposal
		? await createOsWorkspaceSkillDraftProposal(db, params.newProposal)
		: await getOsWorkspaceSkillDraftProposal(db, params);
	return { allowed: true as const, proposal };
}

export async function executeWorkspaceSkillCollaboration<
	K extends SkillCollaborationOperation,
>(
	db: Db,
	scope: Scope,
	query: SkillCollaborationQuery<K>,
): Promise<SkillCollaborationResult<K>> {
	const operation = query as SkillCollaborationQuery;
	if (
		operation.params.organizationId !== scope.organizationId ||
		operation.params.workspaceId !== scope.workspaceId
	)
		throw new Error("Skill collaboration query is outside this workspace");
	return execute(db, operation) as Promise<SkillCollaborationResult<K>>;
}

async function execute(db: Db, query: SkillCollaborationQuery) {
	switch (query.operation) {
		case "getGrant":
			return getOsWorkspaceSkillDraftGrant(db, query.params);
		case "setGrant":
			return setOsWorkspaceSkillDraftGrant(db, query.params);
		case "getProposal":
			return getOsWorkspaceSkillDraftProposal(db, query.params);
		case "listProposals":
			return listOsWorkspaceSkillDraftProposals(db, query.params);
		case "withdrawProposal":
			return withdrawOsWorkspaceSkillDraftProposal(db, query.params);
		case "submitProposal": {
			const { newProposal, ...params } = query.params;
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
			return submitDraftProposal(db, query.params);
		}
		case "getShareGrant":
			return getOsShareSkillReadGrant(db, query.params);
		case "countShareGrants":
			return countWorkspaceShareSkillReadGrants(db, query.params);
		case "setShareGrants":
			if (
				query.grants.some((grant) => grant.gadgetId !== query.params.gadgetId)
			)
				throw new Error("Share approval gadget mismatch");
			if ("batch" in db)
				return setOsShareSkillReadGrants(db, query.params, query.grants);
			const statements = buildSetOsShareSkillReadGrantStatements(
				db,
				query.params,
				query.grants,
			);
			db.transaction(() => {
				for (const statement of statements) statement.run();
			});
			return;
	}
}

function workspacePredicate(
	table: { organizationId: SQLWrapper; workspaceId: SQLWrapper },
	scope: Scope,
) {
	return and(
		eq(table.organizationId, scope.organizationId),
		eq(table.workspaceId, scope.workspaceId),
	);
}

export async function readWorkspaceSkillCollaborationSource(
	source: DbQueryClient,
	scope: Scope,
) {
	const grants = coreTable(source, osWorkspaceSkillDraftGrants);
	const proposals = coreTable(source, osWorkspaceSkillDraftProposals);
	const shares = coreTable(source, osShareSkillReadGrants);
	// A pilot is deliberately bounded. Larger workspaces need a paged migration.
	const [grantRows, proposalRows, shareRows] = await source.batch([
		source
			.select()
			.from(grants)
			.where(workspacePredicate(grants, scope))
			.limit(251),
		source
			.select()
			.from(proposals)
			.where(workspacePredicate(proposals, scope))
			.limit(11),
		source
			.select()
			.from(shares)
			.where(workspacePredicate(shares, scope))
			.limit(251),
	]);
	if (
		grantRows.length > 250 ||
		proposalRows.length > 10 ||
		shareRows.length > 250
	)
		throw new Error(
			"Workspace skill collaboration exceeds the pilot migration limit",
		);
	return { grantRows, proposalRows, shareRows };
}

export function importWorkspaceSkillCollaboration(
	db: TenantStoreDb,
	snapshot: Awaited<ReturnType<typeof readWorkspaceSkillCollaborationSource>>,
) {
	for (const row of snapshot.grantRows)
		db.insert(osWorkspaceSkillDraftGrants).values(row).run();
	for (const row of snapshot.proposalRows)
		db.insert(osWorkspaceSkillDraftProposals).values(row).run();
	for (const row of snapshot.shareRows)
		db.insert(osShareSkillReadGrants).values(row).run();
}

export function purgeWorkspaceSkillCollaboration(
	db: TenantStoreDb,
	scope: Scope,
) {
	for (const table of [
		osWorkspaceSkillDraftGrants,
		osWorkspaceSkillDraftProposals,
		osShareSkillReadGrants,
	]) {
		db.delete(table).where(workspacePredicate(table, scope)).run();
	}
}
