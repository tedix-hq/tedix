import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore } from "../../core-store/dialect";
import {
	type NewOsCollaborationProposalRow,
	type OsCollaborationProposalRow,
	osCollaborationProposals as d1OsCollaborationProposals,
} from "../../schema/os-collaboration-proposals";
import { announceOsWorkspaceChange } from "../os-workspace-events";

export interface OsCollaborationProposalScope {
	organizationId: string;
	proposalId: string;
}

export interface ListOsCollaborationProposalsOptions {
	workspaceId?: string;
	documentType?: OsCollaborationProposalRow["documentType"];
	documentId?: string;
	statuses?: OsCollaborationProposalRow["status"][];
	sourceKind?: OsCollaborationProposalRow["sourceKind"];
	sourceId?: string;
	limit?: number;
	offset?: number;
}

async function createOsCollaborationProposalUnannounced(
	db: DbQueryClient,
	proposal: NewOsCollaborationProposalRow,
): Promise<OsCollaborationProposalRow> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const [row] = await db
		.insert(osCollaborationProposals)
		.values(proposal)
		.returning();
	if (!row) throw new Error("OS collaboration proposal insert returned no row");
	return row;
}

export async function createOsCollaborationProposal(
	db: DbQueryClient,
	proposal: NewOsCollaborationProposalRow,
): Promise<OsCollaborationProposalRow> {
	const result = await createOsCollaborationProposalUnannounced(db, proposal);
	if (result && "workspaceId" in result) {
		await announceOsWorkspaceChange(
			db,
			result.workspaceId,
			result.documentType === "gadget" ? "drafts" : "proposals",
		);
	}
	return result;
}

export async function getOsCollaborationProposal(
	db: DbQueryClient,
	params: OsCollaborationProposalScope,
): Promise<OsCollaborationProposalRow | undefined> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const [row] = await db
		.select()
		.from(osCollaborationProposals)
		.where(
			and(
				eq(osCollaborationProposals.organizationId, params.organizationId),
				eq(osCollaborationProposals.id, params.proposalId),
			),
		)
		.limit(1);
	return row;
}

export async function listOsCollaborationProposals(
	db: DbQueryClient,
	organizationId: string,
	options: ListOsCollaborationProposalsOptions = {},
): Promise<OsCollaborationProposalRow[]> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const conditions = [
		eq(osCollaborationProposals.organizationId, organizationId),
	];
	if (options.workspaceId) {
		conditions.push(
			eq(osCollaborationProposals.workspaceId, options.workspaceId),
		);
	}
	if (options.documentType) {
		conditions.push(
			eq(osCollaborationProposals.documentType, options.documentType),
		);
	}
	if (options.documentId) {
		conditions.push(
			eq(osCollaborationProposals.documentId, options.documentId),
		);
	}
	if (options.sourceKind)
		conditions.push(
			eq(osCollaborationProposals.sourceKind, options.sourceKind),
		);
	if (options.sourceId)
		conditions.push(eq(osCollaborationProposals.sourceId, options.sourceId));
	if (options.statuses && options.statuses.length > 0) {
		// bound-params: subset of the closed proposal-status enum
		conditions.push(inArray(osCollaborationProposals.status, options.statuses));
	}
	// The list endpoint needs one extra row to detect more than 200 results.
	return db
		.select()
		.from(osCollaborationProposals)
		.where(and(...conditions))
		.orderBy(
			desc(osCollaborationProposals.updatedAt),
			desc(osCollaborationProposals.id),
		)
		.limit(Math.min(Math.max(options.limit ?? 50, 1), 201))
		.offset(options.offset ?? 0);
}

/**
 * Which of `ids` have retained collaboration proposals: workspace ids when
 * `by` is "workspace", output document ids when it is "output".
 */
export async function listOsIdsWithCollaborationProposals(
	db: DbQueryClient,
	params: { organizationId: string; by: "workspace" | "output"; ids: string[] },
): Promise<Set<string>> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const column =
		params.by === "workspace"
			? osCollaborationProposals.workspaceId
			: osCollaborationProposals.documentId;
	const rows = await db
		.selectDistinct({ id: column })
		.from(osCollaborationProposals)
		.where(
			and(
				eq(osCollaborationProposals.organizationId, params.organizationId),
				params.by === "output"
					? eq(osCollaborationProposals.documentType, "output")
					: undefined,
				anyIds(db, column, params.ids),
			),
		);
	return new Set(rows.map((row) => row.id));
}

// Editing or rebasing a blueprint draft must retain its server-recorded release,
// and an edit can never add one.
function appDraftPreviewContent(db: DbQueryClient, content: string) {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	if (coreStore(db) === "postgres") {
		// Postgres folds casts of bound values while planning, so parse the
		// incoming draft here and keep its text as sent, as json_set does on D1.
		let draft: unknown;
		try {
			draft = JSON.parse(content);
		} catch {
			return sql<string>`${content}`;
		}
		if (!draft || typeof draft !== "object" || Array.isArray(draft))
			return sql<string>`${content}`;
		const { sourceBlueprintRevisionId: _, ...rest } = draft as Record<
			string,
			unknown
		>;
		const unpinned = JSON.stringify(rest);
		const head = unpinned === "{}" ? "{" : `${unpinned.slice(0, -1)},`;
		const pin = sql`${osCollaborationProposals.content}::jsonb -> 'sourceBlueprintRevisionId'`;
		return sql<string>`case when pg_input_is_valid(${osCollaborationProposals.content}, 'jsonb') then
			case when jsonb_typeof(${pin}) = 'string'
				then ${`${head}"sourceBlueprintRevisionId":`}::text || (${pin})::text || '}'
				else ${unpinned}::text end
			else ${unpinned}::text end`;
	}
	return sql<string>`case
		when json_valid(${osCollaborationProposals.content}) and
			json_type(${osCollaborationProposals.content}, '$.sourceBlueprintRevisionId') = 'text'
		then json_set(${content}, '$.sourceBlueprintRevisionId',
			json_extract(${osCollaborationProposals.content}, '$.sourceBlueprintRevisionId'))
		when json_valid(${content})
		then json_remove(${content}, '$.sourceBlueprintRevisionId')
		else ${content} end`;
}

async function updateOsCollaborationProposalPreviewUnannounced(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		content: string;
		sourceKind: OsCollaborationProposalRow["sourceKind"];
		sourceId: string;
	},
): Promise<OsCollaborationProposalRow | undefined> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const [row] = await db
		.update(osCollaborationProposals)
		.set({
			content: appDraftPreviewContent(db, params.content),
			sequence: sql`${osCollaborationProposals.sequence} + 1`,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(osCollaborationProposals.organizationId, params.organizationId),
				eq(osCollaborationProposals.id, params.proposalId),
				eq(osCollaborationProposals.status, "open"),
				eq(osCollaborationProposals.sequence, params.expectedSequence),
				eq(osCollaborationProposals.sourceAttestationVersion, 1),
				eq(osCollaborationProposals.sourceKind, params.sourceKind),
				eq(osCollaborationProposals.sourceId, params.sourceId),
			),
		)
		.returning();
	return row;
}

export async function updateOsCollaborationProposalPreview(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		content: string;
		sourceKind: OsCollaborationProposalRow["sourceKind"];
		sourceId: string;
	},
): Promise<OsCollaborationProposalRow | undefined> {
	const result = await updateOsCollaborationProposalPreviewUnannounced(
		db,
		params,
	);
	if (result && "workspaceId" in result) {
		await announceOsWorkspaceChange(
			db,
			result.workspaceId,
			result.documentType === "gadget" ? "drafts" : "proposals",
		);
	}
	return result;
}

async function rebaseOsAppDraftUnannounced(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		baseRevisionId: string;
		baseRevision: number;
		content: string;
	},
): Promise<OsCollaborationProposalRow | undefined> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const [row] = await db
		.update(osCollaborationProposals)
		.set({
			content: appDraftPreviewContent(db, params.content),
			baseRevisionId: params.baseRevisionId,
			baseRevision: params.baseRevision,
			status: "open",
			sequence: sql`${osCollaborationProposals.sequence} + 1`,
			decisionRationale: null,
			decisionEvidenceRefs: "[]",
			decidedByKind: null,
			decidedById: null,
			decidedAt: null,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(osCollaborationProposals.organizationId, params.organizationId),
				eq(osCollaborationProposals.id, params.proposalId),
				eq(osCollaborationProposals.documentType, "gadget"),
				inArray(osCollaborationProposals.status, ["open", "accepted"]),
				eq(osCollaborationProposals.sequence, params.expectedSequence),
			),
		)
		.returning();
	return row;
}

export async function rebaseOsAppDraft(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		baseRevisionId: string;
		baseRevision: number;
		content: string;
	},
): Promise<OsCollaborationProposalRow | undefined> {
	const result = await rebaseOsAppDraftUnannounced(db, params);
	if (result && "workspaceId" in result) {
		await announceOsWorkspaceChange(
			db,
			result.workspaceId,
			result.documentType === "gadget" ? "drafts" : "proposals",
		);
	}
	return result;
}

/**
 * Moves another source's undecided app draft into one workspace chat, on the
 * app's current revision. The chat then edits and publishes it as its own;
 * an earlier approval no longer counts, so a person decides again.
 */
export async function takeOverOsAppDraft(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		conversationId: string;
		baseRevisionId: string;
		baseRevision: number;
		content: string;
	},
): Promise<OsCollaborationProposalRow | undefined> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const [row] = await db
		.update(osCollaborationProposals)
		.set({
			content: params.content,
			baseRevisionId: params.baseRevisionId,
			baseRevision: params.baseRevision,
			sourceKind: "chat",
			sourceId: params.conversationId,
			status: "open",
			sequence: sql`${osCollaborationProposals.sequence} + 1`,
			decisionRationale: null,
			decisionEvidenceRefs: "[]",
			decidedByKind: null,
			decidedById: null,
			decidedAt: null,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(osCollaborationProposals.organizationId, params.organizationId),
				eq(osCollaborationProposals.id, params.proposalId),
				eq(osCollaborationProposals.documentType, "gadget"),
				inArray(osCollaborationProposals.status, ["open", "accepted"]),
				eq(osCollaborationProposals.sequence, params.expectedSequence),
				eq(osCollaborationProposals.sourceAttestationVersion, 1),
				or(
					ne(osCollaborationProposals.sourceKind, "chat"),
					ne(osCollaborationProposals.sourceId, params.conversationId),
				),
			),
		)
		.returning();
	if (row) await announceOsWorkspaceChange(db, row.workspaceId, "drafts");
	return row;
}
