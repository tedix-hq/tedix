import { WorkItemPrioritySchema } from "@tedix/api-contract/schemas/work-item-record";
import { WorkItemReviewPolicySchema } from "@tedix/api-contract/schemas/work-item-verification";
import { green } from "./format-colors";
import { resolveCommitFlag } from "./local-context";
import { workTaskContract } from "./work-checkpoint";
import { workOwnerArgs } from "./work-create-args";
import {
	assertUnambiguousSession,
	GATE_SESSION_KEY,
	isDetectedExternalHarness,
	mutationCallable,
	oauthHarnessGuard,
	parseFlagChoice,
	resolveAgentSession,
	workExecutorArg,
	workExecutorReferenceArg,
} from "./work-identity";
import { resolveWorkItemId } from "./work-item-id";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";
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
				executor &&
					!owner &&
					assignment.error.code === "EXTERNAL_AGENT_IDENTITY_REQUIRED"
					? {
							...assignment.error,
							hint: "If you have permission to accept this item, rerun the same command without --executor and let routing pick a runner.",
						}
					: assignment.error,
				`Could not assign ${id}; acceptance was not attempted: ${assignment.error.message}`,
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
			`Could not accept ${id}${executor ? ` (executor is assigned to ${executor})` : ""}${owner ? ` (owner is assigned to ${ctx.work.owner?.trim()})` : ""}: ${call.error.message}`,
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
