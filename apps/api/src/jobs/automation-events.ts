/**
 * Automation-events queue consumer — the generic, tenant-agnostic dispatch
 * engine behind the `tedix-automation-events` Cloudflare Queue.
 *
 * A message IS the config (see AutomationEventSchema): it names the org, the
 * tedi, and what to dispatch — a pinned executable skill workflow or a real
 * delegated tedi turn. This module holds ZERO tenant-specific logic; a new
 * automated workflow for any tenant is a new message, not new platform code.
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
} from "../lib/safe-log-metadata";
import { createRouterClient } from "@orpc/server";
import {
	type AutomationEvent,
	AutomationEventSchema,
} from "@tedix/api-contract/schemas/automation-events";
import { getLatestReplyDraft } from "@tedix/db/queries/work-items/reply-drafts";
import { createContext } from "../rpc/orpc";
import { skillsContractRouter } from "../rpc/routers/cognitive";
import { cognitiveRuntimeContractRouter } from "../rpc/routers/cognitive-runtime";
import { buildInternalServiceBindingContext } from "../rpc/routers/kernel/runtime-shared";

/** A delayed retry redelivers after the given seconds instead of at once. */
export type AutomationMessageOutcome =
	| "ack"
	| "retry"
	| { retryDelaySeconds: number };

export const KNOWN_AUTOMATION_QUEUE_KINDS = [
	"commitment_wake",
	"commitment_wake_catchup",
	"agent_session_events",
	"mcp_telemetry_batch",
	"gateway_change_record",
	"api_key_usage",
	"request_filing",
	"workspace_summary",
	"workspace_change",
	"skill_workflow",
	"tedi_turn",
] as const;

export type KnownAutomationQueueKind =
	(typeof KNOWN_AUTOMATION_QUEUE_KINDS)[number];

export type NormalizedQueueReceivedKind =
	| KnownAutomationQueueKind
	| "unknown"
	| "missing";

const KNOWN_QUEUE_KIND_SET: ReadonlySet<string> = new Set(
	KNOWN_AUTOMATION_QUEUE_KINDS,
);

const MIXED_VERSION_KIND_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_ISSUE_SEGMENT = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;

/** Normalize `body.kind` to a bounded allowlist (`unknown` / `missing` otherwise). */
function normalizeReceivedQueueKind(
	body: unknown,
): NormalizedQueueReceivedKind {
	if (!body || typeof body !== "object" || Array.isArray(body))
		return "missing";
	if (!("kind" in body)) return "missing";
	const raw = (body as { kind?: unknown }).kind;
	if (raw === undefined || raw === null || raw === "") return "missing";
	if (typeof raw === "string" && KNOWN_QUEUE_KIND_SET.has(raw))
		return raw as KnownAutomationQueueKind;
	return "unknown";
}

function isMixedVersionUnsupportedKind(body: unknown): boolean {
	if (!body || typeof body !== "object" || Array.isArray(body)) return false;
	if (!("kind" in body)) return false;
	const raw = (body as { kind?: unknown }).kind;
	return (
		typeof raw === "string" &&
		MIXED_VERSION_KIND_PATTERN.test(raw) &&
		!KNOWN_QUEUE_KIND_SET.has(raw)
	);
}

function safeIssuePaths(
	issues: readonly { path: readonly PropertyKey[] }[],
): string[] {
	return issues.slice(0, 5).map((issue) => {
		if (issue.path.length === 0) return "(root)";
		return issue.path
			.map((segment) => {
				if (typeof segment === "number") return "[]";
				const text = String(segment);
				return SAFE_ISSUE_SEGMENT.test(text) ? text : "*";
			})
			.join(".")
			.replace(".[]", "[]");
	});
}

export interface AutomationQueueMessageMeta {
	id?: string;
	attempts?: number;
}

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

const OVERLOADED_BACKOFF_MS = [250, 1000, 3000] as const;

function isOverloaded(error: unknown): boolean {
	const { messageClass, causeChain } = safeErrorClassification(error);
	return [messageClass, ...(causeChain ?? []).map((c) => c.messageClass)].some(
		(classes) => classes?.includes("overloaded"),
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
			// An overloaded store sheds load briefly; waiting here lets the first
			// delivery succeed instead of sending the record back to the queue.
			for (let attempt = 0; ; attempt++) {
				try {
					await appendChangeRecord(organizationId, record);
					break;
				} catch (error) {
					const backoff = OVERLOADED_BACKOFF_MS[attempt];
					if (backoff === undefined || !isOverloaded(error)) throw error;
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
		} catch {
			return "retry";
		}
	}
	if (
		body &&
		typeof body === "object" &&
		"kind" in body &&
		body.kind === "mcp_telemetry_batch"
	) {
		const {
			McpTelemetryBatchQueueSchema,
			computeTelemetryBatchCorrelation,
			processMcpTelemetryBatch,
		} = await import("../services/mcp-telemetry-queue");
		const telemetry = McpTelemetryBatchQueueSchema.safeParse(body);
		if (!telemetry.success) {
			console.warn(
				JSON.stringify({
					event: "automation_events.poison_acked",
					reason: "schema_mismatch",
					receivedKind: "mcp_telemetry_batch",
					messageId,
					deliveryAttempt,
					consumerRevision,
					issueCount: telemetry.error.issues.length,
					issuePaths: safeIssuePaths(telemetry.error.issues),
				}),
			);
			return "ack";
		}
		const correlation = await computeTelemetryBatchCorrelation(
			telemetry.data.organizationId,
			telemetry.data.events.map((event) => event.id),
		);
		try {
			await processMcpTelemetryBatch(telemetry.data);
			console.log(
				JSON.stringify({
					event: "mcp_telemetry_queue.emitted",
					receivedKind: "mcp_telemetry_batch",
					organizationId: telemetry.data.organizationId,
					messageId,
					deliveryAttempt,
					consumerRevision,
					eventCount: correlation.eventCount,
					correlationId: correlation.correlationId,
					firstEventId: correlation.firstEventId,
					lastEventId: correlation.lastEventId,
				}),
			);
			return "ack";
		} catch (error) {
			console.warn(
				JSON.stringify({
					event: "mcp_telemetry_queue.retry",
					receivedKind: "mcp_telemetry_batch",
					organizationId: telemetry.data.organizationId,
					messageId,
					deliveryAttempt,
					consumerRevision,
					eventCount: correlation.eventCount,
					correlationId: correlation.correlationId,
					firstEventId: correlation.firstEventId,
					lastEventId: correlation.lastEventId,
					exception: safeExceptionTopology(error),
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
		} catch {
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
					const client = createRouterClient(skillsContractRouter, {
						context: internalContext(env, e.organizationId, opts.waitUntil),
					});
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
				const client = createRouterClient(cognitiveRuntimeContractRouter, {
					context: internalContext(env, e.organizationId, opts.waitUntil),
				});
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

/** Structural shape of a Queues consumer batch (avoids generated-type coupling). */
export interface AutomationQueueMessage {
	id?: string;
	attempts?: number;
	timestamp?: Date;
	body: unknown;
	ack: () => void;
	retry: (options?: { delaySeconds?: number }) => void;
}

async function consumeApiKeyUsage(
	env: CloudflareEnv,
	messages: readonly AutomationQueueMessage[],
) {
	const [{ ApiKeyUsageMessageSchema }, { coreDb }, { recordApiKeyUsageBatch }] =
		await Promise.all([
			import("../services/request-write-queue"),
			import("@tedix/db/core-store/scope"),
			import("@tedix/db/queries/api-keys"),
		]);
	const consumerRevision = resolveWorkerRevision(env);
	type Usage = typeof ApiKeyUsageMessageSchema._output;
	const groups = new Map<
		string,
		{ event: Usage; message: AutomationQueueMessage }[]
	>();
	for (const message of messages) {
		const parsed = ApiKeyUsageMessageSchema.safeParse(message.body);
		if (!parsed.success) {
			console.warn(
				JSON.stringify({
					event: "automation_events.poison_acked",
					reason: "schema_mismatch",
					receivedKind: "api_key_usage",
					messageId: message.id,
					deliveryAttempt: message.attempts,
					consumerRevision,
					issuePaths: safeIssuePaths(parsed.error.issues),
				}),
			);
			message.ack();
			continue;
		}
		const { key } = parsed.data;
		const groupId = JSON.stringify([key.organizationId, key.id]);
		const item = { event: parsed.data, message };
		const group = groups.get(groupId);
		if (group) group.push(item);
		else groups.set(groupId, [item]);
	}
	await Promise.all(
		[...groups.values()].map(async (group) => {
			const delivery = { consumerRevision, eventCount: group.length };
			try {
				await recordApiKeyUsageBatch(
					coreDb(env),
					group[0]!.event.key,
					group.map(({ event }) => event),
				);
				console.log(
					JSON.stringify({
						event: "api_key_usage_queue.processed",
						...delivery,
					}),
				);
				for (const { message } of group) message.ack();
			} catch (error) {
				console.warn(
					JSON.stringify({
						event: "api_key_usage_queue.retry",
						...delivery,
						messageIds: group.map(({ message }) => message.id),
						exception: safeExceptionTopology(error),
					}),
				);
				for (const { message } of group) message.retry();
			}
		}),
	);
}

/**
 * Consume one batch: settle each message independently (no batch-wide retry).
 * Messages dispatch concurrently: a tedi_turn dispatch waits for the runtime
 * to admit the turn (seconds on a cold tedi), and in series a batch of delayed
 * reply-draft fallbacks started each one that much later than the last.
 */
export async function consumeAutomationEvents(
	env: CloudflareEnv,
	messages: readonly AutomationQueueMessage[],
	opts: { waitUntil?: (p: Promise<unknown>) => void } = {},
	deps: AutomationEventDeps = {},
): Promise<void> {
	const settle = async (message: AutomationQueueMessage) => {
		const outcome = await handleAutomationEventMessage(
			env,
			message.body,
			{
				...opts,
				message: { id: message.id, attempts: message.attempts },
			},
			deps,
		);
		if (outcome === "ack") message.ack();
		else if (outcome === "retry") message.retry();
		else message.retry({ delaySeconds: outcome.retryDelaySeconds });
	};
	// Let a preceding wake's ingress receipt become visible before checking
	// whether the next commitment for that session must wait. Other work stays concurrent.
	let commitmentTail = Promise.resolve();
	// One organization's change records go to one store; sending a batch of
	// them at once overloads it, so each organization's appends run in order.
	const changeRecordTails = new Map<string, Promise<void>>();
	const usage: AutomationQueueMessage[] = [];
	const other = messages.map((message) => {
		const body = message.body;
		const kind = normalizeReceivedQueueKind(body);
		if (kind === "api_key_usage") {
			usage.push(message);
			return;
		}
		if (kind === "gateway_change_record") {
			const organizationId = (body as { organizationId?: unknown })
				.organizationId;
			if (typeof organizationId !== "string") return settle(message);
			const tail = (
				changeRecordTails.get(organizationId) ?? Promise.resolve()
			).then(() => settle(message));
			changeRecordTails.set(organizationId, tail);
			return tail;
		}
		if (
			body &&
			typeof body === "object" &&
			"kind" in body &&
			body.kind === "commitment_wake"
		) {
			commitmentTail = commitmentTail.then(() => settle(message));
			return commitmentTail;
		}
		return settle(message);
	});
	await Promise.all([
		...other,
		...(usage.length ? [consumeApiKeyUsage(env, usage)] : []),
	]);
}
