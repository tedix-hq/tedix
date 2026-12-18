import { setTimeout as sleep } from "node:timers/promises";
import { dim, green } from "./format-colors";
import { errorText } from "./format-trace-inspect";
import { isRateLimitError, rateLimitRetryAfterMs } from "./home-rate-limit";
import { transientReadFailure } from "./read-retry";
import { provisionAttemptWorktree } from "./worktree-adapter";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	mutationCallable,
	workAttemptKey,
	cachedAttemptId,
	missingAttemptResult,
	executorIdentityHint,
	parseExpectedWorkItemVersion,
	withSession,
} from "./work-identity";
import {
	createLeaseRenewer,
	isAttemptConflict,
	isAttemptRefusal,
} from "./lease-renewer";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";
import { resolveWorkItemId } from "./work-list-queries";
import { parseObjectArgument } from "./option-values";
import type { WorkContext } from "./work";

/** Renew a revoked machine credential once, keeping the same Attempt. */
export function isHeartbeatCredentialRejected(error: {
	code?: string;
	message: string;
}): boolean {
	return (
		error.code === "external_agent_inactive" ||
		error.message.includes("external_agent_inactive")
	);
}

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

/**
 * Pause the running Attempt. Its own agent (any runner session of it) or the
 * Work's owner or steward may pause; the runner keeps checkout and session.
 */
export async function workPause(ctx: WorkContext, id: string): Promise<number> {
	if (!id) throw new Error("work pause requires a work item id");
	const callable = mutationCallable(ctx.work.as, "work.pause_work_attempt");
	const expectedWorkItemVersion = parseExpectedWorkItemVersion(
		ctx.work.expectedVersion,
	);
	id = await resolveWorkItemId(ctx, id);
	const attemptId = cachedAttemptId(ctx, id) ?? undefined;
	const call = await boardCall(ctx, callable, {
		id,
		...(attemptId ? { attemptId } : {}),
		reason: ctx.work.reason?.trim() || "Paused with tedix work pause",
		...(expectedWorkItemVersion === undefined
			? {}
			: { expectedWorkItemVersion }),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not pause ${id}: ${call.error.message}`,
		);
	return ok(ctx, call.value, () => {
		const pause = isRecord(call.value) ? call.value.pause : undefined;
		const version = isRecord(pause) ? pause.workItemVersion : undefined;
		console.log(
			`${green("Paused", ctx.color)} the Attempt on ${id}${version ? ` at Work version ${version}` : ""}. It keeps its checkout and session; run \`tedix work resume ${id}\` from the same agent session to continue.`,
		);
	});
}

/** Resume this session's paused Attempt on the Work version it paused on. */
export async function workResume(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work resume requires a work item id");
	const callable = mutationCallable(ctx.work.as, "work.resume_work_attempt");
	id = await resolveWorkItemId(ctx, id);
	const attemptId = cachedAttemptId(ctx, id) ?? undefined;
	const call = await boardCall(ctx, callable, {
		id,
		...(attemptId ? { attemptId } : {}),
	});
	if (call.error)
		return fail(
			ctx,
			call.error,
			`Could not resume ${id}: ${call.error.message}`,
		);
	const attempt = isRecord(call.value) ? call.value.attempt : undefined;
	if (isRecord(attempt) && typeof attempt.id === "string")
		ctx.attemptStore.set(workAttemptKey(ctx, id), attempt.id);
	return ok(ctx, call.value, () =>
		console.log(
			`${green("Resumed", ctx.color)} the Attempt on ${id}. Keep heartbeating it as before.`,
		),
	);
}

export async function workHeartbeat(
	ctx: WorkContext,
	id: string,
): Promise<number> {
	if (!id) throw new Error("work heartbeat requires a work item id");
	id = await resolveWorkItemId(ctx, id);
	const attemptId = cachedAttemptId(ctx, id);
	if (!attemptId) {
		return fail(
			ctx,
			missingAttemptResult(id).error!,
			`Could not heartbeat ${id}: no attempt id is cached. Start the item in this workspace first.`,
		);
	}
	const clock = ctx.heartbeatClock ?? { now: Date.now, wait: sleep };
	const deadline = clock.now() + (ctx.work.watch ?? 0) * 1_000;
	const callable = mutationCallable(ctx.work.as, "work.heartbeat_work_attempt");
	let rateRetries = 0;
	let credentialRenewed = false;
	let rateRetryError: Parameters<typeof fail>[1] | undefined;
	let thrown: unknown;
	let result: number | undefined;
	const renewer = createLeaseRenewer({
		now: clock.now,
		wait: clock.wait,
		...(ctx.work.watch !== undefined ? { horizonAt: deadline } : {}),
		onHorizon: () => {
			if (rateRetryError) {
				result = fail(
					ctx,
					rateRetryError,
					"Heartbeat retry reached the original watch horizon; watch stopped.",
				);
				return;
			}
			const expiresAt = renewer.expiresAt();
			console.error(
				`Heartbeat watch reached its ${ctx.work.watch} s horizon; the Attempt lease expires at ${expiresAt ? new Date(expiresAt).toISOString() : "unknown"}. Run it again to keep renewing.`,
			);
			result = 0;
		},
		onLost: () => {
			result = fail(
				ctx,
				{
					code: "INVALID_LEASE",
					message:
						"The last confirmed Attempt lease expired; heartbeat watch stopped.",
				},
				"The last confirmed Attempt lease expired; heartbeat watch stopped.",
			);
		},
		step: async ({ expiresAt: leaseExpiry }) => {
			rateRetryError = undefined;
			try {
				const touch = await boardCall(ctx, callable, { id, attemptId });
				if (touch.error) {
					if (isAttemptRefusal(touch.error, "heartbeat")) {
						// A later hook must not send another heartbeat for this Attempt.
						// A paused Attempt keeps its id so `work resume` can continue it.
						if (
							isAttemptConflict(touch.error) &&
							!/\bATTEMPT_PAUSED\b/.test(touch.error.message)
						)
							ctx.attemptStore.remove(workAttemptKey(ctx, id), attemptId);
						result = fail(
							ctx,
							touch.error,
							`Could not heartbeat ${id}: ${touch.error.message}`,
						);
						return { kind: "stop" };
					}
					const { status } = touch.error;
					// The gateway can revoke a credential before its cached expiry. Drop it
					// once so the next call exchanges a fresh one for the same session and
					// Attempt; a second consecutive rejection still stops the watch.
					if (isHeartbeatCredentialRejected(touch.error)) {
						if (ctx.discardCredential && !credentialRenewed) {
							credentialRenewed = true;
							ctx.discardCredential();
							console.error(
								"Heartbeat credential was rejected; retrying the same Attempt with a fresh credential.",
							);
							return { kind: "retry", delayMs: 0 };
						}
						const message =
							"Heartbeat credential could not be renewed; stopped.";
						result = fail(ctx, { ...touch.error, message }, message);
						return { kind: "stop" };
					}
					const rateLimited =
						status === 429 ||
						(status === undefined && isRateLimitError(touch.error.message));
					// A timeout, dropped connection or 5xx says nothing about the lease.
					// Coded socket failures (ECONNRESET, ETIMEDOUT) and deadline errors
					// arrive with a code or message, so the bare no-code/no-status check
					// alone would mistake them for a refusal.
					const transient =
						transientReadFailure(touch.error) ||
						(touch.error.status === undefined &&
							touch.error.code === undefined);
					// Retry only after a confirmed renewal and inside that lease; a guessed
					// lease never grants permission to keep trying.
					if (
						ctx.work.watch !== undefined &&
						(rateLimited || transient) &&
						leaseExpiry !== undefined
					) {
						const hint =
							touch.error.retryAfter !== undefined
								? touch.error.retryAfter * 1000
								: rateLimitRetryAfterMs(touch.error.message);
						const delay = Math.max(
							500,
							hint ?? 0,
							Math.min(60_000, 5_000 * 2 ** Math.min(rateRetries, 4)),
						);
						const retryDeadline = Math.min(deadline, leaseExpiry);
						const reason = rateLimited ? "rate limited" : touch.error.message;
						if (clock.now() + delay >= retryDeadline) {
							const message = `Heartbeat failed (${reason}) and cannot retry within the original watch horizon and confirmed lease; watch stopped.`;
							result = fail(ctx, { ...touch.error, message }, message);
							return { kind: "stop" };
						}
						rateRetries++;
						rateRetryError = touch.error;
						console.error(
							`Heartbeat ${reason}; retrying the same Attempt in ${delay / 1000}s.`,
						);
						return { kind: "retry", delayMs: delay };
					}
					result = fail(
						ctx,
						touch.error,
						`Could not heartbeat ${id}: ${touch.error.message}`,
					);
					return { kind: "stop" };
				}
				credentialRenewed = false;
				const expiresAt =
					isRecord(touch.value) && typeof touch.value.expiresAt === "string"
						? touch.value.expiresAt
						: undefined;
				if (expiresAt && Date.parse(expiresAt) > clock.now())
					ctx.recordScope?.({
						workItemId: id,
						heldUntil: Date.parse(expiresAt),
					});
				ok(ctx, touch.value, () => {
					console.log(
						`${green("Heartbeat", ctx.color)} touched attempt ${attemptId} on ${id}${expiresAt ? ` (attempt expires ${expiresAt})` : ""}.`,
					);
				});
				if (ctx.work.watch === undefined) {
					result = 0;
					return { kind: "stop" };
				}
				const renewedExpiry = expiresAt ? Date.parse(expiresAt) : NaN;
				if (!Number.isFinite(renewedExpiry) || renewedExpiry <= clock.now()) {
					result = fail(
						ctx,
						{
							code: "INVALID_LEASE",
							message: "Heartbeat returned no future expiry; watch stopped.",
						},
						"Heartbeat returned no future expiry; watch stopped.",
					);
					return { kind: "stop" };
				}
				rateRetries = 0;
				return { kind: "renewed", expiresAt: renewedExpiry };
			} catch (error) {
				thrown = error;
				return { kind: "stop" };
			}
		},
	});
	await renewer.done;
	if (thrown !== undefined) throw thrown;
	return result ?? 0;
}
