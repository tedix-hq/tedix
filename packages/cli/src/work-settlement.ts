import {
	WorkAttemptCompletionSchema,
	WorkAttemptSettlementSchema,
} from "@tedix/api-contract/schemas/work-attempts";
import { WorkItemPrioritySchema } from "@tedix/api-contract/schemas/work-item-record";
import { WorkItemReviewPolicySchema } from "@tedix/api-contract/schemas/work-item-verification";
import { resolveCommitFlag } from "./local-context";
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
	assertUnambiguousSession,
	isDetectedExternalHarness,
	oauthHarnessGuard,
	GATE_SESSION_KEY,
	ownerActionHint,
	parseFlagChoice,
	withSession,
	workExecutorArg,
	workExecutorReferenceArg,
} from "./work-identity";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";
import { workOwnerArgs } from "./work-create-args";
import { resolveWorkItemId } from "./work-list-queries";
import { parseObjectArgument } from "./option-values";
import type { WorkAttemptKey } from "./work-attempt-store";
import { workTaskContract } from "./work-checkpoint";
import type { WorkContext } from "./work";

/** Build the plain-language acceptance; optional task terms are supplied separately. */
export function buildAcceptanceContract(
	doneWhen: string | undefined,
): Record<string, unknown> {
	const done = doneWhen?.trim();
	if (!done)
		throw new Error(
			'work accept requires --done-when "<what done looks like>"',
		);
	return { version: 1, doneLooksLike: done };
}

export async function workAccept(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work accept requires a work item id");
	mutationCallable(ctx.work.as?.trim(), "work.accept_work_item");
	const priority =
		ctx.work.priority === undefined
			? undefined
			: parseFlagChoice(
					"--priority",
					WorkItemPrioritySchema,
					ctx.work.priority,
				);
	const executor = workExecutorArg(ctx.work.executor);
	const acceptanceContract = {
		...buildAcceptanceContract(ctx.work.doneWhen),
		...workTaskContract(ctx.work.taskContract),
	};
	const owner = workOwnerArgs(ctx.work.owner);
	id = await resolveWorkItemId(ctx, id);
	// Persist assignments through the guarded specification API before accepting.
	if (executor || owner) {
		const assignment = await boardCall(
			ctx,
			"work.update_work_item_specification",
			{
				id,
				...(executor
					? { executorReference: workExecutorReferenceArg(executor) }
					: {}),
				...owner,
			},
		);
		if (assignment.error)
			return fail(
				ctx,
				assignment.error,
				`Could not assign ${id}; acceptance was not attempted: ${assignment.error.message}${ownerActionHint(ctx, assignment.error)}`,
			);
	}
	const call = await boardCall(ctx, "work.accept_work_item", {
		id,
		acceptanceContract,
		...(priority ? { priority } : {}),
		...(ctx.work.reviewPolicy === undefined
			? {}
			: {
					reviewPolicy: parseFlagChoice(
						"--review-policy",
						WorkItemReviewPolicySchema,
						ctx.work.reviewPolicy,
					),
				}),
		...(ctx.work.approvalReviewer === undefined
			? {}
			: { approvalReviewerId: ctx.work.approvalReviewer }),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not accept ${id}${executor ? ` (executor is assigned to ${executor})` : ""}${owner ? ` (owner is assigned to ${ctx.work.owner?.trim()})` : ""}: ${call.error.message}${ownerActionHint(ctx, call.error)}`,
		);
	return ok(ctx, call.value, () =>
		console.log(`${green("Accepted", ctx.color)} ${id}.`),
	);
}

/** Resolve abbreviated Git IDs and keep the input order without duplicates. */
export function resolveSettlementCommits(
	commits: readonly string[] | undefined,
	cwd = process.cwd(),
): string[] | undefined {
	const resolved = [
		...new Set(
			(commits ?? [])
				.filter((value) => value.trim())
				.map((value) => resolveCommitFlag(value, cwd)),
		),
	];
	return resolved.length ? resolved : undefined;
}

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
			(key) => !["metadata", "settlement", "complete"].includes(key),
		) ||
		(metadata !== undefined && !isRecord(metadata))
	)
		throw new Error("settle --input accepts metadata, settlement and complete");
	const completion = WorkAttemptCompletionSchema.optional().safeParse(
		input.complete,
	);
	if (!completion.success)
		throw new Error(
			"settle --input complete must contain a positive integer expectedWorkItemVersion",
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
			...(metadata ? { metadata } : {}),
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

export async function workTrailers(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work trailers requires a work item id");
	const identityError = oauthHarnessGuard(ctx);
	if (identityError) {
		return fail(
			ctx,
			identityError,
			`Could not generate trailers: ${identityError.message}`,
		);
	}
	const resolvedId = await resolveWorkItemId(ctx, id);
	const session = resolveAgentSession(ctx.work.session);
	assertUnambiguousSession(session);
	if (isDetectedExternalHarness(session) && session?.derived) {
		throw new Error(
			"work trailers requires an immutable Agent-Session. Set TEDIX_AGENT_SESSION or use the harness-native session id before `tedix agent start`.",
		);
	}
	// Refuse to hand back a trailer the deploy gate will reject.
	//
	// The suffix is intentionally opaque. Immutable Git certification joins this
	// exact value to the settled attempt; only the harness prefix and the
	// control-character/length boundary can be checked locally.
	if (session && !session.derived && !GATE_SESSION_KEY.test(session.session)) {
		throw new Error(
			[
				`Agent-Session "${session.session}" cannot carry Git certification: expected <harness>:<opaque-session-key> without control characters.`,
				"Start a traceable external-agent session and use its exact session key.",
			].join("\n"),
		);
	}
	const agentSession = session && !session.derived ? session.session : null;
	const trailers = [
		`Work-Item: ${resolvedId}`,
		...(agentSession ? [`Agent-Session: ${agentSession}`] : []),
	];
	if (ctx.json) {
		console.log(
			JSON.stringify({
				workItemId: resolvedId,
				agentSession,
				trailers,
			}),
		);
	} else {
		console.log(trailers.join("\n"));
	}
	return 0;
}
