import * as z from "zod";
import {
	ExternalAgentIssuedMcpCredentialSchema,
	ExternalAgentScopesSchema,
} from "./external-agent-credential-schemas";
import {
	ExternalAgentPrincipalSchema,
	ExternalAgentSessionKeySchema,
	ExternalAgentSessionSchema,
} from "../schemas/external-agent-identity";

export const JsonRecordSchema = z.record(z.string(), z.unknown());

export const EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER =
	"mcp-edge-external-agent-workload-exchange";

export const ExternalAgentSessionExchangeInputSchema = z
	.object({
		organizationId: z.uuid(),
		principalId: z.uuid(),
		externalSessionKey: ExternalAgentSessionKeySchema,
		harness: z.string().min(1).max(120),
		harnessVersion: z.string().min(1).max(120),
		modelProvider: z.string().min(1).max(120),
		modelId: z.string().min(1).max(200),
		modelVersion: z.string().min(1).max(200),
		metadata: JsonRecordSchema.optional(),
		scopes: ExternalAgentScopesSchema,
		mcpServerUrl: z.url(),
		clientName: z.string().min(1).max(200).optional(),
	})
	.strict();

export const ExternalAgentSessionExchangeOutputSchema = z.object({
	session: ExternalAgentSessionSchema,
	credential: ExternalAgentIssuedMcpCredentialSchema,
});

/** Trusted MCP-edge header carrying a per-call owner-host Agent-Session id. */
export const OWNER_HOST_SESSION_HEADER = "X-Tedix-Auth-Owner-Host-Session-Id";

const OwnerHostHarnessSchema = z
	.string()
	.min(1)
	.max(120)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "harness must be a plain token");

export const OpenOwnerHostSessionInputSchema = z
	.object({
		harness: OwnerHostHarnessSchema,
		externalSessionKey: z
			.string()
			.min(3)
			.max(300)
			.regex(
				// Native ids may carry an underscore (an OpenCode `ses_` id).
				/^[A-Za-z0-9][A-Za-z0-9._-]*:[\w.:-]+$/,
				"externalSessionKey must be <harness>:<id>",
			)
			.optional()
			.describe(
				"Stable host session key in <harness>:<id> form. Omit to mint a fresh session; reuse it only with the identical harness/model tuple.",
			),
		harnessVersion: z.string().min(1).max(120),
		modelProvider: z.string().min(1).max(120),
		modelId: z.string().min(1).max(200),
		modelVersion: z.string().min(1).max(200),
	})
	.strict();

export const OwnerHostSessionPrincipalSchema =
	ExternalAgentPrincipalSchema.pick({ id: true, key: true, displayName: true });

export const OpenOwnerHostSessionOutputSchema = z.object({
	session: ExternalAgentSessionSchema,
	principal: OwnerHostSessionPrincipalSchema,
});

export type OpenOwnerHostSessionInput = z.infer<
	typeof OpenOwnerHostSessionInputSchema
>;
export type OpenOwnerHostSessionOutput = z.infer<
	typeof OpenOwnerHostSessionOutputSchema
>;

export type ExternalAgentSessionExchangeInput = z.infer<
	typeof ExternalAgentSessionExchangeInputSchema
>;
export type ExternalAgentSessionExchangeOutput = z.infer<
	typeof ExternalAgentSessionExchangeOutputSchema
>;
