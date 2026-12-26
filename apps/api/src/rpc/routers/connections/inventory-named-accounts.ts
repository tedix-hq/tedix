import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";
import type { ConnectionProvider } from "@tedix/api-contract/schemas/connections";
import type { listConnectionInstances } from "@tedix/db/queries/connection-instances";
import type { buildConnectionProviderMaps } from "@tedix/db/queries/connection-providers";
import { resolveConnectionAccessCheck } from "../../../services/connection-access-check";
import type { BaseContext } from "../../orpc";
import { fetchNamedConnection } from "./connection-candidates";
import { summarizeCredential } from "./credential-summary";
import type { AppPin, InventoryAccount } from "./inventory-accounts";
import { readGoogleAccountEmail } from "./personal-account-usage";
import type { ReferencedProviders } from "./provider-credential-profiles";
import { mapConnectionRecord } from "./url-and-scopes";

export async function readNamedInventoryAccounts(
	context: BaseContext,
	{
		organizationId,
		userId,
		tenantId,
		organizationMetadata,
		providers,
		references,
		instances,
		templateByAppId,
		appPin,
		check,
	}: {
		organizationId: string;
		userId: string | undefined;
		tenantId: string | null | undefined;
		organizationMetadata: Parameters<typeof resolveConnectionAccessCheck>[0];
		providers: readonly ConnectionProvider[];
		references: ReferencedProviders;
		instances: Awaited<ReturnType<typeof listConnectionInstances>>;
		templateByAppId: ReturnType<
			typeof buildConnectionProviderMaps
		>["byDescopeAppId"];
		appPin: (appId: string) => Promise<AppPin>;
		/** False lists the accounts as unknown without asking Descope. */
		check: boolean;
	},
): Promise<InventoryAccount[]> {
	const scope = userId ? "user" : "tenant";
	const rows: InventoryAccount[] = [];
	let instanceCursor = 0;
	await Promise.all(
		Array.from({ length: Math.min(6, instances.length) }, async () => {
			for (;;) {
				const instance = instances[instanceCursor++];
				if (!instance) return;
				const provider = providers.find(
					(provider) => provider.appId === instance.providerId,
				);
				if (!provider) continue;
				let credential: ReturnType<typeof summarizeCredential> = {
					state: "unknown",
					expiresAt: null,
					scopes: [],
				};
				let accountEmail: string | null = null;
				if (check)
					try {
						const token = await fetchNamedConnection(
							context,
							userId
								? { userId }
								: { organizationId, tenantId: tenantId ?? "" },
							provider.appId,
							instance.id,
							undefined,
							"inventory",
						);
						credential = token
							? summarizeCredential({
									ok: true,
									data: {
										accessToken: token.accessToken,
										accessTokenExpiry: token.expiresAt,
										reconnectNeeded: token.reconnectNeeded,
										scopes: token.scopes,
									},
								})
							: { state: "missing", expiresAt: null, scopes: [] };
						if (token && credential.state === "present")
							accountEmail = await readGoogleAccountEmail(
								token.accessToken,
								credential.scopes,
							);
					} catch {
						// Leaves the row "unknown"; isInventoryVerified reports it.
					}
				const appReferences: ConnectionInventoryRow["references"] = [];
				const bindingTargets: ConnectionInventoryRow["references"] = [];
				for (const reference of references.references.get(provider.appId) ??
					[]) {
					const config = await appPin(reference.appId);
					if (config.providerId === provider.appId) {
						if (
							!bindingTargets.some((target) => target.appId === reference.appId)
						)
							bindingTargets.push(reference);
						if (config.connectionInstanceId === instance.id)
							appReferences.push(reference);
					}
				}
				rows.push({
					provider,
					scope,
					connectionInstanceId: instance.id,
					instanceLabel: instance.label,
					hasStoredGrant: instance.tokenIds.length > 0,
					allowedResources: instance.allowedResources,
					accountLabel: instance.label,
					accountEmail,
					isDefault: false,
					accountState: credential.state,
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
									connectedByUserId: userId,
									connectedByEmail: context.user?.email,
								})
							: null,
					references: appReferences,
					bindingTargets,
					referencesComplete: references.complete,
					...(scope === "tenant"
						? {
								accessCheck: resolveConnectionAccessCheck(
									organizationMetadata,
									instance.id,
									{
										appId: provider.appId,
										category: templateByAppId.get(provider.appId)?.category,
									},
								),
							}
						: {}),
					access: "not_evaluated",
					health: "not_checked",
				});
			}
		}),
	);
	return rows;
}
