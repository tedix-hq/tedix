import { createRouterClient } from "@orpc/server";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { readPlatformCallCostParity } from "./platform-call-cost-parity";

const mocks = vi.hoisted(() => ({
	agent: vi.fn(),
	capability: vi.fn(),
	policy: vi.fn(),
	attempt: vi.fn(),
	read: vi.fn(),
}));
vi.mock("../work-items-principal", () => ({
	verifiedExternalAgent: mocks.agent,
}));
vi.mock("@tedix/db/queries/capabilities", () => ({
	hasActiveCapabilityLink: mocks.capability,
}));
vi.mock("@tedix/db/queries/control-plane/definitions", () => ({
	getPolicyPackBySlugForOrganization: mocks.policy,
}));
vi.mock("@tedix/db/queries/work-items/attempts", () => ({
	getAuthoritativeWorkItemAttempt: mocks.attempt,
}));
vi.mock("../../../lib/fleet-authority", () => ({
	resolveFleetAuthorityDb: () => ({}),
}));
vi.mock("../../../services/platform-call-cost-parity", async (original) => ({
	...(await original<Record<string, unknown>>()),
	readPlatformCallCostParitySnapshot: mocks.read,
}));

const organizationId = "fictional-checker-org";
const executor = {
	type: "external_agent",
	id: crypto.randomUUID(),
	sessionId: crypto.randomUUID(),
};
const input = {
	workItemId: crypto.randomUUID(),
	attemptId: crypto.randomUUID(),
};
const systemPolicy = {
	status: "active",
	organizationId: null,
	id: "system-policy-revision",
	definition: {
		"platform-call-cost-parity": {
			organizationId,
			checkWorkItemIds: [input.workItemId],
		},
	},
};

function client(scopes = "connections.read", org = organizationId) {
	return createRouterClient(readPlatformCallCostParity, {
		context: {
			organizationId: org,
			serviceBindingPrincipal: "mcp-edge",
			db: {},
			env: {},
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Caller-Type": "mcp-edge-external-agent",
				"X-Tedix-Tedi-Scopes": scopes,
				"X-Tedix-Mcp-Tool-Id": "read_platform_call_cost_parity",
				"X-Tedix-External-Agent-Principal-Id": executor.id,
				"X-Tedix-External-Agent-Session-Id": executor.sessionId,
				"X-Tedix-External-Agent-Client-Record-Id": "test-client",
			}),
		} as unknown as BaseContext,
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.agent.mockResolvedValue({
		executor,
		externalSessionKey: "attempt-fence",
	});
	mocks.capability.mockImplementation(
		async (_db, { slug }) => slug === "production-read",
	);
	mocks.policy.mockResolvedValue(systemPolicy);
	mocks.attempt.mockResolvedValue({ admissionId: "admission" });
	mocks.read.mockResolvedValue({
		policy: null,
		archive: null,
		row: null,
		billing: null,
	});
});

it("allows a read-scoped runner only under its configured Check and active Attempt", async () => {
	expect(await client()(input)).toMatchObject({
		...input,
		policyRevisionId: "system-policy-revision",
		policy: null,
	});
	expect(mocks.policy).toHaveBeenCalledWith({}, organizationId, {
		scope: "system",
		slug: "platform-call-cost-parity",
	});
	expect(mocks.attempt).toHaveBeenCalledWith(
		{},
		{
			orgId: organizationId,
			...input,
			executor,
			sessionId: executor.sessionId,
			externalSessionKey: "attempt-fence",
		},
	);
	expect(mocks.read).toHaveBeenCalledOnce();
});

it("refuses the wrong scope, organization, Check, capability, or Attempt before reading", async () => {
	await expect(client("mcp:work.read")(input)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await expect(
		client("connections.read", "other-org")(input),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		client()({ ...input, workItemId: crypto.randomUUID() }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.policy.mockResolvedValueOnce({ ...systemPolicy, organizationId });
	await expect(client()(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.capability.mockResolvedValueOnce(false);
	await expect(client()(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.attempt.mockRejectedValueOnce(
		new WorkFactoryError("STALE_ATTEMPT", "Expired"),
	);
	await expect(client()(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(mocks.read).not.toHaveBeenCalled();
});

it("refuses out-of-scope archive paths and withholds results if the Attempt expires", async () => {
	await expect(
		client()({
			...input,
			row: {
				id: "one",
				archiveKey: `d1-archive/v1/tedi_call_costs/other-org/2024-01-01/one-${"0".repeat(64)}.ndjson.gz`,
			},
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(mocks.read).not.toHaveBeenCalled();

	mocks.attempt
		.mockResolvedValueOnce({ admissionId: "admission" })
		.mockRejectedValueOnce(new WorkFactoryError("STALE_ATTEMPT", "Expired"));
	await expect(client()(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(mocks.read).toHaveBeenCalledOnce();
});
