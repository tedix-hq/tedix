import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import { baseErrors } from "../errors";
import {
	ExternalAgentAttributionSchema,
	ExternalAgentContextualReputationSchema,
	ExternalAgentGovernedCredentialBindingTypeSchema,
	ExternalAgentKnowledgeCheckpointSchema,
	ExternalAgentKnowledgeDispositionSchema,
	ExternalAgentM2mCredentialSchema,
	ExternalAgentPrincipalSchema,
	ExternalAgentPrincipalSummarySchema,
	ExternalAgentPrincipalMetadataSchema,
	ExternalAgentPrincipalStatusSchema,
	ExternalAgentWorkManagementGrantSchema,
	ExternalAgentReputationContextSchema,
	ExternalAgentReviewAssessmentSchema,
	ExternalAgentReviewContextSchema,
	ExternalAgentReviewEvidenceSchema,
	ExternalAgentSessionKeySchema,
	ExternalAgentSessionSchema,
} from "../schemas/external-agent-identity";

const JsonRecordSchema = z.record(z.string(), z.unknown());
const OrganizationIdSchema = z.uuid().optional();
export const EXTERNAL_AGENT_SCOPE_LIMIT = 64;
const ExternalAgentScopesSchema = z
	.array(z.string().min(1).max(160))
	.min(1)
	.max(EXTERNAL_AGENT_SCOPE_LIMIT);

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
	credential: z.object({
		accessToken: z.string().min(1),
		clientRecordId: z.string().min(1),
		expiresIn: z.number().int().positive(),
		mcpServerUrl: z.url(),
	}),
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

export const externalAgentIdentityContract = oc
	.route({ tags: ["external-agent-identity"], prefix: "/external-agents" })
	.errors(baseErrors)
	.router({
		createPrincipal: oc
			.route({
				mcp: { tool: "create_external_agent_principal", kind: "write" },
				method: "POST",
				path: "/principals",
				summary: "Create a stable credential-bound external-agent principal",
				description:
					"An `aih_m2m` binding needs no credentialBindingId: the server mints a Descope AIH M2M client for the principal on `mcpServerUrl`, limited to `scopes`, and returns its secret once in `credential`. That client only authorizes the session exchange; it has no tool or API authority of its own.",
				successStatus: 201,
			})
			.input(
				z
					.object({
						organizationId: OrganizationIdSchema,
						key: z.string().min(1).max(120),
						displayName: z.string().min(1).max(200),
						credentialBindingType:
							ExternalAgentGovernedCredentialBindingTypeSchema,
						credentialBindingId: z.string().min(1).max(200).optional(),
						mcpServerUrl: z.url().optional(),
						scopes: ExternalAgentScopesSchema.optional(),
						metadata: ExternalAgentPrincipalMetadataSchema.optional(),
					})
					.superRefine((input, ctx) => {
						if (input.credentialBindingType === "aih_m2m") {
							if (!input.mcpServerUrl || !input.scopes)
								ctx.addIssue({
									code: "custom",
									path: ["mcpServerUrl"],
									message:
										"An aih_m2m binding requires mcpServerUrl and scopes",
								});
						} else if (!input.credentialBindingId) {
							ctx.addIssue({
								code: "custom",
								path: ["credentialBindingId"],
								message: "credentialBindingId is required for this binding",
							});
						}
					}),
			)
			.output(
				ExternalAgentPrincipalSchema.extend({
					credential: ExternalAgentM2mCredentialSchema.optional(),
				}),
			),

		setPrincipalStatus: oc
			.route({
				method: "PATCH",
				path: "/principals/{principalId}/status",
				summary: "Suspend, retire, or reactivate an external-agent principal",
				mcp: { audience: "platform" },
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					status: ExternalAgentPrincipalStatusSchema,
				}),
			)
			.output(ExternalAgentPrincipalSchema),

		listVerificationFixtures: oc
			.route({
				mcp: {
					tool: "list_external_agent_verification_fixtures",
					kind: "read",
				},
				method: "GET",
				path: "/verification-fixtures",
				summary: "List the disposable agents a verified agent may suspend",
				description:
					"Principals an owner or admin created with `metadata.verificationFixture: true`. A verified agent session uses them to check the Connected agents status controls without touching real agents.",
			})
			.input(z.object({ organizationId: OrganizationIdSchema }).strict())
			.output(z.array(ExternalAgentPrincipalSchema)),

		setVerificationFixtureStatus: oc
			.route({
				mcp: {
					tool: "set_external_agent_verification_fixture_status",
					kind: "write",
				},
				method: "PATCH",
				path: "/verification-fixtures/{principalId}/status",
				summary: "Suspend or reactivate a disposable verification agent",
				description:
					"Only a verified agent session may call this, only for a verification fixture other than itself, and only between active and suspended. Each change writes an audit event.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					status: z.enum(["active", "suspended"]),
				}),
			)
			.output(ExternalAgentPrincipalSchema),

		disablePrincipal: oc
			.route({
				method: "POST",
				path: "/principals/{principalId}/disable",
				summary: "Disable an external-agent principal and its credentials",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					reason: z.string().trim().min(1).max(1000),
				}),
			)
			.output(ExternalAgentPrincipalSchema),

		setWorkManagement: oc
			.route({
				mcp: { tool: "set_external_agent_work_management", kind: "write" },
				method: "PATCH",
				path: "/principals/{principalId}/work-management",
				summary: "Grant or revoke an agent's Work management rights",
				description:
					"Requires a current organization owner or admin. Pass grant: null to revoke. Grants never authorize payments, sign-ins, outgoing messages or deletes.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					grant: ExternalAgentWorkManagementGrantSchema.nullable(),
				}),
			)
			.output(ExternalAgentPrincipalSchema),

		renamePrincipal: oc
			.route({
				mcp: { tool: "rename_external_agent_principal", kind: "write" },
				method: "PATCH",
				path: "/principals/{principalId}/display-name",
				summary: "Rename an external-agent principal",
				description:
					"Changes only the display name. The key stays fixed because commit provenance and stored sessions refer to it.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					principalId: z.uuid(),
					displayName: z.string().trim().min(1).max(200),
				}),
			)
			.output(ExternalAgentPrincipalSchema),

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

		recordVerifiedMcpExecution: oc
			.route({
				method: "POST",
				path: "/internal/mcp-execution",
				summary: "Record a gateway-verified external-agent MCP execution",
				successStatus: 201,
			})
			.input(
				z
					.object({
						organizationId: z.uuid(),
						principalId: z.uuid(),
						sessionId: z.uuid(),
						clientRecordId: z.string().min(1).max(300),
						targetId: z.string().min(1).max(500),
						occurredAt: z.iso.datetime(),
						requestStartedAt: z.iso.datetime().optional(),
						metadata: JsonRecordSchema.optional(),
					})
					.refine(
						(input) =>
							!input.requestStartedAt ||
							Date.parse(input.requestStartedAt) <=
								Date.parse(input.occurredAt),
						{
							message: "Request start must not follow the execution event",
							path: ["requestStartedAt"],
						},
					),
			)
			.output(ExternalAgentAttributionSchema),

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
			.output(
				z.object({
					accessToken: z.string().min(1),
					clientRecordId: z.string().min(1),
					expiresIn: z.number().int().positive(),
					mcpServerUrl: z.url(),
				}),
			),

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

		recordReview: oc
			.route({
				method: "POST",
				path: "/reviews",
				summary: "Record independent external-agent outcome evidence",
				description:
					"Reviewer identity is derived from authentication. External reviewers must supply their active immutable session and cannot review their own principal. Context is exact and never transfers across repository, risk, harness, or model versions.",
				successStatus: 201,
			})
			.input(
				z
					.object({
						organizationId: OrganizationIdSchema,
						executionAttributionId: z.uuid(),
						reviewerSessionId: z.uuid().optional(),
					})
					.extend(ExternalAgentReviewContextSchema.shape)
					.and(ExternalAgentReviewAssessmentSchema),
			)
			.output(ExternalAgentReviewEvidenceSchema),

		remediateReview: oc
			.route({
				method: "POST",
				path: "/reviews/{reviewId}/remediate",
				summary: "Resolve negative external-agent review evidence",
				description:
					"Owner/admin governance action. Critical negatives never decay away; explicit remediation evidence is required to clear the blocker.",
			})
			.input(
				z.object({
					organizationId: OrganizationIdSchema,
					reviewId: z.uuid(),
					evidenceRef: z.string().trim().min(1).max(2_000),
				}),
			)
			.output(ExternalAgentReviewEvidenceSchema),

		getContextualReputation: oc
			.route({
				method: "GET",
				path: "/principals/{subjectPrincipalId}/reputation",
				summary: "Compute exact-context external-agent reputation",
				description:
					"Read-only descriptive evidence with exponential decay, effective sample size, and a conservative reliability lower bound. This result never grants authority.",
			})
			.input(
				z
					.object({
						organizationId: OrganizationIdSchema,
						subjectPrincipalId: z.uuid(),
						halfLifeDays: z.number().positive().max(365).default(90),
					})
					.extend(ExternalAgentReputationContextSchema.shape),
			)
			.output(ExternalAgentContextualReputationSchema),

		listReputationContexts: oc
			.route({
				method: "GET",
				path: "/principals/{subjectPrincipalId}/reputation-contexts",
				summary: "List an external agent's distinct review contexts",
				description:
					"Read-only. Distinct review contexts with evidence for this agent, most recent first, so a caller can ask for each context's reputation.",
			})
			.input(
				z
					.object({
						organizationId: OrganizationIdSchema,
						subjectPrincipalId: z.uuid(),
						limit: z.number().int().min(1).max(50).default(10),
					})
					.strict(),
			)
			.output(z.array(ExternalAgentReputationContextSchema)),

		listPrincipals: oc
			.route({
				method: "GET",
				path: "/principals",
				summary: "List external-agent principals",
			})
			.input(
				z.strictObject({
					organizationId: OrganizationIdSchema,
					limit: z.number().int().min(1).max(500).default(100),
				}),
			)
			.output(z.array(ExternalAgentPrincipalSummarySchema)),

		listPrincipalStatusPage: oc
			.route({
				method: "GET",
				path: "/principals/status-page",
				summary: "Page through external-agent principal statuses",
			})
			.input(
				z.strictObject({
					organizationId: OrganizationIdSchema,
					afterKey: ExternalAgentPrincipalSchema.shape.key.optional(),
					limit: z.number().int().min(1).max(100).default(100),
				}),
			)
			.output(
				z.object({
					items: z.array(
						ExternalAgentPrincipalSchema.pick({
							id: true,
							key: true,
							displayName: true,
							status: true,
						}),
					),
					nextAfterKey: ExternalAgentPrincipalSchema.shape.key.nullable(),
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
	});

export type ExternalAgentIdentityContract =
	typeof externalAgentIdentityContract;
