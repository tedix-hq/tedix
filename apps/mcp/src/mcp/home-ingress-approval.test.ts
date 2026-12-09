import { describe, expect, it, vi } from "vite-plus/test";
import { MCP_CLIENT_CAPABILITIES_META_KEY } from "@tedix/mcp-shared/protocol";
import { requireDestructiveToolApproval } from "./governance";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import type { ServerContext } from "./server-context";
import { resolveWireAnnotations } from "./tool-registration-policy";

const ask = buildHomeSurfaceTools().find((tool) => tool.toolId === "ask")!;
// Gateway and Code Mode calls pass these: the high-impact class reads as destructive.
const wireAnnotations = resolveWireAnnotations(ask);

function ownerContext() {
	return {
		server: { server: { elicitInput: vi.fn() } },
		appSlug: "connect",
		callerIdentity: { authType: "oauth", userId: "owner" },
	} as unknown as ServerContext;
}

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
				elicitation: {},
			},
		},
	},
};

describe("Home ingress approval", () => {
	it.each([
		["ask", "an owner CLI"],
		["enqueue_kernel_runtime_message", "an owner CLI"],
		["ask", "a verified runner"],
	] as const)(
		"lets the kernel assess the request behind %s for %s",
		async (toolId, caller) => {
			const context =
				caller === "a verified runner" ? runnerContext() : ownerContext();
			expect(
				await requireDestructiveToolApproval(
					context,
					{ ...ask, toolId },
					wireAnnotations,
					options,
				),
			).toBeNull();
			expect(context.server.server.elicitInput).not.toHaveBeenCalled();
		},
	);
	it("retains a destructive ingress gate", async () => {
		const annotations = { ...ask.annotations, destructiveHint: true };
		expect(
			await requireDestructiveToolApproval(
				ownerContext(),
				{ ...ask, annotations },
				annotations,
				options,
			),
		).not.toBeNull();
	});
	it("retains an operator high-impact gate on a stored ingress route", async () => {
		expect(
			await requireDestructiveToolApproval(
				ownerContext(),
				{ ...ask, meta: { ...ask.meta, source: "stored" } },
				wireAnnotations,
				options,
			),
		).not.toBeNull();
	});
	it("retains the external-effect gate on an ingress route", async () => {
		expect(
			await requireDestructiveToolApproval(
				ownerContext(),
				{
					...ask,
					meta: {
						...ask.meta,
						"com.tedix/policy": {
							riskTier: "external_side_effect",
							blastRadius: "external_system",
						},
					},
				},
				wireAnnotations,
				options,
			),
		).not.toBeNull();
	});
	it.each(["always", "work_item"])(
		"preserves an explicit %s ingress policy",
		async (approvalPolicy) => {
			expect(
				await requireDestructiveToolApproval(
					ownerContext(),
					{ ...ask, config: { ...ask.config, approvalPolicy } },
					wireAnnotations,
					options,
				),
			).not.toBeNull();
		},
	);
	it.each([
		"kernelRuntime/respondApproval",
		"kernelRuntime/cancelRun",
		"other/enqueueMessage",
	])("does not exempt %s from approval", async (endpoint) => {
		expect(
			await requireDestructiveToolApproval(
				ownerContext(),
				{ ...ask, config: { ...ask.config, endpoint } },
				wireAnnotations,
				options,
			),
		).not.toBeNull();
	});
});
