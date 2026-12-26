import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import { listUserConnectedAppIds } from "@tedix/auth/stored-connection-tokens";
import type { getDescopeManagement } from "../../../lib/descope-management";
import { defaultTenantCredentialReference } from "../../../services/default-connection-reference";
import type { BaseContext } from "../../orpc";
import {
	summarizeCredential,
	type CredentialResponse,
} from "./credential-summary";
import {
	isInventoryProviderVisible,
	type InventoryAccount,
} from "./inventory-accounts";
import { recallMissingTokens } from "./missing-tokens";
import { readGoogleAccountEmail } from "./personal-account-usage";
import type { ReferencedProviders } from "./provider-credential-profiles";
import { mapConnectionRecord } from "./url-and-scopes";

/**
 * How long a missing token is remembered. A person's record can be old: one
 * call lists the apps they hold a token for now, so a new connection is seen
 * at once. Descope has no such list for an organization, so whoever connects
 * an app right after a miss sees it as not connected until this passes.
 */
const MISSING_SECONDS = { user: 3_600, tenant: 15 };

export async function readDefaultInventoryAccounts(
	context: BaseContext,
	{
		organizationId,
		userId,
		tenantId,
		client,
		providers,
		references,
		providerId,
		providerIds,
		check,
	}: {
		organizationId: string;
		userId: string | undefined;
		tenantId: string | null | undefined;
		client: ReturnType<typeof getDescopeManagement>;
		providers: readonly ConnectionProvider[];
		references: ReferencedProviders;
		providerId?: string;
		providerIds?: ReadonlySet<string>;
		/** False lists the accounts as unknown without asking Descope. */
		check: boolean;
	},
) {
	const scope = userId ? "user" : "tenant";
	const account = userId || tenantId;
	const [missing, connectedApps] =
		check && client && account
			? await Promise.all([
					recallMissingTokens(
						context,
						`${scope}:${account}`,
						MISSING_SECONDS[scope],
					),
					userId ? listUserConnectedAppIds(client, userId) : null,
				])
			: [undefined, null];
	// The list names only valid tokens: an app outside it may hold an expired
	// one, so it is skipped only when it was recently seen to hold none.
	const knownMissing = (appId: string) =>
		Boolean(missing?.has(appId)) &&
		(scope === "tenant" ||
			(connectedApps !== null && !connectedApps.has(appId)));
	const rows: InventoryAccount[] = [];
	const defaultTokenIds = new Map<string, string>();
	// Bound concurrency without serializing every provider request. Each request has a deadline.
	let cursor = 0;
	await Promise.all(
		Array.from({ length: Math.min(6, providers.length) }, async () => {
			for (;;) {
				const provider = providers[cursor++];
				if (!provider) return;
				const personalApiKey =
					scope === "user" && provider.connectionType === "api_key";
				const personalTenantId = personalApiKey
					? (tenantId ?? undefined)
					: undefined;
				let credential: ReturnType<typeof summarizeCredential> = {
					state: "unknown",
					expiresAt: null,
					scopes: [],
				};
				let timer: ReturnType<typeof setTimeout> | undefined;
				let token: CredentialResponse["data"];
				try {
					if (!personalApiKey && knownMissing(provider.appId)) {
						credential = { state: "missing", expiresAt: null, scopes: [] };
					} else if (
						check &&
						client &&
						account &&
						(!personalApiKey || personalTenantId)
					) {
						const operation = userId
							? client.management.outboundApplication.fetchToken(
									provider.appId,
									userId,
									personalTenantId,
									{ forceRefresh: false },
								)
							: client.management.outboundApplication.fetchTenantToken(
									provider.appId,
									tenantId!,
									{ forceRefresh: false },
								);
						const response: CredentialResponse = await Promise.race([
							operation,
							new Promise<never>((_, reject) => {
								timer = setTimeout(
									() => reject(new Error("Credential inspection timed out")),
									8000,
								);
							}),
						]);
						if (
							userId &&
							response.data &&
							(response.data.tenantId || undefined) !== personalTenantId
						)
							continue;
						credential = summarizeCredential(
							response,
							Date.now(),
							scope === "user",
						);
						if (credential.state === "present") token = response.data;
						else if (
							!personalApiKey &&
							credential.state === "missing" &&
							!response.ok
						)
							missing?.add(provider.appId);
					}
				} catch {
					console.warn("[connections] Credential inspection unavailable");
				} finally {
					if (timer) clearTimeout(timer);
				}
				const appReferences = references.references.get(provider.appId) ?? [];
				if (
					!isInventoryProviderVisible(
						credential.state,
						appReferences.length > 0,
						!!providerId || !!providerIds?.has(provider.appId),
					)
				)
					continue;
				// Only a personal default login can be adopted by a named slot.
				if (scope === "user" && token?.id)
					defaultTokenIds.set(provider.appId, token.id);
				rows.push({
					provider,
					...(scope === "tenant" &&
					provider.connectionType === "api_key" &&
					token &&
					credential.state === "present"
						? {
								selectedCredential:
									(await defaultTenantCredentialReference({
										masterKey: context.env.SECRETS_MASTER_KEY,
										organizationId,
										tenantId: tenantId ?? "",
										providerId: provider.appId,
										token: {
											...token,
											expiresAt: credential.expiresAt ?? undefined,
										},
									})) ?? undefined,
							}
						: {}),
					scope,
					accountState: credential.state,
					accountLabel: scope === "user" ? (context.user?.email ?? null) : null,
					accountEmail: token?.accessToken
						? await readGoogleAccountEmail(token.accessToken, credential.scopes)
						: null,
					isDefault: true,
					connection:
						credential.state === "present" || credential.state === "expired"
							? mapConnectionRecord({
									appId: provider.appId,
									providerName: provider.name,
									status: credential.reconnectNeeded
										? "reconnect_needed"
										: credential.state === "expired"
											? "expired"
											: "connected",
									connectedAt: null,
									tokenExpiresAt: credential.expiresAt,
									scopes: credential.scopes,
									tokenScope: scope,
									...(scope === "user"
										? {
												connectedByUserId: userId,
												connectedByEmail: context.user?.email,
											}
										: {}),
								})
							: null,
					references: appReferences,
					referencesComplete: references.complete,
					access: "not_evaluated",
					health: "not_checked",
				});
			}
		}),
	);
	missing?.save();
	return { defaultRows: rows, defaultTokenIds };
}
