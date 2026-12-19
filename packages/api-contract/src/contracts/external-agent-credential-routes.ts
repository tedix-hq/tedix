import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	ExternalAgentIssuedMcpCredentialSchema,
	ExternalAgentScopesSchema,
} from "./external-agent-credential-schemas";

const OrganizationIdSchema = z.uuid().optional();

/** Short-lived MCP credentials issued for an active Agent-Session. */
export function createExternalAgentCredentialProcedures() {
	return {
		issueMcpCredential: oc
			.route({
				method: "POST",
				path: "/principals/{principalId}/sessions/{sessionId}/mcp-credential",
				summary: "Issue a short-lived MCP credential for an active session",
				successStatus: 201,
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					sessionId: z.uuid(),
					scopes: ExternalAgentScopesSchema,
					mcpServerUrl: z.url(),
					clientName: z.string().min(1).max(200).optional(),
				}),
			)
			.output(ExternalAgentIssuedMcpCredentialSchema),

		revokeMcpCredential: oc
			.route({
				mcp: {
					tool: "revoke_external_agent_mcp_credential",
					kind: "destructive",
					nameScopes: { revoke_external_agent_mcp_credential: "mcp:settings" },
				},
				method: "POST",
				path: "/principals/{principalId}/sessions/{sessionId}/mcp-credential/revoke",
				summary: "Revoke an MCP credential issued for this session",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					sessionId: z.uuid(),
					clientRecordId: z.string().min(1).max(300),
				}),
			)
			.output(z.object({ success: z.literal(true) })),
	};
}
