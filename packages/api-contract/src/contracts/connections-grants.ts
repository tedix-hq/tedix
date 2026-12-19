import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	OrganizationAccountAccessInputSchema,
	OrganizationAccountAccessSchema,
} from "../schemas/connection-account-access";
import {
	ConnectionAccessCheckSchema,
	ConnectionInventoryInputSchema,
	ConnectionInventorySchema,
} from "../schemas/connection-inventory";
import {
	ConnectionAllowedResourcesSchema,
	ConnectionConsumerGrantsSchema,
} from "../schemas/connection-credentials";
import {
	SaveExportToDriveInputSchema,
	SaveExportToDriveOutputSchema,
} from "../schemas/drive-export-save";
import {
	UncheckedConnectionSchema,
	UserConnectionSchema,
} from "../schemas/connections";
import {
	destructiveAuditReason,
	StatelessDestructiveConfirmationShape,
} from "@tedix/api-contract/schemas/destructive-confirmation";

export const connectionGrantsProcedures = {
	getAllowedResources: oc
		.route({
			method: "GET",
			path: "/allowed-resources",
			summary: "Read allowed resources",
			mcp: { scope: "mcp:settings.read" },
		})
		.input(
			z.object({
				id: z.uuid().optional(),
				providerId: z.string().min(1).max(200),
			}),
		)
		.output(
			z.object({
				allowedResources: ConnectionAllowedResourcesSchema.nullable(),
			}),
		),
	setAllowedResources: oc
		.route({
			method: "PUT",
			path: "/allowed-resources",
			summary: "Choose allowed resources",
			mcp: { scope: "mcp:settings.admin" },
		})
		.input(
			z.object({
				id: z.uuid().optional(),
				providerId: z.string().min(1).max(200),
				allowedResources: ConnectionAllowedResourcesSchema.nullable(),
			}),
		)
		.output(
			z.object({
				allowedResources: ConnectionAllowedResourcesSchema.nullable(),
			}),
		),
	getConsumerGrants: oc
		.route({
			method: "GET",
			path: "/consumer-grants",
			summary: "Read connection consumers",
			mcp: { scope: "mcp:settings.read" },
		})
		.input(
			z.object({
				providerId: z.string().min(1).max(200),
				scope: z.enum(["tenant", "user"]).optional(),
				connectionInstanceId: z.uuid().optional(),
			}),
		)
		.output(ConnectionConsumerGrantsSchema),
	setConsumerGrants: oc
		.route({
			method: "PUT",
			path: "/consumer-grants",
			summary: "Choose connection consumers",
			mcp: { scope: "mcp:settings.admin" },
		})
		.input(
			z.object({
				providerId: z.string().min(1).max(200),
				scope: z.enum(["tenant", "user"]).optional(),
				connectionInstanceId: z.uuid().optional(),
				policy: ConnectionConsumerGrantsSchema,
			}),
		)
		.output(z.object({ success: z.literal(true) })),
	createConnectionInstance: oc
		.route({
			method: "POST",
			path: "/instances",
			summary: "Add account",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				appId: z.string().min(1),
				scope: z.enum(["tenant", "user"]).default("user"),
				label: z.string().trim().min(1).max(100),
				/** Pin the owner's current default login instead of adding a new one. */
				adoptDefault: z.boolean().optional(),
				allowedResources: ConnectionAllowedResourcesSchema.optional(),
			}),
		)
		.output(z.object({ id: z.uuid(), appId: z.string(), label: z.string() })),
	renameConnectionInstance: oc
		.route({
			method: "PATCH",
			path: "/instances/{id}",
			summary: "Rename account",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				id: z.uuid(),
				label: z.string().trim().min(1).max(100),
				scope: z.enum(["tenant", "user"]).default("user"),
			}),
		)
		.output(z.object({ success: z.literal(true) })),
	saveExportToDrive: oc
		.route({
			method: "POST",
			path: "/drive-exports",
			summary: "Save an export to your drive",
			description:
				"Save one exported file to the signed-in person's own connected drive, in its top folder. Never uses an organization account.",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(SaveExportToDriveInputSchema)
		.output(SaveExportToDriveOutputSchema),
	setConnectionAccessCheck: oc
		.route({
			method: "PUT",
			path: "/instances/{id}/access-check",
			summary: "Set account access check",
			description:
				"Org admin override of 'check each person's access' on an organization account. null returns the account to its provider default.",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				id: z.uuid(),
				checkEachPersonsAccess: z.boolean().nullable(),
			}),
		)
		.output(ConnectionAccessCheckSchema),
	preparePersonalConnection: oc
		.route({
			method: "POST",
			path: "/instances/prepare",
			summary: "Authorize account handoff",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				appId: z.string().min(1),
				scope: z.enum(["tenant", "user"]).default("user"),
				connectionInstanceId: z.uuid(),
				scopes: z.array(z.string()).optional(),
			}),
		)
		.output(
			z.object({
				externalIdentifier: z.string(),
				userId: z.string(),
				scopes: z.array(z.string()),
			}),
		),
	/**
	 * Stage an OAuth connect before the consent window leaves our origin.
	 * The raw ticket is returned once and never stored; redeeming it is the
	 * only way a consent return completes the connection.
	 */
	stageConnectTicket: oc
		.route({
			method: "POST",
			path: "/connect-tickets",
			summary: "Stage connection ticket",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				appId: z.string().min(1).max(200),
				scope: z.enum(["tenant", "user"]).default("user"),
				connectionInstanceId: z.uuid().optional(),
			}),
		)
		.output(z.object({ ticket: z.string(), expiresAt: z.string() })),
	/**
	 * Complete a staged connect over the signed-in session of the person who
	 * staged it: single use, bound to that person and organization.
	 */
	redeemConnectTicket: oc
		.route({
			method: "POST",
			path: "/connect-tickets/redeem",
			summary: "Redeem connection ticket",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(z.object({ ticket: z.string().min(1).max(200) }))
		.output(
			z.object({
				appId: z.string(),
				scope: z.enum(["tenant", "user"]),
				connectionInstanceId: z.uuid().nullable(),
				/** Whether the provider grant was found and recorded on the named slot. */
				recorded: z.boolean(),
			}),
		),
	bindConnectionInstance: oc
		.route({
			method: "POST",
			path: "/instances/bind",
			summary: "Select account for app",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				appId: z.uuid(),
				providerId: z.string().min(1),
				scope: z.enum(["tenant", "user"]).default("user"),
				connectionInstanceId: z.uuid(),
			}),
		)
		.output(z.object({ success: z.literal(true) })),
	getConnectionsOverview: oc
		.route({
			method: "GET",
			path: "/overview",
			summary: "Get connections overview",
			description:
				"Inspect organization or personal accounts and app references. Use my_accounts for your personal accounts and their usage and agent grants across selected organizations. Filter attention for confirmed missing or expired credentials, or unchecked for restricted or unknown accounts. Unchecked accounts are excluded from attention. Never returns secrets.",
		})
		.input(ConnectionInventoryInputSchema)
		.output(ConnectionInventorySchema),
	listOrganizationAccountAccess: oc
		.route({
			method: "GET",
			path: "/organization-account-access",
			summary: "List organization account access",
			description:
				"Read connected account slots, authorized agent and skill policies, and last observed use in the current organization. Requires connection administration. Returns no credentials.",
			mcp: { scope: "mcp:settings.admin" },
		})
		.input(OrganizationAccountAccessInputSchema)
		.output(OrganizationAccountAccessSchema),

	/**
	 * List a user's active connections
	 * GET /connections/me
	 */
	getUserConnections: oc
		.route({
			method: "GET",
			path: "/me",
			summary: "List user connections",
			description:
				"List all active OAuth connections for the authenticated user",
			mcp: { scope: "mcp:settings.read" },
		})
		.input(z.object({}).optional())
		.output(
			z.object({
				data: z.array(UserConnectionSchema),
				unchecked: z.array(UncheckedConnectionSchema).optional(),
			}),
		),

	/**
	 * Initiate an OAuth connection flow
	 * POST /connections/connect
	 * Returns a redirect URL to start the OAuth flow
	 */
	initiateConnection: oc
		.route({
			method: "POST",
			path: "/connect",
			summary: "Initiate OAuth connection",
			description:
				"Start an OAuth connection flow with a provider. Returns a redirect URL.",
		})
		.input(
			z.object({
				/** Descope outbound app ID to connect to */
				appId: z.string().min(1).max(200),
				/** Requested OAuth scopes (space-separated string or array) */
				scopes: z
					.union([
						z.string().max(4096),
						z.array(z.string().min(1).max(512)).max(100),
					])
					.optional(),
				/** Callback URL after OAuth flow completes */
				redirectUri: z.url().optional(),
				/** Who owns the account: the organization (default) or the caller */
				tokenScope: z.enum(["tenant", "user"]).optional(),
			}),
		)
		.output(
			z.object({
				/** URL to redirect the user to for OAuth authorization */
				redirectUrl: z.url(),
				/** State parameter for CSRF protection */
				state: z.string(),
			}),
		),

	/**
	 * Finish an OAuth connection after the provider returned. Only the
	 * person who started it, in the organization they started it in, can
	 * finish it; the grant is stored here and nowhere earlier.
	 */
	settleOutboundOAuth: oc
		.route({
			method: "POST",
			path: "/connect/settle",
			summary: "Finish OAuth connection",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(
			z.object({
				state: z.string().min(1).max(8192),
				code: z.string().min(1).max(4096).optional(),
				iss: z.string().min(1).max(2048).optional(),
				error: z.string().min(1).max(512).optional(),
			}),
		)
		.output(
			z.object({
				status: z.enum(["success", "error"]),
				provider: z.string(),
				reason: z.string().optional(),
			}),
		),

	/**
	 * Disconnect a user's connection to a provider
	 * DELETE /connections/{appId}
	 */
	disconnectProvider: oc
		.route({
			method: "DELETE",
			path: "/{appId}",
			summary: "Disconnect provider",
			description:
				"Remove either an organization-level or personal OAuth connection to a provider.",
			successStatus: 200,
			mcp: { scope: "mcp:settings.admin" },
		})
		.input(
			z.object({
				...StatelessDestructiveConfirmationShape,
				reason: destructiveAuditReason(
					"Audit reason for the confirmed provider disconnect",
				),
				appId: z.string().min(1),
				/** The exact credential scope to disconnect. */
				tokenScope: z.enum(["tenant", "user"]),
				connectionInstanceId: z.uuid().optional(),
			}),
		)
		.output(
			z.object({
				success: z.literal(true),
				message: z.string(),
			}),
		),

	/**
	 * List connections available to a tedi
	 * GET /connections/tedi/{tediId}
	 *
	 * Auth: tk_ access key or service token
	 * Lists providers with tenant-scoped connection status
	 */
	getTediConnections: oc
		.route({
			method: "GET",
			path: "/tedi/{tediId}",
			summary: "List tedi connections",
			description:
				"List available OAuth connections for a tedi based on its organization's configured providers and tenant-scoped tokens",
			mcp: { scope: "mcp:settings.read" },
		})
		.input(
			z.object({
				tediId: z.uuid(),
			}),
		)
		.output(
			z.object({
				data: z.array(UserConnectionSchema),
			}),
		),

	/**
	 * Adaptive Connect — get an OAuth authorization URL for a connection
	 * POST /connections/adaptive-connect
	 *
	 * Used when a tool needs an OAuth token that doesn't exist yet or when
	 * additional consent is needed. Returns a URL to redirect the user through
	 * the provider's OAuth flow. Scopes default to connection config but can be
	 * explicitly constrained for least-privilege consent.
	 * Auth: user JWT only (raw token forwarded to Descope as MCP access token).
	 */
	adaptiveConnect: oc
		.route({
			method: "POST",
			path: "/adaptive-connect",
			summary: "Get OAuth connection URL (Adaptive Connect)",
			description:
				"Request an OAuth authorization URL for a connection. Redirect the user to the returned URL to grant access. Scopes are defined in the connection configuration.",
			mcp: {
				tool: "get_adaptive_connection_url",
				renameFrom: "adaptive_connect",
				scope: "mcp:settings.write",
			},
		})
		.input(
			z.object({
				/** Descope outbound app ID */
				appId: z.string().min(1),
				/** Where to redirect after the user grants OAuth consent */
				redirectUrl: z.url(),
				/** Optional Descope tenant ID to associate the token with */
				tenantId: z.string().optional(),
				/** Optional explicit scopes for this consent request */
				scopes: z.array(z.string()).optional(),
			}),
		)
		.output(
			z.object({
				/** OAuth authorization URL — redirect the user here */
				url: z.url(),
			}),
		),

	/**
	 * Disconnect a tedi from a connection provider
	 * DELETE /connections/tedi/{tediId}/{appId}
	 */
	disconnectTediProvider: oc
		.route({
			method: "DELETE",
			path: "/tedi/{tediId}/{appId}",
			summary: "Disconnect tedi from provider",
			description:
				"Remove a tedi's connection to a provider and delete stored tokens or API keys",
			successStatus: 200,
			mcp: { scope: "mcp:settings.admin" },
		})
		.input(
			z.object({
				...StatelessDestructiveConfirmationShape,
				reason: destructiveAuditReason(
					"Audit reason for the confirmed tedi provider disconnect",
				),
				tediId: z.uuid(),
				appId: z.string().min(1),
			}),
		)
		.output(
			z.object({
				success: z.literal(true),
				message: z.string(),
			}),
		),
};
