import { controlHomeRunSteering } from "./run-steering";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import { releaseCanceledDelegationWorkItem } from "../kernel/delegation-disposal";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { updateKernelRuntimeRunForOrg } from "@tedix/db/queries/kernel-run-updates";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { auditActor } from "../../audit-helpers";
import {
	childRunStatusFromSummary,
	childRunStatusKey,
	delegatedChildSteerRunId,
	errorMessage,
	homeRunProgress,
	isTerminalHomeRunStatus,
	nonNullRecord,
	nowIso,
	withTimeout,
} from "../kernel/runtime-shared";
import {
	homeRunStatusFromChildStatus,
	normalizeHomeRunRecord,
} from "../kernel/run-store-normalization";
import { insertKernelRuntimeEvent } from "../kernel/kernel-event-writes";
import { reconcileHomeRunRowsFromChildStatus } from "../kernel/run-store-reconciliation";
import { cancelPendingHomeRunApprovals } from "../kernel/write-approval-cancel";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { readChildRunStatusesForRunRows } from "../kernel/home-plan";
import { requestRunAbort } from "../../../kernel/runtime-submission-bridge";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	KernelChildControlResult,
	childControlSkipped,
	kernelChildSteerForwarder,
	kernelChildStopper,
	kernelDoTurnCanceler,
} from "./delegation-runners";

export // Cancel an active Home run: mark canceled + emit run.canceled, and CASCADE the
// stop to a live delegated child via the canonical child-stop RPC so the running
// worker actually halts (fail-safe — a child-side failure never blocks the
// parent cancel). Persists through the package-level kernel runtime query boundary.
async function cancelKernelRunCore(
	context: BaseContext,
	input: {
		organizationId: string;
		homeRunId: string;
		reason?: string;
	},
): Promise<{
	run: HomeRun;
}> {
	const { organizationId } = input;
	const existingRun = await getKernelRuntimeRun(context.db, {
		id: input.homeRunId,
		organizationId,
	});
	if (!existingRun) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"I couldn't find that reply. Refresh the chat and try again.",
		);
	}
	if (isTerminalHomeRunStatus(existingRun.status as TediRunStatus)) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"That reply has already ended. Send a new message to continue.",
		);
	}
	// Durable abort intent BEFORE any downstream action: even if
	// the child stop, run patch, or event insert below fails, the recorded intent
	// survives and recovery honors it. Fail-soft: never blocks the cancel.
	await requestRunAbort(context.db, {
		runId: input.homeRunId,
		organizationId,
		reason: input.reason ?? null,
	});
	if (existingRun.childRunId && existingRun.delegatedTediId) {
		// A timed-out read keeps running after the cancel answers. Holding it on
		// waitUntil keeps the request's Postgres client open until it settles.
		const childStatusRead = readChildRunStatusesForRunRows(context, [
			existingRun,
		]);
		const { childRunStatuses, unavailableChildRunKeys } = await withTimeout(
			childStatusRead,
			3_000,
			"Child status before cancel",
		).catch(() => {
			context.waitUntil?.(childStatusRead.catch(() => undefined));
			return {
				childRunStatuses: new Map<string, Record<string, unknown>>(),
				unavailableChildRunKeys: new Set<string>(),
			};
		});
		const childRunStatus = childRunStatuses.get(
			childRunStatusKey(existingRun.delegatedTediId, existingRun.childRunId),
		);
		if (
			childRunStatus &&
			isTerminalHomeRunStatus(
				homeRunStatusFromChildStatus(
					childRunStatusFromSummary(childRunStatus),
					existingRun.status as TediRunStatus,
				),
			)
		) {
			const [reconciledRow = existingRun] =
				await reconcileHomeRunRowsFromChildStatus(context, {
					unavailableChildRunKeys,
					childRunStatuses,
					rows: [existingRun],
				});
			return {
				run: normalizeHomeRunRecord(reconciledRow, childRunStatuses),
			};
		}
	}
	const canceledAt = nowIso();
	const progress = homeRunProgress({
		eventCount: 0,
		status: "canceled",
	});
	const preview = /budget|cost containment|time.?out|taking too long/i.test(
		input.reason ?? "",
	)
		? "I stopped because this was taking much longer than expected. Want me to continue?"
		: "Stopped. You can ask me to try again when you're ready.";
	const existingMetadata = nonNullRecord(existingRun.metadata) ?? {};

	// Cascade the cancel to a live delegated child: the parent going canceled
	// must actually stop the running worker, not just mark the parent terminal.
	// Fail-safe — a missing child (no childRunId) is skipped; a child-side
	// failure is recorded but never blocks the parent cancel. The child's own
	// submission gets the durable abort stamp FIRST, so a failed child-stop RPC
	// still leaves recoverable intent on the child's ledger row.
	const delegatedChildRunIds = existingRun.delegatedTediId
		? [existingRun.childRunId, delegatedChildSteerRunId(existingRun)].filter(
				(runId, index, runIds): runId is string =>
					Boolean(runId) && runIds.indexOf(runId) === index,
			)
		: [];
	for (const childRunId of delegatedChildRunIds) {
		await requestRunAbort(context.db, {
			runId: childRunId,
			organizationId,
			reason: input.reason ?? "parent home run canceled",
		});
	}
	const delegatedChildStops = await Promise.all(
		delegatedChildRunIds.map(async (childRunId) => {
			const stop = kernelChildStopper({
				context,
				organizationId,
				delegatedTediId: existingRun.delegatedTediId as string,
				childRunId,
				childConversationId: existingRun.childConversationId,
				reason: input.reason ?? undefined,
			});
			// Let a slow runtime receive the stop after this RPC returns. Abort
			// intent is already durable on both submissions for recovery.
			context.waitUntil?.(stop.catch(() => undefined));
			const result = await withTimeout(
				stop,
				3_000,
				"Delegated child stop",
			).catch((error): KernelChildControlResult => ({
				attempted: true,
				outcome: "failed",
				error: errorMessage(error),
			}));
			return { childRunId, result };
		}),
	);
	const childStopErrors = delegatedChildStops
		.map(({ childRunId, result }) =>
			result.error ? `${childRunId}: ${result.error}` : null,
		)
		.filter((error): error is string => Boolean(error));
	const childStop: KernelChildControlResult =
		delegatedChildStops.length === 0
			? childControlSkipped
			: {
					attempted: delegatedChildStops.some(({ result }) => result.attempted),
					outcome: delegatedChildStops.some(
						({ result }) => result.outcome === "failed",
					)
						? "failed"
						: "succeeded",
					...(childStopErrors.length > 0
						? {
								error: childStopErrors.join("; "),
							}
						: {}),
				};
	const nextMetadata = {
		...existingMetadata,
		cancelReason: input.reason ?? null,
		canceledAt,
		progress,
		delegatedChildStop: existingRun.childRunId
			? {
					attempted: childStop.attempted,
					outcome: childStop.outcome,
					childRunId: existingRun.childRunId,
					delegatedTediId: existingRun.delegatedTediId ?? null,
					error: childStop.error ?? null,
					canceledAt,
				}
			: null,
		delegatedChildStops: delegatedChildStops.map(({ childRunId, result }) => ({
			attempted: result.attempted,
			outcome: result.outcome,
			childRunId,
			delegatedTediId: existingRun.delegatedTediId ?? null,
			error: result.error ?? null,
			canceledAt,
		})),
	};
	await updateKernelRuntimeRunForOrg(context.db, {
		id: input.homeRunId,
		organizationId,
		patch: {
			status: "canceled",
			latestEventKind: "run.canceled",
			latestEventAt: canceledAt,
			preview,
			progressValue: progress.current,
			progressLabel: progress.label,
			progressDetail: progress.detail,
			completedAt: canceledAt,
			updatedAt: canceledAt,
			metadata: toJsonRecord(nextMetadata),
		},
	});

	// The parent is durably canceled. Settle its exact Work Item attempt now;
	// child terminal telemetry may arrive later (or never arrive). Canonical
	// operator-selected tasks return to accepted instead of being canceled.
	await releaseCanceledDelegationWorkItem(context, {
		createdAt: canceledAt,
		row: existingRun,
	});

	// The run is terminal, so its still-pending approval rows (e.g. the
	// workstation-attach request minted beside it) must close too: left pending
	// they stay actionable in OS approval groups ("Approve all") and can latch
	// a decision on a run that can never dispatch. The rows stay as cancelled
	// audit records. Fail-soft — a close failure must never block a cancel
	// that is already durable.
	try {
		const actor = auditActor(context);
		await cancelPendingHomeRunApprovals(context, {
			organizationId,
			homeRunId: input.homeRunId,
			actorId: actor.actorId,
			actorType: actor.actorType,
			reason: input.reason ?? null,
		});
	} catch (error) {
		console.warn(
			"[kernelRuntime] closing pending approvals for canceled Home run failed (cancel is already durable)",
			errorMessage(error),
		);
	}

	// Best-effort DO-side abort of an in-flight kernel turn's LLM pass
	// (docs/engineering/cognition/kernel-execution-model.md "Operator cancel") — AFTER the
	// run row above is durably `canceled`, so the turn body's pre-materialize
	// cancel gate settles correctly regardless of whether this call reaches
	// the DO or finds a live controller. Fail-soft at this call site too (on
	// top of the canceler's own internal fail-soft): a throwing test stub or
	// future refactor must never fail the cancel RPC.
	try {
		const stop = kernelDoTurnCanceler({
			context,
			organizationId,
			runId: input.homeRunId,
		});
		context.waitUntil?.(stop.catch(() => undefined));
		await withTimeout(stop, 3_000, "Home turn stop");
	} catch (error) {
		console.warn(
			"[kernelRuntime] DO cancelTurn best-effort call threw (cancel is already durable)",
			errorMessage(error),
		);
	}
	await insertKernelRuntimeEvent(context, {
		id: [
			"home",
			organizationId,
			"event",
			"run.canceled",
			existingRun.conversationId,
			input.homeRunId,
			canceledAt,
		].join(":"),
		organizationId,
		kind: "run.canceled",
		conversationId: existingRun.conversationId,
		runId: input.homeRunId,
		delegatedTediId: existingRun.delegatedTediId ?? undefined,
		childRunId: existingRun.childRunId ?? undefined,
		payload: {
			action: "home.run.canceled",
			reason: input.reason ?? null,
			childRunId: existingRun.childRunId ?? null,
			childRunIds: delegatedChildRunIds,
			delegatedTediId: existingRun.delegatedTediId ?? null,
		},
		runtimeMetadata: {
			source: "kernelRuntime.cancelRun",
			delegatedChildStopAttempted: childStop.attempted,
			delegatedChildStopOutcome: childStop.outcome,
			...(childStop.error
				? {
						delegatedChildStopError: childStop.error,
					}
				: {}),
		},
		createdAt: canceledAt,
	});
	if (
		existingMetadata.pickedByPerson === true &&
		childStop.outcome === "succeeded"
	) {
		await insertKernelRuntimeEvent(context, {
			organizationId,
			kind: "message.completed",
			conversationId: existingRun.conversationId,
			runId: input.homeRunId,
			messageId: `${input.homeRunId}:stopped:assistant`,
			delegatedTediId: existingRun.delegatedTediId ?? undefined,
			childRunId: existingRun.childRunId ?? undefined,
			payload: { role: "assistant", content: "Stopped.", channel: "home" },
			createdAt: canceledAt,
		});
	}
	// Carry the run's kernelRoute into the audit event so
	// home-reflection-producer can mine the kernel's routing rationale into
	// delegation-decision facts. Fail-soft: absent → null (producer skips the
	// "because:" clause and emits the bare fact text, zero regression).
	const cancelKernelRoute = existingMetadata.kernelRoute ?? null;
	const actor = auditActor(context);
	await insertAuditEvent(context.db, {
		organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: "kernel.run.canceled",
		resourceType: "kernel_run",
		resourceId: input.homeRunId,
		metadata: toJsonRecord({
			...actor.actorMetadata,
			source: "kernelRuntime.cancelRun",
			conversationId: existingRun.conversationId,
			reason: input.reason ?? null,
			childRunId: existingRun.childRunId ?? null,
			childRunIds: delegatedChildRunIds,
			delegatedTediId: existingRun.delegatedTediId ?? null,
			delegatedChildStopAttempted: childStop.attempted,
			delegatedChildStopOutcome: childStop.outcome,
			kernelRoute: cancelKernelRoute,
		}),
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	});
	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: input.homeRunId,
		organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? existingRun),
	};
}

export async function steerKernelRunCore(
	context: BaseContext,
	input: {
		organizationId: string;
		homeRunId: string;
		instruction: string;
		idempotencyKey?: string;
	},
): Promise<{
	run: HomeRun;
}> {
	const { organizationId } = input;
	const instruction = input.instruction.trim();
	if (!instruction) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Tell me what you'd like to change.",
		);
	}
	const existingRun = await getKernelRuntimeRun(context.db, {
		id: input.homeRunId,
		organizationId,
	});
	if (!existingRun) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"I couldn't find that reply. Refresh the chat and try again.",
		);
	}
	const steeringMessageId = `${input.homeRunId}:steer:${input.idempotencyKey ?? crypto.randomUUID()}`;
	if (isTerminalHomeRunStatus(existingRun.status as TediRunStatus)) {
		if (input.idempotencyKey) {
			const prior = (
				await controlHomeRunSteering(context, existingRun, {
					action: "inspect",
				})
			).find((message) => message.id === steeringMessageId);
			if (prior && prior.content !== instruction)
				throw createError(
					ErrorCodes.CONFLICT,
					"Steering id reused with different content",
				);
			if (prior && (prior.status === "read" || prior.status === "queued"))
				return { run: normalizeHomeRunRecord(existingRun) };
		}
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"That reply has already ended. Send a new message to continue.",
		);
	}
	const steeredAt = nowIso();
	const existingMetadata = nonNullRecord(existingRun.metadata) ?? {};
	const priorInstructions = Array.isArray(existingMetadata.steeringInstructions)
		? existingMetadata.steeringInstructions.filter(
				(item): item is Record<string, unknown> =>
					typeof item === "object" && item !== null && !Array.isArray(item),
			)
		: [];
	// Forward the steer to a live delegated child before persisting, so the
	// recorded instruction + event carry the real forwarding outcome. Fail-safe —
	// a missing child (no childRunId) is skipped; a child-side failure is recorded
	// but never blocks the parent steer.
	const childSteer: KernelChildControlResult =
		existingRun.childRunId && existingRun.delegatedTediId
			? await kernelChildSteerForwarder({
					context,
					organizationId,
					delegatedTediId: existingRun.delegatedTediId,
					childRunId: existingRun.childRunId,
					childConversationId: existingRun.childConversationId,
					...(typeof existingMetadata.workItemId === "string" &&
					existingMetadata.workItemId.trim().length > 0
						? { workItemId: existingMetadata.workItemId.trim() }
						: {}),
					instruction,
					homeRunId: input.homeRunId,
					steeredAt,
					steeringId: steeringMessageId,
				})
			: childControlSkipped;
	if (
		existingMetadata.pickedByPerson === true &&
		childSteer.outcome !== "succeeded"
	)
		throw createError(
			ErrorCodes.CONFLICT,
			childSteer.error ?? "The tedi is not ready for a follow-up.",
		);
	if (!existingRun.childRunId || !existingRun.delegatedTediId) {
		await controlHomeRunSteering(context, existingRun, {
			action: "enqueue",
			id: steeringMessageId,
			content: instruction,
		});
	}
	const steeringRecord = {
		steeringId: steeringMessageId,
		instruction,
		steeredAt,
		source: "kernelRuntime.steerRun",
		delegatedChildSteerOutcome: childSteer.outcome,
	};
	const nextMetadata = {
		...existingMetadata,
		steeredAt,
		latestSteeringInstruction: instruction,
		steeringInstructions: [
			...priorInstructions
				.filter((item) => item.steeringId !== steeringMessageId)
				.slice(-9),
			steeringRecord,
		],
		delegatedChildSteer: existingRun.childRunId
			? {
					attempted: childSteer.attempted,
					outcome: childSteer.outcome,
					childRunId: existingRun.childRunId,
					delegatedTediId: existingRun.delegatedTediId ?? null,
					childInjectRunId: childSteer.childInjectRunId ?? null,
					error: childSteer.error ?? null,
					steeredAt,
				}
			: null,
	};
	const preview = `You added: ${instruction.slice(0, 180)}`;
	await updateKernelRuntimeRunForOrg(context.db, {
		id: input.homeRunId,
		organizationId,
		patch: {
			latestEventKind: "message.received",
			latestEventAt: steeredAt,
			preview,
			updatedAt: steeredAt,
			metadata: toJsonRecord(nextMetadata),
		},
	});
	await insertKernelRuntimeEvent(context, {
		id: [
			"home",
			organizationId,
			"event",
			"run.steered",
			existingRun.conversationId,
			input.homeRunId,
			steeringMessageId,
		].join(":"),
		organizationId,
		kind: "message.received",
		conversationId: existingRun.conversationId,
		runId: input.homeRunId,
		messageId: steeringMessageId,
		delegatedTediId: existingRun.delegatedTediId ?? undefined,
		childRunId: existingRun.childRunId ?? undefined,
		payload: {
			role: "user",
			content: instruction,
			channel: "home",
			metadata: {
				action: "home.run.steered",
				childRunId: existingRun.childRunId ?? null,
				delegatedTediId: existingRun.delegatedTediId ?? null,
				homeRunId: input.homeRunId,
				steeredAt,
				steeringId: steeringMessageId,
			},
		},
		runtimeMetadata: {
			source: "kernelRuntime.steerRun",
			delegatedChildSteerAttempted: childSteer.attempted,
			delegatedChildSteerOutcome: childSteer.outcome,
			...(childSteer.childInjectRunId
				? {
						delegatedChildSteerRunId: childSteer.childInjectRunId,
					}
				: {}),
			...(childSteer.error
				? {
						delegatedChildSteerError: childSteer.error,
					}
				: {}),
		},
		createdAt: steeredAt,
	});
	const actor = auditActor(context);
	await insertAuditEvent(context.db, {
		organizationId,
		actorId: actor.actorId,
		actorType: actor.actorType,
		action: "kernel.run.steered",
		resourceType: "kernel_run",
		resourceId: input.homeRunId,
		metadata: {
			...actor.actorMetadata,
			source: "kernelRuntime.steerRun",
			conversationId: existingRun.conversationId,
			steeredAt,
			instructionLength: instruction.length,
			instructionPreview:
				instruction.length > 500
					? `${instruction.slice(0, 497)}...`
					: instruction,
			childRunId: existingRun.childRunId ?? null,
			delegatedTediId: existingRun.delegatedTediId ?? null,
			delegatedChildSteerAttempted: childSteer.attempted,
			delegatedChildSteerOutcome: childSteer.outcome,
		},
		ipAddress: context.headers.get("CF-Connecting-IP"),
		userAgent: context.headers.get("User-Agent"),
	});
	const updatedRun = await getKernelRuntimeRun(context.db, {
		id: input.homeRunId,
		organizationId,
	});
	return {
		run: normalizeHomeRunRecord(updatedRun ?? existingRun),
	};
}
