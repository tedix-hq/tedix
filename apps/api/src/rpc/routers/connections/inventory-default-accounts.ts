import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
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
import { readGoogleAccountEmail } from "./personal-account-usage";
import type { ReferencedProviders } from "./provider-credential-profiles";
import { mapConnectionRecord } from "./url-and-scopes";

/**
 * How long this isolate remembers that Descope stores no token for one
 * account and app. One page asks for the overview several times within
 * seconds, and each ask would repeat the same lookup for every app. Kept short
 * because a person who connects the app right after a miss is shown it as not
 * connected until this passes.
 */
const MISSING_TOKEN_MEMORY_MS = 15_000;
const MISSING_TOKEN_MEMORY_LIMIT = 2_000;
const missingTokenUntil = new Map<string, number>();

function rememberedMissingToken(key: string, now: number): boolean {
	const until = missingTokenUntil.get(key);
	if (until === undefined) return false;
	if (until > now) return true;
	missingTokenUntil.delete(key);
	return false;
}

function rememberMissingToken(key: string, now: number): void {
	if (missingTokenUntil.size >= MISSING_TOKEN_MEMORY_LIMIT) {
		for (const [entry, until] of missingTokenUntil)
			if (until <= now) missingTokenUntil.delete(entry);
		if (missingTokenUntil.size >= MISSING_TOKEN_MEMORY_LIMIT)
			missingTokenUntil.clear();
	}
	missingTokenUntil.set(key, now + MISSING_TOKEN_MEMORY_MS);
}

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
	}: {
		organizationId: string;
		userId: string | undefined;
		tenantId: string | null | undefined;
		client: ReturnType<typeof getDescopeManagement>;
		providers: readonly ConnectionProvider[];
		references: ReferencedProviders;
		providerId?: string;
		providerIds?: ReadonlySet<string>;
	},
) {
	const scope = userId ? "user" : "tenant";
	const rows: InventoryAccount[] = [];
	const defaultTokenIds = new Map<string, string>();
	// Bound concurrency without serializing every provider request. Each request has a deadline.
	let cursor = 0;
	await Promise.all(
		Array.from({ length: Math.min(6, providers.length) }, async () => {
			for (;;) {
				const provider = providers[cursor++];
				if (!provider) return;
				let credential: ReturnType<typeof summarizeCredential> = {
					state: "unknown",
					expiresAt: null,
					scopes: [],
				};
				let timer: ReturnType<typeof setTimeout> | undefined;
				let token: CredentialResponse["data"];
				const missKey = `${scope}:${userId || tenantId}:${provider.appId}`;
				try {
					if (rememberedMissingToken(missKey, Date.now())) {
						credential = { state: "missing", expiresAt: null, scopes: [] };
					} else if (client && (userId || tenantId)) {
						const operation = userId
							? client.management.outboundApplication.fetchToken(
									provider.appId,
									userId,
									undefined,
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
						credential = summarizeCredential(
							response,
							Date.now(),
							scope === "user",
						);
						if (credential.state === "present") token = response.data;
						else if (credential.state === "missing" && !response.ok)
							rememberMissingToken(missKey, Date.now());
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
	return { defaultRows: rows, defaultTokenIds };
}
