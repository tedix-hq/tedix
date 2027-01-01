import { stepMarks } from "../../../lib/step-marks";
import { findHomeTurnForKernelRun } from "@tedix/db/queries/os-workspaces/workspaces";
import { ensureWorkspaceTediRole } from "../../../services/os-workspace-tedi-role";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";
import { withoutBillingFigureText } from "@tedix/api-contract/utils/work-billing-figures";
import { listRecentWorkItemComments } from "@tedix/db/queries/work-items/comments";
import { listKernelRuntimeEvents } from "@tedix/db/queries/kernel-runtime-events/reads";
import type { KernelRuntimeRun } from "@tedix/db/queries/kernel-runtime-runs";
import {
	getKernelRuntimeRun,
	kernelConversationStartedInKeepWindow,
} from "@tedix/db/queries/kernel-run-reads";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { EnqueueHomeMessageInput } from "@tedix/api-contract/schemas/kernel-runtime";
import { createRouterClient } from "@orpc/server";
import { resolveDelegationWorkContext } from "../kernel/delegation-work-context";
import { homeAttachmentContent } from "../kernel/attachment-content";
import { buildInternalServiceBindingContext } from "../kernel/internal-service-binding-context";
import {
	delegationSessionKey,
	errorMessage,
	nonNullRecord,
} from "../kernel/runtime-shared";
import { registerCanceledParentChildStopper } from "../kernel/run-store-child-stop";
import { cognitiveRuntimeContractRouter } from "../cognitive-runtime";
import { requireOrgId } from "../../org-scope";
import type { BaseContext } from "../../orpc";
import type { KernelDO } from "../../../kernel/kernel-do";
import { resolveHomeAttachments } from "./attachment-storage";
import { readPayloadAttachments } from "../cognitive-runtime/runtime-event-cursors";
import { controlHomeRunSteering } from "./run-steering";
import { optionalString } from "@tedix/worker-kit/text";

// Bounded-recovery ceiling: at most this many operator-gated retry dispatches per
// blocked delegation Work Item (the governed-loop max-turn cap). The Nth+1
// retry is a hard terminal reject.
export const MAX_DELEGATION_RETRIES = 3;

export type KernelDelegateRunnerInput = {
	context: BaseContext;
	childRunId: string;
	restartTask?: boolean;
	content: string;
	priorContext?: string;
	delegateToTediId: string;
	attachments?: EnqueueHomeMessageInput["attachments"];
	metadata: Record<string, unknown>;
	/**
	 * True only when a signed-in person picked this tedi in the chat. It is the
	 * one source of the `pickedByPerson` flag the tedi's turn receives.
	 */
	pickedByPerson?: boolean;
	/**
	 * The model the person's chat shows for this message, already checked
	 * against what this tedi may use. Used only with `pickedByPerson`.
	 */
	chatModelRef?: string;
	/**
	 * A notice about a run that a picked tedi started from this chat. It goes
	 * into the conversation's tedi session, so the tedi's history holds it, but
	 * it is not the person's message and never sets `pickedByPerson`.
	 */
	conversationNotice?: boolean;
};

/**
 * Sets `pickedByPerson`, and the model that turn runs on, on a delegation's
 * metadata from the caller's own arguments and from nothing else. Metadata
 * can carry values a request or a stored run supplied, so a flag or a model
 * that arrived inside it is always dropped.
 */
export function delegationMetadataForPick(
	metadata: Record<string, unknown>,
	pickedByPerson: boolean | undefined,
	chatModelRef?: string,
): Record<string, unknown> {
	const { pickedByPerson: _supplied, turnModel: _model, ...rest } = metadata;
	if (pickedByPerson !== true) return rest;
	return {
		...rest,
		pickedByPerson: true,
		...(chatModelRef ? { turnModel: { modelRef: chatModelRef } } : {}),
	};
}

/**
 * The tedi's runtime session for a delegation. A tedi a person picked in the
 * chat keeps one session per Home conversation, so each new message continues
 * the same tedi conversation: it sees the person's earlier messages, its own
 * replies and its tool results. The session lives inside that tedi, so two
 * tedis picked in one chat never share it. The conversation id is hashed
 * because it is free text and the runtime folds unusual characters together.
 * Chat retries, approval resumes and run notices continue that same session.
 * A task restart gets its own session so it does not replay the old attempt.
 */
export async function delegationSessionKeyForDispatch(input: {
	childRunId: string;
	restartTask?: boolean;
	pickedByPerson: boolean | undefined;
	conversationNotice?: boolean;
	homeConversationId: unknown;
}): Promise<string> {
	const chat = optionalString(input.homeConversationId);
	const inConversation =
		input.pickedByPerson === true || input.conversationNotice === true;
	if (input.restartTask || !inConversation || !chat)
		return delegationSessionKey(input.childRunId);
	return `agent:main:chat-${(await sha256Hex(chat)).slice(0, 32)}`;
}

export type KernelDelegateRunnerOutput = {
	childRunId: string;
	childConversationId?: string;
	error?: string;
	/** Machine-readable failure reason when status=failed. `runtime_unavailable`
	 * means preflight determined the runtime is unreachable — dispatch was never
	 * attempted and the same target should not be re-enqueued. */
	reason?: "dispatch_failed" | "runtime_unavailable";
	status: "queued" | "failed";
};

export type KernelDelegateRunner = (
	input: KernelDelegateRunnerInput,
) => Promise<KernelDelegateRunnerOutput>;

function homeAttachmentOwner(run: KernelRuntimeRun): string | undefined {
	const redriveInput = nonNullRecord(nonNullRecord(run.metadata)?.redriveInput);
	const descopeUserId = optionalString(redriveInput?.descopeUserId);
	if (descopeUserId) return `user:${descopeUserId}`;
	const externalAgentPrincipalId = optionalString(
		redriveInput?.externalAgentPrincipalId,
	);
	return externalAgentPrincipalId
		? `external-agent:${externalAgentPrincipalId}`
		: undefined;
}

export async function prepareDelegatedHomeAttachmentHandoff(input: {
	db: BaseContext["db"];
	bucket: R2Bucket;
	organizationId: string;
	homeRunId?: string;
	content: string;
	attachments?: HomeMessage["attachments"];
}): Promise<{
	content: string;
	attachments: HomeMessage["attachments"];
	sourceRunId?: string;
}> {
	let attachments = input.attachments?.length ? input.attachments : undefined;
	let sourceRunId = attachments?.length ? input.homeRunId : undefined;
	const parent = input.homeRunId
		? await getKernelRuntimeRun(input.db, {
				id: input.homeRunId,
				organizationId: input.organizationId,
			})
		: undefined;

	if (!attachments?.length && parent) {
		attachments = readPayloadAttachments(
			nonNullRecord(nonNullRecord(parent.metadata)?.redriveInput),
		);
		if (attachments?.length) sourceRunId = parent.id;
	}

	if (!attachments?.length && parent) {
		const owner = homeAttachmentOwner(parent);
		if (owner) {
			const events = await listKernelRuntimeEvents(input.db, {
				mainOnly: await kernelConversationStartedInKeepWindow(input.db, {
					organizationId: input.organizationId,
					conversationId: parent.conversationId,
				}),
				recentPageFromMain: true,
				organizationId: input.organizationId,
				conversationId: parent.conversationId,
				kind: "message.received",
				order: "desc",
				limit: 20,
			});
			for (const event of events) {
				const candidate = readPayloadAttachments(nonNullRecord(event.payload));
				if (!candidate?.length || !event.runId) continue;
				const source = await getKernelRuntimeRun(input.db, {
					id: event.runId,
					organizationId: input.organizationId,
				});
				if (
					source?.conversationId !== parent.conversationId ||
					homeAttachmentOwner(source) !== owner
				)
					continue;
				attachments = candidate;
				sourceRunId = source.id;
				break;
			}
		}
	}

	const resolved = await resolveHomeAttachments(
		input.bucket,
		input.organizationId,
		attachments,
	);
	const all = resolved ?? [];
	const forwarded = all.filter((attachment) => attachment.type !== "file");
	return {
		content: homeAttachmentContent(input.content, all).text,
		attachments: forwarded.length ? forwarded : undefined,
		...(sourceRunId ? { sourceRunId } : {}),
	};
}

const defaultKernelDelegateRunner: KernelDelegateRunner = async ({
	context,
	childRunId,
	restartTask,
	content,
	delegateToTediId,
	attachments,
	metadata: suppliedMetadata,
	priorContext,
	pickedByPerson,
	chatModelRef,
	conversationNotice,
}) => {
	// Time and database calls per step.
	const { steps, mark: markStep } = stepMarks();
	let metadata = delegationMetadataForPick(
		suppliedMetadata,
		pickedByPerson,
		chatModelRef,
	);
	const organizationId = requireOrgId(context);
	// Keep delayed dispatches and same-owner follow-ups attached to the exact
	// Home source run rather than exposing a private attachment reader.
	const homeRunId = optionalString(metadata.homeRunId);
	if (homeRunId) {
		const turn = await findHomeTurnForKernelRun(context.db, {
			organizationId,
			runId: homeRunId,
		});
		if (turn?.workspaceId)
			await ensureWorkspaceTediRole(context, {
				organizationId,
				workspaceId: turn.workspaceId,
				tediId: delegateToTediId,
				note: "Workspace delegation",
			});
	}
	markStep("workspaceRole");
	const order = nonNullRecord(metadata.delegationWorkOrder);
	const originalTargets = await resolveDelegationWorkContext(
		typeof order?.sourceContent === "string" ? order.sourceContent : content,
		async (prefix) => {
			const page = await listWorkItemsPage(context.db, {
				orgId: organizationId,
				idPrefix: prefix,
				limit: 10,
			});
			return Promise.all(
				page.data.map(
					async ({ id, title, description, acceptanceContract }) => ({
						id,
						title,
						description: description?.slice(0, 4000) ?? null,
						acceptanceContract,
						...(page.total === 1
							? {
									comments: (
										await listRecentWorkItemComments(context.db, {
											orgId: organizationId,
											workItemId: id,
											limit: 10,
										})
									)
										.reverse()
										.map((comment) => ({
											id: comment.id,
											// An agent reads this; its answer can be shared.
											body: withoutBillingFigureText(comment.body).slice(
												0,
												2000,
											),
											truncated: comment.body.length > 2000,
										})),
								}
							: {}),
					}),
				),
			);
		},
	);
	markStep("workContext");
	if (originalTargets.length) {
		metadata = { ...metadata, originalTargetWorkItems: originalTargets };
	}
	const attachmentHandoff = await prepareDelegatedHomeAttachmentHandoff({
		db: context.db,
		bucket: context.env.TEDI_R2_BUCKET,
		organizationId,
		homeRunId,
		content,
		attachments,
	});
	markStep("attachments");
	const client = createRouterClient(cognitiveRuntimeContractRouter, {
		context,
	});
	const result = await client.enqueueMessage({
		tediId: delegateToTediId,
		content: priorContext
			? `${priorContext}\n\nCurrent request:\n${attachmentHandoff.content}`
			: attachmentHandoff.content,
		conversationId: await delegationSessionKeyForDispatch({
			childRunId,
			restartTask,
			pickedByPerson,
			conversationNotice,
			homeConversationId: metadata.homeConversationId,
		}),
		idempotencyKey: childRunId,
		attachments: attachmentHandoff.attachments,
		// Home supervises every delegation via run-set reconciliation (terminal
		// events), never the inline reply — so dispatch async. For an isolate
		// target this makes the body accept + queue the turn, lifting the inject
		// HTTP-timeout cap that false-failed a cold child's first turn. The
		// async flag keeps every delegated turn on the
		// same supervised path.
		// Delegation-depth propagation: each delegate hop increments the
		// chain depth carried on run metadata, so a child that itself delegates
		// inherits parent+1. `decideDelegationDispatch` refuses a dispatch once
		// this reaches MAX_DELEGATION_DEPTH (decisions/agentic-kernel-architecture.md).
		metadata: {
			...metadata,
			...(attachmentHandoff.sourceRunId
				? { homeAttachmentSourceRunId: attachmentHandoff.sourceRunId }
				: {}),
			dispatchMode: "async",
			delegationDepth:
				(typeof (
					metadata as
						| {
								delegationDepth?: unknown;
						  }
						| undefined
				)?.delegationDepth === "number"
					? (
							metadata as {
								delegationDepth: number;
							}
						).delegationDepth
					: 0) + 1,
		},
	});
	markStep("enqueued");
	console.info({ event: "kernel.delegate_runner.steps", ...steps });
	return {
		childRunId: result.runId ?? childRunId,
		childConversationId: result.conversationId,
		error: result.error,
		reason: result.reason,
		status: result.status,
	};
};

export let kernelDelegateRunner = defaultKernelDelegateRunner;

/** Uniform outcome shape for a forwarded child control action (steer/stop). */
export type KernelChildControlResult = {
	/** True when the kernel actually issued the forward to the child runtime. */
	attempted: boolean;
	/** `skipped` when there was no live child to forward to. */
	outcome: "succeeded" | "failed" | "skipped";
	error?: string;
	/** Runtime-assigned run id for a steer inject (the new child turn). */
	childInjectRunId?: string;
};

export const childControlSkipped: KernelChildControlResult = {
	attempted: false,
	outcome: "skipped",
};

export type KernelChildSteerForwarder = (input: {
	context: BaseContext;
	organizationId: string;
	delegatedTediId: string;
	childRunId: string;
	childConversationId: string | null;
	workItemId?: string;
	instruction: string;
	homeRunId: string;
	steeredAt: string;
	steeringId?: string;
}) => Promise<KernelChildControlResult>;

const defaultKernelChildSteerForwarder: KernelChildSteerForwarder = async (
	input,
) => {
	try {
		await controlHomeRunSteering(
			input.context,
			{
				id: input.homeRunId,
				organizationId: input.organizationId,
				conversationId: "",
				childRunId: input.childRunId,
				childConversationId: input.childConversationId,
				delegatedTediId: input.delegatedTediId,
			},
			{
				action: "enqueue",
				id:
					input.steeringId ??
					`${input.homeRunId}:steer:${Date.parse(input.steeredAt)}`,
				content: input.instruction,
			},
		);
		return {
			attempted: true,
			outcome: "succeeded",
		};
	} catch (error) {
		return {
			attempted: true,
			outcome: "failed",
			error: errorMessage(error),
		};
	}
};

export let kernelChildSteerForwarder = defaultKernelChildSteerForwarder;

export type KernelChildStopper = (input: {
	context: BaseContext;
	organizationId: string;
	delegatedTediId: string;
	childRunId: string;
	childConversationId: string | null;
	reason?: string;
}) => Promise<KernelChildControlResult>;

/**
 * Cascade a parent-run cancel to its delegated child via the canonical
 * child-stop RPC (`cognitiveRuntime.stopRun` → `stopRuntimeRun`, the same path
 * Tedix OS uses to stop a tedi run). Never throws — a child-side failure (already
 * terminal, runtime reconnecting, not found) is captured as `outcome: "failed"`
 * so the parent cancel stays intact (fail-safe).
 */

const defaultKernelChildStopper: KernelChildStopper = async (input) => {
	const internalContext = buildInternalServiceBindingContext(
		input.context,
		input.organizationId,
	);
	const client = createRouterClient(cognitiveRuntimeContractRouter, {
		context: internalContext,
	});
	try {
		await client.stopRun({
			tediId: input.delegatedTediId,
			runId: input.childRunId,
			conversationId: input.childConversationId ?? undefined,
			reason: input.reason ?? "Parent Home run canceled by operator",
		});
		return {
			attempted: true,
			outcome: "succeeded",
		};
	} catch (error) {
		return {
			attempted: true,
			outcome: "failed",
			error: errorMessage(error),
		};
	}
};

export let kernelChildStopper = defaultKernelChildStopper;

export type KernelDoTurnCanceler = (input: {
	context: BaseContext;
	organizationId: string;
	runId: string;
}) => Promise<boolean>;

/**
 * Best-effort DO-side abort of an in-flight kernel turn's LLM pass
 * (docs/engineering/cognition/kernel-execution-model.md "Operator cancel"). Called from
 * `cancelKernelRunCore` AFTER the run row is durably marked `canceled` — this
 * only stops the wasted token burn; the actual cancel SETTLE is owned by the
 * existing `turn-work.ts` pre-materialize cancel gate, which reads the
 * already-`canceled` run row regardless of whether this RPC ever reaches the
 * DO or finds a live controller there (`KernelDOv4.cancelTurn`). Resolves the
 * same binding + DO id the enqueue path uses (`kernel.idFromName(organizationId)`)
 * so it targets the SAME org-scoped DO instance the turn is running on.
 *
 * Never throws: a missing binding, an `idFromName`/`get` throw, or a DO RPC
 * failure all resolve to `false` — `cancelKernelRunCore` must never fail the
 * cancel over this (the run is already durably canceled by the time this runs).
 */

const defaultKernelDoTurnCanceler: KernelDoTurnCanceler = async (input) => {
	try {
		const kernel = (
			input.context.env as {
				KERNEL?: DurableObjectNamespace<KernelDO>;
			}
		).KERNEL;
		if (!kernel) return false;
		const stub = durableObjectStubByName(
			kernel,
			input.context.env,
			input.organizationId,
		);
		return await stub.cancelTurn(input.runId);
	} catch (error) {
		console.warn(
			"[kernelRuntime] DO cancelTurn best-effort call failed (cancel is already durable)",
			errorMessage(error),
		);
		return false;
	}
};

export let kernelDoTurnCanceler = defaultKernelDoTurnCanceler;

// Post-cancel child reconcile seam (the child-stop helper must not import this module):
// the run-set reconcile stops a delegated child that slipped through the
// cancel race using the SAME canonical child-stop RPC as cancelKernelRunCore.
// Reads the CURRENT `kernelChildStopper` at call time so the
// `setChildStopperForTest` hook applies to the reconcile path too.
registerCanceledParentChildStopper((context, input) =>
	kernelChildStopper({
		context,
		...input,
	}),
);

/** @internal */
export const delegationRunnerTestHooks = {
	setDelegateRunnerForTest(runner: KernelDelegateRunner | null) {
		kernelDelegateRunner = runner ?? defaultKernelDelegateRunner;
	},
	setChildSteerForwarderForTest(forwarder: KernelChildSteerForwarder | null) {
		kernelChildSteerForwarder = forwarder ?? defaultKernelChildSteerForwarder;
	},
	setChildStopperForTest(stopper: KernelChildStopper | null) {
		kernelChildStopper = stopper ?? defaultKernelChildStopper;
	},
	setDoTurnCancelerForTest(canceler: KernelDoTurnCanceler | null) {
		kernelDoTurnCanceler = canceler ?? defaultKernelDoTurnCanceler;
	},
};
