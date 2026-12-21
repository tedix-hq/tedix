import { createRouterClient } from "@orpc/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import type { BaseContext } from "../orpc";
import { readPlatformCheckFixture } from "./platform-check-verification";

const mocks = vi.hoisted(() => ({
	agent: vi.fn(),
	check: vi.fn(),
	attempt: vi.fn(),
	organization: vi.fn(),
	appId: vi.fn(),
	tools: vi.fn(),
	resets: vi.fn(),
	audit: vi.fn(),
}));
vi.mock("./work-items-external-agent-session", () => ({
	verifiedExternalAgent: mocks.agent,
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", () => ({
	getWorkItemById: mocks.check,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	getAuthoritativeWorkItemAttempt: mocks.attempt,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.organization,
}));
vi.mock("../../services/tool-projection-sync", () => ({
	resolveTedixAdminAppId: mocks.appId,
}));
vi.mock("@tedix/db/queries/tools/schema-sync", () => ({
	listToolsForSchemaSyncScoped: mocks.tools,
}));
vi.mock("./billing/usage-resets", () => ({ readUsageResets: mocks.resets }));
vi.mock("@tedix/db/queries/audit/write", () => ({
	insertAuditEvent: mocks.audit,
}));

const input = {
	checkWorkItemId: "11111111-1111-4111-8111-111111111111",
	attemptId: "22222222-2222-4222-8222-222222222222",
};
const grant = {
	organizationId: "org-check",
	checkWorkItemId: input.checkWorkItemId,
	checkWorkVersion: 3,
	testOrganizationId: "org-fixture",
	expiresAt: "2099-12-01T10:00:00Z",
};
const executor = { type: "external_agent", id: "agent", sessionId: "session" };

function client(config: unknown = grant, org = grant.organizationId) {
	return createRouterClient(
		{ readPlatformCheckFixture },
		{
			context: {
				authType: "user",
				db: {},
				env: {
					PLATFORM_CHECK_VERIFICATION_GRANT: config && JSON.stringify(config),
				},
				headers: new Headers(),
				organizationId: org,
				url: new URL("https://api.tedix.test/rpc/dispatcherHealth"),
				user: { sub: "operator", permissions: ["tedis:read"], roles: [] },
			} as unknown as BaseContext,
		},
	).readPlatformCheckFixture;
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.agent.mockResolvedValue({
		executor,
		externalSessionKey: "external-session",
	});
	mocks.check.mockResolvedValue({
		id: input.checkWorkItemId,
		version: 3,
		disposition: "accepted",
		reviewOfWorkItemId: "reviewed-work",
		metadata: { reviewStep: "check" },
	});
	mocks.attempt.mockResolvedValue({
		id: input.attemptId,
		admissionId: "admission",
		runtimeState: "running",
	});
	mocks.organization.mockResolvedValue({ id: grant.testOrganizationId });
	mocks.appId.mockResolvedValue("platform-app");
	mocks.tools.mockImplementation(
		async (_db, _app, { endpoints }: { endpoints: string[] }) =>
			endpoints.map((endpoint) => ({
				enabled: true,
				toolId: endpoint,
				config: { transport: "rpc", endpoint },
				inputSchema: { type: "object", properties: {} },
				writeCapability: "destructive",
			})),
	);
	mocks.resets.mockResolvedValue({
		available: [{ reason: "fixture detail" }],
		history: [],
	});
	mocks.audit.mockResolvedValue("audit-receipt");
});

it("uses the current external Attempt and returns an audited read of only the designated target", async () => {
	const result = await client()(input);
	expect(mocks.attempt).toHaveBeenCalledWith(
		{},
		{
			orgId: grant.organizationId,
			workItemId: input.checkWorkItemId,
			attemptId: input.attemptId,
			executor,
			sessionId: executor.sessionId,
			externalSessionKey: "external-session",
		},
	);
	expect(result.tools).toHaveLength(6);
	expect(result.tools[0]).toMatchObject({
		annotations: { destructiveHint: true },
	});
	expect(mocks.resets).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		grant.testOrganizationId,
		expect.any(Date),
	);
	expect(result.billing).toEqual({
		organizationId: grant.testOrganizationId,
		availableCount: 1,
		historyCount: 0,
	});
	expect(result.auditId).toBe("audit-receipt");
	expect(mocks.audit).toHaveBeenCalledExactlyOnceWith(
		{},
		expect.objectContaining({
			action: "platform.check_fixture_read",
			resourceId: input.checkWorkItemId,
			actorId: executor.id,
			metadata: expect.objectContaining({
				attemptId: input.attemptId,
				organizationId: grant.testOrganizationId,
			}),
		}),
	);
	mocks.audit.mockRejectedValueOnce(new Error("audit unavailable"));
	await expect(client()(input)).rejects.toThrow("audit unavailable");
});

it("refuses a missing or expired grant, a foreign tenant, a stale Check, and an unauthorized Attempt before billing or catalog reads", async () => {
	for (const verify of [
		client(null),
		client({ ...grant, expiresAt: "2000-01-01T00:00:00Z" }),
		client(grant, "org-foreign"),
		client({ ...grant, checkWorkVersion: 2 }),
		client({ ...grant, testOrganizationId: grant.organizationId }),
	]) {
		await expect(verify(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
	}
	mocks.agent.mockResolvedValueOnce({ executor, ownerBound: true });
	await expect(client()(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.attempt.mockRejectedValueOnce(
		new WorkFactoryError("STALE_ATTEMPT", "foreign Attempt"),
	);
	await expect(client()(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.attempt.mockResolvedValueOnce({
		runtimeState: "running",
		admissionId: null,
	});
	await expect(client()(input)).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		client()({ ...input, organizationId: "org-foreign" } as never),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(mocks.tools).not.toHaveBeenCalled();
	expect(mocks.resets).not.toHaveBeenCalled();
	expect(mocks.audit).not.toHaveBeenCalled();
});
