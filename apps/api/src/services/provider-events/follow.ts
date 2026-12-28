import { ORPCError } from "@orpc/server";
import {
	type FollowProviderEvent,
	followsEveryEvent,
	MCP_EVENTS_DEFAULT_MAX_WAKES_PER_HOUR,
} from "@tedix/api-contract/schemas/provider-events";
import {
	isAppSlugTaken,
	listAppsReferencingConnectionProvider,
} from "@tedix/db/queries/app-reference-maintenance";
import { createAppWithId } from "@tedix/db/queries/app-records";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { listProviderEventSubscriptions } from "@tedix/db/queries/provider-events";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { invalidateKernelContextCache } from "../../kernel/context-cache";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { requireOrgId } from "../../rpc/org-scope";
import {
	type BaseContext,
	createError,
	createUnavailableError,
	ErrorCodes,
} from "../../rpc/orpc";
import { verifyTenantMcpBinding } from "../../rpc/routers/catalog/tenant-mcp-binding";
import { readConnectionProviders } from "../../rpc/routers/connections/provider-read";
import { generateAppSlug } from "../../utils/app";
import { resolveOsWorkspacePrincipal } from "../os-workspace-visibility";
import { newPrivateChat } from "../person-chat";
import { resolveMcpEventsUpstream } from "./mcp-events-upstream";
import { statusProjection } from "./subscription-status";
import { disableSubscription, registerSubscription } from "./subscriptions";

/**
 * The organization app whose server sends this provider's events. Events and
 * named accounts both need one, so a server added by its address gets a private
 * app here, bound to the address its own sign-in was verified for.
 */
export async function ensureEventSourceApp(
	context: BaseContext,
	providerId: string,
): Promise<{ appId: string; name: string }> {
	const organizationId = requireOrgId(context);
	const provider = (await readConnectionProviders(context)).data.find(
		(candidate) => candidate.appId === providerId,
	);
	const endpoint = URL.parse(provider?.mcpServerUrl ?? "")?.href;
	if (!provider || !endpoint)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Add this app's server under Connections first",
		);
	const candidates = await listAppsReferencingConnectionProvider(
		context.db,
		providerId,
		{ organizationId },
	);
	for (const candidate of candidates) {
		if (candidate.connectionProviderId !== providerId) continue;
		const url = await resolveMcpEventsUpstream(
			context,
			{ mcpAppId: candidate.id, organizationId, providerId },
			"",
		).then(
			(upstream) => URL.parse(upstream.url)?.href,
			// An app that cannot reach the server is not a source; look further.
			() => undefined,
		);
		if (url === endpoint) return { appId: candidate.id, name: provider.name };
	}

	const id = crypto.randomUUID();
	const tenantMcpBinding = await verifyTenantMcpBinding(
		context,
		{ id, metadata: { mcpConfig: { tenantMcpEndpointRequired: true } } },
		organizationId,
		endpoint,
		providerId,
	);
	const organization = await getOrganizationById(context.db, organizationId);
	const slug = generateAppSlug(
		`${provider.name} events`,
		organization?.slug ?? undefined,
	);
	const now = new Date().toISOString();
	await createAppWithId(context.db, {
		id,
		organizationId,
		name: provider.name,
		slug: (await isAppSlugTaken(context.db, slug))
			? `${slug.slice(0, 91)}-${id.slice(0, 8)}`
			: slug,
		description: `Sends ${provider.name} events to Tedix`,
		visibility: "private",
		discoveryStatus: "pending",
		metadata: {
			mcpConfig: {
				authMode: "authenticated",
				connectionProviderId: providerId,
				connectionScope: "tenant",
				connectionScopes: provider.availableScopes,
				tenantMcpEndpointRequired: true,
				tenantMcpBinding,
			},
		},
		createdAt: now,
		updatedAt: now,
	});
	invalidateKernelContextCache(context, organizationId, "app.created");
	return { appId: id, name: provider.name };
}

/** Turn a failed registration into something the admin can act on. */
function followError(error: unknown, name: string): unknown {
	if (error instanceof ORPCError) return error;
	const message = error instanceof Error ? error.message : "";
	// The server's own answer, such as an unknown event, says what is wrong.
	if (message.startsWith("Upstream "))
		return createError(ErrorCodes.BAD_REQUEST, message);
	console.warn("[ProviderEvents] Could not follow an event", {
		exception: safeExceptionTopology(error),
	});
	return createUnavailableError(
		"event_source_unreachable",
		`Tedix could not read events from ${name}. Check that it is running and that its sign-in under Connections still works, then try again. Who follows it has not changed.`,
	);
}

/**
 * Let one tedi hear about every occurrence of an event, in a new chat among
 * the private chats of the admin who chose it.
 * The admin's choice is the approval a feed this wide needs, so it replaces
 * whichever trigger followed the whole feed before.
 */
export async function followProviderEvent(
	context: BaseContext,
	input: FollowProviderEvent,
) {
	const organizationId = requireOrgId(context);
	const { providerId, eventName, tediId } = input;
	const tedi = await getTediByIdForOrganization(
		context.db,
		tediId,
		organizationId,
	);
	if (!tedi || tedi.status !== "active" || tedi.runtimeState === "archived")
		throw createError(ErrorCodes.BAD_REQUEST, "Choose an active tedi");
	const person = await resolveOsWorkspacePrincipal(context);
	if (person?.actorKind !== "user")
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"A signed-in person has to choose who follows this, because the news arrives in their own chat",
		);
	const source = await ensureEventSourceApp(context, providerId);
	const previous = (
		await listProviderEventSubscriptions(context.db, organizationId, {})
	)
		.map(statusProjection)
		.filter((row) => followsEveryEvent(row, providerId, eventName));

	const chat = await newPrivateChat(context, {
		organizationId,
		personId: person.actorId,
	});
	const follower = await registerSubscription(context, organizationId, {
		adapter: "mcp_events",
		providerId,
		connectionInstanceId: input.connectionInstanceId,
		connectionScope: "tenant",
		tediId,
		wakeConversationId: chat.conversationId,
		deliveryMode: "poll",
		mcpEvents: {
			appId: source.appId,
			eventName,
			arguments: {},
			maxWakesPerHour: MCP_EVENTS_DEFAULT_MAX_WAKES_PER_HOUR,
		},
	}).catch((error: unknown) => {
		throw followError(error, source.name);
	});
	if (follower.status !== "active") {
		await disableSubscription(context, organizationId, follower.id);
		throw followError(new Error("Follower did not start"), source.name);
	}
	try {
		await chat.open({
			tediId,
			title: `News from ${source.name}`,
			text: `Follow every ${eventName} event from ${source.name}.`,
			reply: `${tedi.name} now follows ${source.name}. News arrives in this chat, up to ${MCP_EVENTS_DEFAULT_MAX_WAKES_PER_HOUR} times an hour.`,
		});
	} catch (error) {
		await disableSubscription(context, organizationId, follower.id);
		console.warn("[ProviderEvents] Could not open the chat for a follower", {
			exception: safeExceptionTopology(error),
		});
		throw createUnavailableError(
			"event_chat_unavailable",
			`Tedix could not open a chat with ${tedi.name} for this news. Choose a tedi your organization shares or one of your own, then try again. Who follows it has not changed.`,
		);
	}
	// Only a working follower with a chat may replace the one before it.
	for (const { id } of previous)
		await disableSubscription(context, organizationId, id);
	return follower;
}
