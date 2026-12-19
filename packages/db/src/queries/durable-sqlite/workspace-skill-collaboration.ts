import { and, asc, eq, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { osShareSkillReadGrants } from "../../schema/os-shares";
import { osWorkspaces } from "../../schema/os-workspaces";
import {
	osWorkspaceSkillDraftGrants,
	osWorkspaceSkillDraftProposals,
} from "../../schema/os-workspace-skill-drafts";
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
	if (!(
		grant?.enabled &&
		grant.skillId === params.skillId &&
		Date.parse(grant.expiresAt) > Date.now()
	))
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

const GRANT_PILOT_LIMIT = 250;
const PROPOSAL_PILOT_LIMIT = 10;

export class SkillCollaborationPilotLimitError extends Error {}

function checkSkillCollaborationPilotLimit(
	snapshot: WorkspaceSkillCollaborationSnapshot,
) {
	if (
		snapshot.grantRows.length > GRANT_PILOT_LIMIT ||
		snapshot.proposalRows.length > PROPOSAL_PILOT_LIMIT ||
		snapshot.shareRows.length > GRANT_PILOT_LIMIT
	)
		throw new SkillCollaborationPilotLimitError(
			"Workspace skill collaboration exceeds the pilot migration limit",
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
			.limit(GRANT_PILOT_LIMIT + 1),
		source
			.select()
			.from(proposals)
			.where(workspacePredicate(proposals, scope))
			.limit(PROPOSAL_PILOT_LIMIT + 1),
		source
			.select()
			.from(shares)
			.where(workspacePredicate(shares, scope))
			.limit(GRANT_PILOT_LIMIT + 1),
	]);
	const snapshot = { grantRows, proposalRows, shareRows };
	checkSkillCollaborationPilotLimit(snapshot);
	return snapshot;
}

export type WorkspaceSkillCollaborationSnapshot = Awaited<
	ReturnType<typeof readWorkspaceSkillCollaborationSource>
>;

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
		db.insert(osShareSkillReadGrants)
			.values(row)
			.onConflictDoUpdate({ target: osShareSkillReadGrants.id, set: row })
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
			| typeof osShareSkillReadGrants,
	>(table: T, limit: number) {
		const query = db
			.select()
			.from(table)
			.where(workspacePredicate(table, scope));
		return (mode === "pilot-report" ? query.limit(limit + 1) : query).all();
	}
	const snapshot = {
		grantRows: rows(osWorkspaceSkillDraftGrants, GRANT_PILOT_LIMIT),
		proposalRows: rows(osWorkspaceSkillDraftProposals, PROPOSAL_PILOT_LIMIT),
		shareRows: rows(osShareSkillReadGrants, GRANT_PILOT_LIMIT),
	};
	if (mode === "pilot-report") checkSkillCollaborationPilotLimit(snapshot);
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
	const grants = coreTable(source, osWorkspaceSkillDraftGrants);
	const proposals = coreTable(source, osWorkspaceSkillDraftProposals);
	const shares = coreTable(source, osShareSkillReadGrants);
	return [
		...snapshot.grantRows.map((row) =>
			source
				.insert(grants)
				.values(row)
				.onConflictDoUpdate({
					target: [
						grants.organizationId,
						grants.memberId,
						grants.workspaceId,
						grants.resourceId,
					],
					set: row,
				}),
		),
		...snapshot.proposalRows.map((row) =>
			source
				.insert(proposals)
				.values(row)
				.onConflictDoUpdate({ target: proposals.id, set: row }),
		),
		...snapshot.shareRows.map((row) =>
			source
				.insert(shares)
				.values(row)
				.onConflictDoUpdate({ target: shares.id, set: row }),
		),
	];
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

/** Every workspace of the organization, for an organization-wide parity run. */
export async function listSkillCollaborationPilotWorkspaceIds(
	source: DbQueryClient,
	organizationId: string,
) {
	const workspaces = coreTable(source, osWorkspaces);
	const rows = await source
		.select({ id: workspaces.id })
		.from(workspaces)
		.where(eq(workspaces.organizationId, organizationId))
		.orderBy(asc(workspaces.id))
		.limit(501);
	if (rows.length > 500)
		throw new SkillCollaborationPilotLimitError(
			"Organization exceeds the skill collaboration pilot limit",
		);
	return rows.map((row) => row.id);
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
