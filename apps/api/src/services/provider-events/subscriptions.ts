import {
	FOLLOW_UNTIL_ARGUMENT,
	isNativeProviderPoll,
	type FollowUntilSchema,
	type ProviderEventRegister,
} from "@tedix/api-contract/schemas/provider-events";
import {
	addProviderEventChannel,
	createProviderEventSubscription,
	listProviderEventChannels,
	updateProviderEventChannel,
	updateProviderEventSubscription,
} from "@tedix/db/queries/provider-events";
import type { z } from "zod";
import { createError, ErrorCodes, type BaseContext } from "../../rpc/orpc";
import { adapterFor } from "./adapters";
import { resolveProviderEventCredential } from "./credentials";
import { generateWebhookSecret } from "./mcp-events-webhook";
import { queueReconciliation, usesEventPayload } from "./reconciliation";
import { recordSubscriptionFailure } from "./subscription-failures";
import { loadSubscription, statusProjection } from "./subscription-status";
import { callbackTokenHash, type Subscription } from "./types";

export const RENEW_BEFORE_MS = 60 * 60_000;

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
				const { initializeMcpEventsPollCursor } =
					await import("./mcp-events-poll");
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
async function cleanupChannels(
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
