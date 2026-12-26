import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	OrganizationAccountAccessInputSchema,
	OrganizationAccountAccessSchema,
} from "../schemas/connection-account-access";
import {
	AdaptiveConnectInputSchema,
	AdaptiveConnectOutputSchema,
	InitiateConnectionInputSchema,
	InitiateConnectionOutputSchema,
	PreparePersonalConnectionInputSchema,
	PreparePersonalConnectionOutputSchema,
	RedeemConnectTicketInputSchema,
	RedeemConnectTicketOutputSchema,
	SettleOutboundOAuthInputSchema,
	SettleOutboundOAuthOutputSchema,
	StageConnectTicketInputSchema,
	StageConnectTicketOutputSchema,
} from "../schemas/connection-authorization";
import { ConnectionConsumerGrantsSchema } from "../schemas/connection-credentials";
import {
	AllowedResourcesOutputSchema,
	ConnectionGrantSuccessOutputSchema,
	DisconnectProviderInputSchema,
	DisconnectProviderOutputSchema,
	DisconnectTediProviderInputSchema,
	GetAllowedResourcesInputSchema,
	GetConsumerGrantsInputSchema,
	GetTediConnectionsInputSchema,
	GetTediConnectionsOutputSchema,
	GetUserConnectionsInputSchema,
	GetUserConnectionsOutputSchema,
	SetAllowedResourcesInputSchema,
	SetConsumerGrantsInputSchema,
} from "../schemas/connection-grants";
import {
	BindConnectionInstanceInputSchema,
	CreateConnectionInstanceInputSchema,
	CreateConnectionInstanceOutputSchema,
	RenameConnectionInstanceInputSchema,
	SetConnectionAccessCheckInputSchema,
} from "../schemas/connection-instances";
import {
	ConnectionAccessCheckSchema,
	ConnectionInventoryInputSchema,
	ConnectionInventorySchema,
} from "../schemas/connection-inventory";
import {
	SaveExportToDriveInputSchema,
	SaveExportToDriveOutputSchema,
} from "../schemas/drive-export-save";

export const connectionGrantsProcedures = {
	getAllowedResources: oc
		.route({
			method: "GET",
			path: "/allowed-resources",
			summary: "Read allowed resources",
			mcp: { scope: "mcp:settings.read" },
		})
		.input(GetAllowedResourcesInputSchema)
		.output(AllowedResourcesOutputSchema),
	setAllowedResources: oc
		.route({
			method: "PUT",
			path: "/allowed-resources",
			summary: "Choose allowed resources",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.admin" },
		})
		.input(SetAllowedResourcesInputSchema)
		.output(AllowedResourcesOutputSchema),
	getConsumerGrants: oc
		.route({
			method: "GET",
			path: "/consumer-grants",
			summary: "Read connection consumers",
			mcp: { scope: "mcp:settings.read" },
		})
		.input(GetConsumerGrantsInputSchema)
		.output(ConnectionConsumerGrantsSchema),
	setConsumerGrants: oc
		.route({
			method: "PUT",
			path: "/consumer-grants",
			summary: "Choose connection consumers",
			mcp: { scope: "mcp:settings.admin" },
		})
		.input(SetConsumerGrantsInputSchema)
		.output(ConnectionGrantSuccessOutputSchema),
	createConnectionInstance: oc
		.route({
			method: "POST",
			path: "/instances",
			summary: "Add account",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(CreateConnectionInstanceInputSchema)
		.output(CreateConnectionInstanceOutputSchema),
	renameConnectionInstance: oc
		.route({
			method: "PATCH",
			path: "/instances/{id}",
			summary: "Rename account",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(RenameConnectionInstanceInputSchema)
		.output(ConnectionGrantSuccessOutputSchema),
	saveExportToDrive: oc
		.route({
			method: "POST",
			path: "/drive-exports",
			summary: "Save an export to your drive",
			description:
				"Save one exported file to the signed-in person's own connected drive, in its top folder. Never uses an organization account.",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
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
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(SetConnectionAccessCheckInputSchema)
		.output(ConnectionAccessCheckSchema),
	preparePersonalConnection: oc
		.route({
			method: "POST",
			path: "/instances/prepare",
			summary: "Authorize account handoff",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(PreparePersonalConnectionInputSchema)
		.output(PreparePersonalConnectionOutputSchema),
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
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(StageConnectTicketInputSchema)
		.output(StageConnectTicketOutputSchema),
	/**
	 * Complete a staged connect over the signed-in session of the person who
	 * staged it: single use, bound to that person and organization.
	 */
	redeemConnectTicket: oc
		.route({
			method: "POST",
			path: "/connect-tickets/redeem",
			summary: "Redeem connection ticket",
			mcp: { hidden: true, retired: true, scope: "mcp:settings.write" },
		})
		.input(RedeemConnectTicketInputSchema)
		.output(RedeemConnectTicketOutputSchema),
	bindConnectionInstance: oc
		.route({
			method: "POST",
			path: "/instances/bind",
			summary: "Select account for app",
			mcp: { scope: "mcp:settings.write" },
		})
		.input(BindConnectionInstanceInputSchema)
		.output(ConnectionGrantSuccessOutputSchema),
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
		.input(GetUserConnectionsInputSchema)
		.output(GetUserConnectionsOutputSchema),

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
		.input(InitiateConnectionInputSchema)
		.output(InitiateConnectionOutputSchema),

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
		.input(SettleOutboundOAuthInputSchema)
		.output(SettleOutboundOAuthOutputSchema),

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
			mcp: { hidden: true, retired: true, scope: "mcp:settings.admin" },
		})
		.input(DisconnectProviderInputSchema)
		.output(DisconnectProviderOutputSchema),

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
		.input(GetTediConnectionsInputSchema)
		.output(GetTediConnectionsOutputSchema),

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
				hidden: true,
				retired: true,
				tool: "get_adaptive_connection_url",
				renameFrom: "adaptive_connect",
				scope: "mcp:settings.write",
			},
		})
		.input(AdaptiveConnectInputSchema)
		.output(AdaptiveConnectOutputSchema),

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
			mcp: { hidden: true, retired: true, scope: "mcp:settings.admin" },
		})
		.input(DisconnectTediProviderInputSchema)
		.output(DisconnectProviderOutputSchema),
};
