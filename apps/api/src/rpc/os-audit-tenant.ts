import { osTenantContract } from "@tedix/api-contract/contracts/os-tenant";
import { personalAgentAuditMetadata } from "@tedix/api-contract/utils/personal-agent-attribution";
import { osAuditContract, type OsAuditRegistry } from "./os-audit";
import { optionalString } from "@tedix/worker-kit/text";

function operationPrincipal(principal: unknown) {
	const signedIn =
		typeof principal === "object" &&
		principal !== null &&
		"accountSubject" in principal;
	return {
		...personalAgentAuditMetadata(principal),
		...(signedIn ? { sessionType: "signed_in" } : {}),
	};
}

/** Session creation and feedback receipts; request counters are not governance events. */
export const OS_TENANT_AUDIT: OsAuditRegistry = {
	[osAuditContract]: osTenantContract,
	personalAgentConversation: {
		action: "os.personal_agent_conversation.received",
		organizationId: ({ input }) => optionalString(input.organizationId),
		resourceType: "app",
		resourceId: ({ input, output }) =>
			input.method === "POST" &&
			typeof output.httpStatus === "number" &&
			output.httpStatus < 300
				? optionalString(input.appId)
				: [],
		metadata: ({ output }) => personalAgentAuditMetadata(output.identity),
	},
	personalAgentInterfaces: {
		action: "os.personal_agent_interfaces.received",
		organizationId: ({ input }) => optionalString(input.organizationId),
		resourceType: "app",
		resourceId: ({ input, output }) =>
			output.sessionCreated === true ||
			(input.method === "POST" && output.status === "accepted")
				? optionalString(input.appId)
				: [],
		metadata: ({ output }) => personalAgentAuditMetadata(output.identity),
	},
	personalAgentOperation: {
		action: "os.personal_agent_operation.approved",
		organizationId: ({ input }) => optionalString(input.organizationId),
		resourceType: "approval_request",
		resourceId: ({ output }) =>
			output.status === "perform"
				? optionalString(output.approvalRequestId)
				: [],
		metadata: ({ input, output }) => ({
			...operationPrincipal(input.principal),
			appId: String(input.appId),
			toolId: String(input.toolId),
			attempt: Number(output.attempt),
		}),
	},
	personalAgentOperationSettle: {
		action: "os.personal_agent_operation.settled",
		organizationId: ({ input }) => optionalString(input.organizationId),
		resourceType: "approval_request",
		resourceId: ({ input, output }) =>
			output.settled === true ? optionalString(input.approvalRequestId) : [],
		metadata: ({ input }) => ({
			...operationPrincipal(input.principal),
			outcome: String(input.outcome),
			attempt: Number(input.attempt),
		}),
	},
	personalAgentSession: {
		action: "os.personal_agent_session.started",
		organizationId: ({ input }) => optionalString(input.organizationId),
		resourceType: "app",
		resourceId: ({ input, output }) =>
			output.sessionCreated === true ? optionalString(input.appId) : [],
		metadata: ({ output }) => personalAgentAuditMetadata(output.identity),
	},
};
