import { describe, expect, it, vi } from "vite-plus/test";
import { builtinToolPolicyMetadata } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { callToolResultText } from "./governance";
import { requireDestructiveToolApproval } from "./destructive-approval";
import type { ServerContext } from "./server-context";
import { agentTransportPolicyStub } from "./organization-approval-policy.test-helper";

function context() {
	return {
		server: { server: { elicitInput: vi.fn() } },
		app: { organizationId: "example-org" },
		appSlug: "example-unified",
		callerIdentity: {
			authType: "external_agent",
			organizationId: "example-org",
			externalAgentPrincipalId: "example-agent",
			externalAgentSessionId: "example-session",
			externalAgentClientRecordId: "example-client",
		},
		apiClient: {
			mcpGovernance: {
				resolveAgentTransportPolicy: agentTransportPolicyStub({
					organizationId: "example-org",
					autonomy: { version: 1, maxRisk: "medium" },
				}),
			},
		},
	} as unknown as ServerContext;
}

const tool = {
	toolId: "external__end_external_agent_session",
	title: "End external agent session",
	config: { transport: "rpc", endpoint: "externalAgentIdentity/endSession" },
};
const args = {
	organizationId: "example-org",
	principalId: "example-agent",
	sessionId: "example-session",
};

describe("verified own-session shutdown", () => {
	it("keeps another session gated even without a destructive annotation", async () => {
		const result = await requireDestructiveToolApproval(
			context(),
			tool,
			{ destructiveHint: false },
			{ args: { ...args, sessionId: "other-session" } },
		);
		expect(result?.isError).toBe(true);
		expect(callToolResultText(result!)).toContain(
			"original verified agent session",
		);
	});
});
