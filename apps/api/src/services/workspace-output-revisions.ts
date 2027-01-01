import { getOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration";
import { mergeOsCollaborationProposal as mergeProposal } from "@tedix/db/queries/os-workspaces/collaboration-catch-up";
import type { OsWorkspaceScopeParams } from "@tedix/db/queries/os-workspaces/workspaces";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import {
	addImportedOutputComments,
	type NewOutputCommentRow,
} from "@tedix/db/queries/output-comments";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import { notifyOutputRevision } from "@tedix/workspace-feed/output-revision-notice";
import { trackCoreStoreWork } from "@tedix/db/core-store/scope";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import {
	OsWorkbookCellSchema,
	type SheetHistoryCell,
} from "@tedix/api-contract/schemas/os-output-workbook";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import { sheetCellHistoryValue } from "@tedix/api-contract/utils/sheet-changes";
import { readSheetBlockRow } from "@tedix/workspace-feed/sheet-blocks";
import { sheetBlockManifest } from "@tedix/workspace-feed/sheet-block-manifest";
import { env, waitUntil } from "cloudflare:workers";
import { followOutputComments } from "./os-output-comments";
import { indexWorkspaceFileRevision } from "./os-workspace-file-text";
import {
	hydrateOutputRevision,
	readOutputRevisionStorage,
	type OutputBodyBucket,
} from "./os-output-revision-body-store";
import { excerptFromValue } from "./workspace-feed";
import {
	INLINE_BODY_OFFLOADED,
	storeRevisionBody,
	type OutputStorageBucket,
} from "./workspace-output-revision-bodies";
import * as outputs from "./workspace-output-storage-reads";
import { getWorkspaceOutputRuntime } from "./workspace-output-storage-runtime";
import * as writes from "./workspace-output-storage-writes";

/** The body as stored: a sheet stays a chunk manifest until it is hydrated. */
export async function readStoredOutputRevision(
	db: DbQueryClient,
	params: outputs.OutputRevisionSelector,
	bucket?: OutputBodyBucket,
	lap?: (stage: string) => void,
) {
	const row = await outputs.readOutputRevisionRow(db, params);
	lap?.("baseLookupMs");
	if (!row) return undefined;
	return readOutputRevisionStorage(row, bucket);
}

export async function getOsOutputWithCurrentRevision(
	db: Parameters<typeof outputs.readCurrentOutputRow>[0],
	params: Parameters<typeof outputs.readCurrentOutputRow>[1],
	bucket?: OutputBodyBucket,
) {
	const result = await outputs.readCurrentOutputRow(db, params);
	if (!result) return undefined;
	return {
		output: result.output,
		revision: await hydrateOutputRevision(result.revision, bucket),
	};
}

/** The revision with its whole body, a sheet included. */
export async function readFullOutputRevision(
	db: DbQueryClient,
	params: outputs.OutputRevisionSelector,
	bucket?: OutputBodyBucket,
	lap?: (stage: string) => void,
) {
	const row = await outputs.readOutputRevisionRow(db, params);
	lap?.("baseLookupMs");
	return row ? hydrateOutputRevision(row, bucket, lap) : undefined;
}

export async function readOutputRevisionCell(
	db: DbQueryClient,
	params: outputs.OutputRevisionSelector,
	outputId: string,
	{ sheetId, row, column }: SheetHistoryCell,
) {
	const stored = await readStoredOutputRevision(db, params);
	if (!stored || stored.outputId !== outputId)
		throw new Error("The saved sheet revision is unavailable.");
	const manifest = sheetBlockManifest(stored.content);
	if (manifest?.content.workbook) {
		const { workbook } = manifest.content;
		if (!workbook.sheets.some(({ id }) => id === sheetId)) return null;
		const cells = await readSheetBlockRow(
			env.R2_BUCKET,
			stored.organizationId,
			manifest,
			sheetId,
			row,
		);
		return sheetCellHistoryValue(
			OsWorkbookCellSchema.nullish().parse(cells[column]),
			workbook,
		);
	}
	const body = manifest ? await hydrateOutputRevision(stored) : stored;
	const content = OsOutputContentSchema.parse(JSON.parse(body.content));
	if (content.kind !== "sheet") return null;
	const tab = content.workbook.sheets.find(({ id }) => id === sheetId);
	return tab
		? sheetCellHistoryValue(tab.rows[row]?.[column], content.workbook)
		: null;
}

export async function readActiveSheet(
	db: DbQueryClient,
	params: OsWorkspaceScopeParams & { title: string },
	bucket?: OutputBodyBucket,
) {
	const row = await getWorkspaceOutputRuntime().outputQuery(
		{ organizationId: params.organizationId, workspaceId: params.workspaceId },
		{ op: "activeSheet", title: params.title },
	);
	if (!row) return undefined;
	await markRowsRead(db, params.organizationId, "output", [row.output.id]);
	return {
		...row,
		revision: await hydrateOutputRevision(row.revision, bucket),
	};
}

/** Stores the body in R2, then commits the file and its first revision. */
export async function saveNewOutput(
	db: Parameters<typeof writes.createOutputRow>[0],
	output: Parameters<typeof writes.createOutputRow>[2],
	revision: Parameters<typeof writes.createOutputRow>[3],
	bucket: OutputStorageBucket = env.R2_BUCKET,
	importedComments?: NewOutputCommentRow[],
) {
	if (
		output.organizationId !== revision.organizationId ||
		output.id !== revision.outputId
	)
		throw new Error("Output revision scope mismatch");
	const { content, body, parsedContent } = await storeRevisionBody(
		bucket,
		revision,
	);
	// Record comments before the workspace publishes the new file. An import
	// whose comments could not be saved must never publish a comment-free copy.
	if (importedComments?.length)
		await addImportedOutputComments(db, importedComments);
	const created = await writes.createOutputRow(
		db,
		{
			organizationId: output.organizationId,
			workspaceId: output.workspaceId ?? undefined,
		},
		output,
		{
			...revision,
			...body,
			content: INLINE_BODY_OFFLOADED,
		},
		// The workspace publishes the save to its feed once, with this text.
		excerptFromValue(parsedContent),
	);
	return { ...created, revision: { ...created.revision, content } };
}

/** Stores the body in R2, commits the revision and tells open windows. */
export async function saveOutputRevision(
	db: Parameters<typeof writes.createOutputRevisionRow>[0],
	{
		liveSeq,
		...params
	}: Parameters<typeof writes.createOutputRevisionRow>[1] & {
		/** The live room state this revision holds, for the room's notice. */
		liveSeq?: number;
	},
	bucket: OutputStorageBucket = env.R2_BUCKET,
	previous?: OsOutputRevisionRow,
	timing?: {
		lap: (stage: string) => void;
		waitUntil?: (promise: Promise<unknown>) => void;
	},
) {
	const { content, body, parsedContent } = await storeRevisionBody(
		bucket,
		params,
		previous,
		db,
	);
	timing?.lap("storeBodyMs");
	// The workspace publishes the save to its feed once, and decides itself
	// whether it continues a burst of auto-saves.
	const result = await writes.createOutputRevisionRow(
		db,
		{ ...params, ...body, content: INLINE_BODY_OFFLOADED },
		excerptFromValue(parsedContent),
		timing?.lap,
	);
	if (!result.ok) return result;
	const { output } = result;
	if (result.revision.id === params.id) {
		const file =
			parsedContent?.kind === "document" ? parsedContent.file : undefined;
		if (file && file.workspaceId === output.workspaceId) {
			const indexing = indexWorkspaceFileRevision(env, db, {
				organizationId: output.organizationId,
				workspaceId: file.workspaceId,
				outputId: output.id,
				id: result.revision.id,
				resourceId: file.resourceId,
			});
			trackCoreStoreWork(indexing);
			waitUntil(indexing);
		}
		const notice = notifyOutputRevision(
			{
				db,
				rooms: env.APP_DRAFT_ROOM,
				development: env.ENVIRONMENT === "development",
			},
			output,
			{
				outputId: output.id,
				revisionId: result.revision.id,
				revision: result.revision.revision,
				...(liveSeq === undefined ? {} : { liveSeq }),
			},
		);
		if (timing?.waitUntil) timing.waitUntil(notice);
		else await notice;
		if (parsedContent)
			waitUntil(
				followOutputComments(
					db,
					{
						organizationId: params.organizationId,
						outputId: output.id,
						revision: result.revision.revision,
					},
					parsedContent as OsOutputContent,
				),
			);
	}
	timing?.lap("finishMs");
	// A no-op save returns the existing revision with the same body bytes.
	return { ...result, output, revision: { ...result.revision, content } };
}

/** Commit the object revision before the shared collaboration receipt. */
export async function mergeOsCollaborationProposal(
	db: Parameters<typeof mergeProposal>[0],
	params: Parameters<typeof mergeProposal>[1],
	bucket: OutputStorageBucket = env.R2_BUCKET,
) {
	const proposal = await getOsCollaborationProposal(db, params);
	if (
		proposal?.documentType !== "output" ||
		(proposal.status !== "accepted" && proposal.status !== "merged") ||
		proposal.sequence !== params.expectedSequence
	)
		return mergeProposal(db, params);
	const { content, body } = await storeRevisionBody(bucket, {
		organizationId: proposal.organizationId,
		outputId: proposal.documentId,
		content: proposal.content,
	});
	const result = await mergeProposal(
		db,
		{
			...params,
			outputBody: { ...body, content: proposal.content },
		},
		writes.commitCollaborationOutput,
	);
	if (result.ok && "id" in result.revision) {
		const output = await outputs.getOsOutput(db, {
			organizationId: proposal.organizationId,
			outputId: proposal.documentId,
		});
		if (output)
			await notifyOutputRevision(
				{
					db,
					rooms: env.APP_DRAFT_ROOM,
					development: env.ENVIRONMENT === "development",
				},
				output,
				{
					outputId: output.id,
					revisionId: result.revision.id,
					revision: result.revision.revision,
				},
			);
	}
	return result.ok
		? { ...result, revision: { ...result.revision, content } }
		: result;
}
