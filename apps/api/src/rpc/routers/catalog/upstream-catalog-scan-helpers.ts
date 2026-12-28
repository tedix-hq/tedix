import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import type { propagateTools } from "@tedix/db/queries/catalog/fork-propagation";
import { externalCatalogScanHeaders } from "../../../lib/catalog-internal-scan";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import type { CatalogAppRecord } from "./policy-quality";

export const PROPAGATION_MUTATING_ACTIONS = new Set([
	"created",
	"updated_schema",
	"updated_description",
	"updated_metadata",
]);

/** Distinct fork app ids actually mutated by a (non-dry-run) propagation. */
export function propagationChangedAppIds(
	result: Awaited<ReturnType<typeof propagateTools>>,
): string[] {
	if (result.dryRun) return [];
	return [
		...new Set(
			result.results
				.filter((item) => PROPAGATION_MUTATING_ACTIONS.has(item.action))
				.map((item) => item.targetAppId),
		),
	];
}

export async function resolveCatalogScanHeaders(
	context: BaseContext,
	catalogApp: CatalogAppRecord,
): Promise<Record<string, string> | undefined> {
	const { db } = context;
	let lookupFailure: ConnectionTokenLookupError | undefined;
	if (catalogApp.scanConnectionId && catalogApp.scanOrganizationId) {
		const connectionId = catalogApp.scanConnectionId;
		const header = catalogApp.scanConnectionHeader || "Authorization";
		const template = catalogApp.scanConnectionTemplate || "{token}";
		let resolvedToken: string | undefined;
		if (context.env.DESCOPE_MANAGEMENT_KEY) {
			const { getManagementClient } = await import("@tedix/auth/client");
			const { fetchConnectionToken, fetchTenantConnectionToken } =
				await import("@tedix/auth/connections");
			const { getMembersByOrganization } =
				await import("@tedix/db/queries/member-memberships");
			const { getOrganizationById } =
				await import("@tedix/db/queries/organizations/records");
			const descopeClient = getManagementClient({
				DESCOPE_PROJECT_ID: context.env.DESCOPE_PROJECT_ID,
				DESCOPE_MANAGEMENT_KEY: context.env.DESCOPE_MANAGEMENT_KEY,
				DESCOPE_BASE_URL: context.env.DESCOPE_BASE_URL,
			});
			const org = await getOrganizationById(db, catalogApp.scanOrganizationId);
			const owners = await getMembersByOrganization(
				db,
				catalogApp.scanOrganizationId,
				{
					role: "owner",
					status: "active",
					limit: 3,
				},
			);
			const admins =
				owners.length === 0
					? await getMembersByOrganization(db, catalogApp.scanOrganizationId, {
							role: "admin",
							status: "active",
							limit: 3,
						})
					: [];
			for (const member of [...owners, ...admins]) {
				if (!member.descopeUserId) continue;
				try {
					const userResult = await fetchConnectionToken(
						descopeClient,
						connectionId,
						member.descopeUserId,
					);
					if (userResult?.accessToken) {
						resolvedToken = userResult.accessToken;
						break;
					}
				} catch (error) {
					lookupFailure =
						error instanceof ConnectionTokenLookupError
							? error
							: new ConnectionTokenLookupError();
				}
			}
			if (!resolvedToken && org?.descopeTenantId) {
				try {
					const tenantResult = await fetchTenantConnectionToken(
						descopeClient,
						connectionId,
						org.descopeTenantId,
					);
					resolvedToken = tenantResult?.accessToken;
				} catch (error) {
					lookupFailure =
						error instanceof ConnectionTokenLookupError
							? error
							: new ConnectionTokenLookupError();
				}
			}
		}
		if (resolvedToken) {
			const headers = externalCatalogScanHeaders(
				{ [header]: template.replace("{token}", resolvedToken) },
				context.env.PLATFORM_SERVICE_TOKEN,
			);
			if (headers) return headers;
		}
	}
	if (catalogApp.scanAuthHeaders && context.env.SECRETS_MASTER_KEY) {
		try {
			const { decryptCatalogAppSecret } =
				await import("@tedix/db/utils/secrets-encryption");
			const decrypted = await decryptCatalogAppSecret(
				context.env.SECRETS_MASTER_KEY,
				catalogApp.id,
				catalogApp.scanAuthHeaders,
			);
			const headers = externalCatalogScanHeaders(
				JSON.parse(decrypted) as Record<string, string>,
				context.env.PLATFORM_SERVICE_TOKEN,
			);
			if (headers) return headers;
		} catch (error) {
			console.warn(
				`[Catalog] Failed to decrypt scan auth headers for ${catalogApp.slug ?? catalogApp.id}`,
				{ exception: safeExceptionTopology(error) },
			);
		}
	}
	if (lookupFailure)
		throw createError(ErrorCodes.SERVICE_UNAVAILABLE, lookupFailure.message);
	return undefined;
}
