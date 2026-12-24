/** Skill collaboration for a workspace whose object owns the rows. */
import { and, eq, type SQLWrapper } from "drizzle-orm";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import {
	osWorkspaceSkillDraftGrants,
	osWorkspaceSkillDraftProposals,
	tenantShareSkillReadGrants,
} from "../../tenant-store/skill-collaboration-schema";
import {
	checkSkillCollaborationPilotLimit,
	runSkillCollaborationQuery,
	SKILL_GRANT_PILOT_LIMIT,
	SKILL_PROPOSAL_PILOT_LIMIT,
	type SkillCollaborationOperation,
	type SkillCollaborationOperations,
	type SkillCollaborationQuery,
	submitSkillDraftProposal,
	type WorkspaceSkillCollaborationSnapshot,
} from "../os-workspaces/skill-collaboration-rpc";
import type { OsWorkspaceScopeParams } from "../os-workspaces/workspaces";
import type { TenantStoreDb } from "./tenant-store";
import {
	countWorkspaceShareSkillReadGrants,
	createOsWorkspaceSkillDraftProposal,
	getOsShareSkillReadGrant,
	getOsWorkspaceSkillDraftGrant,
	getOsWorkspaceSkillDraftProposal,
	listOsWorkspaceSkillDraftProposals,
	setOsShareSkillReadGrants,
	setOsWorkspaceSkillDraftGrant,
	withdrawOsWorkspaceSkillDraftProposal,
} from "./workspace-skill-grants";

type Scope = OsWorkspaceScopeParams;

const operations: SkillCollaborationOperations<TenantStoreDb> = {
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
	countShareGrants: countWorkspaceShareSkillReadGrants,
	setShareGrants: setOsShareSkillReadGrants,
};

export function executeWorkspaceSkillCollaboration<
	K extends SkillCollaborationOperation,
>(db: TenantStoreDb, scope: Scope, query: SkillCollaborationQuery<K>) {
	return runSkillCollaborationQuery(operations, db, scope, query);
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

const grantKey = [
	osWorkspaceSkillDraftGrants.organizationId,
	osWorkspaceSkillDraftGrants.memberId,
	osWorkspaceSkillDraftGrants.workspaceId,
	osWorkspaceSkillDraftGrants.resourceId,
];

/** Upserts by primary key, so a repeated cutover after a restore replaces the stale copy. */
export function importWorkspaceSkillCollaboration(
	db: TenantStoreDb,
	snapshot: WorkspaceSkillCollaborationSnapshot,
) {
	for (const row of snapshot.grantRows)
		db.insert(osWorkspaceSkillDraftGrants)
			.values(row)
			.onConflictDoUpdate({ target: grantKey, set: row })
			.run();
	for (const row of snapshot.proposalRows)
		db.insert(osWorkspaceSkillDraftProposals)
			.values(row)
			.onConflictDoUpdate({
				target: osWorkspaceSkillDraftProposals.id,
				set: row,
			})
			.run();
	for (const row of snapshot.shareRows)
		db.insert(tenantShareSkillReadGrants)
			.values(row)
			.onConflictDoUpdate({ target: tenantShareSkillReadGrants.id, set: row })
			.run();
}

/** Reports are bounded; restore still reads the entire owner copy. */
export function readWorkspaceSkillCollaborationOwner(
	db: TenantStoreDb,
	scope: Scope,
	mode: "all" | "pilot-report" = "all",
): WorkspaceSkillCollaborationSnapshot {
	function rows<
		T extends
			| typeof osWorkspaceSkillDraftGrants
			| typeof osWorkspaceSkillDraftProposals
			| typeof tenantShareSkillReadGrants,
	>(table: T, limit: number) {
		const query = db
			.select()
			.from(table)
			.where(workspacePredicate(table, scope));
		return (mode === "pilot-report" ? query.limit(limit + 1) : query).all();
	}
	const snapshot = {
		grantRows: rows(osWorkspaceSkillDraftGrants, SKILL_GRANT_PILOT_LIMIT),
		proposalRows: rows(
			osWorkspaceSkillDraftProposals,
			SKILL_PROPOSAL_PILOT_LIMIT,
		),
		shareRows: rows(tenantShareSkillReadGrants, SKILL_GRANT_PILOT_LIMIT),
	};
	if (mode === "pilot-report") checkSkillCollaborationPilotLimit(snapshot);
	return snapshot;
}

export interface SkillCollaborationTableParity {
	table: string;
	coreRows: number;
	ownerRows: number;
	coreSha256: string;
	ownerSha256: string;
	match: boolean;
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (value && typeof value === "object")
		return `{${Object.entries(value as Record<string, unknown>)
			.filter(([, v]) => v !== undefined)
			.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
			.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
			.join(",")}}`;
	return JSON.stringify(value ?? null);
}

/** Order-independent content hash: canonical rows (sorted keys), sorted. */
async function rowsSha256(rows: readonly object[]) {
	const lines = rows.map(canonical).sort();
	return sha256Hex(lines.join("\n"));
}

/** Row counts and content hashes per table for one workspace, core vs owner. */
export async function compareWorkspaceSkillCollaboration(
	core: WorkspaceSkillCollaborationSnapshot,
	owner: WorkspaceSkillCollaborationSnapshot,
): Promise<SkillCollaborationTableParity[]> {
	const tables = [
		["os_workspace_skill_draft_grants", "grantRows"],
		["os_workspace_skill_draft_proposals", "proposalRows"],
		["os_share_skill_read_grants", "shareRows"],
	] as const;
	return Promise.all(
		tables.map(async ([table, key]) => {
			const coreSha256 = await rowsSha256(core[key]);
			const ownerSha256 = await rowsSha256(owner[key]);
			return {
				table,
				coreRows: core[key].length,
				ownerRows: owner[key].length,
				coreSha256,
				ownerSha256,
				match:
					core[key].length === owner[key].length && coreSha256 === ownerSha256,
			};
		}),
	);
}

export function purgeWorkspaceSkillCollaboration(
	db: TenantStoreDb,
	scope: Scope,
) {
	for (const table of [
		osWorkspaceSkillDraftGrants,
		osWorkspaceSkillDraftProposals,
		tenantShareSkillReadGrants,
	]) {
		db.delete(table).where(workspacePredicate(table, scope)).run();
	}
}
