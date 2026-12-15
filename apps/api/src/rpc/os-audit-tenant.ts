import { personalAgentAuditMetadata } from "@tedix/api-contract/utils/personal-agent-attribution";
import { text } from "./os-audit-extract";
import type { OsAuditRegistry } from "./os-audit";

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
	personalAgentSession: {
		action: "os.personal_agent_session.started",
		organizationId: ({ input }) => text(input.organizationId),
		resourceType: "app",
		resourceId: ({ input, output }) =>
			output.sessionCreated === true ? text(input.appId) : [],
		metadata: ({ output }) => personalAgentAuditMetadata(output.identity),
	},
};
