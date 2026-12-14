import { osGadgetHasWorkNavigation } from "./gadget-navigation";
import {
	OsAppDraftContentSchema,
	type OsAppDraftContent,
} from "@tedix/api-contract/schemas/os-blueprints";
import { hasAppConflictMarkers } from "@tedix/api-contract/utils/app-draft-merge";
import {
	and,
	asc,
	count,
	desc,
	eq,
	gte,
	inArray,
	lte,
	ne,
	or,
	sql,
} from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore } from "../../core-store/dialect";
import {
	type NewOsCollaborationProposalRow,
	type OsCollaborationProposalRow,
	type OsGadgetRevisionRow,
	osCollaborationProposals as d1OsCollaborationProposals,
	osGadgetRevisions as d1OsGadgetRevisions,
	osGadgetCode as d1OsGadgetCode,
	osGadgetCodeBlobs as d1OsGadgetCodeBlobs,
	osGadgetExecutions as d1OsGadgetExecutions,
	osGadgets as d1OsGadgets,
	osBlueprintRevisions as d1OsBlueprintRevisions,
	osWorkspaces as d1OsWorkspaces,
} from "../../schema/os-workspaces";
import { type OsOutputRevisionRow } from "../../tenant-store/outputs-schema";
import { normalizeStoredJsonText } from "../../utils/json";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import { getOsGadgetRevision } from "./gadgets";
import { assertOsGadgetManifestRenders } from "./gadget-manifest-guard";
import { osGadgetHasRuntimeTriggers } from "./gadget-triggers";
import { workspaceOutputIndex as d1WorkspaceOutputIndex } from "../../schema/workspace-feed";
import { mergeOsOutputAccessEnvelopes } from "../../utils/os-output-access-envelope";
import {
	buildOsGadgetRevisionCodeStatements,
	osGadgetCodeSha256,
} from "./gadget-code";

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
	return db
		.select()
		.from(osCollaborationProposals)
		.where(and(...conditions))
		.orderBy(
			desc(osCollaborationProposals.updatedAt),
			desc(osCollaborationProposals.id),
		)
		.limit(Math.min(Math.max(options.limit ?? 50, 1), 200));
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
		return sql<string>`case when pg_input_is_valid(${content}, 'jsonb') then
			case when pg_input_is_valid(${osCollaborationProposals.content}, 'jsonb') then
				case when jsonb_typeof(${osCollaborationProposals.content}::jsonb -> 'sourceBlueprintRevisionId') = 'string'
					then jsonb_set(${content}::text::jsonb, '{sourceBlueprintRevisionId}',
						${osCollaborationProposals.content}::jsonb -> 'sourceBlueprintRevisionId')::text
					else (${content}::text::jsonb - 'sourceBlueprintRevisionId')::text end
				else (${content}::text::jsonb - 'sourceBlueprintRevisionId')::text end
			else ${content} end`;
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

type StaleProposalResult = { reason: "stale_base" };
type RebasedAppProposal = Pick<
	OsCollaborationProposalRow,
	"content" | "baseRevisionId" | "baseRevision"
>;

/** Compare every intervening revision, including changes later reverted. */
async function rebaseStaleAppProposal(
	db: DbQueryClient,
	proposal: OsCollaborationProposalRow,
	currentRevisionId: string,
): Promise<
	RebasedAppProposal | (StaleProposalResult & { conflictingPaths?: string[] })
> {
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const osGadgetCode = coreTable(db, d1OsGadgetCode);
	const osGadgetCodeBlobs = coreTable(db, d1OsGadgetCodeBlobs);
	const stale = { reason: "stale_base" } as const;
	const current = await getOsGadgetRevision(db, {
		organizationId: proposal.organizationId,
		revisionId: currentRevisionId,
	});
	const draft = OsAppDraftContentSchema.safeParse(JSON.parse(proposal.content));
	if (!current || current.gadgetId !== proposal.documentId || !draft.success)
		return stale;
	const history = await db
		.select({
			id: osGadgetRevisions.id,
			revision: osGadgetRevisions.revision,
			manifest: osGadgetRevisions.manifest,
			files: osGadgetCodeBlobs.files,
		})
		.from(osGadgetRevisions)
		.leftJoin(
			osGadgetCode,
			and(
				eq(osGadgetCode.revisionId, osGadgetRevisions.id),
				eq(osGadgetCode.organizationId, osGadgetRevisions.organizationId),
			),
		)
		.leftJoin(
			osGadgetCodeBlobs,
			and(
				eq(osGadgetCodeBlobs.organizationId, osGadgetCode.organizationId),
				eq(osGadgetCodeBlobs.sha256, osGadgetCode.filesSha256),
			),
		)
		.where(
			and(
				eq(osGadgetRevisions.organizationId, proposal.organizationId),
				eq(osGadgetRevisions.gadgetId, proposal.documentId),
				gte(osGadgetRevisions.revision, proposal.baseRevision),
				lte(osGadgetRevisions.revision, current.revision),
			),
		)
		.orderBy(asc(osGadgetRevisions.revision));
	if (
		history[0]?.id !== proposal.baseRevisionId ||
		history.at(-1)?.id !== current.id ||
		history.length !== current.revision - proposal.baseRevision + 1
	)
		return stale;
	const contents: OsAppDraftContent[] = [];
	for (const revision of history) {
		if (revision.files === null) return stale;
		const snapshot = OsAppDraftContentSchema.safeParse({
			manifest: JSON.parse(revision.manifest),
			files: JSON.parse(revision.files),
		});
		if (!snapshot.success) return stale;
		contents.push(snapshot.data);
	}
	const base = contents[0]!;
	const latest = contents.at(-1)!;
	const changedFiles = (before: OsAppDraftContent, after: OsAppDraftContent) =>
		[
			...new Set([...Object.keys(before.files), ...Object.keys(after.files)]),
		].filter((name) => before.files[name] !== after.files[name]);
	const proposedFiles = changedFiles(base, draft.data);
	const mainlineFiles = new Set<string>();
	let mainlineManifestChanged = false;
	const manifestText = (content: OsAppDraftContent) =>
		normalizeStoredJsonText(JSON.stringify(content.manifest));
	for (let index = 1; index < contents.length; index++) {
		const before = contents[index - 1]!;
		const after = contents[index]!;
		for (const name of changedFiles(before, after)) mainlineFiles.add(name);
		mainlineManifestChanged ||= manifestText(before) !== manifestText(after);
	}
	const proposedManifestChanged =
		manifestText(base) !== manifestText(draft.data);
	const conflictingPaths = proposedFiles.filter((name) =>
		mainlineFiles.has(name),
	);
	if (proposedManifestChanged && mainlineManifestChanged)
		conflictingPaths.push("manifest.json");
	if (conflictingPaths.length)
		return { ...stale, conflictingPaths: conflictingPaths.sort() };
	const files = { ...latest.files };
	for (const name of proposedFiles) {
		if (Object.hasOwn(draft.data.files, name))
			files[name] = draft.data.files[name]!;
		else delete files[name];
	}
	const rebased = OsAppDraftContentSchema.safeParse({
		...draft.data,
		conflictingPaths: undefined,
		manifest: proposedManifestChanged ? draft.data.manifest : latest.manifest,
		files,
	});
	if (!rebased.success) return stale;
	return {
		baseRevisionId: current.id,
		baseRevision: current.revision,
		content: JSON.stringify(rebased.data),
	};
}

async function decideOsCollaborationProposalUnannounced(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		decision: "accepted" | "rejected";
		rationale: string;
		evidenceRefs: string;
		decidedByKind: OsCollaborationProposalRow["createdByKind"];
		decidedById: string;
	},
): Promise<OsCollaborationProposalRow | StaleProposalResult | undefined> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const osGadgets = coreTable(db, d1OsGadgets);
	let acceptance:
		| Pick<
				OsCollaborationProposalRow,
				"content" | "baseRevisionId" | "baseRevision"
		  >
		| undefined;
	let acceptanceFence;
	let reaccept = false;
	if (params.decision === "accepted") {
		const proposal = await getOsCollaborationProposal(db, params);
		// An approved app draft whose publish did not land before the app moved
		// is approved again: that rebases it onto the current revision, or
		// reports stale_base when the same files changed.
		reaccept =
			proposal?.status === "accepted" && proposal.documentType === "gadget";
		if (
			!proposal ||
			(proposal.status !== "open" && !reaccept) ||
			proposal.sequence !== params.expectedSequence
		)
			return undefined;
		if (proposal.documentType === "gadget") {
			const [gadget] = await db
				.select({
					currentRevisionId: osGadgets.currentRevisionId,
					workspaceId: osGadgets.workspaceId,
				})
				.from(osGadgets)
				.where(
					and(
						eq(osGadgets.organizationId, proposal.organizationId),
						eq(osGadgets.id, proposal.documentId),
					),
				)
				.limit(1);
			if (
				!gadget?.currentRevisionId ||
				gadget.workspaceId !== proposal.workspaceId
			)
				return { reason: "stale_base" };
			if (gadget.currentRevisionId !== proposal.baseRevisionId) {
				const rebased = await rebaseStaleAppProposal(
					db,
					proposal,
					gadget.currentRevisionId,
				);
				if ("reason" in rebased) return { reason: rebased.reason };
				acceptance = rebased;
			}
			// Mainline and a concurrent rebase must still match the snapshots read above.
			acceptanceFence = and(
				eq(osCollaborationProposals.baseRevisionId, proposal.baseRevisionId),
				eq(osCollaborationProposals.content, proposal.content),
				sql`exists (select 1 from ${osGadgets} where ${osGadgets.id} = ${proposal.documentId}
					and ${osGadgets.organizationId} = ${proposal.organizationId}
					and ${osGadgets.workspaceId} = ${proposal.workspaceId}
					and ${osGadgets.currentRevisionId} = ${gadget.currentRevisionId})`,
			);
		}
	}
	const allowedStatuses =
		params.decision === "accepted" && !reaccept
			? (["open"] as const)
			: (["open", "accepted"] as const);
	const now = new Date().toISOString();
	const [row] = await db
		.update(osCollaborationProposals)
		.set({
			...acceptance,
			status: params.decision,
			decisionRationale: params.rationale,
			decisionEvidenceRefs: params.evidenceRefs,
			decidedByKind: params.decidedByKind,
			decidedById: params.decidedById,
			decidedAt: now,
			updatedAt: now,
		})
		.where(
			and(
				acceptanceFence,
				eq(osCollaborationProposals.organizationId, params.organizationId),
				eq(osCollaborationProposals.id, params.proposalId),
				// bound-params: allowed-transition guard over the closed status enum
				inArray(osCollaborationProposals.status, [...allowedStatuses]),
				eq(osCollaborationProposals.sequence, params.expectedSequence),
			),
		)
		.returning();
	return row ?? (acceptanceFence ? { reason: "stale_base" } : undefined);
}

export async function decideOsCollaborationProposal(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		decision: "accepted" | "rejected";
		rationale: string;
		evidenceRefs: string;
		decidedByKind: OsCollaborationProposalRow["createdByKind"];
		decidedById: string;
	},
): Promise<OsCollaborationProposalRow | StaleProposalResult | undefined> {
	const result = await decideOsCollaborationProposalUnannounced(db, params);
	if (result && "workspaceId" in result) {
		await announceOsWorkspaceChange(
			db,
			result.workspaceId,
			result.documentType === "gadget" ? "drafts" : "proposals",
		);
	}
	return result;
}

export type MergeOsCollaborationProposalResult =
	| {
			ok: true;
			proposal: OsCollaborationProposalRow;
			revision: OsGadgetRevisionRow | OsOutputRevisionRow;
	  }
	| { ok: false; reason: "proposal_conflict" | "revision_conflict" };

/**
 * A gadget proposal is either a bare manifest or, for a runtime app, an object
 * with the manifest and its source files. The merge records the manifest on
 * the revision and the files in `os_gadget_code`; the files never land in the
 * manifest column.
 */
export function splitGadgetProposalContent(content: string): {
	manifest: string;
	code: { files: string; codeLength: number } | null;
} {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch {
		return { manifest: content, code: null };
	}
	if (
		typeof parsed !== "object" ||
		parsed === null ||
		Array.isArray(parsed) ||
		!("manifest" in parsed) ||
		!("files" in parsed)
	) {
		return { manifest: content, code: null };
	}
	const { manifest, files } = parsed as { manifest: unknown; files: unknown };
	if (
		typeof manifest !== "object" ||
		manifest === null ||
		typeof files !== "object" ||
		files === null ||
		Array.isArray(files)
	) {
		return { manifest: content, code: null };
	}
	const codeLength = Object.values(
		files as Record<string, unknown>,
	).reduce<number>(
		(sum, text) => sum + (typeof text === "string" ? text.length : 0),
		0,
	);
	return {
		manifest: JSON.stringify(manifest),
		code: { files: JSON.stringify(files), codeLength },
	};
}

export interface CommitCollaborationOutputParams {
	proposal: OsCollaborationProposalRow;
	revision: OsOutputRevisionRow;
}

export type CommitCollaborationOutput = (
	params: CommitCollaborationOutputParams,
) => Promise<
	| { ok: true; revision: OsOutputRevisionRow }
	| { ok: false; reason: "revision_conflict" }
>;

async function mergeOsCollaborationProposalUnannounced(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		revisionId: string;
		rationale: string;
		evidenceRefs: string;
		mergedByKind: OsCollaborationProposalRow["createdByKind"];
		mergedById: string;
		outputBody?: {
			contentSha256: string;
			contentBytes: number;
			bodyR2Key: string;
			content: string;
		};
	},
	commitOutput?: CommitCollaborationOutput,
	catchUp?: { from: OsCollaborationProposalRow; to: RebasedAppProposal },
): Promise<MergeOsCollaborationProposalResult> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const osGadgets = coreTable(db, d1OsGadgets);
	const osGadgetRevisions = coreTable(db, d1OsGadgetRevisions);
	const osBlueprintRevisions = coreTable(db, d1OsBlueprintRevisions);
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const workspaceOutputIndex = coreTable(db, d1WorkspaceOutputIndex);
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const proposal = await getOsCollaborationProposal(db, params);
	if (
		!proposal ||
		(proposal.status !== "accepted" &&
			!(proposal.documentType === "output" && proposal.status === "merged")) ||
		proposal.sequence !== params.expectedSequence ||
		(catchUp &&
			(proposal.baseRevisionId !== catchUp.from.baseRevisionId ||
				proposal.content !== catchUp.from.content ||
				proposal.decidedAt !== catchUp.from.decidedAt ||
				proposal.decidedById !== catchUp.from.decidedById ||
				proposal.decidedByKind !== catchUp.from.decidedByKind ||
				proposal.decisionEvidenceRefs !== catchUp.from.decisionEvidenceRefs))
	) {
		return { ok: false, reason: "proposal_conflict" };
	}

	const now = new Date().toISOString();
	const proposalFence = and(
		eq(osCollaborationProposals.id, proposal.id),
		eq(osCollaborationProposals.organizationId, proposal.organizationId),
		eq(osCollaborationProposals.status, "accepted"),
		eq(osCollaborationProposals.sequence, params.expectedSequence),
	);

	if (proposal.documentType === "gadget") {
		const rebased = catchUp?.to;
		const publishing = rebased ?? proposal;
		const draftFence = and(
			proposalFence,
			eq(osCollaborationProposals.baseRevisionId, proposal.baseRevisionId),
			eq(osCollaborationProposals.content, proposal.content),
			catchUp && proposal.decidedAt
				? eq(osCollaborationProposals.decidedAt, proposal.decidedAt)
				: undefined,
		);
		const { manifest, code } = splitGadgetProposalContent(publishing.content);
		assertOsGadgetManifestRenders(manifest);
		const draft = code
			? OsAppDraftContentSchema.safeParse(JSON.parse(publishing.content))
			: null;
		const sourceBlueprintRevisionId = draft?.success
			? draft.data.sourceBlueprintRevisionId
			: undefined;
		const revisionWritten =
			coreStore(db) === "postgres"
				? sql`exists (select 1 from ${osGadgetRevisions}
				where ${osGadgetRevisions.id} = ${params.revisionId}
				and ${osGadgetRevisions.organizationId} = ${params.organizationId}
				and ${osGadgetRevisions.gadgetId} = ${proposal.documentId})`
				: sql`changes() = 1`;
		const pointerAdvanced =
			coreStore(db) === "postgres"
				? sql`exists (select 1 from ${osGadgets}
				where ${osGadgets.id} = ${proposal.documentId}
				and ${osGadgets.organizationId} = ${params.organizationId}
				and ${osGadgets.currentRevisionId} = ${params.revisionId})`
				: sql`changes() = 1`;
		// The pin only moves forward: accepting an older release's draft still
		// applies its files (the merge is fenced on the app's current revision)
		// but leaves the app on the newer release it already follows.
		const insertRevision = db
			.insert(osGadgetRevisions)
			.select(
				db
					.select({
						id: sql<string>`${params.revisionId}`.as("id"),
						organizationId: osCollaborationProposals.organizationId,
						gadgetId: osCollaborationProposals.documentId,
						revision: sql<number>`${publishing.baseRevision + 1}`.as(
							"revision",
						),
						manifest: sql<string>`${manifest}`.as("manifest"),
						sourceArtifactRef: sql<string | null>`null`.as(
							"source_artifact_ref",
						),
						createdByKind: sql<
							OsGadgetRevisionRow["createdByKind"]
						>`${params.mergedByKind}`.as("created_by_kind"),
						createdById: sql<string>`${params.mergedById}`.as("created_by_id"),
						createdAt: sql<string>`${now}`.as("created_at"),
					})
					.from(osCollaborationProposals)
					.innerJoin(
						osGadgets,
						and(
							eq(osGadgets.id, osCollaborationProposals.documentId),
							eq(
								osGadgets.organizationId,
								osCollaborationProposals.organizationId,
							),
							eq(osGadgets.workspaceId, osCollaborationProposals.workspaceId),
							catchUp ? eq(osGadgets.status, "active") : undefined,
							eq(osGadgets.currentRevisionId, publishing.baseRevisionId),
						),
					)
					.where(draftFence),
			)
			.returning();
		const advancePointer = db
			.update(osGadgets)
			.set({
				currentRevisionId: params.revisionId,
				hasRuntimeTriggers: osGadgetHasRuntimeTriggers(manifest),
				hasWorkNavigation: osGadgetHasWorkNavigation(manifest),
				updatedAt: now,
				...(sourceBlueprintRevisionId
					? {
							sourceBlueprintRevisionId: sql`coalesce((
					select ${osBlueprintRevisions.id} from ${osBlueprintRevisions}
					inner join ${osWorkspaces} on ${osWorkspaces.sourceBlueprintId} = ${osBlueprintRevisions.blueprintId}
					where ${osBlueprintRevisions.id} = ${sourceBlueprintRevisionId}
					and ${osBlueprintRevisions.organizationId} = ${params.organizationId}
					and ${osWorkspaces.id} = ${proposal.workspaceId}
					and ${osWorkspaces.organizationId} = ${params.organizationId}
					and ${osBlueprintRevisions.publishedAt} is not null
					and ${osBlueprintRevisions.revision} > coalesce((
						select "pinned_release"."revision"
						from ${osBlueprintRevisions} as "pinned_release"
						where "pinned_release"."id" = ${osGadgets.sourceBlueprintRevisionId}
					), -1)
				), ${osGadgets.sourceBlueprintRevisionId})`,
						}
					: {}),
			})
			.where(
				and(
					eq(osGadgets.id, proposal.documentId),
					eq(osGadgets.organizationId, params.organizationId),
					eq(osGadgets.currentRevisionId, publishing.baseRevisionId),
					revisionWritten,
				),
			);
		const settle = db
			.update(osCollaborationProposals)
			.set({
				...(rebased ? { ...rebased, sequence: proposal.sequence + 1 } : {}),
				status: "merged",
				mergeRationale: params.rationale,
				mergeEvidenceRefs: params.evidenceRefs,
				mergedByKind: params.mergedByKind,
				mergedById: params.mergedById,
				mergedAt: now,
				resultRevisionId: params.revisionId,
				resultRevision: publishing.baseRevision + 1,
				updatedAt: now,
			})
			.where(and(draftFence, pointerAdvanced))
			.returning();
		// The code statements select from the revision just written, so they land
		// only when the fenced revision insert did: one batch, no half-recorded app.
		const codeStatements = code
			? buildOsGadgetRevisionCodeStatements(db, {
					...code,
					revisionId: params.revisionId,
					sha256: await osGadgetCodeSha256(code.files),
					createdAt: now,
				})
			: null;
		const locks =
			coreStore(db) === "postgres"
				? [
						db
							.select({ id: osGadgets.id })
							.from(osGadgets)
							.where(
								and(
									eq(osGadgets.id, proposal.documentId),
									eq(osGadgets.organizationId, params.organizationId),
								),
							),
						db
							.select({ id: osCollaborationProposals.id })
							.from(osCollaborationProposals)
							.where(
								and(
									eq(osCollaborationProposals.id, proposal.id),
									eq(
										osCollaborationProposals.organizationId,
										params.organizationId,
									),
								),
							),
					].map((query) =>
						(
							query as typeof query & {
								for(strength: "update"): typeof query;
							}
						).for("update"),
					)
				: [];
		const results = await db.batch([
			...locks,
			insertRevision,
			advancePointer,
			settle,
			...(codeStatements ?? []),
		] as unknown as [BatchItem<"sqlite">, ...BatchItem<"sqlite">[]]);
		const revisionRows = results[locks.length] as OsGadgetRevisionRow[];
		const proposalRows = results[
			locks.length + 2
		] as OsCollaborationProposalRow[];
		const revision = revisionRows[0];
		const mergedProposal = proposalRows[0];
		return revision && mergedProposal
			? { ok: true, proposal: mergedProposal, revision }
			: { ok: false, reason: "revision_conflict" };
	}
	const [baseRevision] = await db
		.select({ accessEnvelope: workspaceOutputIndex.accessEnvelope })
		.from(workspaceOutputIndex)
		.where(
			and(
				eq(workspaceOutputIndex.revisionId, proposal.baseRevisionId),
				eq(workspaceOutputIndex.organizationId, params.organizationId),
				eq(workspaceOutputIndex.workspaceId, proposal.workspaceId),
				eq(workspaceOutputIndex.outputId, proposal.documentId),
				eq(workspaceOutputIndex.revision, proposal.baseRevision),
			),
		)
		.limit(1);
	if (!baseRevision) return { ok: false, reason: "revision_conflict" };
	let producerEnvelope: string | null = null;
	const hasAttestedRun =
		proposal.sourceAttestationVersion === 1 && proposal.sourceKind === "run";
	if (hasAttestedRun) {
		const executions = await db
			.select({ accessEnvelope: osGadgetExecutions.resourceAccessEnvelope })
			.from(osGadgetExecutions)
			.where(
				and(
					eq(osGadgetExecutions.organizationId, params.organizationId),
					eq(osGadgetExecutions.runId, proposal.sourceId),
				),
			)
			.limit(2);
		// run_id is not unique in the current schema. Never choose an arbitrary
		// producer when multiple same-org receipts claim it; ambiguity is
		// unverifiable lineage and therefore fails closed.
		producerEnvelope =
			executions.length === 1 ? (executions[0]?.accessEnvelope ?? null) : null;
	}
	const accessEnvelope = hasAttestedRun
		? mergeOsOutputAccessEnvelopes(
				baseRevision.accessEnvelope,
				producerEnvelope,
			)
		: mergeOsOutputAccessEnvelopes(baseRevision.accessEnvelope, null);

	if (!commitOutput)
		throw new Error(
			"Collaboration output merges require an activated workspace object",
		);
	if (params.outputBody && params.outputBody.content !== proposal.content)
		return { ok: false, reason: "proposal_conflict" };
	// The proposal UUID is also the output revision UUID. Unlike the caller's
	// fresh request UUID, it survives a crash before the shared receipt.
	const committed = await commitOutput({
		proposal,
		revision: {
			id: proposal.id,
			organizationId: proposal.organizationId,
			outputId: proposal.documentId,
			revision: proposal.baseRevision + 1,
			content: "",
			note: params.rationale,
			createdByKind: params.mergedByKind,
			createdById: params.mergedById,
			createdAt: now,
			skillRunId: hasAttestedRun ? proposal.sourceId : null,
			skillId: null,
			agentTurnId: null,
			accessEnvelope,
			contentSha256: params.outputBody?.contentSha256 ?? null,
			contentBytes: params.outputBody?.contentBytes ?? null,
			bodyR2Key: params.outputBody?.bodyR2Key ?? null,
		},
	});
	if (!committed.ok) return committed;
	const revision = committed.revision;
	if (proposal.status === "merged")
		return proposal.resultRevisionId === revision.id
			? { ok: true, proposal, revision }
			: { ok: false, reason: "proposal_conflict" };
	const [mergedProposal] = await db
		.update(osCollaborationProposals)
		.set({
			status: "merged",
			mergeRationale: revision.note,
			mergeEvidenceRefs: params.evidenceRefs,
			mergedByKind: revision.createdByKind,
			mergedById: revision.createdById,
			mergedAt: revision.createdAt,
			resultRevisionId: revision.id,
			resultRevision: revision.revision,
			updatedAt: now,
		})
		.where(proposalFence)
		.returning();
	if (mergedProposal) return { ok: true, proposal: mergedProposal, revision };
	const receipt = await getOsCollaborationProposal(db, params);
	return receipt?.status === "merged" &&
		receipt.sequence === params.expectedSequence &&
		receipt.resultRevisionId === revision.id
		? { ok: true, proposal: receipt, revision }
		: { ok: false, reason: "proposal_conflict" };
}

export interface AppDraftCatchUpHooks {
	canPublish?: (content: OsAppDraftContent) => Promise<boolean>;
	onPublished?: (proposal: OsCollaborationProposalRow) => Promise<void>;
}

/** Reconcile against the latest pointer; a publish may itself advance it. */
export async function catchUpOsAppDrafts(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string; gadgetId: string },
	hooks: AppDraftCatchUpHooks = {},
): Promise<void> {
	const gadgets = coreTable(db, d1OsGadgets);
	const proposals = coreTable(db, d1OsCollaborationProposals);
	const gadgetScope = and(
		eq(gadgets.id, scope.gadgetId),
		eq(gadgets.organizationId, scope.organizationId),
		eq(gadgets.workspaceId, scope.workspaceId),
		eq(gadgets.status, "active"),
	);
	for (;;) {
		const [gadget] = await db
			.select({ currentRevisionId: gadgets.currentRevisionId })
			.from(gadgets)
			.where(gadgetScope);
		const currentId = gadget?.currentRevisionId;
		if (!currentId) break;
		const waiting = await db
			.select()
			.from(proposals)
			.where(
				and(
					eq(proposals.organizationId, scope.organizationId),
					eq(proposals.workspaceId, scope.workspaceId),
					eq(proposals.documentType, "gadget"),
					eq(proposals.documentId, scope.gadgetId),
					inArray(proposals.status, ["accepted", "open"]),
					ne(proposals.baseRevisionId, currentId),
				),
			)
			.orderBy(
				asc(proposals.status),
				asc(proposals.decidedAt),
				asc(proposals.id),
			);
		let refresh = false;
		for (const proposal of waiting) {
			const draft = OsAppDraftContentSchema.safeParse(
				JSON.parse(proposal.content),
			);
			if (!draft.success) continue;
			const rebased = await rebaseStaleAppProposal(db, proposal, currentId);
			let update: Partial<RebasedAppProposal>;
			if ("reason" in rebased) {
				const paths = rebased.conflictingPaths;
				if (
					!paths ||
					JSON.stringify(paths) === JSON.stringify(draft.data.conflictingPaths)
				)
					continue;
				update = {
					content: JSON.stringify({ ...draft.data, conflictingPaths: paths }),
				};
			} else {
				const content = OsAppDraftContentSchema.parse(
					JSON.parse(rebased.content),
				);
				if (
					proposal.status === "accepted" &&
					proposal.decidedByKind &&
					proposal.decidedById &&
					!Object.values(content.files).some(hasAppConflictMarkers)
				) {
					// Leave the old base in place if the combined source cannot be
					// validated. The approval and original edits remain intact.
					if (hooks.canPublish && !(await hooks.canPublish(content))) continue;
					const merged = await mergeOsCollaborationProposalUnannounced(
						db,
						{
							...scope,
							proposalId: proposal.id,
							expectedSequence: proposal.sequence,
							revisionId: crypto.randomUUID(),
							rationale: `Published automatically after catching up to version ${rebased.baseRevision}, using the existing approval.`,
							evidenceRefs: proposal.decisionEvidenceRefs,
							mergedByKind: proposal.decidedByKind,
							mergedById: proposal.decidedById,
						},
						undefined,
						{ from: proposal, to: rebased },
					);
					if (merged.ok) await hooks.onPublished?.(merged.proposal);
					refresh = true;
					break;
				}
				update = rebased;
			}
			const [updated] = await db
				.update(proposals)
				.set({
					...update,
					sequence: proposal.sequence + 1,
					updatedAt: new Date().toISOString(),
				})
				.where(
					and(
						eq(proposals.id, proposal.id),
						eq(proposals.organizationId, scope.organizationId),
						eq(proposals.sequence, proposal.sequence),
						eq(proposals.status, proposal.status),
						eq(proposals.baseRevisionId, proposal.baseRevisionId),
						eq(proposals.content, proposal.content),
						sql`exists (select 1 from ${gadgets} where ${gadgetScope}
						and ${gadgets.currentRevisionId} = ${currentId})`,
					),
				)
				.returning({ id: proposals.id });
			if (!updated) {
				refresh = true;
				break;
			}
		}
		if (!refresh) break;
	}
	await announceOsWorkspaceChange(db, scope.workspaceId, "drafts");
}

export async function mergeOsCollaborationProposal(
	db: DbQueryClient,
	params: OsCollaborationProposalScope & {
		expectedSequence: number;
		revisionId: string;
		rationale: string;
		evidenceRefs: string;
		mergedByKind: OsCollaborationProposalRow["createdByKind"];
		mergedById: string;
		outputBody?: {
			contentSha256: string;
			contentBytes: number;
			bodyR2Key: string;
			content: string;
		};
	},
	commitOutput?: CommitCollaborationOutput,
	catchUpHooks?: AppDraftCatchUpHooks,
): Promise<MergeOsCollaborationProposalResult> {
	const result = await mergeOsCollaborationProposalUnannounced(
		db,
		params,
		commitOutput,
	);
	if (result.ok) {
		const { organizationId, workspaceId, documentType, documentId } =
			result.proposal;
		if (documentType === "gadget") {
			await catchUpOsAppDrafts(
				db,
				{ organizationId, workspaceId, gadgetId: documentId },
				catchUpHooks,
			);
		} else {
			await announceOsWorkspaceChange(db, workspaceId, "proposals");
		}
	}
	return result;
}

export interface AppEditSource {
	organizationId: string;
	workspaceId: string;
	gadgetId: string;
	sourceKind: OsCollaborationProposalRow["sourceKind"];
	sourceId: string;
}

export async function countOsAppDraftsFromElsewhere(
	db: DbQueryClient,
	params: {
		organizationId: string;
		workspaceId: string;
		gadgetId: string;
		conversationId?: string;
	},
): Promise<number> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const [row] = await db
		.select({ count: count() })
		.from(osCollaborationProposals)
		.where(
			and(
				eq(osCollaborationProposals.organizationId, params.organizationId),
				eq(osCollaborationProposals.workspaceId, params.workspaceId),
				eq(osCollaborationProposals.documentType, "gadget"),
				eq(osCollaborationProposals.documentId, params.gadgetId),
				inArray(osCollaborationProposals.status, ["open", "accepted"]),
				params.conversationId
					? or(
							ne(osCollaborationProposals.sourceKind, "chat"),
							ne(osCollaborationProposals.sourceId, params.conversationId),
						)
					: undefined,
			),
		);
	return row?.count ?? 0;
}

export async function getOsAppEditDraft(
	db: DbQueryClient,
	scope: AppEditSource,
) {
	const rows = await listOsCollaborationProposals(db, scope.organizationId, {
		workspaceId: scope.workspaceId,
		documentType: "gadget",
		documentId: scope.gadgetId,
		sourceKind: scope.sourceKind,
		sourceId: scope.sourceId,
		statuses: ["open", "accepted"],
		limit: 2,
	});
	if (rows.length > 1)
		throw new Error(
			"Multiple pending app drafts; review them before editing again",
		);
	const row = rows[0];
	if (row && row.sourceAttestationVersion !== 1)
		throw new Error("App draft source is not attested");
	return row;
}

/** Both app editors accumulate files in a proposal; only the decision path saves code. */
export async function proposeOsAppFileEdits(
	db: DbQueryClient,
	input: AppEditSource & {
		proposalId?: string;
		expectedSequence?: number;
		baseRevisionId: string;
		baseRevision: number;
		content: OsAppDraftContent;
		edits: Array<{ path: string; before?: string; after: string }>;
		/** The complete file set the draft starts from, such as an earlier version's. */
		replaceFiles?: Record<string, string>;
		createdByKind: OsCollaborationProposalRow["createdByKind"];
		createdById: string;
	},
	validate: (content: OsAppDraftContent) => Promise<void>,
) {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const pending = await getOsAppEditDraft(db, input);
	if (
		pending &&
		(pending.status !== "open" ||
			pending.baseRevisionId !== input.baseRevisionId ||
			pending.id !== input.proposalId ||
			pending.sequence !== input.expectedSequence)
	)
		throw new Error("App draft changed; read it again before editing");
	if (
		!pending &&
		(input.proposalId !== undefined || input.expectedSequence !== undefined)
	)
		throw new Error("App draft changed; read it again before editing");
	const content = pending
		? OsAppDraftContentSchema.parse(JSON.parse(pending.content))
		: input.content;
	const files = { ...(input.replaceFiles ?? content.files) };
	for (const edit of input.edits) {
		if (edit.before !== undefined) {
			const text = Object.hasOwn(files, edit.path)
				? files[edit.path]
				: undefined;
			if (
				!edit.before ||
				text === undefined ||
				text.split(edit.before).length !== 2
			)
				throw new Error("App edit must match exactly once in the current file");
			files[edit.path] = text.replace(edit.before, () => edit.after);
		} else files[edit.path] = edit.after;
	}
	const updated = OsAppDraftContentSchema.parse({ ...content, files });
	await validate(updated);
	if (pending) {
		const row = await updateOsCollaborationProposalPreview(db, {
			organizationId: input.organizationId,
			proposalId: pending.id,
			expectedSequence: pending.sequence,
			sourceKind: input.sourceKind,
			sourceId: input.sourceId,
			content: JSON.stringify(updated),
		});
		if (!row)
			throw new Error("App draft changed; read it again before editing");
		return row;
	}
	// Competing first edits use the same id, so one must re-read instead of creating two drafts.
	const [previous] = await listOsCollaborationProposals(
		db,
		input.organizationId,
		{
			workspaceId: input.workspaceId,
			documentType: "gadget",
			documentId: input.gadgetId,
			sourceKind: input.sourceKind,
			sourceId: input.sourceId,
			limit: 1,
		},
	);
	if (previous && ["open", "accepted"].includes(previous.status))
		throw new Error("App draft changed; read it again before editing");
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			JSON.stringify([
				input.organizationId,
				input.workspaceId,
				input.gadgetId,
				input.sourceKind,
				input.sourceId,
				previous?.id ?? null,
			]),
		),
	);
	const hex = Array.from(new Uint8Array(digest), (b) =>
		b.toString(16).padStart(2, "0"),
	).join("");
	const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
	const [created] = await db
		.insert(osCollaborationProposals)
		.values({
			id,
			organizationId: input.organizationId,
			workspaceId: input.workspaceId,
			documentType: "gadget",
			documentId: input.gadgetId,
			baseRevisionId: input.baseRevisionId,
			baseRevision: input.baseRevision,
			status: "open",
			sourceKind: input.sourceKind,
			sourceId: input.sourceId,
			sourceAttestationVersion: 1,
			content: JSON.stringify(updated),
			sequence: 0,
			createdByKind: input.createdByKind,
			createdById: input.createdById,
		})
		.onConflictDoNothing()
		.returning();
	if (!created)
		throw new Error("App draft changed; read it again before editing");
	return created;
}
