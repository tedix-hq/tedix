import { osGadgetHasWorkNavigation } from "./gadget-navigation";
import { OsAppDraftContentSchema } from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	type OsCollaborationProposalRow,
	osCollaborationProposals as d1OsCollaborationProposals,
} from "../../schema/os-collaboration-proposals";
import {
	type OsGadgetRevisionRow,
	osGadgetRevisions as d1OsGadgetRevisions,
	osGadgets as d1OsGadgets,
} from "../../schema/os-gadgets";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../../schema/os-gadget-executions";
import { osBlueprintRevisions as d1OsBlueprintRevisions } from "../../schema/os-blueprints";
import { osWorkspaces as d1OsWorkspaces } from "../../schema/os-workspaces";
import { type OsOutputRevisionRow } from "../../tenant-store/outputs-schema";
import { assertOsGadgetManifestRenders } from "./gadget-manifest-guard";
import { osGadgetHasRuntimeTriggers } from "./gadget-triggers";
import { workspaceOutputIndex as d1WorkspaceOutputIndex } from "../../schema/workspace-feed";
import { mergeOsOutputAccessEnvelopes } from "../../utils/os-output-access-envelope";
import {
	buildOsGadgetRevisionCodeStatements,
	osGadgetCodeSha256,
} from "./gadget-code";
import type { RebasedAppProposal } from "./collaboration-app-rebase";
import {
	getOsCollaborationProposal,
	type OsCollaborationProposalScope,
} from "./collaboration";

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

export async function mergeOsCollaborationProposalUnannounced(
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
