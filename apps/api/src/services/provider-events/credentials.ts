import { isNativeProviderPoll } from "@tedix/api-contract/schemas/provider-events";
import { scopesGrantingConsent } from "@tedix/api-contract/utils/provider-capability-profiles";
import { fetchNamedTenantConnectionToken } from "@tedix/auth/named-connection-tokens";
import {
	getConnectionInstance,
	getOrganizationConnectionAllowedResources,
	recordConnectionGrant,
} from "@tedix/db/queries/connection-instances";
import { getOrganizationDescopeTenantId } from "@tedix/db/queries/organizations/records";
import { getConnectionConsumerGrants } from "@tedix/db/queries/organizations/provider-settings";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import type { BaseContext } from "../../rpc/orpc";
import type { Subscription } from "./types";
export async function assertProviderEventTarget(
	context: BaseContext,
	subscription: Pick<
		Subscription,
		"organizationId" | "tediId" | "skillId" | "skillRevision"
	> &
		Partial<Pick<Subscription, "wakeConversationId">>,
) {
	const [tedi, skill] = await Promise.all([
		getTediByIdForOrganization(
			context.db,
			subscription.tediId,
			subscription.organizationId,
		),
		subscription.wakeConversationId
			? null
			: getSkillEntry(
					context.db,
					subscription.skillId,
					subscription.organizationId,
				),
	]);
	const activeTedi =
		tedi && tedi.status === "active" && tedi.runtimeState !== "archived";
	// A conversation trigger wakes the tedi itself; only it must be live.
	if (subscription.wakeConversationId) {
		if (!activeTedi) throw new Error("Active organization-owned tedi required");
		return;
	}
	if (
		!activeTedi ||
		!skill ||
		skill.tediId !== subscription.tediId ||
		!["active", "proven", "crystallized"].includes(
			skill.lifecycleState ?? "",
		) ||
		skill.revision !== subscription.skillRevision ||
		!skill.files?.["scripts/workflow.ts"]
	)
		throw new Error("Active organization-owned tedi skill required");
}
export async function resolveProviderEventCredential(
	context: BaseContext,
	subscription: Subscription,
) {
	await assertProviderEventTarget(context, subscription);
	if (subscription.connectionScope === "user") {
		const { resolvePersonalSubscriptionCredential } =
			await import("../personal-resource-delegation-subscription");
		return (
			await resolvePersonalSubscriptionCredential(context, {
				subscriptionId: subscription.id,
				organizationId: subscription.organizationId,
			})
		).accessToken;
	}
	const tenantId = await getOrganizationDescopeTenantId(
		context.db,
		subscription.organizationId,
	);
	if (!tenantId) throw new Error("Organization connection tenant unavailable");
	if (!subscription.connectionInstanceId)
		throw new Error(
			"Exact named organization account required; default account fallback is disabled",
		);
	const instance = await getConnectionInstance(
		context.db,
		{ organizationId: subscription.organizationId },
		subscription.connectionInstanceId,
		subscription.providerId,
	);
	if (!instance)
		throw new Error(
			"Connected organization-owned account required; personal delegation is not enabled",
		);
	if (
		isNativeProviderPoll(subscription.adapter) ||
		(subscription.adapter === "github_webhook" &&
			subscription.eventArguments?.pullRequestOpenedOnly === true)
	) {
		const { organizationId, providerId, tediId, skillId, skillRevision } =
			subscription;
		if (context.tediId && context.tediId !== tediId)
			throw new Error("A tedi can only install its own event trigger");
		const [providerResources, providerGrant, accountGrant] = await Promise.all([
			getOrganizationConnectionAllowedResources(
				context.db,
				organizationId,
				providerId,
			),
			getConnectionConsumerGrants(context.db, organizationId, providerId),
			getConnectionConsumerGrants(
				context.db,
				organizationId,
				providerId,
				instance.id,
			),
		]);
		for (const resources of [providerResources, instance.allowedResources]) {
			if (resources == null) continue;
			if (
				!resources.some(
					(resource) =>
						subscription.adapter === "github_webhook" &&
						resource.resourceType === "github_repository" &&
						resource.resourceId.toLowerCase() ===
							subscription.resourceKey.toLowerCase(),
				)
			)
				throw new Error(
					"Trigger is outside the connection's allowed resources",
				);
		}
		for (const grant of [providerGrant, accountGrant]) {
			if (
				grant?.mode === "selected" &&
				!grant.tediIds.includes(tediId) &&
				!grant.skills.some(
					(skill) => skill.id === skillId && skill.revision === skillRevision,
				)
			)
				throw new Error("Trigger skill is not allowed to use this connection");
		}
	}
	const token = await fetchNamedTenantConnectionToken(context.env, {
		appId: subscription.providerId,
		tenantId,
		externalIdentifier: `tedix_${instance.id}`,
	});

	if (
		!token?.accessToken ||
		!token.id ||
		(token.expiresAt && token.expiresAt <= Date.now() / 1000)
	)
		throw new Error(
			"Provider connection is missing, expired or lacks required scope",
		);
	// Same verification as tool calls (fetchNamedConnection): the named vault
	// record is the authority, a pinned subject must match, and the first
	// verified use pins the grant. Providers that report no subject stay allowed.
	if (instance.tokenSub && token.tokenSub !== instance.tokenSub)
		throw new Error(
			"This account slot was reconnected as a different external identity",
		);
	if (
		!instance.tokenIds.includes(token.id) ||
		(!instance.tokenSub && token.tokenSub)
	) {
		const recorded = await recordConnectionGrant(context.db, {
			owner: { organizationId: subscription.organizationId },
			providerId: subscription.providerId,
			id: instance.id,
			tokenId: token.id,
			tokenSub: token.tokenSub,
		});
		if (!recorded.length)
			throw new Error("Provider connection changed during credential lookup");
	}
	const scopes = token.scopes ?? [];
	// Non-calendar adapters validate access through their provider API under this exact token.
	const canRead =
		subscription.adapter === "mcp_events" ||
		subscription.adapter === "github_webhook" ||
		isNativeProviderPoll(subscription.adapter) ||
		scopesGrantingConsent(
			subscription.adapter === "google_calendar"
				? "google-calendar-event-read"
				: "microsoft-calendar-read",
			scopes,
		).length > 0;
	if (!canRead)
		throw new Error("Provider connection lacks event read permission");
	const current = await getConnectionInstance(
		context.db,
		{ organizationId: subscription.organizationId },
		subscription.connectionInstanceId,
		subscription.providerId,
	);
	if (
		!current?.tokenIds.includes(token.id) ||
		(current.tokenSub ?? undefined) !== token.tokenSub
	)
		throw new Error("Provider connection changed during credential lookup");
	return token.accessToken;
}
