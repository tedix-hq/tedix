import * as z from "zod";

export const PreparePersonalConnectionInputSchema = z.object({
	appId: z.string().min(1),
	scope: z.enum(["tenant", "user"]).default("user"),
	connectionInstanceId: z.uuid(),
	scopes: z.array(z.string()).optional(),
});

export const PreparePersonalConnectionOutputSchema = z.object({
	externalIdentifier: z.string(),
	userId: z.string(),
	scopes: z.array(z.string()),
});

export const StageConnectTicketInputSchema = z.object({
	appId: z.string().min(1).max(200),
	scope: z.enum(["tenant", "user"]).default("user"),
	connectionInstanceId: z.uuid().optional(),
});

export const StageConnectTicketOutputSchema = z.object({
	ticket: z.string(),
	expiresAt: z.string(),
});

export const RedeemConnectTicketInputSchema = z.object({
	ticket: z.string().min(1).max(200),
});

export const RedeemConnectTicketOutputSchema = z.object({
	appId: z.string(),
	scope: z.enum(["tenant", "user"]),
	connectionInstanceId: z.uuid().nullable(),
	/** Whether the provider grant was found and recorded on the named slot. */
	recorded: z.boolean(),
});

export const InitiateConnectionInputSchema = z.object({
	/** Descope outbound app ID to connect to */
	appId: z.string().min(1).max(200),
	/** Requested OAuth scopes (space-separated string or array) */
	scopes: z
		.union([z.string().max(4096), z.array(z.string().min(1).max(512)).max(100)])
		.optional(),
	/** Callback URL after OAuth flow completes */
	redirectUri: z.url().optional(),
	/** Who owns the account: the organization (default) or the caller */
	tokenScope: z.enum(["tenant", "user"]).optional(),
});

export const InitiateConnectionOutputSchema = z.object({
	/** URL to redirect the user to for OAuth authorization */
	redirectUrl: z.url(),
	/** State parameter for CSRF protection */
	state: z.string(),
});

export const SettleOutboundOAuthInputSchema = z.object({
	state: z.string().min(1).max(8192),
	code: z.string().min(1).max(4096).optional(),
	iss: z.string().min(1).max(2048).optional(),
	error: z.string().min(1).max(512).optional(),
});

export const SettleOutboundOAuthOutputSchema = z.object({
	status: z.enum(["success", "error"]),
	provider: z.string(),
	reason: z.string().optional(),
});

export const AdaptiveConnectInputSchema = z.object({
	/** Descope outbound app ID */
	appId: z.string().min(1),
	/** Where to redirect after the user grants OAuth consent */
	redirectUrl: z.url(),
	/** Optional Descope tenant ID to associate the token with */
	tenantId: z.string().optional(),
	/** Optional explicit scopes for this consent request */
	scopes: z.array(z.string()).optional(),
});

export const AdaptiveConnectOutputSchema = z.object({
	/** OAuth authorization URL — redirect the user here */
	url: z.url(),
});
