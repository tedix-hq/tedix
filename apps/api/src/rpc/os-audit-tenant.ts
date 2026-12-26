import { personalAgentAuditMetadata } from "@tedix/api-contract/utils/personal-agent-attribution";
import { text } from "./os-audit-extract";
import type { OsAuditRegistry } from "./os-audit";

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
	personalAgentConversation: {
		action: "os.personal_agent_conversation.received",
		organizationId: ({ input }) => text(input.organizationId),
		resourceType: "app",
		resourceId: ({ input, output }) =>
			input.method === "POST" &&
			typeof output.httpStatus === "number" &&
			output.httpStatus < 300
				? text(input.appId)
				: [],
		metadata: ({ output }) => personalAgentAuditMetadata(output.identity),
	},
	personalAgentInterfaces: {
		action: "os.personal_agent_interfaces.received",
		organizationId: ({ input }) => text(input.organizationId),
		resourceType: "app",
		resourceId: ({ input, output }) =>
			output.sessionCreated === true ||
			(input.method === "POST" && output.status === "accepted")
				? text(input.appId)
				: [],
		metadata: ({ output }) => personalAgentAuditMetadata(output.identity),
	},
	personalAgentOperation: {
		action: "os.personal_agent_operation.approved",
		organizationId: ({ input }) => text(input.organizationId),
		resourceType: "approval_request",
		resourceId: ({ output }) =>
			output.status === "perform" ? text(output.approvalRequestId) : [],
		metadata: ({ input, output }) => ({
			...operationPrincipal(input.principal),
			appId: String(input.appId),
			toolId: String(input.toolId),
			attempt: Number(output.attempt),
		}),
	},
	personalAgentOperationSettle: {
		action: "os.personal_agent_operation.settled",
		organizationId: ({ input }) => text(input.organizationId),
		resourceType: "approval_request",
		resourceId: ({ input, output }) =>
			output.settled === true ? text(input.approvalRequestId) : [],
		metadata: ({ input }) => ({
			...operationPrincipal(input.principal),
			outcome: String(input.outcome),
			attempt: Number(input.attempt),
		}),
	},
	personalAgentSession: {
		action: "os.personal_agent_session.started",
		organizationId: ({ input }) => text(input.organizationId),
		resourceType: "app",
		resourceId: ({ input, output }) =>
			output.sessionCreated === true ? text(input.appId) : [],
		metadata: ({ output }) => personalAgentAuditMetadata(output.identity),
	},
};
