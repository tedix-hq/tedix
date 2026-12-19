import type { StageHumanMcpConsentInput } from "@tedix/api-contract/schemas/mcp-grant";
import {
	allowDescopeClientPartialScopes,
	searchDescopeMcpServerClients,
} from "@tedix/auth/aih-client";
import { getManagementClient } from "@tedix/auth/client";
import type { DbClient } from "@tedix/db/client";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import { getOrganizationByDescopeId } from "@tedix/db/queries/organizations/records";
import { isOrganizationOffboarding } from "@tedix/db/queries/organizations/policy";
import {
	isMcpConsentAppInUse,
	listMcpConsentGrants,
} from "@tedix/db/queries/mcp-consent/grants";
import {
	getMcpConsentSelection,
	replaceMcpConsentSelection,
} from "@tedix/db/queries/mcp-consent/selections";
import { getMcpConsentResource } from "@tedix/db/queries/mcp-consent/verification";
import { stageMcpConsentPending } from "@tedix/db/queries/mcp-consent-pending";
import {
	evaluateInboundClientPolicy,
	recordInboundClientVerdict,
} from "./mcp-inbound-client-policy";
import {
	forgetHumanMcpProviderFacts,
	registeredResourceScopes,
	sameCanonicalSet,
} from "./mcp-grant";

/**
 * Where a sign-in lives, derived from the client's approved callbacks: a
 * loopback redirect means a native app on this machine; anything else is a
 * browser-hosted agent. Unknown stays null rather than guessed.
 */
function signInDevice(client: Record<string, unknown>): string | null {
	const urls = [
		client.approvedCallbackUrls,
		client.redirectUris,
		client.redirect_uris,
	].find((value): value is unknown[] => Array.isArray(value));
	if (!urls) return null;
	const callbacks = urls.filter(
		(url): url is string => typeof url === "string" && URL.canParse(url),
	);
	if (callbacks.length === 0) return null;
	return callbacks.some((url) => {
		const host = new URL(url).hostname;
		return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
	})
		? "app"
		: "browser";
}

async function verifiedHumanClient(
	db: DbClient,
	env: CloudflareEnv,
	clientReference: string,
	resourceUrl: string,
): Promise<{
	appId: string;
	clientId: string;
	clientName: string | null;
	device: string | null;
	mcpServerId: string;
	supportedScopes: Set<string>;
	resource: NonNullable<Awaited<ReturnType<typeof getMcpConsentResource>>>;
} | null> {
	const resource = await getMcpConsentResource(db, { resourceUrl });
	const config = resource?.metadata?.mcpConfig;
	const mcpServerId = config?.descopeResourceId;
	if (!resource || typeof mcpServerId !== "string" || !mcpServerId) {
		return null;
	}
	const supportedScopes = await registeredResourceScopes(
		db,
		env,
		resource,
		mcpServerId,
		resourceUrl,
	);
	if (!supportedScopes) return null;
	// Descope redirects expose an app ID even when referrer policy hides client_id.
	// Treat either value only as a lookup key; persist the verified canonical ID.
	const byAppId = /^TPA[A-Za-z0-9_-]{1,252}$/.test(clientReference);
	const clients = await searchDescopeMcpServerClients(env, {
		mcpServerId,
		...(byAppId ? {} : { clientId: clientReference }),
	});
	const matches = clients.filter(
		(client) =>
			client.mcpServerId === mcpServerId &&
			(byAppId
				? client.id === clientReference
				: (client.clientId ?? client.client_id) === clientReference) &&
			(client.clientId ?? client.client_id) &&
			client.status === "verified",
	);
	if (matches.length !== 1) return null;
	return {
		resource,
		appId: matches[0]!.id,
		clientId: (matches[0]!.clientId ?? matches[0]!.client_id)!,
		clientName: matches[0]!.name ?? null,
		device: signInDevice(matches[0]!),
		mcpServerId,
		supportedScopes,
	};
}

/** Read-only presentation data, bound to the signed-in person and verified client. */
export async function getHumanMcpConsentOptions(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: { clientId: string; resourceUrl: string },
) {
	if (!env.DESCOPE_MANAGEMENT_KEY) return null;
	const registered = await verifiedHumanClient(
		db,
		env,
		input.clientId,
		input.resourceUrl,
	);
	if (!registered) return null;
	const key = {
		descopeUserId,
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
	};
	const [selection, grants] = await Promise.all([
		getMcpConsentSelection(db, key),
		listMcpConsentGrants(db, key),
	]);
	const active =
		selection?.status === "active" && selection.appId === registered.appId
			? selection
			: null;
	const existingScopes = active
		? [
				...new Set(
					[
						active,
						...grants.filter(
							(grant) =>
								grant.appId === registered.appId &&
								sameCanonicalSet(
									grant.selectedTenantIds,
									active.selectedTenantIds,
								),
						),
					].flatMap((grant) => grant.approvedScopes),
				),
			].filter((scope) => registered.supportedScopes.has(scope))
		: [];
	return {
		supportedScopes: [...registered.supportedScopes],
		existingScopes,
		selectedTenantIds: active?.selectedTenantIds ?? [],
		...(selection?.status === "revoked" && selection.appId === registered.appId
			? { selectionRevoked: true as const }
			: {}),
	};
}

/** Stage one browser decision before Descope creates consent. */
export async function stageHumanMcpConsent(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: StageHumanMcpConsentInput,
): Promise<string | null> {
	if (!env.DESCOPE_MANAGEMENT_KEY) return null;
	const registered = await verifiedHumanClient(
		db,
		env,
		input.clientId,
		input.resourceUrl,
	);
	if (!registered) return null;
	if (
		registered.resource.metadata?.mcpConfig?.multiOrgConsent !== true &&
		(input.selectedTenantIds.length !== 1 ||
			input.selectedTenantIds[0] !== registered.resource.descopeTenantId)
	)
		return null;
	if (
		input.approvedScopes.some((scope) => !registered.supportedScopes.has(scope))
	) {
		return null;
	}
	const management = getManagementClient({
		DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
		DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
	});
	const user = await management.management.user.loadByUserId(descopeUserId);
	if (!user.ok || !user.data) return null;
	if (
		input.approvedScopes.includes("platform:admin") &&
		!user.data.roleNames?.includes("platform-admin")
	)
		return null;
	const liveTenants = new Set(
		(user.data.userTenants ?? []).map((tenant) => tenant.tenantId),
	);
	if (!input.selectedTenantIds.every((id) => liveTenants.has(id))) return null;
	const client = {
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
	};
	const rows = await Promise.all(
		input.selectedTenantIds.map(async (tenantId) => {
			const organization = await getOrganizationByDescopeId(db, tenantId);
			// A new consent may not select an organization being offboarded.
			if (!organization || isOrganizationOffboarding(organization.metadata))
				return null;
			const member = await getMemberByUserId(
				db,
				organization.id,
				descopeUserId,
			);
			if (member?.status !== "active") return null;
			const verdict = evaluateInboundClientPolicy(
				organization.metadata?.mcpInboundClientPolicy,
				{ ...client, scopes: input.approvedScopes },
			);
			await recordInboundClientVerdict(
				db,
				"consent",
				organization.id,
				{ ...client, clientName: registered.clientName },
				verdict,
			);
			return verdict.allowed ? organization.id : null;
		}),
	);
	if (rows.some((id) => !id)) return null;
	const gateways = await getOrganizationAggregatorGateways(
		db,
		rows as string[],
	);
	if (
		registered.resource.metadata?.mcpConfig?.multiOrgConsent === true &&
		rows.some((id) => !gateways.get(id!)?.slug)
	)
		return null;
	const key = {
		descopeUserId,
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
	};
	// The consent step that follows rejects any narrower selection unless the
	// client allows partial scopes. A failed patch only blocks narrower choices.
	await allowDescopeClientPartialScopes(
		{
			DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
			DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
			DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
		},
		registered.appId,
	).catch((error) =>
		console.warn(
			"[mcp-grant] Could not allow partial scopes for the client",
			error instanceof Error ? error.message : error,
		),
	);
	const current = await getMcpConsentSelection(db, key);
	const revision = crypto.randomUUID();
	await stageMcpConsentPending(db, {
		...key,
		appId: registered.appId,
		clientName: registered.clientName,
		device: registered.device,
		revision,
		expectedActiveRevision: current?.revision ?? null,
		selectedTenantIds: [...input.selectedTenantIds].sort(),
		approvedScopes: [...input.approvedScopes].sort(),
		selectedTools: input.selectedTools ? [...input.selectedTools].sort() : null,
		expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
	});
	return revision;
}

/** Explicit revocation advances the fence and removes every grant for the client. */
export async function revokeHumanMcpConsent(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: { clientId: string; resourceUrl: string },
): Promise<string | null> {
	if (!env.DESCOPE_MANAGEMENT_KEY) return null;
	const registered = await verifiedHumanClient(
		db,
		env,
		input.clientId,
		input.resourceUrl,
	);
	if (!registered) return null;
	const revision = crypto.randomUUID();
	await replaceMcpConsentSelection(db, {
		descopeUserId,
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
		appId: registered.appId,
		revision,
		status: "revoked",
		selectedTenantIds: [],
		approvedScopes: [],
	});
	forgetHumanMcpProviderFacts({
		descopeUserId,
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
	});
	await releaseUnusedProviderConsent(db, env, {
		descopeUserId,
		appId: registered.appId,
	});
	return revision;
}

/**
 * Delete one person's provider consent for an inbound app once no live Tedix
 * sign-in or staged consent uses it. While that consent covers the requested
 * scopes, the provider skips the consent screen, so every later sign-in of
 * the client would skip choosing organizations and find no grant to reuse.
 * Best effort: an ended sign-in stays ended either way. Returns whether the
 * consent was deleted.
 */
export async function releaseUnusedProviderConsent(
	db: DbClient,
	env: CloudflareEnv,
	key: { descopeUserId: string; appId: string },
): Promise<boolean> {
	if (!env.DESCOPE_MANAGEMENT_KEY) return false;
	try {
		if (await isMcpConsentAppInUse(db, key)) return false;
		const management = getManagementClient({
			DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
			DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
			DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
		});
		const deleted =
			await management.management.inboundApplication.deleteConsents({
				appId: key.appId,
				userIds: [key.descopeUserId],
			});
		if (!deleted.ok) {
			console.warn("[mcp-grant] Provider consent release failed");
			return false;
		}
		forgetHumanMcpProviderFacts({ descopeUserId: key.descopeUserId });
		return true;
	} catch (error) {
		console.warn(
			"[mcp-grant] Provider consent release failed",
			error instanceof Error ? error.message : error,
		);
		return false;
	}
}
