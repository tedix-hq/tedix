/**
 * Single-message dispatch for the automation queue and direct reply drafts.
 *
 * Delivery semantics:
 * - Malformed/poison messages are ACKed (never retried) with a warn — a
 *   message that cannot parse today cannot parse on redelivery either.
 * - `tedi_turn` dispatch is exactly-once per `idempotencyKey` (rides the
 *   chat_dispatch_idempotency ledger inside enqueueMessage).
 * - `skill_workflow` admission is idempotent on the event's org-scoped key.
 *   Redelivery resolves to the same pinned run before the Workflow engine is
 *   invoked again. The key also remains in params for tenant-level
 *   deliverable/provider idempotency; admission dedupe does not make external
 *   effects exactly once.
 */

import {
	resolveWorkerRevision,
	safeErrorClassification,
	safeExceptionTopology,
	safeIssuePaths,
} from "../lib/safe-log-metadata";
import { createRouterClient } from "@orpc/server";
import {
	type AutomationEvent,
	AutomationEventSchema,
} from "@tedix/api-contract/schemas/automation-events";
import { getLatestReplyDraft } from "@tedix/db/queries/work-items/reply-draft-reads";
import { createContext } from "../rpc/orpc";
import { buildInternalServiceBindingContext } from "../rpc/routers/kernel/internal-service-binding-context";
import {
	type AutomationMessageOutcome,
	type AutomationQueueMessageMeta,
	isMixedVersionUnsupportedKind,
	normalizeReceivedQueueKind,
} from "./automation-queue-types";

export interface AutomationEventDeps {
	fileRequests?: (owner: {
		organizationId: string;
		userId: string;
		ownerSubject: string;
	}) => Promise<void>;
	/** Injectable dispatchers for unit tests. Defaults hit the real routers. */
	runSkillWorkflow?: (
		event: Extract<AutomationEvent, { kind: "skill_workflow" }>,
	) => Promise<{ status: string }>;
	enqueueTediTurn?: (
		event: Extract<AutomationEvent, { kind: "tedi_turn" }>,
	) => Promise<{ status: string }>;
	/** Whether a Work Interaction already has a reply draft. */
	hasReplyDraft?: (
		organizationId: string,
		interactionId: string,
	) => Promise<boolean>;
	/** Wait between store attempts; tests pass an instant one. */
	sleep?: (ms: number) => Promise<void>;
}

const STORE_BACKOFF_MS = [250, 1000, 3000] as const;

// The store sheds load, or restarts when its Worker is deployed; both clear
// within seconds, and appending the same record id twice stores it once.
const TRANSIENT_STORE_CLASSES = [
	"overloaded",
	"reset because its code was updated",
];

function isTransientStoreFailure(error: unknown): boolean {
	const { messageClass, causeChain } = safeErrorClassification(error);
	return [messageClass, ...(causeChain ?? []).map((c) => c.messageClass)].some(
		(classes) =>
			classes?.some((phrase) => TRANSIENT_STORE_CLASSES.includes(phrase)),
	);
}

/** Canonical queue-event → skill-workflow admission mapping. */
export function buildAutomationSkillWorkflowInput(
	event: Extract<AutomationEvent, { kind: "skill_workflow" }>,
) {
	return {
		skillId: event.skillId,
		...(event.expectedSkillRevision === undefined
			? {}
			: { expectedSkillRevision: event.expectedSkillRevision }),
		slug: event.slug,
		tediId: event.tediId,
		// Top-level admission identity: runtime derives a deterministic opaque
		// run UUID from org + skill + tedi + this key. Keeping the same key in
		// params gives tenant code a separate downstream deliverable identity.
		idempotencyKey: event.idempotencyKey,
		params: {
			...event.params,
			automationIdempotencyKey: event.idempotencyKey,
		},
	};
}

function internalContext(
	env: CloudflareEnv,
	organizationId: string,
	waitUntil?: (p: Promise<unknown>) => void,
) {
	const base = createContext(
		new Request("https://api/internal/queue/automation-events"),
		env,
		waitUntil,
	);
	return buildInternalServiceBindingContext(base, organizationId);
}

/**
 * Handle one queue message body. Returns "ack" when the message is settled
 * (dispatched, or poison), "retry" on a transient dispatch failure.
 */
export async function handleAutomationEventMessage(
	env: CloudflareEnv,
	body: unknown,
	opts: {
		waitUntil?: (p: Promise<unknown>) => void;
		message?: AutomationQueueMessageMeta;
	} = {},
	deps: AutomationEventDeps = {},
): Promise<AutomationMessageOutcome> {
	const messageId = opts.message?.id ?? null;
	const deliveryAttempt = opts.message?.attempts ?? null;
	const consumerRevision = resolveWorkerRevision(env);

	if (normalizeReceivedQueueKind(body) === "gateway_change_record") {
		const { GatewayChangeRecordMessageSchema } =
			await import("../services/request-write-queue");
		const parsed = GatewayChangeRecordMessageSchema.safeParse(body);
		const receivedKind = "gateway_change_record";
		const delivery = {
			receivedKind,
			messageId,
			deliveryAttempt,
			consumerRevision,
		};
		if (!parsed.success) {
			console.warn(
				JSON.stringify({
					event: "automation_events.poison_acked",
					reason: "schema_mismatch",
					...delivery,
					issuePaths: safeIssuePaths(parsed.error.issues),
				}),
			);
			return "ack";
		}
		const { organizationId, record } = parsed.data;
		const storageDelivery = { ...delivery, changeRecordId: record.id };
		try {
			const { appendChangeRecord } =
				await import("../services/organization-log");
			const sleep =
				deps.sleep ??
				((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
			// A briefly unavailable store is waited out here so the first
			// delivery succeeds instead of sending the record back to the queue.
			for (let attempt = 0; ; attempt++) {
				try {
					await appendChangeRecord(organizationId, record);
					break;
				} catch (error) {
					const backoff = STORE_BACKOFF_MS[attempt];
					if (backoff === undefined || !isTransientStoreFailure(error))
						throw error;
					await sleep(backoff);
				}
			}
			console.log(
				JSON.stringify({
					event: "gateway_change_record_queue.stored",
					...storageDelivery,
				}),
			);
			return "ack";
		} catch (error) {
			console.warn(
				JSON.stringify({
					event: "gateway_change_record_queue.retry",
					...storageDelivery,
					exception: safeExceptionTopology(error),
					...safeErrorClassification(error),
				}),
			);
			return "retry";
		}
	}

	if (
		body &&
		typeof body === "object" &&
		"kind" in body &&
		(body.kind === "commitment_wake" || body.kind === "commitment_wake_catchup")
	) {
		const { handleCommitmentWakeMessage } =
			await import("../services/commitment-wake-queue");
		return handleCommitmentWakeMessage(env, body);
	}
	if (
		body &&
		typeof body === "object" &&
		"kind" in body &&
		body.kind === "agent_session_events"
	) {
		const { AgentSessionEventQueueSchema, processAgentSessionEventQueue } =
			await import("../services/agent-session-event-queue");
		const parsed = AgentSessionEventQueueSchema.safeParse(body);
		if (!parsed.success) {
			console.warn(
				JSON.stringify({
					event: "automation_events.poison_acked",
					reason: "schema_mismatch",
					receivedKind: "agent_session_events",
					messageId,
					deliveryAttempt,
					consumerRevision,
					issueCount: parsed.error.issues.length,
					issuePaths: safeIssuePaths(parsed.error.issues),
				}),
			);
			return "ack";
		}
		try {
			await processAgentSessionEventQueue(env, parsed.data);
			return "ack";
		} catch (err) {
			console.warn(
				JSON.stringify({
					event: "automation_events.retry",
					receivedKind: "agent_session_events",
					reason: "dispatch_threw",
					messageId,
					deliveryAttempt,
					consumerRevision,
					exception: safeExceptionTopology(err),
				}),
			);
			return "retry";
		}
	}
	if (
		body &&
		typeof body === "object" &&
		"kind" in body &&
		body.kind === "request_filing"
	) {
		const { RequestFilingQueueSchema, processRequestFilingQueue } =
			await import("../services/request-filing-queue");
		const filing = RequestFilingQueueSchema.safeParse(body);
		if (!filing.success) {
			console.warn(
				JSON.stringify({
					event: "automation_events.poison_acked",
					reason: "schema_mismatch",
					receivedKind: "request_filing",
					messageId,
					deliveryAttempt,
					consumerRevision,
					issueCount: filing.error.issues.length,
					issuePaths: safeIssuePaths(filing.error.issues),
				}),
			);
			return "ack";
		}
		try {
			await (
				deps.fileRequests ?? ((owner) => processRequestFilingQueue(env, owner))
			)(filing.data);
			return "ack";
		} catch (err) {
			console.warn(
				JSON.stringify({
					event: "automation_events.retry",
					receivedKind: "request_filing",
					reason: "dispatch_threw",
					messageId,
					deliveryAttempt,
					consumerRevision,
					exception: safeExceptionTopology(err),
				}),
			);
			return "retry";
		}
	}
	if (
		body &&
		typeof body === "object" &&
		"kind" in body &&
		body.kind === "workspace_summary"
	) {
		const { handleWorkspaceSummaryMessage } =
			await import("../services/workspace-summaries");
		return handleWorkspaceSummaryMessage(env, body);
	}
	if (
		body &&
		typeof body === "object" &&
		"kind" in body &&
		body.kind === "workspace_change"
	) {
		const { handleWorkspaceChangeMessage } =
			await import("../services/workspace-feed");
		return handleWorkspaceChangeMessage(env, body);
	}
	const parsed = AutomationEventSchema.safeParse(body);
	if (!parsed.success) {
		const receivedKind = normalizeReceivedQueueKind(body);
		if (isMixedVersionUnsupportedKind(body)) {
			console.warn(
				JSON.stringify({
					event: "automation_events.unsupported_kind",
					reason: "unsupported_kind",
					receivedKind,
					messageId,
					deliveryAttempt,
					consumerRevision,
				}),
			);
			return "ack";
		}
		const reason =
			receivedKind === "skill_workflow" || receivedKind === "tedi_turn"
				? "schema_mismatch"
				: "malformed_poison";
		console.warn(
			JSON.stringify({
				event: "automation_events.poison_acked",
				reason,
				receivedKind,
				messageId,
				deliveryAttempt,
				consumerRevision,
				issueCount: parsed.error.issues.length,
				issuePaths: safeIssuePaths(parsed.error.issues),
			}),
		);
		return "ack";
	}
	const event = parsed.data;

	try {
		if (event.kind === "skill_workflow") {
			const run =
				deps.runSkillWorkflow ??
				(async (e) => {
					const { skillsRunWorkflow } =
						await import("../rpc/routers/cognitive-skill-runs/run-start");
					const client = createRouterClient(
						{ runWorkflow: skillsRunWorkflow },
						{ context: internalContext(env, e.organizationId, opts.waitUntil) },
					);
					return client.runWorkflow(buildAutomationSkillWorkflowInput(e));
				});
			const result = await run(event);
			console.log(
				JSON.stringify({
					event: "automation_events.dispatched",
					receivedKind: event.kind,
					idempotencyKey: event.idempotencyKey,
					status: result.status,
					messageId,
					deliveryAttempt,
					consumerRevision,
				}),
			);
			return "ack";
		}

		if (event.skipIfReplyDraftFor) {
			const hasReplyDraft =
				deps.hasReplyDraft ??
				(async (organizationId, interactionId) =>
					(await getLatestReplyDraft(internalContext(env, organizationId).db, {
						orgId: organizationId,
						interactionId,
					})) !== null);
			if (
				await hasReplyDraft(event.organizationId, event.skipIfReplyDraftFor)
			) {
				console.log(
					JSON.stringify({
						event: "automation_events.skipped",
						receivedKind: event.kind,
						idempotencyKey: event.idempotencyKey,
						reason: "reply_already_drafted",
						messageId,
						deliveryAttempt,
						consumerRevision,
					}),
				);
				return "ack";
			}
		}

		const enqueue =
			deps.enqueueTediTurn ??
			(async (e) => {
				const { enqueueMessageRoute } =
					await import("../rpc/routers/cognitive-runtime/enqueue-message");
				const client = createRouterClient(
					{ enqueueMessage: enqueueMessageRoute },
					{ context: internalContext(env, e.organizationId, opts.waitUntil) },
				);
				return client.enqueueMessage({
					tediId: e.tediId,
					conversationId: e.conversationId,
					content: e.content,
					idempotencyKey: e.idempotencyKey,
					metadata: {
						source: e.source ?? "automation-queue",
						dispatchMode: "async",
						...(e.turnModel ? { turnModel: e.turnModel } : {}),
					},
				});
			});
		const result = await enqueue(event);
		if (result.status === "failed") {
			console.warn(
				JSON.stringify({
					event: "automation_events.retry",
					receivedKind: event.kind,
					idempotencyKey: event.idempotencyKey,
					reason: "dispatch_failed",
					messageId,
					deliveryAttempt,
					consumerRevision,
				}),
			);
			return "retry";
		}
		console.log(
			JSON.stringify({
				event: "automation_events.dispatched",
				receivedKind: event.kind,
				idempotencyKey: event.idempotencyKey,
				messageId,
				deliveryAttempt,
				consumerRevision,
			}),
		);
		return "ack";
	} catch (err) {
		console.warn(
			JSON.stringify({
				event: "automation_events.retry",
				receivedKind: event.kind,
				idempotencyKey: event.idempotencyKey,
				reason: "dispatch_threw",
				messageId,
				deliveryAttempt,
				consumerRevision,
				exception: safeExceptionTopology(err),
			}),
		);
		return "retry";
	}
}
