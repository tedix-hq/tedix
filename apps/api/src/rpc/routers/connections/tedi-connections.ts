import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { getDescopeManagement } from "../../../lib/descope-management";
import { ORPCError } from "@orpc/server";
import { AUTHZ } from "../../orpc-authorization";
import { type BaseContext, createUnavailableError } from "../../orpc";
import {
	type ConnectionToken,
	fetchConnectionToken,
	fetchTenantConnectionToken,
} from "@tedix/auth/connections";
import { runTokenChecks } from "./token-checks";
import { resolveTediTenantId } from "./connection-tenant-resolution";
import { mcpOrAuthOs } from "./policy-resolution";
import { resolveTediOwnerUserId } from "./tedi-owner-resolution";
import { mapConnectionRecord } from "./url-and-scopes";

/**
 * List connections available to a tedi.
 *
 * For each configured provider, checks for tenant-scoped and user-scoped tokens.
 * User-scoped tokens are resolved via the tedi owner's Descope userId.
 */
export const getTediConnections = mcpOrAuthOs.getTediConnections
	.use(AUTHZ.tedisRead)
	.handler(
		async ({
			input,
			context,
		}: {
			input: {
				tediId: string;
			};
			context: BaseContext;
		}) => {
			const { descopeTenantId, organizationId } = await resolveTediTenantId(
				context,
				input.tediId,
			);
			const ownerUserId = await resolveTediOwnerUserId(
				context,
				input.tediId,
				organizationId,
			);
			const client = getDescopeManagement(context.env, true);
			try {
				const response =
					await client.management.outboundApplication.loadAllApplications();
				if (!response.ok || !response.data) {
					throw createUnavailableError(
						"descope_applications_unavailable",
						"Tedi connections could not be verified; retry shortly",
					);
				}
				const apps = response.data;
				const connections: ReturnType<typeof mapConnectionRecord>[] = [];
				// Check a few apps at a time (mirrors getUserConnections).
				const checks = apps.flatMap((app, index) => [
					{
						index,
						appId: app.id,
						tokenScope: "tenant" as const,
						fetch: () =>
							fetchTenantConnectionToken(client, app.id, descopeTenantId),
					},
					...(ownerUserId
						? [
								{
									index,
									appId: app.id,
									tokenScope: "user" as const,
									fetch: () =>
										fetchConnectionToken(client, app.id, ownerUserId),
								},
							]
						: []),
				]);
				const checked = await runTokenChecks(
					checks,
					"[Connections] Failed to check tedi connection",
				);
				const tenantResults: (ConnectionToken | null)[] = [];
				const userResults: (ConnectionToken | null)[] = [];
				checks.forEach((check, i) => {
					(check.tokenScope === "tenant" ? tenantResults : userResults)[
						check.index
					] = checked[i]?.token ?? null;
				});
				const now = Math.floor(Date.now() / 1000);
				for (let i = 0; i < apps.length; i++) {
					const app = apps[i];
					if (!app) continue;
					const tenantToken = tenantResults[i];
					const userToken = userResults[i];
					if (tenantToken) {
						const expiresAt =
							typeof tenantToken.expiresAt === "number" &&
							tenantToken.expiresAt > 0
								? tenantToken.expiresAt
								: null;
						const isExpired = expiresAt != null && expiresAt < now;
						connections.push(
							mapConnectionRecord({
								appId: app.id,
								providerName: app.name,
								status: tenantToken.reconnectNeeded
									? "reconnect_needed"
									: isExpired
										? "expired"
										: "connected",
								connectedAt: null,
								tokenExpiresAt: expiresAt,
								scopes: Array.isArray(tenantToken.scopes)
									? tenantToken.scopes
									: [],
								tokenScope: "tenant",
							}),
						);
					}
					if (userToken) {
						const expiresAt =
							typeof userToken.expiresAt === "number" && userToken.expiresAt > 0
								? userToken.expiresAt
								: null;
						const isExpired = expiresAt != null && expiresAt < now;
						connections.push(
							mapConnectionRecord({
								appId: app.id,
								providerName: app.name,
								status: userToken.reconnectNeeded
									? "reconnect_needed"
									: isExpired
										? "expired"
										: "connected",
								connectedAt: null,
								tokenExpiresAt: expiresAt,
								scopes: Array.isArray(userToken.scopes) ? userToken.scopes : [],
								tokenScope: "user",
								connectedByUserId: ownerUserId,
							}),
						);
					}
				}
				return {
					data: connections,
				};
			} catch (error) {
				if (error instanceof ORPCError) throw error;
				console.error("[Connections] Failed to list tedi connections", {
					exception: safeExceptionTopology(error),
				});
				throw createUnavailableError(
					"tedi_connections_lookup_failed",
					"Tedi connections could not be verified; retry shortly",
				);
			}
		},
	);
