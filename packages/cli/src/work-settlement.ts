import {
	TediCommitSchema,
	WorkAttemptCompletionSchema,
	WorkAttemptSettlementSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import { WorkItemReviewPolicySchema } from "@tedix/api-contract/schemas/work-item-verification";
import { green } from "./format-colors";
import { errorText } from "./format-trace-inspect";
import { isAttemptConflict } from "./lease-renewer";
import { SETTLE_SEND_BUDGET_MS } from "./shared";
import { cleanupAttemptWorktrees } from "./worktree-adapter";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	mutationCallable,
	workAttemptKey,
	cachedAttemptId,
	missingAttemptResult,
	resolveAgentSession,
	ownerActionHint,
	parseFlagChoice,
	withSession,
} from "./work-identity";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";
import { resolveWorkItemId } from "./work-item-id";
import { parseObjectArgument } from "./option-values";
import type { WorkAttemptKey } from "./work-attempt-store";
import { resolveSettlementCommits } from "./work-settlement-helpers";
import type { WorkContext } from "./work";
import {
	readSessionAttemptUsage,
	recordAttemptEnded,
} from "./session-attempt-usage";

export {
	buildAcceptanceContract,
	resolveSettlementCommits,
	workAccept,
	workTrailers,
} from "./work-settlement-helpers";

export async function workSettle(
	ctx: WorkContext,
	id: string,
	attemptId?: string,
	attemptKey?: WorkAttemptKey,
): Promise<number> {
	if (!id) throw new Error("work settle requires a work item id");
	const outcome = ctx.work.outcome?.trim();
	if (
		!outcome ||
		![
			"succeeded",
			"landed_unverified",
			"waiting_on_user",
			"failed",
			"rejected",
			"cancelled",
			"expired",
		].includes(outcome)
	) {
		throw new Error(
			"work settle requires --outcome succeeded|landed_unverified|waiting_on_user|failed|rejected|cancelled|expired",
		);
	}
	const input =
		ctx.work.input === undefined
			? {}
			: parseObjectArgument(ctx.work.input, "--input");
	const { metadata } = input;
	if (
		Object.keys(input).some(
			(key) =>
				!["metadata", "settlement", "complete", "tediCommit"].includes(key),
		) ||
		(metadata !== undefined && !isRecord(metadata))
	)
		throw new Error(
			"settle --input accepts metadata, settlement, complete and tediCommit",
		);
	const completion = WorkAttemptCompletionSchema.optional().safeParse(
		input.complete,
	);
	if (!completion.success)
		throw new Error(
			"settle --input complete must contain a positive integer expectedWorkItemVersion",
		);
	const tediCommit = TediCommitSchema.optional().safeParse(input.tediCommit);
	if (!tediCommit.success)
		throw new Error(
			`settle --input tediCommit is not valid: ${tediCommit.error.issues
				.map(({ path, message }) => [...path, message].join(": "))
				.join("; ")}`,
		);
	const commits = resolveSettlementCommits(ctx.work.commit);
	if (commits && input.settlement !== undefined)
		throw new Error("Use --commit or an input settlement, not both");
	const settlement = commits
		? { mode: "commit" as const, commitShas: commits }
		: input.settlement === undefined
			? undefined
			: WorkAttemptSettlementSchema.parse(input.settlement);
	const reviewPolicy =
		ctx.work.reviewPolicy === undefined
			? undefined
			: parseFlagChoice(
					"--review-policy",
					WorkItemReviewPolicySchema,
					ctx.work.reviewPolicy,
				);
	const callable = mutationCallable(ctx.work.as, "work.settle_work_attempt");

	id = await resolveWorkItemId(ctx, id);
	attemptId ??= cachedAttemptId(ctx, id) ?? undefined;
	if (!attemptId)
		return fail(
			ctx,
			missingAttemptResult(id).error!,
			`Could not settle ${id}: no attempt id is cached.`,
		);
	// The dispatcher reports the usage of the agent it ran, not its own.
	const runnerTelemetry =
		process.env.TEDIX_CLI_COMPONENT === "dispatcher" ||
		metadata?.runnerTelemetry !== undefined
			? undefined
			: await readSessionAttemptUsage(ctx.work.session, attemptId);
	const call = await boardCall(
		ctx,
		callable,
		withSession(ctx, {
			id,
			attemptId,
			outcome,
			...(reviewPolicy === undefined ? {} : { reviewPolicy }),
			...(ctx.work.note?.trim() ? { summary: ctx.work.note.trim() } : {}),
			...(settlement ? { settlement } : {}),
			...(completion.data === undefined ? {} : { complete: completion.data }),
			...(tediCommit.data ? { tediCommit: tediCommit.data } : {}),
			...(metadata || runnerTelemetry
				? {
						metadata: {
							...metadata,
							...(runnerTelemetry ? { runnerTelemetry } : {}),
						},
					}
				: {}),
		}),
		undefined,
		process.env.TEDIX_CLI_COMPONENT === "dispatcher"
			? () => Date.now() + SETTLE_SEND_BUDGET_MS
			: undefined,
	);
	if (call.error) {
		// Preserve the pointer on failure: a heartbeat may have raced settlement.
		return fail(
			ctx,
			call.error,
			`Could not settle ${id}: ${call.error.message}`,
		);
	}
	ctx.attemptStore.remove(attemptKey ?? workAttemptKey(ctx, id), attemptId);
	recordAttemptEnded(ctx.work.session, attemptId);
	ctx.recordScope?.({ workItemId: id, heldUntil: 0 });
	return terminalWorkResult(
		ctx,
		id,
		call.value,
		`Settled ${id} (${outcome}).`,
		attemptId,
	);
}

export function terminalWorkResult(
	ctx: WorkContext,
	id: string,
	value: unknown,
	message: string,
	attemptId?: string,
): number {
	const session = resolveAgentSession(ctx.work.session);
	let cleanup: ReturnType<typeof cleanupAttemptWorktrees> = [];
	if (session && !session.derived) {
		try {
			cleanup = (ctx.cleanupWorktrees ?? cleanupAttemptWorktrees)({
				workItemId: id,
				agentSession: session.session,
				...(attemptId ? { attemptId } : {}),
			});
		} catch (error) {
			cleanup = [
				{ path: process.cwd(), removed: false, reason: errorText(error) },
			];
		}
	}
	return ok(
		ctx,
		cleanup.length && isRecord(value)
			? { ...value, localWorktreeCleanup: cleanup }
			: value,
		() => {
			console.log(message);
			const attempt =
				isRecord(value) && isRecord(value.attempt) ? value.attempt : null;
			const metadata =
				attempt && isRecord(attempt.metadata) ? attempt.metadata : null;
			if (metadata && isRecord(metadata.runnerMetrics))
				console.log(
					`Runner metrics: ${JSON.stringify(metadata.runnerMetrics)}`,
				);
			for (const result of cleanup) {
				console.log(
					`${result.removed ? "Removed" : "Kept"} ${result.path}${result.reason ? `: ${result.reason}` : ""}`,
				);
			}
		},
	);
}

export async function workSubmitEvidence(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work submit-evidence requires a work item id");
	id = await resolveWorkItemId(ctx, id);
	const attemptId = cachedAttemptId(ctx, id);
	const input = ctx.work.input
		? parseObjectArgument(ctx.work.input, "--input")
		: undefined;
	if (
		input &&
		(Object.keys(input).length !== 1 || typeof input.attemptId !== "string")
	)
		throw new Error(
			"submit-evidence --input accepts only an expected attemptId",
		);
	if (input && input.attemptId !== attemptId)
		return fail(
			ctx,
			{
				code: "CONFLICT",
				message:
					"STALE_ATTEMPT: cached Attempt differs from the expected Attempt",
			},
			`Could not submit evidence for ${id}: the cached Attempt differs from the expected Attempt.`,
		);
	if (!attemptId)
		return fail(
			ctx,
			missingAttemptResult(id).error!,
			`Could not submit evidence for ${id}: no attempt id is cached.`,
		);
	const claimKey = ctx.work.claimKey?.trim();
	const kind = ctx.work.evidenceKind?.trim();
	const uri = ctx.work.evidence?.trim();
	if (!claimKey || !kind || !uri)
		throw new Error(
			"work submit-evidence requires --claim-key, --evidence-kind, and --evidence",
		);
	const as = ctx.work.as?.trim();
	// No client-side digest and no per-kind repackaging: submission is a plain
	// record now, and the kind vocabulary is the server's to police. The
	// `--evidence-digest` demand invited hand-typed sha256 values, so the flag
	// is gone rather than guarded
	// (decisions/minimal-gates-over-pre-proof.md).
	const metadata = ctx.work.evidenceMetadata?.trim()
		? parseObjectArgument(
				ctx.work.evidenceMetadata.trim(),
				"--evidence-metadata",
			)
		: undefined;
	const call = await boardCall(
		ctx,
		mutationCallable(as, "work.submit_work_evidence"),
		withSession(ctx, {
			id,
			attemptId,
			claimKey,
			kind,
			uri,
			...(ctx.work.evidenceMediaType?.trim()
				? { mediaType: ctx.work.evidenceMediaType.trim() }
				: {}),
			...(ctx.work.evidenceLabel?.trim()
				? { label: ctx.work.evidenceLabel.trim() }
				: {}),
			...(metadata ? { metadata } : {}),
		}),
	);
	if (call.error) {
		if (isAttemptConflict(call.error)) {
			ctx.attemptStore.remove(workAttemptKey(ctx, id), attemptId);
			return fail(
				ctx,
				call.error,
				`Could not submit evidence for ${id}: ${call.error.message}. The cached Attempt was dropped; check the Work Item for its current Attempt.`,
			);
		}
		return fail(
			ctx,
			call.error,
			`Could not submit evidence for ${id}: ${call.error.message}`,
		);
	}
	return ok(ctx, call.value, () =>
		console.log(`${green("Submitted evidence", ctx.color)} for ${id}.`),
	);
}

export async function workComplete(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work complete requires a work item id");
	mutationCallable(ctx.work.as?.trim(), "work.complete_work_item");
	id = await resolveWorkItemId(ctx, id);
	const call = await boardCall(ctx, "work.complete_work_item", {
		id,
		...(ctx.work.note !== undefined ? { note: ctx.work.note } : {}),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not complete ${id}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return terminalWorkResult(ctx, id, call.value, `Completed ${id}.`);
}

export async function workCancel(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work cancel requires a work item id");
	mutationCallable(ctx.work.as?.trim(), "work.cancel_work_items");
	id = await resolveWorkItemId(ctx, id);
	const reason = ctx.work.reason?.trim();
	const call = await boardCall(ctx, "work.cancel_work_items", {
		id,
		...(reason ? { reason } : {}),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not cancel ${id}: ${call.error.message}`,
		);
	return terminalWorkResult(ctx, id, call.value, `Cancelled ${id}.`);
}
