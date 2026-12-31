import { PERSON_TERMINAL_HEADER } from "@tedix/api-contract/utils/billing-figure-tools";
import { TEDIX_CLI_OAUTH_CLIENT_ID } from "@tedix/auth/oauth-client-registration";
import { readTediEndpointCeiling } from "../tedi-tool-ceiling";
import { CALLER_AUTH_TYPES, type CallerIdentity } from "./caller-identity";

/**
 * The grant's tool profile, stamped by the edge as JSON after stripping client
 * headers. Absent means unrestricted; a malformed value parses as an empty
 * profile so a bad header can only narrow, never widen.
 */
function readAllowedToolsHeader(raw: string | null): string[] | null {
	if (raw === null) return null;
	try {
		const value: unknown = JSON.parse(raw);
		return Array.isArray(value) &&
			value.length <= 200 &&
			value.every(
				(item) =>
					typeof item === "string" && item.length > 0 && item.length <= 256,
			)
			? value
			: [];
	} catch {
		return [];
	}
}

export function extractCallerIdentity(
	request: Request,
): CallerIdentity | undefined {
	const authTypeHeader = request.headers.get("x-tedix-auth-type");
	const authType = CALLER_AUTH_TYPES.find((type) => type === authTypeHeader);
	if (!authType) return undefined;
	const trustedWorkflowHeaders = authType === "service";
	const parsePositiveIntegerHeader = (name: string): number | undefined => {
		const raw = request.headers.get(name);
		if (!raw || !/^[1-9]\d{0,14}$/.test(raw)) return undefined;
		const value = Number(raw);
		return Number.isSafeInteger(value) && value > 0 ? value : undefined;
	};
	const parseNonNegativeIntegerHeader = (name: string): number | undefined => {
		const raw = request.headers.get(name);
		if (!raw || !/^(?:0|[1-9]\d{0,14})$/.test(raw)) return undefined;
		const value = Number(raw);
		return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
	};
	const tokenHeader = (name: string): string | undefined => {
		const raw = request.headers.get(name);
		return raw && raw.length <= 200 && /^[A-Za-z0-9._:-]+$/.test(raw)
			? raw
			: undefined;
	};
	const decodeHeader = (name: string): string | undefined => {
		const raw = request.headers.get(name);
		if (!raw || raw.length > 2_048) return undefined;
		try {
			const value = decodeURIComponent(raw);
			const hasControlCharacter = [...value].some((character) => {
				const code = character.charCodeAt(0);
				return code <= 31 || code === 127;
			});
			return value.length <= 512 && !hasControlCharacter ? value : undefined;
		} catch {
			return undefined;
		}
	};
	const tenantPolicyFenced = request.headers.get(
		"x-tedix-auth-tenant-policy-fenced",
	);
	return {
		authType,
		tenantPolicyFenced:
			tenantPolicyFenced === "true" || tenantPolicyFenced === "false"
				? tenantPolicyFenced === "true"
				: undefined,
		clientComponent: tokenHeader("x-tedix-component"),
		cliVersion: tokenHeader("x-tedix-cli-version"),
		personTerminal:
			(authType === "oauth" &&
				request.headers.get(PERSON_TERMINAL_HEADER) === "1" &&
				request.headers.get("x-tedix-auth-client-id") ===
					TEDIX_CLI_OAUTH_CLIENT_ID &&
				request.headers.get("x-tedix-auth-credential-mode") !== "aih-m2m") ||
			undefined,
		userId: request.headers.get("x-tedix-auth-user-id") ?? undefined,
		organizationId: request.headers.get("x-tedix-auth-org-id") ?? undefined,
		email: request.headers.get("x-tedix-auth-email") ?? undefined,
		tediId: request.headers.get("x-tedix-auth-tedi-id") ?? undefined,
		routingTediId:
			request.headers.get("x-tedix-auth-routing-tedi-id") ?? undefined,
		...(authType === "tedi"
			? { selfSkillTediSlug: decodeHeader("x-tedix-auth-self-skill-tedi-slug") }
			: {}),
		mcpEndpoints: readTediEndpointCeiling(
			request.headers.get("x-tedix-auth-mcp-endpoints"),
		),
		externalAgentPrincipalId:
			request.headers.get("x-tedix-auth-external-principal-id") ?? undefined,
		externalAgentSessionId:
			request.headers.get("x-tedix-auth-external-session-id") ?? undefined,
		externalAgentClientRecordId:
			request.headers.get("x-tedix-auth-external-client-record-id") ??
			undefined,
		externalAgentRequestStartedAt:
			request.headers.get("x-tedix-auth-external-request-started-at") ??
			undefined,
		externalAgentMcpServerId:
			request.headers.get("x-tedix-auth-external-mcp-server-id") ?? undefined,
		externalAgentHarness:
			request.headers.get("x-tedix-auth-external-harness") ?? undefined,
		externalAgentModel:
			request.headers.get("x-tedix-auth-external-model") ?? undefined,
		clientId: request.headers.get("x-tedix-auth-client-id") ?? undefined,
		humanMcpConsentRevision: tokenHeader("x-tedix-auth-consent-revision"),
		humanMcpConsentResourceId: tokenHeader("x-tedix-auth-consent-resource-id"),
		allowedTools: readAllowedToolsHeader(
			request.headers.get("x-tedix-auth-allowed-tools"),
		),
		requestRunId: tokenHeader("x-tedix-auth-request-run-id"),
		requestRootRunId: tokenHeader("x-tedix-auth-request-root-run-id"),
		requestWorkItemId: tokenHeader("x-tedix-auth-request-work-item-id"),
		credentialMode:
			request.headers.get("x-tedix-auth-credential-mode") ?? undefined,
		scopes: (request.headers.get("x-tedix-auth-scopes") ?? "")
			.split(" ")
			.filter(Boolean),
		// Skill workflow run identity (set by skill-runtime; preserved through
		// the service-binding header rewrite in apps/mcp/src/index.ts).
		skillRunId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-skill-run-id")
			: undefined,
		// Run-starter identity for operator-consent attestation. Set by the skill-runtime bridge from the run row's
		// createdBy; trusted for the same reason skillRunId is — these headers
		// only exist on the service-binding hop.
		skillRunCreatedBy: trustedWorkflowHeaders
			? tokenHeader("x-tedix-run-created-by")
			: undefined,
		skillId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-skill-id")
			: undefined,
		workflowStepId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-workflow-step-id")
			: undefined,
		workflowStepName: trustedWorkflowHeaders
			? decodeHeader("x-tedix-workflow-step-name")
			: undefined,
		workflowStepCount: trustedWorkflowHeaders
			? parsePositiveIntegerHeader("x-tedix-workflow-step-count")
			: undefined,
		workflowStepAttempt: trustedWorkflowHeaders
			? parsePositiveIntegerHeader("x-tedix-workflow-step-attempt")
			: undefined,
		workflowExecutionEpoch: trustedWorkflowHeaders
			? parseNonNegativeIntegerHeader("x-tedix-workflow-execution-epoch")
			: undefined,
		workflowCallId: trustedWorkflowHeaders
			? tokenHeader("x-tedix-workflow-call-id")
			: undefined,
		workflowReasonTurn:
			trustedWorkflowHeaders &&
			request.headers.get("x-tedix-workflow-reason-turn") === "1",
		workflowIdempotencyKey: trustedWorkflowHeaders
			? tokenHeader("x-tedix-workflow-idempotency-key")
			: undefined,
		forceCodeMode:
			request.headers.get("x-tedix-code-mode")?.toLowerCase() === "force",
		// Tenant control-plane marker (kernel). Only the post-auth
		// service-binding rewrite in index.ts can set this header (the
		// x-tedix-auth-* namespace is stripped from all incoming MCP requests).
		kernel: request.headers.get("x-tedix-auth-kernel") === "true" || undefined,
		approvedFactoryRequestId:
			request.headers.get("x-tedix-auth-approved-factory-request") ?? undefined,
		approvedWorkResponderUserId:
			request.headers.get("x-tedix-auth-approved-work-responder") ?? undefined,
		approvedHomeUserId:
			request.headers.get("x-tedix-auth-approved-home-user") ?? undefined,
	};
}
