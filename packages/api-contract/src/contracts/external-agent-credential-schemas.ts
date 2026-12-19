import * as z from "zod";

export const EXTERNAL_AGENT_SCOPE_LIMIT = 64;
export const ExternalAgentScopesSchema = z
	.array(z.string().min(1).max(160))
	.min(1)
	.max(EXTERNAL_AGENT_SCOPE_LIMIT);

/** Short-lived MCP bearer returned by session exchange and credential issue. */
export const ExternalAgentIssuedMcpCredentialSchema = z.object({
	accessToken: z.string().min(1),
	clientRecordId: z.string().min(1),
	expiresIn: z.number().int().positive(),
	mcpServerUrl: z.url(),
});

/** Trusted MCP-edge header carrying a session bearer for an audience change. */
export const EXTERNAL_AGENT_SESSION_BEARER_HEADER =
	"X-Tedix-External-Agent-Session-Bearer";

/**
 * Body of `POST /external-agents/credential`: exchange a valid session bearer
 * for one bound to another Tedix MCP resource. Scopes default to the bearer's
 * own and may only narrow; the new bearer never outlives the presented one.
 */
export const ExternalAgentCredentialAudienceInputSchema = z
	.object({
		mcpServerUrl: z.url(),
		scopes: ExternalAgentScopesSchema.optional(),
	})
	.strict();
