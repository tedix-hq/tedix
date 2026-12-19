import { OsDerivedAccessEnvelopeSchema } from "@tedix/api-contract/schemas/os-collaboration";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { getPersonalResourceDelegation } from "@tedix/db/queries/personal-resource-delegations";
import { getProviderEventSubscription } from "@tedix/db/queries/provider-events";
import type { PersonalResourceDelegationRow } from "@tedix/db/schema/personal-resource-delegations";
import type { BaseContext } from "../rpc/orpc";
import { requireOrgId } from "../rpc/org-scope";
import { fetchNamedConnection } from "../rpc/routers/connections/connection-candidates";
import {
	declaredToolIds,
	deny,
	validateLivePersonalDelegation,
	validatePersonalDelegationToken,
} from "./personal-resource-delegation-authority";
import { personalDelegationSource } from "./personal-resource-delegation-source";

/** Only persisted subscription leases can use this standing credential path. Never called by ordinary token fallback. */
export async function resolvePersonalSubscriptionCredential(
	context: BaseContext,
	input: { subscriptionId: string; organizationId: string },
) {
	if (requireOrgId(context) !== input.organizationId)
		deny("Subscription organization mismatch");
	const persisted = await getProviderEventSubscription(
		context.db,
		input.organizationId,
		input.subscriptionId,
	);
	const subscription = persisted;
	if (
		!subscription ||
		subscription.connectionScope !== "user" ||
		subscription.status === "disabled" ||
		!subscription.personalOwnerUserId ||
		!subscription.delegationId ||
		!subscription.workspaceId ||
		!subscription.workspaceResourceId ||
		!subscription.executionToolId ||
		!subscription.connectionInstanceId
	)
		deny("No active personal subscription lease exists");
	const owner =
		context.authType === "user" &&
		context.user?.sub === subscription.personalOwnerUserId &&
		!context.tediId;
	const internal =
		context.authType === "service-binding" &&
		!context.headers.get("X-Tedix-Mcp-Tool-Id") &&
		!context.gatewayEndUserId &&
		!context.user &&
		!context.tediId &&
		!context.externalAgentPrincipalId;
	if (!owner && !internal)
		deny(
			"Standing subscription credentials require their exact owner or trusted renewal service",
		);
	const ids = subscription.resourceDelegationIds;
	if (
		!Array.isArray(ids) ||
		!ids.length ||
		ids.length > 20 ||
		new Set(ids).size !== ids.length ||
		!ids.includes(subscription.delegationId)
	)
		deny("Subscription resource consent references are invalid");
	const rows: PersonalResourceDelegationRow[] = [];
	for (const id of ids) {
		const row = await getPersonalResourceDelegation(context.db, {
			organizationId: input.organizationId,
			id,
		});
		if (
			!row ||
			row.ownerUserId !== subscription.personalOwnerUserId ||
			row.tediId !== subscription.tediId ||
			row.skillId !== subscription.skillId ||
			row.workspaceId !== subscription.workspaceId ||
			!row.operations.includes("subscribe") ||
			!row.toolIds.includes(subscription.executionToolId)
		)
			deny("Subscription purpose is outside its pinned owner consent");
		await validateLivePersonalDelegation(context, row);
		const skill = await getSkillEntry(
			context.db,
			row.skillId,
			row.organizationId,
		);
		if (
			!skill ||
			!declaredToolIds(skill.files?.["SKILL.md"] ?? skill.content).has(
				subscription.executionToolId,
			)
		)
			deny("Subscription callback tool is not declared on the pinned skill");
		rows.push(row);
	}
	const primary = rows.find((row) => row.id === subscription.delegationId)!;
	if (
		primary.resourceId !== subscription.workspaceResourceId ||
		primary.providerId !== subscription.providerId ||
		primary.providerResourceId !== subscription.resourceKey ||
		primary.connectionInstanceId !== subscription.connectionInstanceId ||
		primary.resourceType !== "calendar"
	)
		deny("Subscription calendar or account changed");
	const approved = await validateLivePersonalDelegation(context, primary);
	const token = await fetchNamedConnection(
		context,
		{ userId: primary.ownerUserId, consent: "verified-owner-consent" },
		primary.providerId,
		primary.connectionInstanceId,
		primary.requiredScopes,
	);
	if (
		!token?.accessToken ||
		(token.expiresAt && Number(token.expiresAt) <= Date.now() / 1000)
	)
		deny("Standing calendar credential is missing or expired");
	validatePersonalDelegationToken(primary, token, approved, token.id);
	for (const row of rows) await validateLivePersonalDelegation(context, row);
	const freshSubscription = await getProviderEventSubscription(
		context.db,
		input.organizationId,
		input.subscriptionId,
	);
	if (JSON.stringify(freshSubscription) !== JSON.stringify(persisted))
		deny("Standing subscription changed while resolving its credential");
	const resourceAccessEnvelope = OsDerivedAccessEnvelopeSchema.parse({
		version: 1,
		sources: rows.map(personalDelegationSource),
	});
	return {
		accessToken: token.accessToken,
		source: personalDelegationSource(primary),
		resourceAccessEnvelope,
	};
}
