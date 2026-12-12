import { expect, it, vi } from "vite-plus/test";
import { MCP_CLIENT_CAPABILITIES_META_KEY } from "@tedix/mcp-shared/protocol";
import { requireDestructiveToolApproval } from "./destructive-approval";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import type { ServerContext } from "./server-context";
import { resolveWireAnnotations } from "./tool-registration-policy";

const ask = buildHomeSurfaceTools().find((tool) => tool.toolId === "ask")!;
// Gateway and Code Mode calls pass these: the high-impact class reads as destructive.
const wireAnnotations = resolveWireAnnotations(ask);

function runnerContext() {
	return {
		server: { server: { elicitInput: vi.fn() } },
		appSlug: "connect",
		app: { organizationId: "fictional-org" },
		callerIdentity: {
			authType: "external_agent",
			userId: "owner",
			organizationId: "fictional-org",
			externalAgentPrincipalId: "fictional-runner",
			externalAgentSessionId: "fictional-session",
			externalAgentClientRecordId: "fictional-client",
		},
	} as unknown as ServerContext;
}

const options = {
	args: { content: "What is 2 plus 2?" },
	extra: {
		_meta: {
			[MCP_CLIENT_CAPABILITIES_META_KEY]: {
				extensions: { "io.modelcontextprotocol/tasks": {} },
			},
		},
	},
};

it("lets the kernel assess a verified runner's Home ask", async () => {
	expect(
		await requireDestructiveToolApproval(
			runnerContext(),
			ask,
			wireAnnotations,
			options,
		),
	).toBeNull();
});

it.each([
	{ ...ask, id: "stored-row" },
	{ ...ask, toolId: "enqueue_kernel_runtime_message" },
])("keeps the gate for a stored row that claims to be Home %#", async (row) => {
	expect(
		await requireDestructiveToolApproval(
			runnerContext(),
			row,
			wireAnnotations,
			options,
		),
	).not.toBeNull();
});
