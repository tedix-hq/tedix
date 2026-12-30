import { mentionedIds } from "@tedix/api-contract/utils/mentioned-people";
import { buildRuntimeRunId } from "@tedix/api-contract/utils/runtime-identity";
import { OS_OUTPUT_COMMENTS_PER_THREAD_MAX } from "@tedix/api-contract/schemas/os-output-comments";
import {
	addOutputComment,
	listOutputComments,
} from "@tedix/db/queries/output-comments";
import { fileMentionRequestId } from "../../jobs/tedi-context-wake";
import { announceOutputComments } from "../../services/os-output-comments";
import { getOsOutput } from "../../services/workspace-output-storage-reads";
import type { BaseContext } from "../orpc";
import {
	isMentionOutcome,
	keyedCommentId,
	mentionFailureExplanation,
	type recordWorkMentionOutcome,
} from "./work-items/comment-helpers";
import { queryDb } from "./workspace-request-context";

const COMMENT_MAX_CHARS = 10_000;

/** Post a mentioned tedi's reply in the file's thread, or why there is none. */
export async function recordFileMentionOutcome(
	context: BaseContext,
	tedi: Parameters<typeof recordWorkMentionOutcome>[1],
	event: Parameters<typeof recordWorkMentionOutcome>[2],
) {
	const { runId, conversationId, payload } = event;
	const outputId = conversationId?.match(
		/(?:^|:)output-comments:([^:]+)$/,
	)?.[1];
	if (!runId || !outputId || !isMentionOutcome(event)) return;
	const commentId = runId
		.split(":")[2]
		?.match(/^output-comment-mention_([a-z0-9-]+)_/i)?.[1];
	if (
		!commentId ||
		runId !==
			buildRuntimeRunId({
				tediId: tedi.id,
				surface: "mcp",
				turnKey: fileMentionRequestId(commentId, tedi.id),
			})
	)
		return;

	const db = queryDb(context);
	const scope = { organizationId: tedi.organizationId, outputId };
	const comments = await listOutputComments(db, scope);
	const asked = comments.find(({ id }) => id === commentId);
	// A caller can choose the ids of a run. Only a person's comment that names
	// this tedi lets it write here.
	if (
		asked?.authorType !== "user" ||
		asked.throughAgent ||
		!mentionedIds(
			asked.body,
			[tedi.displayName, tedi.name, tedi.slug].flatMap((name) =>
				name ? [[tedi.id, name] as const] : [],
			),
		).length
	)
		return;
	const id = await keyedCommentId(
		tedi.organizationId,
		outputId,
		`file-mention:${runId}`,
	);
	const thread = comments.filter(({ threadId }) => threadId === asked.threadId);
	if (
		thread.some((comment) => comment.id === id) ||
		!thread.some(({ anchor }) => anchor) ||
		thread.length >= OS_OUTPUT_COMMENTS_PER_THREAD_MAX
	)
		return;
	const output = await getOsOutput(db, scope);
	if (!output) return;
	const people = new Set(
		thread.flatMap(({ authorType, authorId }) =>
			authorType === "user" ? [authorId] : [],
		),
	);
	const name = (tedi.displayName || tedi.name).replace(/\s+/g, " ").trim();
	await addOutputComment(
		db,
		{
			...scope,
			id,
			threadId: asked.threadId,
			authorType: "tedi",
			authorId: tedi.id,
			body:
				event.kind === "run.failed"
					? `${name} couldn’t answer because ${mentionFailureExplanation(payload)}`
					: String(payload?.content).trim().slice(0, COMMENT_MAX_CHARS),
			createdAt: event.createdAt,
			anchor: null,
		},
		[...people].map((userId) => ({ userId, mentioned: false })),
	);
	announceOutputComments(db, output, context.waitUntil);
}
