import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { callerCanReadWorkItems } from "../../orpc-authorization";
import { KERNEL_RUNTIME_BACKEND } from "../../../kernel/kernel-runtime-backend";
import { recordDetachedKernelFailure } from "../kernel/detached-turn-failure";
import {
	type KernelTurnWorkResult,
	runKernelTurnWork,
} from "../kernel/turn-work";
import type { KernelTurnWorkInput } from "../kernel/turn-work-contracts";
import { homeRunProgress } from "../kernel/runtime-shared";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { remainingKernelTurnBudgetMs } from "./operator-commands";
import { ensureKernelHarnessStampOnResult } from "./kernel-harness-stamp";
import { buildKernelTurnWorkDeps } from "./turn-delegation";
import type { BaseContext } from "../../context";
import type { HomeRun } from "@tedix/api-contract/schemas/kernel-runs";
import type { EnqueueHomeMessageOutput } from "@tedix/api-contract/schemas/kernel-runtime";
import type { ParsedHomeMessageInput } from "./message-input-checks";
import type { MessageRunPreparation } from "./message-run-admission";

export async function dispatchMessageKernelTurn(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{
		scope,
		routing,
		message,
		governance,
		delegation,
		enqueueStartedAtMs,
	}: MessageRunPreparation,
	runRowMetadata: Record<string, unknown>,
): Promise<EnqueueHomeMessageOutput> {
	const {
		organizationId,
		conversationId,
		runId,
		createdAt,
		assistantAt,
		completedAt,
	} = scope;
	const { chatModelRef, userMessageId, assistantMessageId, approvalRequestId } =
		routing;
	const { startOfferedWorkflow, turnContent, attachments } = message;
	const { homePlan, governancePolicy, sessionWriteAllowlist } = governance;
	const { runtimeMetadata, delegationWorkOrder } = delegation;
	// ── Kernel path (no delegation, no plan). The route decision, direct
	// read, completion patch, and transcript events live in
	// `runKernelTurnWork` (kernel/turn-work.ts) and run in ONE of two
	// mutually exclusive execution contexts per turn:
	//
	//   1. KernelDO:
	//      the org-scoped Durable Object runs the turn in ITS OWN execution
	//      context, so a caller that disconnects mid-kernel cannot cancel
	//      the route decision or lose the turn — no waitUntil grace limit.
	//   2. Inline (DO-error fallback): the promise is BOTH awaited
	//      (fast callers still get the synchronous answer) and registered
	//      with `waitUntil` so a disconnecting caller doesn't cancel it.
	//
	// Both paths use the run persisted before dispatch — the turn input
	// carries runId/message ids, so the DO never double-inserts.
	const turnInput: KernelTurnWorkInput = {
		startOfferedWorkflow,
		executionPolicy: input.executionPolicy,
		attachments,
		modelRef: chatModelRef,
		modelRefIsDefault: Boolean(chatModelRef && !input.modelRef),
		organizationId,
		conversationId,
		// The edge runs the latest deployed version; hand it to the DO so a
		// continuously-active (never-hibernating) KernelDO self-restarts onto
		// current code instead of needing a rename migration.
		callerVersionId: (
			context.env as {
				CF_VERSION_METADATA?: {
					id?: string;
				};
			}
		).CF_VERSION_METADATA?.id,
		runId,
		userMessageId,
		assistantMessageId,
		content: turnContent,
		// Preserve the authenticated actor for org context and authority
		// assembly in the pure routing pass.
		descopeUserId: context.descopeUserId ?? context.user?.sub,
		canReadWorkItems: callerCanReadWorkItems(context),
		...(context.externalAgentPrincipalId
			? { externalAgentPrincipalId: context.externalAgentPrincipalId }
			: {}),
		createdAt,
		assistantAt,
		completedAt,
		approvalRequestId,
		delegationWorkOrder,
		homePlan,
		runRowMetadata,
		runtimeMetadata,
		governancePolicy,
		sessionWriteAllowlist,
	};
	let doTurn: Promise<KernelTurnWorkResult> | null = null;
	try {
		const stub = durableObjectStubByName(
			context.env.KERNEL,
			context.env,
			organizationId,
		);
		doTurn = Promise.resolve(stub.processTurn(turnInput)).then(
			(result) => result as unknown as KernelTurnWorkResult,
		);
	} catch (error) {
		// Synchronous DO failure (binding misconfig, idFromName/get throw)
		// falls back to today's inline behavior below.
		console.warn(
			"[kernelRuntime] kernel DO turn failed — falling back to inline turn work",
			{ exception: safeExceptionTopology(error) },
		);
	}
	if (doTurn) {
		// Hybrid soft-deadline response contract: race the DO turn against the soft deadline
		// ONCE. The settled-union shape makes the pre/post-deadline error
		// distinction structural:
		//
		//   - "result" before the deadline → return it verbatim (fast
		//     turns unchanged).
		//   - "error" before the deadline → fall through to the inline
		//     path (today's fail-soft retry; the turn body is idempotent
		//     across the seam: deterministic event ids +
		//     onConflictDoNothing inserts + conditional running→terminal
		//     completion patch).
		//   - "deadline" → return the ack below and NEVER reach the
		//     inline path again: the DO keeps running the turn in its own
		//     execution context (live-proven detachment), so a LATE error
		//     terminalizes a still-running run without an inline re-run:
		//     the turn may have partially completed under the DO.
		//     The caller already has the run id to poll.
		type KernelTurnOutcome =
			| {
					kind: "result";
					result: KernelTurnWorkResult;
			  }
			| {
					kind: "error";
					error: unknown;
			  }
			| {
					kind: "deadline";
			  };
		const settled: Promise<KernelTurnOutcome> = doTurn.then(
			(result) => ({
				kind: "result" as const,
				result,
			}),
			(error) => ({
				kind: "error" as const,
				error,
			}),
		);
		let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
		const remainingBudgetMs = remainingKernelTurnBudgetMs(
			enqueueStartedAtMs,
			Date.now(),
		);
		const deadline = new Promise<KernelTurnOutcome>((resolve) => {
			deadlineTimer = setTimeout(
				() =>
					resolve({
						kind: "deadline",
					}),
				remainingBudgetMs,
			);
		});
		const outcome = await Promise.race([settled, deadline]);
		clearTimeout(deadlineTimer);
		// Non-blocking planner (kernel-do.ts KERNEL_ASYNC_DISPATCH_MARKER,
		// flag-gated default OFF): the async planner makes `processTurn` resolve
		// FAST with a sentinel meaning it scheduled the planner off the DO thread
		// instead of running it inline. Treat it exactly like the soft-deadline
		// ack — the run row is durable persist-first and the answer is polled via
		// task.id. The literal mirrors kernel-do's marker.
		const asyncDispatched =
			outcome.kind === "result" &&
			(outcome.result as Record<string, unknown>).kernelAsyncDispatched ===
				true;
		if (outcome.kind === "result" && !asyncDispatched) {
			return await ensureKernelHarnessStampOnResult(context, outcome.result);
		}
		if (outcome.kind === "deadline" || asyncDispatched) {
			// Detach ONLY on the genuine soft-deadline: the async-dispatch sentinel
			// means `doTurn` already resolved (the planner runs in the DO alarm, not
			// in this promise), so there is nothing to dangle. On a real deadline a
			// late rejection must never surface as unhandled, and `waitUntil` keeps
			// the caller context from cancelling the in-flight RPC await.
			if (outcome.kind === "deadline") {
				const dangling = doTurn.then(
					() => undefined,
					() => recordDetachedKernelFailure(context, turnInput),
				);
				if (context.waitUntil) {
					context.waitUntil(dangling);
				}
			}
			// Ack built from the persist-first data already durable above:
			// the run row was inserted with status "running" and
			// kernelRoute/kernelEvidence null — the DO patches both when the
			// turn completes. The top-level contract status enum has no
			// "running" (queued | failed | needs_delegation | completed |
			// requires_approval), so "queued" is the closest allowed value:
			// the turn is accepted and still executing under the DO.
			// `assistantMessage` is intentionally omitted (optional in
			// EnqueueHomeMessageOutputSchema; the missing-table error paths
			// already return without it) — the kernel's answer does not
			// exist yet. Callers recover the outcome via the MCP tasks
			// extension: the task linkage keys on `run.id` (apps/mcp
			// handler.ts `_emitTaskLinkage`), so the ack MUST carry the
			// real run id.
			return {
				idempotencyKey: runId,
				conversationId,
				status: "queued" as const,
				run: {
					id: runId,
					organizationId,
					conversationId,
					status: "running",
					inputMessageId: userMessageId,
					outputMessageId: assistantMessageId,
					delegatedTediId: null,
					childRunId: null,
					runtime: {
						backend: KERNEL_RUNTIME_BACKEND,
						externalId: runId,
						metadata: runtimeMetadata,
					},
					startedAt: createdAt,
					completedAt: null,
					createdAt,
					updatedAt: createdAt,
					metadata: {
						...runRowMetadata,
						kernelRoute: null,
						kernelEvidence: null,
					},
					progress: homeRunProgress({
						eventCount: 0,
						status: "running",
					}),
				} satisfies HomeRun,
				homePlan: undefined,
				assistantMessage: undefined,
				error: undefined,
			};
		}
		// Pre-deadline DO error → today's inline fail-soft path below.
		// (Explicit `error` guard: the `result && !asyncDispatched` and
		// `deadline || asyncDispatched` returns above leave only the error case,
		// but the asyncDispatched correlation is opaque to the narrower, so guard
		// the discriminant directly.)
		if (outcome.kind === "error") {
			console.warn(
				"[kernelRuntime] kernel DO turn failed — falling back to inline turn work",
				{ exception: safeExceptionTopology(outcome.error) },
			);
		}
	}
	const turnWork = runKernelTurnWork(
		buildKernelTurnWorkDeps(context),
		turnInput,
	);
	if (context.waitUntil) {
		context.waitUntil(
			turnWork.then(
				() => undefined,
				() => undefined,
			),
		);
	}
	return await ensureKernelHarnessStampOnResult(context, await turnWork);
}
