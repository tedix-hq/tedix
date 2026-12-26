import { signedInOnly } from "../utils/signed-in-route";
import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { ExternalAgentScopesSchema } from "./external-agent-credential-schemas";
import {
	JsonRecordSchema,
	OpenOwnerHostSessionInputSchema,
	OpenOwnerHostSessionOutputSchema,
} from "./external-agent-session-schemas";
import {
	ExternalAgentKnowledgeCheckpointSchema,
	ExternalAgentKnowledgeDispositionSchema,
	ExternalAgentPrincipalSchema,
	ExternalAgentSessionKeySchema,
	ExternalAgentSessionSchema,
} from "../schemas/external-agent-identity";

const OrganizationIdSchema = z.uuid().optional();

/** Agent-Session issuance, edge resolution, knowledge receipts and teardown. */
export function createExternalAgentSessionProcedures() {
	return {
		openOwnerHostSession: oc
			.route({
				method: "POST",
				path: "/owner-host-sessions",
				summary:
					"Start an owner-bound Agent-Session for the calling plugin host",
				description:
					"For MCP-only hosts that authenticate as their human owner. The caller's own owner_user principal in the current organization is created on first use; the session is owner-asserted, never credit eligible, and never counts as independent review. Pass the returned session id as the Code Mode agentSessionId argument so Work admission attributes those calls to this session. No credential is issued.",
				successStatus: 201,
				mcp: {
					tool: "start_external_agent_session_for_host",
					kind: "write",
					toolScope: "mcp:work.write",
					nameScopes: { start_external_agent_session_for_host: "mcp:settings" },
					scope: "mcp:work.write",
				},
			})
			.input(OpenOwnerHostSessionInputSchema)
			.output(OpenOwnerHostSessionOutputSchema),

		resolveOwnerHostSession: oc
			.route({
				method: "POST",
				path: "/internal/owner-host-session",
				summary:
					"Resolve the caller's active owner-host Agent-Session for a trusted edge",
			})
			.input(
				z.strictObject({
					sessionId: z.uuid(),
					candidateOrganizationIds: z.array(z.uuid()).min(1).max(10).optional(),
				}),
			)
			.output(OpenOwnerHostSessionOutputSchema),

		authorizeWorkloadSession: oc
			.route({
				method: "POST",
				path: "/principals/{principalId}/workload-sessions",
				summary:
					"Verify and consume a workload or M2M assertion before session issuance",
				description:
					"The bearer is a GitHub Actions OIDC token for a `github_actions_oidc` principal, or a Descope AIH client-credentials token minted by an `aih_m2m` principal's own client. Each assertion is consumed once.",
			})
			.input(
				z
					.object({
						organizationId: z.uuid(),
						principalId: z.uuid(),
						subjectToken: z.string().min(1),
						externalSessionKey: ExternalAgentSessionKeySchema,
						harness: z.string().min(1).max(120),
						harnessVersion: z.string().min(1).max(120),
						modelProvider: z.string().min(1).max(120),
						modelId: z.string().min(1).max(200),
						modelVersion: z.string().min(1).max(200),
						metadata: JsonRecordSchema.optional().describe(
							"Optional harness context persisted for audit; it grants no identity, tenant, or scope authority",
						),
						scopes: ExternalAgentScopesSchema,
					})
					.strict(),
			)
			.output(
				z.object({
					session: ExternalAgentSessionSchema,
					grantToken: z.string().min(1),
				}),
			),

		recordKnowledgeCheckpoint: oc
			.route({
				mcp: {
					tool: "record_external_agent_knowledge_checkpoint",
					kind: "write",
					toolScope: "mcp:work.write",
					nameScopes: {
						record_external_agent_knowledge_checkpoint: "mcp:observe",
					},
				},
				method: "POST",
				path: "/principals/{principalId}/sessions/{sessionId}/knowledge/checkpoints",
				summary: "Record a bounded knowledge checkpoint receipt",
				description:
					"The full packet remains in the Work Item or artifact store; the session keeps a compact provenance receipt.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					sessionId: z.uuid(),
					idempotencyKey: z.string().trim().min(1).max(200),
					workItemId: z.uuid(),
					summary: z.string().trim().min(1).max(2_000),
					evidenceRefs: z
						.array(z.string().trim().min(1).max(2_000))
						.max(50)
						.default([]),
					artifactRef: z.string().trim().min(1).max(2_000).optional(),
				}),
			)
			.output(ExternalAgentKnowledgeCheckpointSchema),

		recordKnowledgeDisposition: oc
			.route({
				mcp: {
					tool: "record_external_agent_knowledge_disposition",
					kind: "write",
					toolScope: "mcp:work.write",
					nameScopes: {
						record_external_agent_knowledge_disposition: "mcp:observe",
					},
				},
				method: "POST",
				path: "/principals/{principalId}/sessions/{sessionId}/knowledge/disposition",
				summary: "Finalize a session's immutable knowledge disposition",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					sessionId: z.uuid(),
					type: z.literal("no_handoff"),
					idempotencyKey: z.string().trim().min(1).max(200),
					workItemId: z.uuid(),
					reason: z.string().trim().min(1).max(2_000),
				}),
			)
			.output(ExternalAgentKnowledgeDispositionSchema),

		endSession: oc
			.route({
				mcp: {
					tool: "end_external_agent_session",
					kind: "destructive",
					toolScope: "mcp:work.write",
					nameScopes: { end_external_agent_session: "mcp:settings" },
				},
				method: "POST",
				path: "/principals/{principalId}/sessions/{sessionId}/end",
				summary: "End an external Agent-Session permanently",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					sessionId: z.uuid(),
					zeroWorkDisposition: z
						.object({
							idempotencyKey: z.string().trim().min(1).max(200),
							reason: z.string().trim().min(1).max(2_000),
						})
						.optional(),
				}),
			)
			.output(ExternalAgentSessionSchema),

		retireAbandonedSession: oc
			.route({
				tags: [signedInOnly("admin-or-owner")],
				mcp: {
					tool: "retire_abandoned_external_agent_session",
					kind: "destructive",
					nameScopes: {
						retire_abandoned_external_agent_session: "mcp:settings",
					},
				},
				method: "POST",
				path: "/principals/{principalId}/sessions/{sessionId}/retire-abandoned",
				summary:
					"Owner-admin retirement of an abandoned external Agent-Session",
				description:
					"Tenant-scoped governance recovery for a session whose credential holder can no longer perform self-teardown. Sessions with Work history require an explicit no-handoff disposition.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					sessionId: z.uuid(),
					reason: z.string().trim().min(1).max(2_000),
					workDisposition: z
						.object({
							type: z.literal("no_handoff"),
							idempotencyKey: z.string().trim().min(1).max(200),
							workItemId: z.uuid(),
							reason: z.string().trim().min(1).max(2_000),
						})
						.optional()
						.describe(
							"Required when the abandoned session has Work Item history; omitted only for a verified zero-work retirement.",
						),
				}),
			)
			.output(
				z.object({
					session: ExternalAgentSessionSchema,
					revokedCredentialCount: z.number().int().nonnegative(),
				}),
			),

		resolveFederatedSessionAuth: oc
			.route({
				method: "POST",
				path: "/internal/federated-session-auth",
				summary: "Resolve a federated bearer hash for a trusted edge",
			})
			.input(
				z.object({
					clientRecordId: z.string().regex(/^wif:[0-9a-f]{64}$/),
					mcpServerId: z.string().min(1).max(300),
					clientId: z.string().min(1).max(300),
				}),
			)
			.output(
				z.object({
					principal: ExternalAgentPrincipalSchema,
					session: ExternalAgentSessionSchema,
					allowedScopes: z.array(z.string()),
				}),
			),

		resolveSessionAuth: oc
			.route({
				method: "POST",
				path: "/internal/session-auth",
				summary: "Resolve an active external-agent session for a trusted edge",
			})
			.input(
				z.object({
					organizationId: z.uuid(),
					principalId: z.uuid(),
					sessionId: z.uuid(),
					clientRecordId: z.string().min(1).max(300),
					fresh: z.boolean().optional(),
					/** Also return the organization's gateway, for Connect routing. */
					connectGateway: z.boolean().optional(),
					includeTenantPolicyPresence: z.boolean().optional(),
				}),
			)
			.output(
				z.object({
					principal: ExternalAgentPrincipalSchema,
					session: ExternalAgentSessionSchema,
					credentialScopes: z.array(z.string()).nullable().optional(),
					tenantPolicyFenced: z.boolean().optional(),
					connectGateway: z
						.object({ slug: z.string(), descopeTenantId: z.string() })
						.nullable()
						.optional(),
				}),
			),

		listSessions: oc
			.route({
				method: "GET",
				path: "/principals/{principalId}/sessions",
				summary: "List immutable sessions for an external-agent principal",
			})
			.input(
				z.strictObject({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					limit: z.number().int().min(1).max(500).default(100),
				}),
			)
			.output(z.array(ExternalAgentSessionSchema)),

		listStaleKnowledgeSessions: oc
			.route({
				mcp: {
					tool: "list_stale_external_agent_knowledge_sessions",
					kind: "read",
					nameScopes: {
						list_stale_external_agent_knowledge_sessions: "mcp:observe",
					},
				},
				method: "GET",
				path: "/sessions/stale-knowledge",
				summary: "List active sessions missing a final knowledge disposition",
			})
			.input(
				z.strictObject({
					organizationId: OrganizationIdSchema,
					staleBefore: z.iso.datetime(),
					limit: z.number().int().min(1).max(500).default(100),
				}),
			)
			.output(z.array(ExternalAgentSessionSchema)),
	};
}
