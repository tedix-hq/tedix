import { dim, green } from "./format-colors";
import { errorText } from "./format-trace-inspect";
import { provisionAttemptWorktree } from "./worktree-adapter";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { isWorkNotFound } from "./work-error";
import {
	mutationCallable,
	WORK_EXIT_FAIL,
	workAttemptKey,
	executorIdentityHint,
	withSession,
} from "./work-identity";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";
import { resolveWorkItemId } from "./work-item-id";
import { recordAttemptHeld } from "./session-attempt-usage";
import { parseObjectArgument } from "./option-values";
import type { WorkContext } from "./work";

export {
	isHeartbeatCredentialRejected,
	workHeartbeat,
	workPause,
	workResume,
} from "./work-attempt-control";

function workMetadataInput(ctx: WorkContext): Record<string, unknown> {
	if (!ctx.work.input) return {};
	const input = parseObjectArgument(ctx.work.input, "--input");
	if (
		Object.keys(input).some((key) => key !== "metadata") ||
		!isRecord(input.metadata)
	)
		throw new Error(
			"start/settle --input accepts only an object containing metadata",
		);
	return input.metadata;
}

export async function workStart(
	ctx: WorkContext,
	id: string,
	onStarted?: (attempt: {
		id: string;
		expiresAt: unknown;
		externalSessionKey?: string;
	}) => void,
): Promise<number> {
	if (!id) throw new Error("work start requires a work item id");
	const { as } = ctx.work;
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(
		ctx,
		mutationCallable(as, "work.start_work_attempt"),
		withSession(ctx, {
			id,
			...(ctx.work.input || ctx.work.lane
				? {
						metadata: {
							...workMetadataInput(ctx),
							...(ctx.work.lane ? { lane: true } : {}),
						},
					}
				: {}),
		}),
	);

	if (call.error) {
		if (!ctx.json && isWorkNotFound(call.error)) {
			console.error(
				"That Work Item was not found, so run `tedix work list` to find its ID.",
			);
			return WORK_EXIT_FAIL;
		}
		if (call.error.code === "CONFLICT") {
			// Admission returns CONFLICT for every reason it refuses, not only a
			// live attempt: a reserved resource key, a stale specification
			// revision, and an exhausted budget all land here. Asserting one of
			// them printed the wrong reason for the others — a budget refusal read
			// as "already has a live attempt" — so the server's own message leads
			// and the hint follows it.
			return fail(
				ctx,
				call.error,
				`Could not start attempt for ${id}: ${call.error.message}\nInspect the failed gate with \`tedix work readiness ${id}\` or the item with \`tedix work context ${id}\`.`,
			);
		}
		return fail(
			ctx,
			call.error,
			`Could not start attempt for ${id}: ${call.error.message}${executorIdentityHint(ctx, id, call.error)}`,
		);
	}
	const attempt = isRecord(call.value) ? call.value.attempt : undefined;
	const attemptId = isRecord(attempt) ? attempt.id : undefined;
	const serverAgentSession =
		isRecord(attempt) && typeof attempt.externalSessionKey === "string"
			? attempt.externalSessionKey.trim()
			: undefined;
	const resumed = isRecord(call.value) && call.value.resumed === true;
	if (typeof attemptId !== "string" || !attemptId.trim()) {
		return fail(
			ctx,
			{ code: "INVALID_RESULT", message: "Start returned no attempt fence" },
			`Could not retain attempt ${id}: the board returned no attempt id.`,
		);
	}
	try {
		ctx.attemptStore.set(
			workAttemptKey(ctx, id, serverAgentSession),
			attemptId,
		);
	} catch (error) {
		const detail = errorText(error);
		return fail(
			ctx,
			{
				code: "LOCAL_ATTEMPT_STORE_FAILED",
				message: `${detail}; attempt ${attemptId} remains live and must be settled explicitly`,
			},
			`Attempt ${attemptId} started for ${id}, but its fence could not be stored locally. Settle it explicitly before retrying.`,
		);
	}
	if (isRecord(attempt))
		recordAttemptHeld(ctx.work.session, {
			attemptId,
			startedAt: attempt.startedAt,
			expiresAt: attempt.expiresAt,
		});
	const item =
		isRecord(call.value) && isRecord(call.value.workItem)
			? call.value.workItem
			: undefined;
	if (item && typeof item.projectId === "string")
		ctx.recordScope?.({
			projectId: item.projectId,
			workItemId: id,
			heldUntil:
				isRecord(attempt) && typeof attempt.expiresAt === "string"
					? Date.parse(attempt.expiresAt)
					: undefined,
		});
	let worktree: { path: string; branch: string; reused: boolean } | undefined;
	if (ctx.work.worktree) {
		if (!serverAgentSession) {
			return fail(
				ctx,
				{
					code: "WORKTREE_REQUIRES_EXTERNAL_SESSION",
					message: `attempt ${attemptId} remains live and must be settled explicitly`,
				},
				"Attempt started, but worktree provisioning requires a server-certified external Agent-Session.",
			);
		}
		try {
			worktree = (ctx.provisionWorktree ?? provisionAttemptWorktree)({
				workItemId: id,
				attemptId,
				agentSession: serverAgentSession,
				...(ctx.work.worktreeRoot ? { root: ctx.work.worktreeRoot } : {}),
			});
		} catch (error) {
			return fail(
				ctx,
				{
					code: "LOCAL_WORKTREE_FAILED",
					message: `${errorText(error)}; attempt ${attemptId} remains live and must be settled explicitly`,
				},
				`Attempt ${attemptId} started for ${id}, but its isolated worktree could not be provisioned.`,
			);
		}
	}
	if (isRecord(attempt))
		onStarted?.({
			id: attemptId,
			expiresAt: attempt.expiresAt,
			externalSessionKey: serverAgentSession,
		});
	const output =
		worktree && isRecord(call.value)
			? { ...call.value, localWorktree: worktree }
			: call.value;
	return ok(ctx, output, () => {
		const expiresAt =
			isRecord(attempt) && typeof attempt.expiresAt === "string"
				? attempt.expiresAt
				: undefined;
		console.log(
			`${green(resumed ? "Resumed" : "Started", ctx.color)} ${id} as ${as ?? "verified external credential"}${
				attemptId ? ` — attempt ${attemptId}` : ""
			}${expiresAt ? ` (attempt expires ${expiresAt})` : ""}`,
		);
		if (worktree) {
			console.log(
				`${green(worktree.reused ? "Reused" : "Provisioned", ctx.color)} ${worktree.path} — ${worktree.branch}`,
			);
		}
		console.log(
			dim(
				`  keep it alive: tedix work heartbeat ${id}${as ? ` --as ${as}` : ""}`,
				ctx.color,
			),
		);
	});
}
