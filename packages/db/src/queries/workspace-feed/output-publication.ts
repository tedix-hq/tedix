import type { DbQueryClient } from "../../query-client";
import { readOutputReaderNotice } from "@tedix/api-contract/schemas/output-reader-notice";
import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import type {
	OsOutputRow,
	OsOutputRevisionRow,
} from "../../tenant-store/outputs-schema";
import { appendWorkspaceFeedLedger, listWorkspaceFeedLedger } from "./ledger";
import { indexCurrentOutputBody } from "./output-body-search";
import {
	applyWorkspaceChangeEvents,
	getWorkspaceFeedCursor,
} from "./projection";
import {
	getWorkspaceOutputIndexCurrent,
	getWorkspaceOutputIndexRevision,
} from "./read";

/**
 * Record a saved output revision in the workspace's feed ledger and bring the
 * organization's index and activity up to that entry. The ledger gives the
 * entry its sequence number. A revision that is not current is skipped unless
 * `historical`, and a revision already recorded changes nothing.
 */
export async function publishOutputProjection(
	db: DbQueryClient,
	output: OsOutputRow,
	revision: Omit<OsOutputRevisionRow, "content">,
	options: {
		historical?: boolean;
		continuesBurst?: boolean;
		/** Moving a file indexes its history without announcing old publications. */
		transferred?: boolean;
		/** Searchable text of the saved body, when the writer knows it. */
		excerpt?: string;
		readBodySearchText?: () => Promise<string>;
	} = {},
): Promise<void> {
	if (!output.workspaceId) return;
	if (!options.historical && output.currentRevisionId !== revision.id) return;
	if (
		options.historical &&
		(
			await getWorkspaceOutputIndexRevision(db, {
				organizationId: output.organizationId,
				revisionId: revision.id,
			})
		)?.workspaceId === output.workspaceId
	)
		return;
	const current = await getWorkspaceOutputIndexCurrent(db, {
		organizationId: output.organizationId,
		outputId: output.id,
	});
	if (!options.historical && current && current.revision > revision.revision)
		return;
	const bodySearchText =
		options.readBodySearchText &&
		(current?.revisionId !== revision.id || current.bodySearchText == null)
			? await options.readBodySearchText()
			: undefined;
	if (
		current?.revisionId === revision.id &&
		current.workspaceId === output.workspaceId &&
		current.title === output.title &&
		current.status === output.status &&
		current.updatedAt >= output.updatedAt
	) {
		if (bodySearchText !== undefined)
			await indexCurrentOutputBody(db, revision, bodySearchText);
		return;
	}
	const excerpt = options.excerpt ?? current?.searchText;
	const readerNotice =
		!options.transferred &&
		output.kind === "document" &&
		revision.createdByKind === "user" &&
		readOutputReaderNotice(revision.note);
	let hasNoSources = false;
	if (readerNotice && revision.accessEnvelope) {
		try {
			hasNoSources =
				OsDerivedAccessEnvelopeSchema.safeParse(
					JSON.parse(revision.accessEnvelope),
				).data?.sources.length === 0;
		} catch {
			// An unverifiable source envelope must not publish a passage.
		}
	}
	const event = await appendWorkspaceFeedLedger(db, {
		organizationId: output.organizationId,
		workspaceId: output.workspaceId,
		kind: "output",
		id: output.id,
		revision: revision.revision,
		actor: { kind: revision.createdByKind, id: revision.createdById },
		changeRecordId: revision.id,
		at: options.historical ? revision.createdAt : output.updatedAt,
		summary: {
			title: output.title,
			outputKind: output.kind,
			status: output.status,
			createdBy: { kind: output.createdByKind, id: output.createdById },
			createdAt: output.createdAt,
			note: revision.note,
			...(hasNoSources && readerNotice && { readerNotice }),
			// Metadata writes record their own activity. Refreshing the index
			// for an already indexed revision is not another save by its author.
			continuesBurst:
				(current?.revisionId === revision.id &&
					current.workspaceId === output.workspaceId) ||
				options.continuesBurst,
			// A later rename or other update can publish the same revision again.
			...(revision.suggestionsOnly &&
				(current?.revisionId !== revision.id || options.historical) && {
					suggestionsOnly: true,
				}),
			skillRunId: revision.skillRunId,
			skillId: revision.skillId,
			accessEnvelope: revision.accessEnvelope,
			contentSha256: revision.contentSha256,
			contentBytes: revision.contentBytes,
			bodyR2Key: revision.bodyR2Key,
			...(excerpt ? { excerpt } : {}),
		},
	});
	let cursor = await getWorkspaceFeedCursor(db, event);
	while (cursor < event.seq) {
		const page = await listWorkspaceFeedLedger(db, {
			organizationId: event.organizationId,
			workspaceId: output.workspaceId,
			fromSeq: cursor + 1,
			limit: 500,
		});
		const applied = await applyWorkspaceChangeEvents(db, page, {
			outputBodySearch:
				bodySearchText === undefined
					? undefined
					: { seq: event.seq, text: bodySearchText },
		});
		if (applied.lastSeq <= cursor)
			throw new Error("Workspace output projection did not advance");
		if (
			bodySearchText !== undefined &&
			applied.outcomes.get(event.seq) === "applied"
		)
			return;
		cursor = applied.lastSeq;
	}
	// Another consumer may already have applied the ledger entry.
	if (bodySearchText !== undefined)
		await indexCurrentOutputBody(db, revision, bodySearchText);
}
