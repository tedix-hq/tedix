import { isRecord } from "@tedix/api-contract/utils/is-record";
import { green } from "./format-colors";
import {
	WORK_EXIT_FAIL,
	type BoardError,
	type BoardResult,
	mutationCallable,
	resolveAgentSession,
	assertUnambiguousSession,
	withSession,
} from "./work-identity";
import { resolveWorkItemId } from "./work-item-id";
import { boardCall } from "./work-native";
import { itemsFromList } from "./work-list-rows";
import { fail, ok } from "./work-output";
import type { WorkContext } from "./work";

/**
 * Post a comment as the authenticated operator. `--as` is rejected because it
 * only selects a read-only tedi namespace.
 * Discussion is deliberately separate from lifecycle events and attempt state.
 */
export async function postComment(
	ctx: WorkContext,
	id: string,
	body: string,
	extraMeta?: Record<string, unknown>,
): Promise<BoardResult> {
	const meta =
		extraMeta && Object.keys(extraMeta).length > 0
			? { metadata: extraMeta }
			: {};
	return boardCall(
		ctx,
		mutationCallable(ctx.work.as, "work.add_work_item_comment"),
		withSession(ctx, {
			id,
			body,
			...meta,
		}),
	);
}

export async function workComment(
	ctx: WorkContext,
	id: string,
	text: string,
): Promise<number> {
	const { editComment, deleteComment } = ctx.work;
	if (editComment !== undefined && deleteComment !== undefined)
		throw new Error("Choose either --edit or --delete");
	const commentId = (editComment ?? deleteComment)?.trim();
	if (commentId !== undefined) {
		const deleting = deleteComment !== undefined;
		const flag = deleting ? "--delete" : "--edit";
		const body = text.trim();
		if (!id || !commentId || (deleting ? body : !body))
			throw new Error(
				`Usage: tedix work comment <id> ${flag} <comment-id>${deleting ? "" : " <text>"}`,
			);
		if (ctx.work.evidence || ctx.work.contradicts || ctx.work.idempotencyKey)
			throw new Error(
				"--evidence, --contradicts and --idempotency-key are only valid when posting a comment",
			);
		const callable = mutationCallable(
			ctx.work.as,
			deleting ? "work.delete_comment" : "work.edit_comment",
		);
		id = await resolveWorkItemId(ctx, id);
		const call = await boardCall(
			ctx,
			callable,
			deleting ? { id, commentId } : { id, commentId, body },
			deleting
				? "The caller explicitly requested --delete for this comment"
				: undefined,
		);
		if (call.error)
			return fail(
				ctx,
				call.error,
				`Could not ${deleting ? "delete" : "edit"} comment on ${id}: ${call.error.message}`,
			);
		return ok(ctx, call.value, () =>
			console.log(
				`${deleting ? "Deleted" : "Edited"} comment ${commentId} on ${id}.`,
			),
		);
	}
	if (!id || !text.trim()) {
		throw new Error("work comment requires a work item id and comment text");
	}
	const { contradicts } = ctx.work;
	const evidenceRef = ctx.work.evidence?.trim();
	const idempotencyKey = ctx.work.idempotencyKey?.trim();
	if (evidenceRef && idempotencyKey)
		throw new Error(
			"--evidence and --idempotency-key cannot be used together. Drop --idempotency-key to post with evidence, or drop --evidence to keep the key.",
		);
	id = await resolveWorkItemId(ctx, id);
	if (contradicts && !evidenceRef)
		throw new Error("work comment --contradicts requires --evidence <ref>");
	const callable = mutationCallable(ctx.work.as, "work.add_work_item_comment");
	const session = resolveAgentSession(ctx.work.session);
	assertUnambiguousSession(session);
	let asProgress = false;
	if (
		evidenceRef &&
		!contradicts &&
		ctx.authSource?.startsWith("external-agent:") &&
		session &&
		!session.derived
	) {
		const attempts = await boardCall(ctx, "work.list_work_attempt_cli_rows", {
			id,
			limit: 1,
		});
		const [latest] = itemsFromList(attempts.value);
		asProgress =
			!attempts.error &&
			latest?.executorType === "external_agent" &&
			latest.externalSessionKey === session.session &&
			["queued", "running", "waiting", "retrying"].includes(
				String(latest.runtimeState),
			);
	}
	const call = await boardCall(
		ctx,
		callable,
		withSession(ctx, {
			id,
			body: asProgress
				? `${text.trim()}\n\nEvidence: ${evidenceRef}`
				: text.trim(),
			...(process.env.TEDIX_CLI_COMPONENT === "dispatcher"
				? { metadata: { source: "tedix-dispatcher" } }
				: ctx.work.changesQuestion
					? { metadata: { decisionImpact: "facts" } }
					: {}),
			...(idempotencyKey ? { idempotencyKey } : {}),
			...(evidenceRef && !asProgress
				? {
						observation: {
							evidenceRef,
							stance: contradicts ? "contradicts" : "corroborates",
						},
					}
				: {}),
		}),
	);
	// Epics are not Work Items: when no item has this id, try the epic's own list.
	if (
		call.error &&
		/not.?found/i.test(`${call.error.code} ${call.error.message}`)
	) {
		if (evidenceRef)
			throw new Error("Epic comments take no --evidence observation");
		// The epic comment list has no idempotency key, so a retry would post again.
		if (idempotencyKey)
			throw new Error(
				`${id} is an epic, and epic comments take no --idempotency-key: nothing was posted. Check \`tedix work epic-get ${id}\` for an earlier copy, then post without the key.`,
			);
		const epic = await boardCall(
			ctx,
			mutationCallable(ctx.work.as, "work.add_work_case_comment"),
			{ caseId: id, body: text.trim() },
		);
		if (epic.error)
			return fail(
				ctx,
				epic.error,
				`Could not comment on epic ${id}: ${epic.error.message}`,
			);
		return ok(ctx, epic.value, () =>
			console.log(`${green("Commented", ctx.color)} on epic ${id}.`),
		);
	}
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not comment on ${id}: ${call.error.message}`,
		);
	}
	return ok(ctx, call.value, () =>
		console.log(
			asProgress
				? `${green("Posted", ctx.color)} a progress comment with the evidence link on ${id}.`
				: `${green("Commented", ctx.color)} on ${id}.`,
		),
	);
}

/**
 * A refusal to steer a run in plain words. The API allows only the Work
 * Item's owner or steward, and refuses a run that has ended.
 */
function steerRefusal(
	ctx: WorkContext,
	id: string,
	error: BoardError,
	action: string,
): string {
	const text = `${error.code ?? ""} ${error.message}`;
	if (error.status === 403 || /\bFORBIDDEN\b/.test(text))
		return `Could not ${action} on ${id}: only the Work Item's owner or steward can do that (${error.message}).${
			ctx.authSource?.startsWith("external-agent:")
				? " This call ran as the external agent; the owner can rerun it with their login by prefixing it with `env -u TEDIX_EXTERNAL_AGENT`."
				: ""
		}`;
	if (error.status === 409 || /\bCONFLICT\b/.test(text))
		return `Could not ${action} on ${id}: ${error.message}. The run may have ended; see \`tedix work attempts ${id}\`.`;
	return `Could not ${action} on ${id}: ${error.message}`;
}

/** Send a follow-up to the run in progress, optionally interrupting its turn. */
export async function workMessage(
	ctx: WorkContext,
	id: string,
	text: string,
): Promise<number> {
	if (!id || !text.trim())
		throw new Error(
			'work message requires a work item id and the message text: tedix work message <id> "<text>" [--interrupt]',
		);
	mutationCallable(ctx.work.as?.trim(), "work.send_work_attempt_message");
	id = await resolveWorkItemId(ctx, id);
	const interrupt = ctx.work.interrupt === true;
	const call = await boardCall(ctx, "work.send_work_attempt_message", {
		id,
		body: text.trim(),
		...(interrupt ? { interrupt: true } : {}),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			steerRefusal(ctx, id, call.error, "send a message to the run"),
		);
	return ok(ctx, call.value, () =>
		console.log(
			interrupt
				? `${green("Sent", ctx.color)} a message to the run on ${id}. The runner stops the current turn and applies it right away.`
				: `${green("Sent", ctx.color)} a message to the run on ${id}. The agent reads it when its current turn ends.`,
		),
	);
}

/** Stop the run in progress; --reason is kept as a comment on the Work Item. */
export async function workStop(ctx: WorkContext, id: string): Promise<number> {
	if (!id) throw new Error("work stop requires a work item id");
	mutationCallable(ctx.work.as?.trim(), "work.stop_work_attempt");
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, "work.stop_work_attempt", { id });
	if (call.error)
		return fail(
			ctx,
			call.error,
			steerRefusal(ctx, id, call.error, "stop the run"),
		);
	const reason = ctx.work.reason?.trim();
	// The stop request carries no reason, so it is saved where people read it.
	const comment = reason
		? await postComment(ctx, id, `Stopped the run: ${reason}`)
		: undefined;
	if (ctx.json)
		console.log(
			JSON.stringify(
				comment
					? {
							...(isRecord(call.value) ? call.value : { value: call.value }),
							...(comment.error
								? { reasonCommentError: comment.error }
								: { reasonComment: comment.value }),
						}
					: call.value,
			),
		);
	else
		console.log(
			`${green("Asked", ctx.color)} the run on ${id} to stop. The runner ends the agent and settles the Attempt as cancelled.`,
		);
	if (!comment?.error) return 0;
	if (!ctx.json)
		console.error(
			`The run was asked to stop, but the reason was not saved as a comment: ${comment.error.message}`,
		);
	return WORK_EXIT_FAIL;
}
