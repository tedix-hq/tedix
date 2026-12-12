import type { ChangeRecordInput as LedgerInput } from "@tedix/agent-governance/types";
import { describe, expect, it, vi } from "vite-plus/test";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import { hashValue } from "@tedix/agent-governance/hash";
import { requireDestructiveToolApproval } from "./destructive-approval";
import * as analytics from "./utils/analytics";
import type { ServerContext } from "./server-context";
import { registerTextOnlyTool } from "./text-tool-registration";
import type { ToolCallback } from "./middleware/telemetry";
import * as toolExecution from "./tool-execution";
import { admitGatewayCall } from "./gateway-adapters";

const args = {
	kind: "sheet",
	title: "Opportunities",
	content: { rows: [["Pricing"]] },
};
const options = {
	toolName: "os.create_os_output",
	args,
	extra: { _meta: { "com.tedix/homeApprovalRequestId": "approval-1" } },
};
function context(
	resolve: ReturnType<typeof vi.fn>,
	kernel = true,
	authType = "service",
	identity: { userId?: string; approvedHomeUserId?: string } = {
		userId: "user-1",
	},
) {
	return {
		server: { server: { elicitInput: vi.fn() } },
		appSlug: "example-unified",
		app: { organizationId: "org-1" },
		callerIdentity: {
			kernel,
			authType,
			...identity,
			organizationId: "org-1",
		},
		apiClient: {
			audit: {
				appendChangeRecord: (input: LedgerInput) =>
					createInMemoryAdapters().accountability.append(input),
			},
			mcpGovernance: { resolveHomeToolApproval: resolve },
		},
	} as unknown as ServerContext;
}
describe("Home approval at MCP dispatch", () => {
	it("accepts only the exact server-verified call without another elicitation", async () => {
		const evidence = {
			approverId: "approver-1",
			approvedAt: "2026-11-19T09:00:00.000Z",
			presentedHash: "d".repeat(64),
		};
		const resolve = vi.fn().mockResolvedValue({ approved: true, evidence });
		const onApprovalEvidence = vi.fn();
		expect(
			await requireDestructiveToolApproval(
				context(resolve),
				{ toolId: "tedix__create_os_output", title: "Create output" },
				{ destructiveHint: true },
				{ ...options, onApprovalEvidence },
			),
		).toBeNull();
		// The API hashed the tray's write summary; the slot is used up.
		expect(onApprovalEvidence).toHaveBeenCalledWith({
			kind: "home_request",
			...evidence,
			approvalRequestId: "approval-1",
			boundArgsHash: await hashValue(args),
			singleUse: true,
		});
		expect(resolve).toHaveBeenCalledWith({
			organizationId: "org-1",
			userId: "user-1",
			appSlug: "example-unified",
			toolName: "os.create_os_output",
			args,
			approvalRequestId: "approval-1",
			credential: "user",
		});
	});
});
