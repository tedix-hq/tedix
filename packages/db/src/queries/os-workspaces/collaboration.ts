import { and, desc, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { anyIds } from "../../core-store/pg-sql";
import { osCollaborationProposals } from "../../schema-pg/tables/workspaces";
import type {
	NewOsCollaborationProposalRow,
	OsCollaborationProposalRow,
} from "../../schema/os-collaboration-proposals";
import type { OsGadgetRevisionRow } from "../../schema/os-gadgets";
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

/**
 * One sentence per app version: what the person or agent said a published
 * change does, or the note its writer saved with any other version.
 */
export async function listOsAppRevisionNotes(
	db: DbQueryClient,
	params: {
		organizationId: string;
		gadgetId: string;
		revisions: readonly Pick<OsGadgetRevisionRow, "id" | "note">[];
	},
): Promise<Map<string, string>> {
	const notes = new Map(
		params.revisions.flatMap(({ id, note }) =>
			note ? [[id, note] as const] : [],
		),
	);
	const unnoted = params.revisions.flatMap(({ id, note }) =>
		note ? [] : [id],
	);
	if (!unnoted.length) return notes;
	const rows = await db
		.select({
			revisionId: osCollaborationProposals.resultRevisionId,
			note: osCollaborationProposals.mergeRationale,
		})
		.from(osCollaborationProposals)
		.where(
			and(
				eq(osCollaborationProposals.organizationId, params.organizationId),
				eq(osCollaborationProposals.documentType, "gadget"),
				eq(osCollaborationProposals.documentId, params.gadgetId),
				anyIds(osCollaborationProposals.resultRevisionId, unnoted),
			),
		);
	for (const { revisionId, note } of rows)
		if (revisionId && note) notes.set(revisionId, note);
	return notes;
}

export async function listOsCollaborationProposals(
	db: DbQueryClient,
	organizationId: string,
	options: ListOsCollaborationProposalsOptions = {},
): Promise<OsCollaborationProposalRow[]> {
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
				anyIds(column, params.ids),
			),
		);
	return new Set(rows.map((row) => row.id));
}

// Editing or rebasing a blueprint draft must retain its server-recorded release,
// and an edit can never add one.
function appDraftPreviewContent(content: string) {
	// Postgres folds casts of bound values while planning, so parse the
	// incoming draft here and keep its text as sent.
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

async function updateOsCollaborationProposalPreviewUnannounced(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		appAuthor?: Pick<
			OsCollaborationProposalRow,
			"createdByKind" | "createdById"
		>;
		content: string;
		/** What the new content changes; the sentence for the old one is dropped. */
		summary?: string;
		sourceKind: OsCollaborationProposalRow["sourceKind"];
		sourceId: string;
	},
): Promise<OsCollaborationProposalRow | undefined> {
	const [row] = await db
		.update(osCollaborationProposals)
		.set({
			content: appDraftPreviewContent(params.content),
			summary: params.summary ?? null,
			createdByKind: params.appAuthor?.createdByKind,
			createdById: params.appAuthor?.createdById,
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
		appAuthor?: Pick<
			OsCollaborationProposalRow,
			"createdByKind" | "createdById"
		>;
		content: string;
		/** What the new content changes; the sentence for the old one is dropped. */
		summary?: string;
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

/**
 * Keeps what a chat's draft changes, in the agent's words, so every place that
 * can publish the draft gives its version the same note. The first sentence for
 * a set of files stands: a restore already names the version it came from.
 */
export async function describeOsAppDraft(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		conversationId: string;
		summary: string;
	},
): Promise<void> {
	const p = osCollaborationProposals;
	const [row] = await db
		.update(p)
		.set({ summary: params.summary })
		.where(
			and(
				eq(p.organizationId, params.organizationId),
				eq(p.id, params.proposalId),
				eq(p.documentType, "gadget"),
				inArray(p.status, ["open", "accepted"]),
				eq(p.sequence, params.expectedSequence),
				eq(p.sourceKind, "chat"),
				eq(p.sourceId, params.conversationId),
				isNull(p.summary),
			),
		)
		.returning({ workspaceId: p.workspaceId });
	if (row) await announceOsWorkspaceChange(db, row.workspaceId, "drafts");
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
	const [row] = await db
		.update(osCollaborationProposals)
		.set({
			content: appDraftPreviewContent(params.content),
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

/** A tedi cannot supply a trigger identity. Only its exact merged draft can. */
export async function getGadgetPublisher(
	db: DbQueryClient,
	scope: {
		organizationId: string;
		workspaceId: string;
		gadgetId: string;
		revisionId: string;
		createdById: string;
	},
) {
	const p = osCollaborationProposals;
	const rows = await db
		.select({ id: p.mergedById })
		.from(p)
		.where(
			and(
				eq(p.organizationId, scope.organizationId),
				eq(p.workspaceId, scope.workspaceId),
				eq(p.documentType, "gadget"),
				eq(p.documentId, scope.gadgetId),
				eq(p.resultRevisionId, scope.revisionId),
				eq(p.status, "merged"),
				eq(p.createdByKind, "tedi"),
				eq(p.createdById, scope.createdById),
				eq(p.mergedByKind, "user"),
			),
		)
		.limit(2);
	return rows.length === 1 ? rows[0]?.id : undefined;
}
