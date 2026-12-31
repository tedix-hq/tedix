export const CALLER_AUTH_TYPES = [
	"user",
	"m2m",
	"tedi",
	"service",
	"apiKey",
	"oauth",
	"external_agent",
	"anonymous",
] as const;

export type CallerAuthType = (typeof CALLER_AUTH_TYPES)[number];

export interface CallerIdentity {
	authType: CallerAuthType;
	/** Unverified diagnostic labels; never used for authorization. */
	clientComponent?: string;
	cliVersion?: string;
	/**
	 * A person's own Tedix CLI sign-in, sent by `tedix usage` from a terminal no
	 * agent runs. The API gives its billing reads figures for it, and checks the
	 * person's billing access.
	 */
	personTerminal?: boolean;
	userId?: string;
	organizationId?: string;
	email?: string;
	clientId?: string;
	/** Revision accepted by the gateway's live human consent check. */
	humanMcpConsentRevision?: string;
	humanMcpConsentResourceId?: string;
	/**
	 * Server-verified tool profile from the human consent grant: when a list is
	 * present, only these tool ids are visible and callable. Never parsed from
	 * a client-provided header on public ingress.
	 */
	allowedTools?: string[] | null;
	tediId?: string;
	/** Set by live tedi authentication only for an active, unarchived tedi. */
	selfSkillTediSlug?: string;
	externalAgentPrincipalId?: string;
	externalAgentSessionId?: string;
	externalAgentClientRecordId?: string;
	externalAgentRequestStartedAt?: string;
	/** Verified AIH resource from the authenticated ingress, absent for federation. */
	externalAgentMcpServerId?: string;
	/** Organization-wide fence presence returned by trusted session auth. */
	tenantPolicyFenced?: boolean;
	externalAgentHarness?: string;
	externalAgentModel?: string;
	/**
	 * Owner-host Agent-Session verified for one Code Mode execution (the `code`
	 * tool's `agentSessionId`). Human OAuth callers only; never parsed from a
	 * request header. apps/api re-validates it on every forwarded call.
	 */
	ownerHostSessionId?: string;
	/** The verified owner-host session's principal, harness and model. */
	ownerHostPrincipalId?: string;
	ownerHostHarness?: string;
	ownerHostModel?: string;
	credentialMode?: string;
	scopes?: string[];
	/** Exact endpoint ceiling derived from live tedi policy, never client input. */
	mcpEndpoints?: string[];
	requestRunId?: string;
	requestRootRunId?: string;
	requestWorkItemId?: string;
	skillRunId?: string;
	skillRunCreatedBy?: string;
	skillId?: string;
	/** Trusted skill-workflow execution provenance. These fields are accepted
	 * only from the post-auth service-binding rewrite in apps/mcp/src/index.ts. */
	workflowStepId?: string;
	workflowStepName?: string;
	workflowStepCount?: number;
	workflowStepAttempt?: number;
	workflowExecutionEpoch?: number;
	workflowCallId?: string;
	workflowReasonTurn?: boolean;
	workflowIdempotencyKey?: string;
	forceCodeMode?: boolean;
	/** Server-verified current grant; never parsed from client-provided headers. */
	verifiedMultiOrgOrganizations?: Array<{
		organizationId: string;
		descopeTenantId: string;
		gatewaySlug: string;
	}>;
	/** Selected request routing target. This carries no additional authority. */
	connectDefaultOrganization?: { organizationId: string; gatewaySlug: string };
	/**
	 * Kernel marker (audit contract): the call is a tenant
	 * control-plane action ("Home used a tool for this turn"), not a generic
	 * internal worker. Set only from the trusted service-binding auth path
	 * (apps/api kernel sends X-Tedix-Kernel; apps/mcp re-emits it as
	 * x-tedix-auth-kernel after validateAuth). `userId` stays the
	 * initiating human (acting user) even when the gateway binds a routing tedi.
	 */
	kernel?: boolean;
	/** Primary tedi added by the gateway when the caller supplied none. */
	routingTediId?: string;
	/** Human authority restricted to an approved Work interaction response. */
	approvedWorkResponderUserId?: string;
	approvedFactoryRequestId?: string;
	/**
	 * Initiating member of an approved Home write retried with the tenant
	 * credential. Matches the Home approval receipt only; never selects a
	 * credential or grants any other authority.
	 */
	approvedHomeUserId?: string;
	/**
	 * Set for one dispatch after MCP verified the Home approval receipt for that
	 * exact call; never parsed from a header. Lets the API hop carry the scopes
	 * the approved tool itself requires.
	 */
	homeApprovedCall?: boolean;
	/** Installed connection verified against the consumed Home call receipt. */
	verifiedHomeConnection?: {
		binding: string;
		organizationId: string;
		/** The acting user asked for this write in their own session. */
		startedByPerson?: true;
	};
	/** Active approver from this dispatch's consumed exact-call receipt. */
	approvedToolUserId?: string;
	/** Creator from this call's consumed receipt; never an authenticated session. */
	approvedHomeAgentPrincipalId?: string;
}
