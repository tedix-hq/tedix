import { createRouterClient } from "@orpc/server";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { readOrganizationLogRetention } from "./organization-log-retention";
import { readPlatformCallCostParity } from "./platform-call-cost-parity";
import { readProviderModelRateReceipt } from "./provider-model-rate-receipt";

const mocks = vi.hoisted(() => ({
	agent: vi.fn(),
	capability: vi.fn(),
	policy: vi.fn(),
	attempt: vi.fn(),
	read: vi.fn(),
	rateReceipt: vi.fn(),
}));
vi.mock("@tedix/db/queries/billing/provider-model-rates", () => ({
	getProviderModelRateReceipt: mocks.rateReceipt,
}));
vi.mock("../work-items-external-agent-session", () => ({
	verifiedExternalAgent: mocks.agent,
}));
vi.mock("@tedix/db/queries/capability-links", () => ({
	hasActiveCapabilityLink: mocks.capability,
}));
vi.mock("@tedix/db/queries/control-plane/definitions", () => ({
	getPolicyPackBySlugForOrganization: mocks.policy,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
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

function runnerContext(
	scopes = "connections.read",
	org = organizationId,
	env = {},
) {
	return {
		organizationId: org,
		serviceBindingPrincipal: "mcp-edge",
		db: {},
		env,
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Caller-Type": "mcp-edge-external-agent",
			"X-Tedix-Tedi-Scopes": scopes,
			"X-Tedix-Mcp-Tool-Id": "read_platform_call_cost_parity",
			"X-Tedix-External-Agent-Principal-Id": executor.id,
			"X-Tedix-External-Agent-Session-Id": executor.sessionId,
			"X-Tedix-External-Agent-Client-Record-Id": "test-client",
		}),
	} as unknown as BaseContext;
}

function client(scopes?: string, org?: string) {
	return createRouterClient(readPlatformCallCostParity, {
		context: runnerContext(scopes, org),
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

it("requires a separately configured Check for the caller's own organization log", async () => {
	const query = { recordDay: "2026-01-01", archiveDay: "2026-01-02" };
	const observation = {
		store: "organization-log",
		workspaceBuild: "workspace-build",
		observedAt: "2026-02-01T00:00:00.000Z",
		cutoff: "2026-01-02T00:00:00.000Z",
		range: {
			recordDay: query.recordDay,
			liveBeforeCutoff: 0,
			liveAtOrAfterCutoff: 0,
			manifestKeys: ["day-manifest"],
			hasMoreManifestKeys: false,
		},
		archive: null,
	};
	const read = vi
		.fn()
		.mockResolvedValue({ status: "live", value: observation });
	const runtime = { WORKSPACE_RUNTIME: { organizationLogRetention: read } };
	const check = (org?: string) =>
		createRouterClient(readOrganizationLogRetention, {
			context: runnerContext(undefined, org, runtime),
		});
	const args = { ...input, ...query };
	await expect(check()(args)).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.policy.mockResolvedValue({
		...systemPolicy,
		definition: {
			"organization-log-retention": {
				organizationId,
				checkWorkItemIds: [input.workItemId],
			},
		},
	});
	await expect(check("other-org")(args)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	expect(read).not.toHaveBeenCalled();
	await expect(check()(args)).resolves.toEqual({
		...observation,
		...input,
		policyRevisionId: systemPolicy.id,
	});
	expect(read).toHaveBeenCalledExactlyOnceWith(organizationId, query);
	mocks.attempt
		.mockResolvedValueOnce({ admissionId: "admission" })
		.mockRejectedValueOnce(new WorkFactoryError("STALE_ATTEMPT", "Expired"));
	await expect(check()(args)).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("reads only an allowlisted rate version and withholds it if the Check Attempt expires", async () => {
	const rateVersionId = crypto.randomUUID();
	const args = { ...input, rateVersionId };
	const receipt = {
		id: rateVersionId,
		provider: "fictional-provider",
		modelId: "fictional-model",
		deploymentScope: "region/deployment",
		effectiveFrom: "2026-02-01T00:00:00.000Z",
		inputTokenMin: 100,
		inputTokenMax: null,
		inputMicrousdPerMillion: 2_000_000,
		outputMicrousdPerMillion: 10_000_000,
		cacheReadMicrousdPerMillion: 100_000,
		cacheWriteMicrousdPerMillion: 2_500_000,
		currency: "USD",
		evidenceDigest: "a".repeat(64),
	};
	const check = (scopes?: string, org?: string) =>
		createRouterClient(readProviderModelRateReceipt, {
			context: runnerContext(scopes, org),
		});
	await expect(check()(args)).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.policy.mockResolvedValue({
		...systemPolicy,
		definition: {
			"provider-model-rate-receipt": {
				organizationId,
				checkWorkItemIds: [input.workItemId],
				rateVersionIds: [rateVersionId],
			},
		},
	});
	await expect(check("mcp:work.read")(args)).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await expect(
		check("connections.read", "other-org")(args),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		check()({ ...args, rateVersionId: crypto.randomUUID() }),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(mocks.rateReceipt).not.toHaveBeenCalled();

	mocks.rateReceipt.mockResolvedValueOnce(null).mockResolvedValue(receipt);
	await expect(check()(args)).rejects.toMatchObject({ code: "NOT_FOUND" });
	await expect(check()(args)).resolves.toEqual(receipt);
	expect(mocks.rateReceipt).toHaveBeenLastCalledWith({}, rateVersionId);
	mocks.attempt
		.mockResolvedValueOnce({ admissionId: "admission" })
		.mockRejectedValueOnce(new WorkFactoryError("STALE_ATTEMPT", "Expired"));
	await expect(check()(args)).rejects.toMatchObject({ code: "FORBIDDEN" });
});
