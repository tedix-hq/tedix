import { describe, expect, it, vi } from "vite-plus/test";
import { requireDestructiveToolApproval } from "./destructive-approval";
import type { ServerContext } from "./server-context";

const tool = {
	toolId: "home__cancel_home_run",
	title: "Stop Home run",
	config: { transport: "rpc", endpoint: "kernelRuntime/cancelRun" },
};

function context(startedBy: string | null = "user-1") {
	return {
		server: { server: { elicitInput: vi.fn() } },
		app: { organizationId: "example-org" },
		appSlug: "example-unified",
		callerIdentity: {
			authType: "oauth",
			userId: "user-1",
			organizationId: "example-org",
		},
		apiClient: {
			kernelRuntime: {
				readRun: vi.fn(async () => ({
					run: {
						id: "run-1",
						organizationId: "example-org",
						metadata: { redriveInput: { descopeUserId: startedBy } },
					},
				})),
			},
			mcpGovernance: {
				resolveAgentTransportPolicy: vi.fn(async () => ({
					autonomy: { version: 1, maxRisk: "medium" },
				})),
			},
		},
	} as unknown as ServerContext;
}

const annotations = { destructiveHint: true };

describe("own Home run cancellation", () => {
	it("does not trust a different tenant supplied in arguments", async () => {
		const ctx = context();
		expect(
			await requireDestructiveToolApproval(ctx, tool, annotations, {
				args: { runId: "run-1", organizationId: "another-org" },
			}),
		).not.toBeNull();
		expect(ctx.apiClient.kernelRuntime.readRun).not.toHaveBeenCalled();
	});
});
