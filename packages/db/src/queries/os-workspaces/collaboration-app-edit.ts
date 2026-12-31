import {
	OsAppDraftContentSchema,
	type OsAppDraftContent,
} from "@tedix/api-contract/schemas/os-blueprint-export-upgrade";
import { and, count, eq, inArray, ne, or } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { osCollaborationProposals } from "../../schema-pg/tables/workspaces";
import type { OsCollaborationProposalRow } from "../../schema/os-collaboration-proposals";
import {
	listOsCollaborationProposals,
	updateOsCollaborationProposalPreview,
} from "./collaboration";
import { sha256Hex } from "@tedix/worker-kit/crypto";

type AppOperations = NonNullable<OsAppDraftContent["manifest"]["operations"]>;

export class OsAppDraftConflictError extends Error {
	override name = "OsAppDraftConflictError";
}

export class OsAppEditMatchError extends Error {
	override name = "OsAppEditMatchError";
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
		throw new OsAppDraftConflictError(
			"Multiple pending app drafts; review them before editing again",
		);
	const row = rows[0];
	if (row && row.sourceAttestationVersion !== 1)
		throw new OsAppDraftConflictError("App draft source is not attested");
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
		/** The operations the edited app declares; omitted keeps the draft's list. */
		operations?: (declared: AppOperations) => AppOperations;
		/** What the change does, in one sentence. */
		summary?: string;
		createdByKind: OsCollaborationProposalRow["createdByKind"];
		createdById: string;
	},
	validate: (content: OsAppDraftContent) => Promise<void>,
) {
	const pending = await getOsAppEditDraft(db, input);
	if (
		pending &&
		(pending.status !== "open" ||
			pending.baseRevisionId !== input.baseRevisionId ||
			pending.id !== input.proposalId ||
			pending.sequence !== input.expectedSequence)
	)
		throw new OsAppDraftConflictError(
			"App draft changed; read it again before editing",
		);
	if (
		!pending &&
		(input.proposalId !== undefined || input.expectedSequence !== undefined)
	)
		throw new OsAppDraftConflictError(
			"App draft changed; read it again before editing",
		);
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
				throw new OsAppEditMatchError(
					"App edit must match exactly once in the current file",
				);
			files[edit.path] = text.replace(edit.before, () => edit.after);
		} else files[edit.path] = edit.after;
	}
	const operations = input.operations?.(content.manifest.operations ?? []);
	const manifest = operations
		? {
				...content.manifest,
				operations: operations.length ? operations : undefined,
			}
		: content.manifest;
	const updated = OsAppDraftContentSchema.parse({
		...content,
		manifest,
		files,
	});
	await validate(updated);
	if (pending) {
		const row = await updateOsCollaborationProposalPreview(db, {
			organizationId: input.organizationId,
			proposalId: pending.id,
			expectedSequence: pending.sequence,
			appAuthor:
				pending.createdByKind === "tedi" || input.createdByKind === "tedi"
					? {
							createdByKind: input.createdByKind,
							createdById: input.createdById,
						}
					: undefined,
			sourceKind: input.sourceKind,
			sourceId: input.sourceId,
			content: JSON.stringify(updated),
			summary: input.summary,
		});
		if (!row)
			throw new OsAppDraftConflictError(
				"App draft changed; read it again before editing",
			);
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
		throw new OsAppDraftConflictError(
			"App draft changed; read it again before editing",
		);
	const hex = await sha256Hex(
		JSON.stringify([
			input.organizationId,
			input.workspaceId,
			input.gadgetId,
			input.sourceKind,
			input.sourceId,
			previous?.id ?? null,
		]),
	);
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
			summary: input.summary,
			sequence: 0,
			createdByKind: input.createdByKind,
			createdById: input.createdById,
		})
		.onConflictDoNothing()
		.returning();
	if (!created)
		throw new OsAppDraftConflictError(
			"App draft changed; read it again before editing",
		);
	return created;
}
