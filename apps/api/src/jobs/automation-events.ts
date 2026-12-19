import {
	resolveWorkerRevision,
	safeErrorClassification,
	safeExceptionTopology,
	safeIssuePaths,
} from "../lib/safe-log-metadata";
import {
	type AutomationEventDeps,
	handleAutomationEventMessage,
} from "./automation-event-dispatch";
import {
	type AutomationQueueMessage,
	normalizeReceivedQueueKind,
} from "./automation-queue-types";

async function consumeApiKeyUsage(
	env: CloudflareEnv,
	messages: readonly AutomationQueueMessage[],
) {
	const [{ ApiKeyUsageMessageSchema }, { coreDb }, { recordApiKeyUsageBatch }] =
		await Promise.all([
			import("../services/request-write-queue"),
			import("@tedix/db/core-store/scope"),
			import("@tedix/db/queries/api-keys/usage"),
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
		).catch((error: unknown) => {
			console.warn(
				JSON.stringify({
					event: "automation_events.retry",
					receivedKind: normalizeReceivedQueueKind(message.body),
					messageId: message.id,
					deliveryAttempt: message.attempts,
					exception: safeExceptionTopology(error),
					...safeErrorClassification(error),
				}),
			);
			return "retry" as const;
		});
		if (outcome === "ack") message.ack();
		else message.retry();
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
			const tail = (changeRecordTails.get(organizationId) ?? Promise.resolve())
				.catch(() => {})
				.then(() => settle(message));
			changeRecordTails.set(organizationId, tail);
			return tail;
		}
		if (
			body &&
			typeof body === "object" &&
			"kind" in body &&
			body.kind === "commitment_wake"
		) {
			commitmentTail = commitmentTail
				.catch(() => {})
				.then(() => settle(message));
			return commitmentTail;
		}
		return settle(message);
	});
	await Promise.all([
		...other,
		...(usage.length ? [consumeApiKeyUsage(env, usage)] : []),
	]);
}
