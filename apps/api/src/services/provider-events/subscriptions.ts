import { githubWebhookAdapter } from "./signed-webhook";
import { createRouterClient } from "@orpc/server";
import type { ProviderEventRegister } from "@tedix/api-contract/schemas/provider-events";
import {
	FOLLOW_UNTIL_ARGUMENT,
	isNativeProviderPoll,
	ProviderEventStatusSchema,
	type FollowUntilSchema,
} from "@tedix/api-contract/schemas/provider-events";
import {
	createProviderEventSubscription,
	getProviderEventSubscription,
	updateProviderEventSubscription,
	addProviderEventChannel,
	listProviderEventChannels,
	updateProviderEventChannel,
	addProviderEventDelivery,
	listPendingProviderEventDeliveries,
	hasEarlierPendingProviderEventDelivery,
	claimProviderEventDelivery,
	settleProviderEventDelivery,
} from "@tedix/db/queries/provider-events";
import type { z } from "zod";
import { createError, ErrorCodes, type BaseContext } from "../../rpc/orpc";
import { buildInternalServiceBindingContext } from "../../rpc/routers/kernel/runtime-shared";
import { resolveProviderEventCredential } from "./credentials";
import { googleCalendarAdapter } from "./google-calendar";
import { microsoftCalendarAdapter } from "./microsoft-calendar";
import { generateWebhookSecret, mcpEventsAdapter } from "./mcp-events";
import {
	callbackTokenHash,
	SlackHistoryError,
	type Subscription,
	eventArgumentsReadback,
	type ProviderAdapter,
} from "./types";
export const RECONCILE_INTERVAL_MS = 5 * 60_000;
export const RENEW_BEFORE_MS = 60 * 60_000;
const TIMEOUT_RETRY_MS = 30_000;
const MAX_CONSECUTIVE_TIMEOUTS = 3;
/** Timeouts so far in the current retry run, or null when lastError is not one. */
export function consecutiveTimeouts(lastError: string | null) {
	const match = lastError?.match(
		/^Provider request timed out \((\d+) of \d+\)/,
	);
	return match ? Number(match[1]) : null;
}
function usesEventPayload(row: Subscription) {
	return (
		row.adapter === "mcp_events" ||
		row.adapter === "github_webhook" ||
		isNativeProviderPoll(row.adapter)
	);
}
export function statusProjection(row: Subscription) {
	const { eventArguments: _stored, ...rest } = row;
	return ProviderEventStatusSchema.parse({
		...rest,
		...eventArgumentsReadback(row),
		...(row.adapter === "github_webhook" &&
		row.eventArguments?.pullRequestOpenedOnly === true
			? { pullRequestOpenedOnly: true }
			: {}),
	});
}
export function adapterFor(
	context: BaseContext,
	row: Subscription,
): ProviderAdapter {
	if (row.adapter === "mcp_events") return mcpEventsAdapter(context, row);
	if (row.adapter === "github_webhook") return githubWebhookAdapter();
	return row.adapter === "google_calendar"
		? googleCalendarAdapter()
		: microsoftCalendarAdapter();
}
export async function loadSubscription(
	context: BaseContext,
	organizationId: string,
	id: string,
) {
	const row = await getProviderEventSubscription(
		context.db,
		organizationId,
		id,
	);
	if (!row)
		throw createError(ErrorCodes.NOT_FOUND, "Provider subscription not found");
	if (row.connectionScope === "user") {
		const owner =
			context.authType === "user" &&
			!context.tediId &&
			context.user?.sub === row.personalOwnerUserId;
		const internal =
			context.authType === "service-binding" &&
			!context.user &&
			!context.tediId &&
			!context.externalAgentPrincipalId &&
			!context.gatewayEndUserId &&
			!context.headers.get("X-Tedix-Mcp-Tool-Id");
		if (!owner && !internal) {
			if (
				!row.delegationId ||
				!row.workspaceId ||
				!row.workspaceResourceId ||
				!row.executionToolId ||
				!row.connectionInstanceId
			)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider subscription not found",
				);
			const { authorizePersonalResourceDelegation } =
				await import("../personal-resource-delegation-authority");
			const grant = await authorizePersonalResourceDelegation(context, {
				delegationId: row.delegationId,
				tediId: row.tediId,
				skillId: row.skillId,
				skillRevision: row.skillRevision,
				workspaceId: row.workspaceId,
				resourceId: row.workspaceResourceId,
				providerId: row.providerId,
				connectionInstanceId: row.connectionInstanceId,
				providerResourceId: row.resourceKey,
				operation: "subscribe",
				toolId: row.executionToolId,
				requiredScopes: [],
			});
			if (grant.ownerUserId !== row.personalOwnerUserId)
				throw createError(
					ErrorCodes.NOT_FOUND,
					"Provider subscription not found",
				);
		}
	}
	return row;
}
export async function registerSubscription(
	context: BaseContext,
	organizationId: string,
	input: ProviderEventRegister & {
		followUntil?: z.infer<typeof FollowUntilSchema>;
	},
) {
	const now = new Date().toISOString();
	const personal = input.connectionScope === "user";
	if (
		personal &&
		(!input.personalDelegation ||
			context.authType !== "user" ||
			!context.user?.sub ||
			context.tediId)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Personal subscription installation requires its authenticated account owner and exact consent",
		);
	if (
		!personal &&
		(input.personalDelegation || input.resourceDelegationIds?.length)
	)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Personal consent cannot be attached to an organization subscription",
		);
	const {
		personalDelegation,
		resourceDelegationIds,
		mcpEvents,
		followUntil,
		githubWebhook,
		resourceKey: inputResourceKey,
		...registration
	} = input;
	const resourceKey = mcpEvents?.eventName ?? inputResourceKey;
	if (!resourceKey)
		throw createError(ErrorCodes.BAD_REQUEST, "Provider resource required");
	const row: Subscription = {
		...registration,
		skillId: registration.skillId ?? "",
		skillRevision: registration.skillRevision ?? 0,
		wakeConversationId: registration.wakeConversationId ?? null,
		wakeOnce: registration.wakeOnce ?? false,
		resourceKey,
		mcpAppId: mcpEvents?.appId ?? null,
		mcpProtocolVersion: null,
		eventArguments: mcpEvents
			? {
					...mcpEvents.arguments,
					...(followUntil ? { [FOLLOW_UNTIL_ARGUMENT]: followUntil } : {}),
				}
			: githubWebhook
				? {
						events: githubWebhook.events,
						...(githubWebhook.pullRequestOpenedOnly
							? { pullRequestOpenedOnly: true }
							: {}),
					}
				: null,
		eventCursor: null,
		maxWakesPerHour:
			mcpEvents?.maxWakesPerHour ?? githubWebhook?.maxWakesPerHour ?? null,
		wakeWindowStartedAt: null,
		wakeWindowCount: 0,
		connectionScope: personal ? "user" : "tenant",
		personalOwnerUserId: personal ? context.user!.sub! : null,
		workspaceId: personalDelegation?.workspaceId ?? null,
		workspaceResourceId: personalDelegation?.resourceId ?? null,
		delegationId: personalDelegation?.delegationId ?? null,
		executionToolId: personalDelegation?.toolId ?? null,
		resourceDelegationIds: personal
			? [
					...new Set([
						personalDelegation!.delegationId,
						...(resourceDelegationIds ?? []),
					]),
				]
			: [],
		id: crypto.randomUUID(),
		organizationId,
		connectionInstanceId: input.connectionInstanceId,
		status: "registering",
		expiresAt: null,
		lastNotificationAt: null,
		lastDispatchAt: null,
		lastError: null,
		leaseUntil: null,
		nextReconcileAt: now,
		createdAt: now,
		updatedAt: now,
	};
	// A personal standing lease is validated from its exact persisted pending record.
	// Pending rows do not admit provider callbacks or execution until validation succeeds.
	let token: string;
	if (!personal) {
		token = await resolveProviderEventCredential(context, row);
		if (isNativeProviderPoll(row.adapter)) {
			const { initializeNativeProviderPoll } = await import("./native-poll");
			row.eventCursor = await initializeNativeProviderPoll(row, token);
		} else {
			await adapterFor(context, row).validateResource(token, row);
			if (row.adapter === "mcp_events" && row.deliveryMode === "poll") {
				const { initializeMcpEventsPollCursor } = await import("./mcp-events");
				const position = await initializeMcpEventsPollCursor(
					context,
					row,
					token,
				);
				row.eventCursor = position.eventCursor;
				row.mcpProtocolVersion = position.mcpProtocolVersion;
			}
		}
	}
	await createProviderEventSubscription(context.db, row);
	try {
		if (personal) {
			token = await resolveProviderEventCredential(context, row);
			await adapterFor(context, row).validateResource(token, row);
		}
		if (row.deliveryMode === "push")
			await renewSubscription(context, row, token!);
		else {
			await resolveProviderEventCredential(context, row);
			await updateProviderEventSubscription(
				context.db,
				organizationId,
				row.id,
				{ status: "active" },
			);
		}
		// Event subscriptions dispatch only received events, never a bare signal.
		if (!usesEventPayload(row))
			await queueReconciliation(context, row, `initial:${row.id}`);
	} catch (error) {
		await recordSubscriptionFailure(context, row, error);
	}
	return statusProjection(
		await loadSubscription(context, organizationId, row.id),
	);
}
export async function recordSubscriptionFailure(
	context: BaseContext,
	row: Subscription,
	error: unknown,
	expectedLeaseUntil?: string,
) {
	// Never persist/log upstream response bodies, bearer tokens or callback secrets.
	const errorName = error instanceof Error ? error.name : typeof error;
	const code =
		error instanceof Error && "code" in error && typeof error.code === "string"
			? error.code
			: "none";
	const messageChars = error instanceof Error ? error.message.length : 0;
	// Fields live in the message string: log viewers drop console object arguments.
	console.error(
		`[provider-events] operation failed subscription=${row.id} adapter=${row.adapter} errorName=${errorName} code=${code} messageChars=${messageChars}`,
	);
	if (errorName === "TimeoutError" || code === "REQUEST_TIMEOUT") {
		const timeouts = (consecutiveTimeouts(row.lastError) ?? 0) + 1;
		if (timeouts < MAX_CONSECUTIVE_TIMEOUTS) {
			// A transient timeout keeps the status and retries sooner with backoff.
			await updateProviderEventSubscription(
				context.db,
				row.organizationId,
				row.id,
				{
					lastError: `Provider request timed out (${timeouts} of ${MAX_CONSECUTIVE_TIMEOUTS}); retrying`,
					nextReconcileAt: new Date(
						Date.now() + TIMEOUT_RETRY_MS * 2 ** (timeouts - 1),
					).toISOString(),
					leaseUntil: null,
				},
				expectedLeaseUntil,
			);
			return;
		}
		await updateProviderEventSubscription(
			context.db,
			row.organizationId,
			row.id,
			{
				status: "error",
				lastError: `Provider request timed out ${timeouts} times in a row; check that the provider is reachable`,
				nextReconcileAt: new Date(
					Date.now() + RECONCILE_INTERVAL_MS,
				).toISOString(),
				leaseUntil: null,
			},
			expectedLeaseUntil,
		);
		return;
	}
	const message =
		error instanceof SlackHistoryError ||
		(error instanceof Error &&
			/^Provider request failed \(\d+\)$/.test(error.message))
			? error.message
			: "Provider event operation failed; verify connection, workflow and provider permissions";
	await updateProviderEventSubscription(
		context.db,
		row.organizationId,
		row.id,
		{
			status: "error",
			lastError: message,
			nextReconcileAt: new Date(
				Date.now() + RECONCILE_INTERVAL_MS,
			).toISOString(),
			leaseUntil: null,
		},
		expectedLeaseUntil,
	);
}
export async function renewSubscription(
	context: BaseContext,
	row: Subscription,
	credential?: string,
	expectedLeaseUntil?: string,
) {
	const token =
		credential ?? (await resolveProviderEventCredential(context, row));
	const origin = new URL(context.env.API_URL);
	if (origin.protocol !== "https:")
		throw new Error("Public HTTPS API origin required");
	const channelId = crypto.randomUUID();
	// Signature verification needs the secret back; store it encrypted beside its hash.
	const signed =
		row.adapter === "mcp_events" || row.adapter === "github_webhook";
	const secret = signed
		? generateWebhookSecret()
		: `${crypto.randomUUID()}${crypto.randomUUID()}`;
	const now = new Date().toISOString();
	await addProviderEventChannel(context.db, {
		id: channelId,
		subscriptionId: row.id,
		organizationId: row.organizationId,
		tokenHash: await callbackTokenHash(secret),
		...(signed
			? {
					signingSecretCiphertext: await (
						await import("@tedix/db/utils/secrets-encryption")
					).encryptSecret(
						context.env.SECRETS_MASTER_KEY,
						row.organizationId,
						secret,
					),
				}
			: {}),
		status: "pending",
		expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
		createdAt: now,
	});
	const callback = new URL(
		`/webhooks/provider-events/${row.adapter}/${channelId}`,
		origin,
	).href;
	const { mcpProtocolVersion, ...result } = await adapterFor(
		context,
		row,
	).register(token, row, channelId, secret, callback);
	try {
		await resolveProviderEventCredential(context, row);
	} catch (error) {
		const stopped = await adapterFor(context, row)
			.stop(token, result.providerChannelId, result.resourceId)
			.then(
				() => true,
				() => false,
			);
		await updateProviderEventChannel(
			context.db,
			row.organizationId,
			channelId,
			{ ...result, status: stopped ? "stopped" : "active" },
		);
		throw error;
	}
	const current = await loadSubscription(context, row.organizationId, row.id);
	// Retain remote coordinates until cleanup succeeds, even after authority is lost.
	await updateProviderEventChannel(context.db, row.organizationId, channelId, {
		...result,
		status: "active",
	});
	const updated =
		current.status === "disabled"
			? []
			: await updateProviderEventSubscription(
					context.db,
					row.organizationId,
					row.id,
					{
						status: "active",
						expiresAt: result.expiresAt,
						lastError: null,
						...(mcpProtocolVersion ? { mcpProtocolVersion } : {}),
					},
					expectedLeaseUntil,
				);
	if (
		current.status === "disabled" ||
		(expectedLeaseUntil !== undefined && !updated.length)
	) {
		// A replaced claimant may retire only its own registration.
		await adapterFor(context, row).stop(
			token,
			result.providerChannelId,
			result.resourceId,
		);
		await updateProviderEventChannel(
			context.db,
			row.organizationId,
			channelId,
			{ status: "stopped" },
		);
		return;
	}
	// Keep old registrations until replacement accepted. Failed cleanup stays retryable.
	await cleanupChannels(context, row, token, channelId);
}
export async function cleanupChannels(
	context: BaseContext,
	row: Subscription,
	token: string,
	keepId?: string,
) {
	for (const channel of await listProviderEventChannels(
		context.db,
		row.organizationId,
		row.id,
	)) {
		if (channel.id === keepId || channel.status === "stopped") continue;
		if (channel.providerChannelId)
			await adapterFor(context, row).stop(
				token,
				channel.providerChannelId,
				channel.resourceId,
			);
		await updateProviderEventChannel(
			context.db,
			row.organizationId,
			channel.id,
			{ status: "stopped" },
		);
	}
}
export async function disableSubscription(
	context: BaseContext,
	organizationId: string,
	id: string,
) {
	const row = await loadSubscription(context, organizationId, id);
	// Persist revocation before external cleanup; failure must never restore authority.
	await updateProviderEventSubscription(context.db, organizationId, id, {
		status: "disabled",
		leaseUntil: null,
	});
	try {
		await cleanupChannels(
			context,
			row,
			await resolveProviderEventCredential(context, row),
		);
	} catch {
		await updateProviderEventSubscription(context.db, organizationId, id, {
			lastError:
				row.connectionScope === "user"
					? "Disabled locally; personal provider channel cleanup is deferred to its expiry"
					: "Disabled locally; provider cleanup awaits restored connection or channel expiry",
		});
	}
	return statusProjection(await loadSubscription(context, organizationId, id));
}
export async function queueReconciliation(
	context: BaseContext,
	row: Subscription,
	key: string,
) {
	// Ingress callers have already verified the provider channel capability or owner authority.
	// Read status without projecting personal account metadata to the anonymous provider.
	const current = await getProviderEventSubscription(
		context.db,
		row.organizationId,
		row.id,
	);
	if (!current || current.status === "disabled") return false;
	// Event deliveries carry their event; a bare reconcile signal has none.
	if (usesEventPayload(current)) return false;
	const id = await callbackTokenHash(`${row.organizationId}:${row.id}:${key}`);
	const inserted = await addProviderEventDelivery(context.db, {
		id,
		organizationId: row.organizationId,
		subscriptionId: row.id,
		status: "pending",
		createdAt: new Date().toISOString(),
	});
	return inserted.length > 0;
}
export function reconciliationEvent(
	row: Subscription,
	deliveryId: string,
	// Provider input is already wrapped as untrusted data.
	event?: Record<string, unknown> | null,
) {
	return {
		kind: "skill_workflow" as const,
		organizationId: row.organizationId,
		tediId: row.tediId,
		skillId: row.skillId,
		expectedSkillRevision: row.skillRevision,
		idempotencyKey: `provider-event:${deliveryId}`,
		source: `provider:${row.adapter}`,
		params: {
			providerEvent: {
				subscriptionId: row.id,
				adapter: row.adapter,
				providerId: row.providerId,
				connectionInstanceId: row.connectionInstanceId,
				resourceKey: row.resourceKey,
				skillRevision: row.skillRevision,
				...(event ? { mcpAppId: row.mcpAppId, event } : {}),
			},
		},
	};
}
/**
 * A tedi turn in the conversation that set up the trigger. The event stays
 * wrapped as untrusted data; the tedi re-reads the source with its own tools.
 */
export function conversationWakeEvent(
	row: Subscription,
	deliveryId: string,
	event?: Record<string, unknown> | null,
) {
	const wrapped = event ?? {};
	return {
		kind: "tedi_turn" as const,
		organizationId: row.organizationId,
		tediId: row.tediId,
		conversationId: row.wakeConversationId!,
		idempotencyKey: `provider-event:${deliveryId}`,
		source: `provider:${row.adapter}`,
		content: [
			...(wrapped.checkIn === true
				? []
				: [
						`An event you asked to follow arrived: ${row.resourceKey} from ${row.providerId}.`,
						"Re-read what it refers to with your own tools, then tell the person in this conversation what happened and anything they need to do.",
					]),
			typeof wrapped.notice === "string" ? wrapped.notice : "",
			typeof wrapped.content === "string" ? wrapped.content : "",
		]
			.filter(Boolean)
			.join("\n\n"),
	};
}
export async function dispatchProviderEventDeliveries(context: BaseContext) {
	let sent = 0;
	const now = new Date().toISOString();
	for (const delivery of await listPendingProviderEventDeliveries(
		context.db,
		now,
	)) {
		if (
			delivery.payload?.followFinished === true &&
			(await hasEarlierPendingProviderEventDelivery(context.db, delivery, now))
		)
			continue;
		const leaseUntil = new Date(Date.now() + 60_000).toISOString();
		if (
			!(await claimProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				now,
				leaseUntil,
			))
		)
			continue;
		let row: Awaited<ReturnType<typeof getProviderEventSubscription>>;
		try {
			row = await getProviderEventSubscription(
				context.db,
				delivery.organizationId,
				delivery.subscriptionId,
			);
		} catch {
			// A transient lookup failure retries this delivery later and must not
			// stop the rest of the batch; an expired lease also recovers it.
			await settleProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				leaseUntil,
				"pending",
				now,
				new Date(Date.now() + RECONCILE_INTERVAL_MS).toISOString(),
			).catch(() => undefined);
			continue;
		}
		if (delivery.attempts >= 10 && row && row.status !== "disabled") {
			await settleProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				leaseUntil,
				"discarded",
				now,
			);
			await updateProviderEventSubscription(
				context.db,
				row.organizationId,
				row.id,
				{
					status: "error",
					lastError:
						"Notification delivery exhausted retries; restore access and reconcile manually",
				},
			);
			continue;
		}
		if (!row || row.status === "disabled") {
			await settleProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				leaseUntil,
				"discarded",
				now,
			);
			continue;
		}
		try {
			const dispatchContext = buildInternalServiceBindingContext(
				context,
				row.organizationId,
			);
			await resolveProviderEventCredential(dispatchContext, row);
			const current = await loadSubscription(
				dispatchContext,
				row.organizationId,
				row.id,
			);
			if (current.status === "disabled") {
				await settleProviderEventDelivery(
					context.db,
					delivery.id,
					delivery.organizationId,
					leaseUntil,
					"discarded",
					now,
				);
				continue;
			}
			if (row.connectionScope === "user") {
				const { resolvePersonalSubscriptionCredential } =
					await import("../personal-resource-delegation-authority");
				const authorization = await resolvePersonalSubscriptionCredential(
					dispatchContext,
					{ subscriptionId: row.id, organizationId: row.organizationId },
				);
				const { skillsRunWorkflow } =
					await import("../../rpc/routers/cognitive-skill-runs/run-start");
				const client = createRouterClient(
					{ runWorkflow: skillsRunWorkflow },
					{ context: dispatchContext },
				);
				const event = reconciliationEvent(row, delivery.id, delivery.payload);
				await client.runWorkflow({
					tediId: row.tediId,
					skillId: row.skillId,
					expectedSkillRevision: row.skillRevision,
					idempotencyKey: event.idempotencyKey,
					params: event.params,
					resourceAccessEnvelope: authorization.resourceAccessEnvelope,
				});
			} else {
				// The credential check above proved the tedi owns this skill in this
				// organization, so the event goes straight to the queue like other
				// internal producers. The emit procedure wants a tedis:update
				// delegation the internal service principal does not carry.
				const wake = row.wakeConversationId
					? conversationWakeEvent(row, delivery.id, delivery.payload)
					: null;
				if (wake?.conversationId.startsWith("home:")) {
					// A Home chat is the person's conversation: the tedi answers
					// there as its delegate, like an agent-run-ended notice.
					const { enqueueHomeMessage } =
						await import("../agent-run-ended-notice");
					const result = await enqueueHomeMessage(
						dispatchContext,
						{
							organizationId: row.organizationId,
							conversationId: wake.conversationId,
							delegateToTediId: row.tediId,
							idempotencyKey: `provider-event-${delivery.id}`,
							content: wake.content,
						},
						{ providerEvent: true },
					);
					if (result.status === "failed")
						throw new Error("Home did not accept the event message");
				} else {
					if (!context.env.AUTOMATION_EVENTS)
						throw new Error("Automation queue binding is not configured");
					await context.env.AUTOMATION_EVENTS.send(
						wake ?? reconciliationEvent(row, delivery.id, delivery.payload),
					);
				}
			}
			// The Home enqueue is idempotent. Persist the terminal state before
			// marking the delivery sent so a failed state write can be retried.
			if (delivery.payload?.followFinished === true)
				await disableSubscription(dispatchContext, row.organizationId, row.id);
			if (
				await settleProviderEventDelivery(
					context.db,
					delivery.id,
					delivery.organizationId,
					leaseUntil,
					"sent",
					now,
				)
			) {
				await updateProviderEventSubscription(
					context.db,
					row.organizationId,
					row.id,
					{ lastDispatchAt: now },
				);
				if (row.wakeOnce)
					await disableSubscription(
						buildInternalServiceBindingContext(context, row.organizationId),
						row.organizationId,
						row.id,
					);
				sent++;
			}
		} catch (error) {
			await settleProviderEventDelivery(
				context.db,
				delivery.id,
				delivery.organizationId,
				leaseUntil,
				"pending",
				now,
				new Date(Date.now() + RECONCILE_INTERVAL_MS).toISOString(),
			);
			await recordSubscriptionFailure(context, row, error);
		}
	}
	return sent;
}
