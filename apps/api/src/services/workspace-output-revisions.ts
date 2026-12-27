import { getOsCollaborationProposal } from "@tedix/db/queries/os-workspaces/collaboration";
import { mergeOsCollaborationProposal as mergeProposal } from "@tedix/db/queries/os-workspaces/collaboration-catch-up";
import type { OsOutputRevisionRow } from "@tedix/db/tenant-store/outputs-schema";
import { notifyOutputRevision } from "@tedix/workspace-feed/output-revision-notice";
import { env } from "cloudflare:workers";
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
import * as writes from "./workspace-output-storage-writes";

/** The body as stored: a sheet stays a chunk manifest until it is hydrated. */
export async function readStoredOutputRevision(
	db: Parameters<typeof outputs.getOsOutputRevision>[0],
	params: Parameters<typeof outputs.getOsOutputRevision>[1],
	bucket?: OutputBodyBucket,
	lap?: (stage: string) => void,
) {
	const row = await outputs.getOsOutputRevision(db, params);
	lap?.("baseLookupMs");
	if (!row) return undefined;
	return readOutputRevisionStorage(row, bucket);
}

export async function getOsOutputWithCurrentRevision(
	db: Parameters<typeof outputs.getOsOutputWithCurrentRevision>[0],
	params: Parameters<typeof outputs.getOsOutputWithCurrentRevision>[1],
	bucket?: OutputBodyBucket,
) {
	const result = await outputs.getOsOutputWithCurrentRevision(db, params);
	if (!result) return undefined;
	return {
		output: result.output,
		revision: await hydrateOutputRevision(result.revision, bucket),
	};
}

export async function getOsOutputRevision(
	db: Parameters<typeof outputs.getOsOutputRevision>[0],
	params: Parameters<typeof outputs.getOsOutputRevision>[1],
	bucket?: OutputBodyBucket,
	lap?: (stage: string) => void,
) {
	const row = await outputs.getOsOutputRevision(db, params);
	lap?.("baseLookupMs");
	return row ? hydrateOutputRevision(row, bucket, lap) : undefined;
}

export async function getOsOutputRevisionByNumber(
	db: Parameters<typeof outputs.getOsOutputRevisionByNumber>[0],
	params: Parameters<typeof outputs.getOsOutputRevisionByNumber>[1],
	bucket?: OutputBodyBucket,
) {
	const row = await outputs.getOsOutputRevisionByNumber(db, params);
	return row ? hydrateOutputRevision(row, bucket) : undefined;
}

export async function getActiveSheetByTitle(
	db: Parameters<typeof outputs.getActiveSheetByTitle>[0],
	params: Parameters<typeof outputs.getActiveSheetByTitle>[1],
	bucket?: OutputBodyBucket,
) {
	const row = await outputs.getActiveSheetByTitle(db, params);
	return row
		? {
				...row,
				revision: await hydrateOutputRevision(row.revision, bucket),
			}
		: undefined;
}

export async function createOsOutput(
	db: Parameters<typeof writes.createOsOutput>[0],
	output: Parameters<typeof writes.createOsOutput>[2],
	revision: Parameters<typeof writes.createOsOutput>[3],
	bucket: OutputStorageBucket = env.R2_BUCKET,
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
	const created = await writes.createOsOutput(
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

export async function createOsOutputRevision(
	db: Parameters<typeof writes.createOsOutputRevision>[0],
	{
		liveSeq,
		...params
	}: Parameters<typeof writes.createOsOutputRevision>[1] & {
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
	const result = await writes.createOsOutputRevision(
		db,
		{ ...params, ...body, content: INLINE_BODY_OFFLOADED },
		excerptFromValue(parsedContent),
		timing?.lap,
	);
	if (!result.ok) return result;
	const output =
		result.output ??
		(await outputs.getOsOutput(db, {
			organizationId: params.organizationId,
			outputId: params.outputId,
		}));
	if (output && result.revision.id === params.id) {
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
