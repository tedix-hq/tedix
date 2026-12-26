import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { resolveHomeAttachments } from "./attachment-storage";
import { type BaseContext } from "../../orpc";
import { callerCanReadWorkItems } from "../../orpc-authorization";
import { recordDelegationFyi } from "@tedix/db/queries/work-items/delegation-autonomy";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "../kernel/turn-work-contracts";
import {
	homeToolWriteApprovalRequestId,
	resolveKernelFallbackTediId,
} from "../kernel/write-approval-ids";
import { kernelWriteCardContent } from "../kernel/write-card";
import {
	autoResolveKernelWriteApproval,
	executeDirectKernelWrite,
} from "../kernel/write-direct";
import { buildAutoDelegationDispatcher } from "../kernel/auto-dispatch";
import { buildInternalServiceBindingContext } from "../kernel/internal-service-binding-context";
import {
	errorMessage,
	homeRunProgress,
	nowIso,
	offsetIso,
	predictAgentRunId,
} from "../kernel/runtime-shared";
import { homeRequestingPerson } from "../kernel/delegation-request-context";
import { createDelegationWorkItem } from "../kernel/delegation-work-item";
import { deriveApprovalAuthority } from "../kernel/context-app-capabilities";
import { ensureActiveKernelHarnessVersion } from "../../../services/harness-persistence";
import { generateAndPersistHomeConversationTitle } from "../kernel/conversation-title";
import { existingRunStartedCause } from "../kernel/kernel-event-rows";
import {
	insertKernelRuntimeEvent,
	persistKernelTurnSettlement,
} from "../kernel/kernel-event-writes";
import { insertKernelRuntimeRun } from "../kernel/kernel-run-rows";
import {
	readChildRunFinalAssistantMessage,
	readChildRunFullResult,
} from "../kernel/child-run-reads";
import { recordHarnessSubjectTraceBundle } from "@tedix/db/queries/harness-version/trace-bundles";
import {
	activeKernel,
	activeKernelWriteProposalPlanner,
} from "./kernel-test-hooks";
import { kernelChildStopper, kernelDelegateRunner } from "./delegation-runners";
import {
	readOrgGovernancePolicy,
	readSessionWriteAllowlist,
} from "./governance-policy";
import { buildWorkflowConfirmDispatcher } from "./workflow-confirm-dispatcher";
import { reconcileInboxWakeRuns } from "./inbox-wake-reconcile";
import {
	requestHomeDelegationAgentReview,
	wakeHomeDelegationAgentReview,
} from "./delegation-agent-review";
import {
	ensureDefaultOsWorkspace,
	placeChatOutputInDefaultWorkspace,
} from "../../../services/os-default-workspace";
import { writeKernelTraceBundle } from "../kernel/kernel-trace-bundle-writer";
import {
	claimKernelExecutionPolicy,
	endUnstartedKernelClaim,
} from "../../../kernel/runtime-submission-bridge";
import type { KernelExecutionPolicy } from "@tedix/api-contract/schemas/kernel-runtime";

/**
 * Wire {@link runKernelTurnWork}'s injected dependencies from a context. Used by
 * BOTH execution contexts: inline in `enqueueMessage` (request context) and
 * inside `KernelDO` (synthetic context built via `createContext`).
 *
 * `kernel` / `writeProposalPlanner` read the module-level test seams
 * (`activeKernel` / `activeKernelWriteProposalPlanner`) at CALL time — not at
 * deps-build time — so `kernelRuntimeTestHooks` stubbing keeps working wherever
 * the turn body runs.
 */
export function buildKernelTurnWorkDeps(
	context: BaseContext,
): KernelTurnWorkDeps {
	return {
		db: context.db,
		env: context.env,
		...(context.env.KERNEL
			? {
					scheduleRouteRedrive: async (input: KernelTurnWorkInput) => {
						const stub = durableObjectStubByName(
							context.env.KERNEL,
							context.env,
							input.organizationId,
						);
						await stub.scheduleRouteRedrive(input);
					},
				}
			: {}),
		kernel: async (args) =>
			activeKernel({
				...args,
				resolveAttachments: (attachments) =>
					resolveHomeAttachments(
						context.env.TEDI_R2_BUCKET,
						args.organizationId,
						attachments,
					),
				attachments: await resolveHomeAttachments(
					context.env.TEDI_R2_BUCKET,
					args.organizationId,
					args.attachments,
				),
			}),
		writeProposalPlanner: async (args) => {
			const proposal = await activeKernelWriteProposalPlanner(args);
			// A chat has no workspace; a new output goes to the default one.
			if (!proposal) return proposal;
			return placeChatOutputInDefaultWorkspace(proposal, () =>
				ensureDefaultOsWorkspace(context.db, {
					organizationId: args.organizationId,
					ownerUserId: args.actingUserId ?? null,
					...(args.actingUserId
						? { createdByKind: "user", createdById: args.actingUserId }
						: { createdByKind: "service", createdById: "kernel" }),
				}),
			);
		},
		insertKernelRuntimeEvent: (input) =>
			insertKernelRuntimeEvent(context, input),
		// Terminal run patch + message.completed + terminal receipt in one D1
		// batch (see `persistKernelTurnSettlement`).
		persistTurnSettlement: (input) =>
			persistKernelTurnSettlement(context, input),
		// Post-settlement work (auto-title, trace evidence) rides the request's
		// real `waitUntil` on the inline /rpc path. The KernelDO overrides this
		// with a tracker it drains itself: a promise detached in a DO can be
		// dropped on abort/idle, and `DurableObjectState.waitUntil` is a no-op.
		...(context.waitUntil
			? {
					holdAfterSettle: (work: Promise<void>) => context.waitUntil?.(work),
				}
			: {}),
		resolveKernelWriteAnchorTediId: (organizationId) =>
			resolveKernelFallbackTediId(context, organizationId),
		// Trusted-write auto-resolve arm: resolve the (already-created) approval
		// audit row through the canonical latch (resolvedBy:'policy') + execute via
		// the same settle a human approval drives. The gating decision is made
		// fail-closed in `runKernelTurnWork`; this only runs when it said autoResolve.
		executeDirectWrite: (input) => executeDirectKernelWrite(context, input),
		autoResolveKernelWrite: (autoResolveInput) =>
			autoResolveKernelWriteApproval(context, autoResolveInput),
		homeToolWriteApprovalRequestId,
		homeRunProgress,
		kernelWriteCardContent,
		errorMessage,
		offsetIso,
		nowIso,
		ensureKernelHarnessVersion: ({
			organizationId,
			routerVersion,
			createdAt,
		}) =>
			ensureActiveKernelHarnessVersion(context.db, {
				orgId: organizationId,
				components: {
					attention_router: routerVersion,
				},
				reason: "kernel router version observed",
				metadata: {
					routerVersion,
					surface: "home.kernel",
				},
				createdAt,
			}),
		recordKernelTraceBundle: (bundle) =>
			recordHarnessSubjectTraceBundle(context.db, bundle),
		writeKernelTraceBundle: (evidence) =>
			writeKernelTraceBundle({
				bucket: context.env.TEDI_R2_BUCKET,
				evidence,
				knownSecrets: [context.env.CF_AI_GATEWAY_TOKEN],
			}),
		// Work-Item eager-create for a router-decided single delegation: the SAME
		// helper the explicit `delegateToTediId` path uses, so an auto-dispatched
		// `delegate_tedi` route tracks a claimed Work Item keyed to its child run id
		// (idempotent via sourceIntentId=childRunId). Fail-soft inside the helper.
		// The dispatch gate lets an owner or admin start high-risk Work by asking
		// for it; their request is recorded as its risk approval.
		createDelegationWorkItem: async (workItemInput) => {
			const person = await homeRequestingPerson(
				context,
				workItemInput.organizationId,
			);
			return createDelegationWorkItem(context, {
				...workItemInput,
				...(person && deriveApprovalAuthority(person.role)
					? { riskApprovedBy: { type: "user", id: person.id } }
					: {}),
			});
		},
		predictAutoDelegationChildRunId: ({ homeRunId, delegatedTediId }) =>
			predictAgentRunId({
				clientRequestId: `${homeRunId}:auto:${delegatedTediId}`,
				tediId: delegatedTediId,
			}),
		// Autonomous Kernel→tedi delegation dispatch. The fail-closed authorization
		// gate lives in `shouldAutoDispatch(decideDelegationDispatch(...))`; when it
		// returns `auto`, this injected dispatcher reuses the same idempotent
		// cognitive-runtime enqueue + deterministic child-run id as the forced
		// delegateToTediId path (`defaultKernelDelegateRunner`).
		dispatchAutoDelegation: buildAutoDelegationDispatcher({
			recordFyi: async (input, result) => {
				if (!input.workOrder.autonomyClass) return;
				if (!input.workItemId)
					throw baseErrorConstructors.INTERNAL_SERVER_ERROR({
						message:
							"Automatic delegation requires a canonical Work Item for its FYI",
					});
				await recordDelegationFyi(context.db, {
					orgId: input.organizationId,
					workItemId: input.workItemId,
					at: nowIso(),
					fyi: {
						classId: input.workOrder.autonomyClass,
						policyPack: input.workOrder.autonomyPolicyPack,
						homeRunId: input.homeRunId,
						childRunId: result.childRunId,
						tediId: input.delegatedTediId,
						tediName: input.workOrder.targetTediLabel ?? "tedi",
						task: input.workOrder.objective,
						outcome: result.status,
					},
				});
			},
			predictChildRunId: predictAgentRunId,
			enqueueChild: async (args) => {
				// The kernel is a trusted internal caller, but the request context
				// that reaches here on the MCP path (ask → service-binding)
				// carries only an acting-user identity, no re-presentable credential
				// for the in-process cognitive-runtime enqueue (it fails withAuth's 4
				// strategies → "No valid credentials"). Dispatch under the same
				// internal service-binding identity the child steer/stop forwarders
				// use (`X-Service-Binding` + `X-Tedix-Org-Id`). SAFE — the target tedi is
				// already org-validated by the capability card + the `auto` verdict
				// (decideDelegationDispatch); this is not external input.
				const internalContext = buildInternalServiceBindingContext(
					context,
					args.organizationId,
				);
				// Reuse the forced-path runner; adapt its {childRunId,
				// childConversationId} shape to the dispatcher's {runId,
				// conversationId} contract.
				const r = await kernelDelegateRunner({
					attachments: args.attachments,
					context: internalContext,
					childRunId: args.idempotencyKey,
					content: args.content,
					delegateToTediId: args.tediId,
					metadata: args.metadata,
				});
				return {
					runId: r.childRunId,
					conversationId: r.childConversationId,
					error: r.error,
					status: r.status,
				};
			},
		}),
		// A parent cancel can land after the pre-dispatch gate but before the
		// child enqueue returns. Stop that just-admitted child from inside the
		// turn body immediately; keep this wiring beside the dispatcher so every
		// execution context gets it. Run-set reconciliation remains the retry path.
		stopCanceledAutoDelegation: (stopInput) =>
			kernelChildStopper({
				context,
				...stopInput,
			}),
		// Workflow confirm dispatcher: dispatches a named skill workflow when the
		// operator confirms a prior `run_workflow` route. Uses the SAME internal
		// service-binding context as the auto-delegation dispatcher — the kernel is
		// a trusted internal caller here. The tediId is resolved from the skill
		// entry's own tediId when present. Org-owned baseline skills fall back to
		// the deterministic org executor so Home never advertises a workflow that
		// its confirm path cannot dispatch.
		// Fail-soft: missing SKILL_RUNTIME binding → dep omitted → turn falls
		// through to normal LLM planning.
		...(() => {
			const dispatchWorkflowConfirm = buildWorkflowConfirmDispatcher(context);
			return dispatchWorkflowConfirm
				? {
						dispatchWorkflowConfirm,
					}
				: {};
		})(),
		// Inbox-wake reconciler: finds PARENT run rows whose childRunId is in the
		// supplied child-run IDs, then reconciles their status/progress/preview
		// against current child-run evidence.
		reconcileInboxWakeRuns: (input) => reconcileInboxWakeRuns(context, input),
		// Delegation-synthesis transcript reader: injected so the wake intercept
		// can call readChildRunFullResult without importing kernel-runtime.ts
		// (which would create a cycle). Absent in tests that don't exercise synthesis.
		readChildRunFullResult: (input) => readChildRunFullResult(context, input),
		// Relay-first single-child delivery: the child's final assistant message
		// IS the return value, relayed verbatim by the wake intercept.
		readChildRunFinalAssistantMessage: (input) =>
			readChildRunFinalAssistantMessage(context, input),
		// Conversation auto-title (ChatGPT-parity sidebar labels): background task
		// dispatched by the turn body after settle. The helper is fail-soft
		// internally (guard → cheap kernelModel call → `conversation.updated`
		// event, source `kernelRuntime.autoTitle`). Durability contract with
		// `runKernelTurnWork`:
		// - `context.waitUntil` present (inline /rpc HTTP path, Hono executionCtx):
		//   register the work with waitUntil and return `void` — fire-and-forget,
		//   the settle gains zero latency.
		// - `context.waitUntil` ABSENT (the KernelDO's synthetic `turnContext()`
		//   has no execution context): RETURN the promise so the turn body awaits
		//   it. Detaching here is what dropped titles live — the DO's
		//   `ctx.waitUntil` is a lifetime no-op and the instance can be
		//   aborted/idled (version-reset `ctx.abort`) before the detached promise
		//   resumes. Awaiting is bounded: 10s LLM abort inside, never rejects
		//   past the `.catch` below.
		// Agent-in-the-loop review of a held delegation (Work approval plane).
		requesterTediId: context.tediId ?? null,
		requestDelegationAgentReview: (reviewInput) =>
			requestHomeDelegationAgentReview(context, reviewInput),
		// Same durability contract as the title sink below.
		wakeDelegationAgentReview: (wakeInput) => {
			const work = wakeHomeDelegationAgentReview(context, wakeInput).catch(
				(error) => {
					console.warn(
						"[kernelRuntime] delegation agent review wake failed; cron redrive retries",
						errorMessage(error),
					);
				},
			);
			if (context.waitUntil) {
				context.waitUntil(work);
				return;
			}
			return work;
		},
		generateConversationTitle: (titleInput) => {
			const work = generateAndPersistHomeConversationTitle(
				context,
				titleInput,
			).catch((error) => {
				console.warn(
					"[kernelRuntime] conversation auto-title background task failed",
					errorMessage(error),
				);
			});
			if (context.waitUntil) {
				context.waitUntil(work);
				return;
			}
			return work;
		},
	};
}

/**
 * Persist-first phase for a DO-initiated kernel turn (the voice DO, the
 * inbox-wake injection): `message.received` + `run.started` transcript events
 * and the durable `running` run row, via the SAME insert helpers
 * `enqueueMessage` uses — those turns are ledger-identical to HTTP turns.
 *
 * Kernel-only by construction (no delegation, no plan), mirroring
 * `enqueueMessage`'s `kernelEligible` branch shapes exactly: run.started
 * carries `status: "needs_delegation"`, the run row starts `running` with
 * `kernelRoute`/`kernelEvidence` null, and ids derive from the runId. Returns the
 * {@link KernelTurnWorkInput} for `runKernelTurnWork`.
 */
export async function startKernelTurn(
	context: BaseContext,
	input: {
		organizationId: string;
		conversationId: string;
		content: string;
		descopeUserId?: string;
		/** Set only by a caller that authenticated `descopeUserId` itself. */
		startedByPerson?: true;
		/** Idempotency key; a re-send with the same runId reuses every row. */
		runId?: string;
		metadata?: Record<string, unknown>;
		/** Ledger source marker; defaults to the HTTP path's value. */
		source?: string;
		/** Immutable authority ceiling; internal callers default to normal. */
		executionPolicy?: KernelExecutionPolicy;
	},
): Promise<KernelTurnWorkInput> {
	const createdAt = nowIso();
	const assistantAt = offsetIso(createdAt, 1);
	const completedAt = offsetIso(createdAt, 2);
	const runId = input.runId ?? crypto.randomUUID();
	const userMessageId = `${runId}:input`;
	const assistantMessageId = `${runId}:assistant`;
	const metadata = input.metadata ?? {};
	const source = input.source ?? "kernelRuntime.enqueueMessage";
	const executionPolicy = input.executionPolicy ?? "normal";
	await claimKernelExecutionPolicy(context.db, {
		runId,
		organizationId: input.organizationId,
		conversationId: input.conversationId,
		idempotencyKey: runId,
		delegatedTediId: null,
		executionPolicy,
	});
	try {
		const runtimeMetadata = {
			source,
			subject: "home",
			delegation: "none",
			childRunId: null,
			homePlanId: undefined,
			...metadata,
			executionPolicy,
		};
		const runRowMetadata = {
			source,
			contentLength: input.content.length,
			attachmentCount: 0,
			idempotencyKey: runId,
			approvalRequestId: null,
			childConversationId: null,
			childRunId: null,
			delegatedTediId: null,
			delegationWorkOrder: null,
			homePlan: null,
			homeDispatchPolicy: null,
			executionPolicy,
		};
		const priorCause = await existingRunStartedCause(context, {
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			runId,
			messageId: userMessageId,
		});
		const inputEvent = await insertKernelRuntimeEvent(context, {
			organizationId: input.organizationId,
			kind: "message.received",
			conversationId: input.conversationId,
			runId,
			messageId: userMessageId,
			payload: {
				role: "user",
				content: input.content,
				channel: "home",
				metadata,
			},
			runtimeMetadata,
			createdAt,
		});
		await insertKernelRuntimeEvent(context, {
			organizationId: input.organizationId,
			kind: "run.started",
			conversationId: input.conversationId,
			runId,
			messageId: userMessageId,
			causeEventId: priorCause === undefined ? inputEvent.id : priorCause,
			payload: {
				status: "needs_delegation",
				inputMessageId: userMessageId,
			},
			runtimeMetadata,
			createdAt,
		});
		await insertKernelRuntimeRun(context, {
			id: runId,
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			status: "running",
			inputMessageId: userMessageId,
			outputMessageId: assistantMessageId,
			childConversationId: null,
			progress: homeRunProgress({
				eventCount: 0,
				status: "running",
			}),
			metadata: {
				...runRowMetadata,
				kernelRoute: null,
				kernelEvidence: null,
			},
			runtimeMetadata,
			startedAt: createdAt,
			completedAt: null,
			createdAt,
			updatedAt: createdAt,
		});
		const governancePolicy = await readOrgGovernancePolicy(
			context,
			input.organizationId,
		);
		const sessionWriteAllowlist = await readSessionWriteAllowlist(context, {
			organizationId: input.organizationId,
			conversationId: input.conversationId,
		});
		return {
			executionPolicy,
			organizationId: input.organizationId,
			conversationId: input.conversationId,
			runId,
			userMessageId,
			assistantMessageId,
			content: input.content,
			descopeUserId: input.descopeUserId,
			...(input.descopeUserId && input.startedByPerson
				? { startedByPerson: true as const }
				: {}),
			canReadWorkItems: callerCanReadWorkItems(context),
			createdAt,
			assistantAt,
			completedAt,
			approvalRequestId: null,
			delegationWorkOrder: null,
			homePlan: null,
			runRowMetadata,
			runtimeMetadata,
			governancePolicy,
			sessionWriteAllowlist,
		};
	} catch (error) {
		await endUnstartedKernelClaim(context.db, {
			runId,
			organizationId: input.organizationId,
		});
		throw error;
	}
}
