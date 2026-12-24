/**
 * The skill collaboration queries a workspace serves. Core Postgres and the
 * workspace object's SQLite each implement them on their own tables.
 */
import type {
	NewOsShareSkillReadGrantRow,
	OsShareSkillReadGrantRow,
} from "../../schema/os-shares";
import type {
	osWorkspaceSkillDraftGrants,
	osWorkspaceSkillDraftProposals,
} from "../../schema/os-workspace-skill-drafts";
import type { OsShareLinkScopeParams } from "../os-shares";
import type {
	OsWorkspaceResourceIdentity,
	OsWorkspaceSkillDraftGrantIdentity,
} from "./resources";
import type { OsWorkspaceScopeParams } from "./workspaces";

type Scope = OsWorkspaceScopeParams;
type DraftGrantRow = typeof osWorkspaceSkillDraftGrants.$inferSelect;
type DraftProposalRow = typeof osWorkspaceSkillDraftProposals.$inferSelect;
type NewDraftProposalRow = typeof osWorkspaceSkillDraftProposals.$inferInsert;

export interface SubmitSkillDraftProposalParams extends OsWorkspaceSkillDraftGrantIdentity {
	proposalId: string;
	skillId: string;
	newProposal?: NewDraftProposalRow;
}

interface DraftProposalStore<Db> {
	getGrant(
		db: Db,
		params: OsWorkspaceSkillDraftGrantIdentity,
	): Promise<DraftGrantRow | undefined>;
	getProposal(
		db: Db,
		params: OsWorkspaceResourceIdentity & {
			proposalId: string;
			memberId?: string;
		},
	): Promise<DraftProposalRow | undefined>;
}

export interface SkillCollaborationOperations<
	Db,
> extends DraftProposalStore<Db> {
	setGrant(
		db: Db,
		params: typeof osWorkspaceSkillDraftGrants.$inferInsert,
	): Promise<DraftGrantRow>;
	listProposals(
		db: Db,
		params: OsWorkspaceResourceIdentity & { memberId?: string },
	): Promise<
		Pick<
			DraftProposalRow,
			"id" | "memberId" | "sourceRevision" | "reason" | "createdAt" | "status"
		>[]
	>;
	withdrawProposal(
		db: Db,
		params: OsWorkspaceSkillDraftGrantIdentity & {
			proposalId: string;
			now: string;
		},
	): Promise<DraftProposalRow | undefined>;
	submitProposal(
		db: Db,
		params: SubmitSkillDraftProposalParams,
	): Promise<
		| { allowed: false }
		| { allowed: true; proposal: DraftProposalRow | undefined }
	>;
	getShareGrant(
		db: Db,
		params: OsShareLinkScopeParams & {
			workspaceId?: string;
			gadgetId: string;
			slot: string;
		},
	): Promise<OsShareSkillReadGrantRow | undefined>;
	countShareGrants(
		db: Db,
		params: Scope & { gadgetId: string },
	): Promise<number>;
	setShareGrants(
		db: Db,
		params: OsShareLinkScopeParams & {
			workspaceId?: string;
			gadgetId: string;
		},
		grants: readonly NewOsShareSkillReadGrantRow[],
	): Promise<void>;
}

type Operations = SkillCollaborationOperations<never>;
export type SkillCollaborationOperation = keyof Operations;
export type SkillCollaborationQuery<
	K extends SkillCollaborationOperation = SkillCollaborationOperation,
> = {
	[Op in K]: {
		operation: Op;
		params: Parameters<Operations[Op]>[1] & Scope;
	} & (Op extends "setShareGrants"
		? { grants: Parameters<Operations["setShareGrants"]>[2] }
		: unknown);
}[K];
type SkillCollaborationResults = {
	[Op in SkillCollaborationOperation]: Awaited<ReturnType<Operations[Op]>>;
};
export type SkillCollaborationResult<K extends SkillCollaborationOperation> =
	SkillCollaborationResults[K];

export interface WorkspaceSkillCollaborationRuntime {
	workspaceSkillCollaboration<K extends SkillCollaborationOperation>(
		scope: Scope,
		query: SkillCollaborationQuery<K>,
	): Promise<SkillCollaborationResult<K>>;
}

export async function runSkillCollaborationQuery<
	Db,
	K extends SkillCollaborationOperation,
>(
	operations: SkillCollaborationOperations<Db>,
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
	return execute(operations, db, operation) as Promise<
		SkillCollaborationResult<K>
	>;
}

async function execute<Db>(
	operations: SkillCollaborationOperations<Db>,
	db: Db,
	query: SkillCollaborationQuery,
) {
	switch (query.operation) {
		case "getGrant":
			return operations.getGrant(db, query.params);
		case "setGrant":
			return operations.setGrant(db, query.params);
		case "getProposal":
			return operations.getProposal(db, query.params);
		case "listProposals":
			return operations.listProposals(db, query.params);
		case "withdrawProposal":
			return operations.withdrawProposal(db, query.params);
		case "submitProposal":
			return operations.submitProposal(db, query.params);
		case "getShareGrant":
			return operations.getShareGrant(db, query.params);
		case "countShareGrants":
			return operations.countShareGrants(db, query.params);
		case "setShareGrants":
			if (
				query.grants.some((grant) => grant.gadgetId !== query.params.gadgetId)
			)
				throw new Error("Share approval gadget mismatch");
			return operations.setShareGrants(db, query.params, query.grants);
	}
}

export async function submitSkillDraftProposal<Db>(
	store: DraftProposalStore<Db> & {
		createProposal(
			db: Db,
			proposal: NewDraftProposalRow,
		): Promise<DraftProposalRow | undefined>;
	},
	db: Db,
	params: SubmitSkillDraftProposalParams,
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
	const grant = await store.getGrant(db, params);
	if (!(
		grant?.enabled &&
		grant.skillId === params.skillId &&
		Date.parse(grant.expiresAt) > Date.now()
	))
		return { allowed: false as const };
	const proposal = newProposal
		? await store.createProposal(db, newProposal)
		: await store.getProposal(db, params);
	return { allowed: true as const, proposal };
}

export const SKILL_GRANT_PILOT_LIMIT = 250;
export const SKILL_PROPOSAL_PILOT_LIMIT = 10;

export class SkillCollaborationPilotLimitError extends Error {}

export interface WorkspaceSkillCollaborationSnapshot {
	grantRows: DraftGrantRow[];
	proposalRows: DraftProposalRow[];
	shareRows: OsShareSkillReadGrantRow[];
}

export function checkSkillCollaborationPilotLimit(
	snapshot: WorkspaceSkillCollaborationSnapshot,
) {
	if (
		snapshot.grantRows.length > SKILL_GRANT_PILOT_LIMIT ||
		snapshot.proposalRows.length > SKILL_PROPOSAL_PILOT_LIMIT ||
		snapshot.shareRows.length > SKILL_GRANT_PILOT_LIMIT
	)
		throw new SkillCollaborationPilotLimitError(
			"Workspace skill collaboration exceeds the pilot migration limit",
		);
}
