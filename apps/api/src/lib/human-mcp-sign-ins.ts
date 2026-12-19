import { searchDescopeMcpServerClients } from "@tedix/auth/aih-client";
import { getManagementClient } from "@tedix/auth/client";
import type { DbClient } from "@tedix/db/client";
import {
	getMcpConsentGrant,
	listMcpConsentSignIns,
	listMcpConsentSignInsForTenant,
	revokeMcpConsentGrant,
	MAX_MCP_CONSENT_GRANTS_PER_CLIENT,
} from "@tedix/db/queries/mcp-consent/grants";
import {
	disableMcpConsentSelection,
	listMcpConsentSelections,
} from "@tedix/db/queries/mcp-consent/selections";
import { getMcpConsentResource } from "@tedix/db/queries/mcp-consent/verification";
import type { McpConsentGrantRow } from "@tedix/db/schema/mcp-consent";
import { listAnalyticsAuditActivityWindow } from "@tedix/db/queries/analytics-audit/activity";
import { releaseUnusedProviderConsent } from "./human-mcp-consent";
import { forgetHumanMcpProviderFacts } from "./mcp-grant";

/** Stored decisions are not issued tokens: report provider consent separately. */
export async function listHumanMcpAuthorizations(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: {
		limit: number;
		offset: number;
		resourceUrl?: string;
		organizationId?: string;
	},
) {
	const resource = input.resourceUrl
		? await getMcpConsentResource(db, { resourceUrl: input.resourceUrl })
		: null;
	const serverId = resource?.metadata?.mcpConfig?.descopeResourceId;
	if (input.resourceUrl && typeof serverId !== "string")
		return { items: [], hasMore: false };
	const activity =
		input.organizationId && resource
			? await listAnalyticsAuditActivityWindow(db, {
					organizationId: input.organizationId,
					appId: resource.appId,
					actorId: descopeUserId,
					startSeconds: Math.floor(Date.now() / 1000) - 86400,
					endSeconds: Math.floor(Date.now() / 1000),
					limit: 100,
				}).catch(() => [])
			: [];
	const rows = await listMcpConsentSelections(db, {
		descopeUserId,
		limit: input.limit + 1,
		offset: input.offset,
		...(typeof serverId === "string" ? { mcpServerId: serverId } : {}),
	});
	const management = env.DESCOPE_MANAGEMENT_KEY
		? getManagementClient(env)
		: null;
	const clientSearches = new Map<
		string,
		ReturnType<typeof searchDescopeMcpServerClients>
	>();
	const consentSearches = new Map<
		string,
		ReturnType<
			NonNullable<
				typeof management
			>["management"]["inboundApplication"]["searchConsents"]
		>
	>();
	const items = await Promise.all(
		rows.slice(0, input.limit).map(async (row) => {
			let clientName: string | null = null;
			let expiresAt: string | null = null;
			let providerStatus:
				| "present"
				| "missing"
				| "unavailable"
				| "not_checked" =
				row.status === "revoked" ? "not_checked" : "unavailable";
			if (management) {
				const clientKey = JSON.stringify([row.mcpServerId, row.clientId]);
				const clientSearch =
					clientSearches.get(clientKey) ??
					searchDescopeMcpServerClients(env, {
						mcpServerId: row.mcpServerId,
						clientId: row.clientId,
					});
				clientSearches.set(clientKey, clientSearch);

				const consentSearch =
					row.status === "active"
						? (consentSearches.get(row.appId) ??
							management.management.inboundApplication.searchConsents({
								appId: row.appId,
								userId: descopeUserId,
							}))
						: null;
				if (consentSearch) consentSearches.set(row.appId, consentSearch);

				const [clients, consents] = await Promise.allSettled([
					clientSearch,
					consentSearch,
				]);
				const registered =
					clients.status === "fulfilled"
						? clients.value.filter(
								(client) =>
									client.mcpServerId === row.mcpServerId &&
									(client.clientId ?? client.client_id) === row.clientId &&
									client.id === row.appId &&
									client.status === "verified",
							)
						: [];
				if (registered.length === 1) clientName = registered[0]!.name ?? null;
				if (clients.status === "rejected") {
					console.error("[mcp-grant] Application metadata unavailable");
				}
				if (row.status === "active") {
					if (consents.status === "rejected") {
						console.error(
							"[mcp-grant] Provider consent verification unavailable",
						);
					} else if (
						clients.status === "fulfilled" &&
						consents.value?.ok &&
						Array.isArray(consents.value.data)
					) {
						const matching =
							registered.length === 1
								? consents.value.data.filter(
										(consent) =>
											consent.appId === row.appId &&
											consent.userId === descopeUserId &&
											!consent.blocked &&
											row.approvedScopes.every((scope) =>
												consent.scopes.includes(scope),
											),
									)
								: [];
						// Any non-expiring matching consent keeps this client authorized.
						const unlimited = matching.some((consent) => !consent.ExpireTime);
						const expiry = Math.max(
							0,
							...matching.map((consent) => consent.ExpireTime ?? 0),
						);
						expiresAt =
							!unlimited && expiry > 0
								? new Date(expiry * 1000).toISOString()
								: null;
						providerStatus =
							matching.length && (unlimited || expiry * 1000 > Date.now())
								? "present"
								: "missing";
					}
				}
			}
			const lastCall = activity.find(
				(event) =>
					event.action === "mcp.tool.execute" &&
					!event.errorCode &&
					event.actorType === "user" &&
					event.actorId === descopeUserId &&
					(event.oauthClientId ?? event.clientId) === row.clientId,
			);
			const lastSuccessfulCallAt = lastCall
				? new Date(
						typeof lastCall.timestamp === "number"
							? lastCall.timestamp * 1000
							: lastCall.timestamp,
					).toISOString()
				: null;
			return {
				mcpServerId: row.mcpServerId,
				clientId: row.clientId,
				clientName,
				revision: row.revision,
				status: row.status,
				providerStatus,
				expiresAt,
				lastSuccessfulCallAt,
				selectedTenantIds: row.selectedTenantIds,
				approvedScopes: row.approvedScopes,
				updatedAt: row.updatedAt,
			};
		}),
	);
	return { items, hasMore: rows.length > input.limit };
}

export async function disableHumanMcpAuthorization(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: { mcpServerId: string; clientId: string; expectedRevision: string },
) {
	const row = await disableMcpConsentSelection(db, {
		...input,
		descopeUserId,
		revision: crypto.randomUUID(),
	});
	forgetHumanMcpProviderFacts({
		descopeUserId,
		mcpServerId: input.mcpServerId,
		clientId: input.clientId,
	});
	if (row)
		await releaseUnusedProviderConsent(db, env, {
			descopeUserId,
			appId: row.appId,
		});
	return row?.revision ?? null;
}

/** SQLite CURRENT_TIMESTAMP rows read back without a zone; report ISO. */
function isoTimestamp(value: string | null | undefined): string | null {
	if (!value) return null;
	if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)) {
		const parsed = new Date(`${value.replace(" ", "T")}Z`);
		return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
	}
	return value;
}

type SignInRow = Pick<
	McpConsentGrantRow,
	| "mcpServerId"
	| "clientId"
	| "appId"
	| "revision"
	| "clientName"
	| "device"
	| "selectedTenantIds"
	| "approvedScopes"
	| "createdAt"
	| "lastUsedAt"
>;

function toSignIn(row: SignInRow, serverSlug: string | null) {
	return {
		mcpServerId: row.mcpServerId,
		serverSlug,
		clientId: row.clientId,
		appId: row.appId,
		revision: row.revision,
		clientName: row.clientName,
		device: row.device,
		selectedTenantIds: row.selectedTenantIds,
		approvedScopes: row.approvedScopes,
		createdAt: isoTimestamp(row.createdAt) ?? row.createdAt,
		lastUsedAt: isoTimestamp(row.lastUsedAt),
	};
}

/** Resolve each distinct MCP server once per listing. */
async function signInServerSlugs(
	db: DbClient,
	mcpServerIds: string[],
): Promise<Map<string, string | null>> {
	const slugs = new Map<string, string | null>();
	await Promise.all(
		[...new Set(mcpServerIds)].map(async (id) => {
			const resource = await getMcpConsentResource(db, { mcpServerId: id });
			slugs.set(id, resource?.slug ?? null);
		}),
	);
	return slugs;
}

function signInCapWarning(rows: McpConsentGrantRow[]): boolean {
	const counts = new Map<string, number>();
	for (const row of rows) {
		const key = JSON.stringify([row.mcpServerId, row.clientId]);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts.values()].some(
		(count) => count >= MAX_MCP_CONSENT_GRANTS_PER_CLIENT,
	);
}

/** Every live sign-in one person holds, labeled for Settings -> Connections. */
export async function listHumanMcpSignIns(
	db: DbClient,
	descopeUserId: string,
	input: { limit: number; offset: number },
) {
	const rows = await listMcpConsentSignIns(db, descopeUserId, {
		limit: input.limit + 1,
		offset: input.offset,
	});
	const page = rows.slice(0, input.limit);
	const slugs = await signInServerSlugs(
		db,
		page.map((row) => row.mcpServerId),
	);
	return {
		items: page.map((row) => toSignIn(row, slugs.get(row.mcpServerId) ?? null)),
		hasMore: rows.length > input.limit,
		capWarning: signInCapWarning(rows),
	};
}

/**
 * End exactly one installation's sign-in. Other revisions of the same agent
 * client keep their grants; only a revoked selection's own fence moves. After
 * the last one ends, the provider consent goes too, so signing the agent in
 * again asks which organizations to use.
 */
export async function revokeHumanMcpSignIn(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: { mcpServerId: string; clientId: string; revision: string },
): Promise<string | null> {
	const key = { descopeUserId, ...input };
	const grant = await getMcpConsentGrant(db, key);
	if (!grant) return null;
	await revokeMcpConsentGrant(db, key);
	forgetHumanMcpProviderFacts({
		descopeUserId,
		mcpServerId: input.mcpServerId,
		clientId: input.clientId,
	});
	await releaseUnusedProviderConsent(db, env, {
		descopeUserId,
		appId: grant.appId,
	});
	return input.revision;
}

/** Live sign-ins whose organizations include this one, with member identity. */
export async function listOrganizationMcpSignIns(
	db: DbClient,
	organization: { descopeTenantId: string | null },
	input: { limit: number; offset: number },
) {
	if (!organization.descopeTenantId) return { items: [], hasMore: false };
	const rows = await listMcpConsentSignInsForTenant(
		db,
		organization.descopeTenantId,
		{ limit: input.limit + 1, offset: input.offset },
	);
	const page = rows.slice(0, input.limit);
	const slugs = await signInServerSlugs(
		db,
		page.map((row) => row.mcpServerId),
	);
	return {
		items: page.map((row) => ({
			...toSignIn(row, slugs.get(row.mcpServerId) ?? null),
			descopeUserId: row.descopeUserId,
			memberEmail: row.memberEmail,
			memberName: row.memberName,
		})),
		hasMore: rows.length > input.limit,
	};
}

/**
 * An admin ends one member sign-in, but only while that grant still selects
 * this organization's tenant. The member's other sign-ins are untouched.
 */
export async function revokeOrganizationMcpSignIn(
	db: DbClient,
	env: CloudflareEnv,
	organization: { descopeTenantId: string | null },
	descopeUserId: string,
	input: { mcpServerId: string; clientId: string; revision: string },
): Promise<string | null> {
	if (!organization.descopeTenantId) return null;
	const key = { descopeUserId, ...input };
	const grant = await getMcpConsentGrant(db, key);
	if (!grant || !grant.selectedTenantIds.includes(organization.descopeTenantId))
		return null;
	await revokeMcpConsentGrant(db, key);
	forgetHumanMcpProviderFacts({
		descopeUserId,
		mcpServerId: input.mcpServerId,
		clientId: input.clientId,
	});
	await releaseUnusedProviderConsent(db, env, {
		descopeUserId,
		appId: grant.appId,
	});
	return input.revision;
}
