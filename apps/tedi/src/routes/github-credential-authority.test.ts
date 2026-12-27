import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	fakeDb: {},
	getAttempt: vi.fn(),
	getLease: vi.fn(),
	getOrganization: vi.fn(),
	getPolicyPack: vi.fn(),
	getTedi: vi.fn(),
}));

vi.mock("@tedix/db/client", () => ({
	createDbClient: () => mocks.fakeDb,
}));
vi.mock("@tedix/db/queries/kernel-runtime-support", () => ({
	getActivePolicyPackDefinition: mocks.getPolicyPack,
}));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: mocks.getOrganization,
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: mocks.getTedi,
}));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	getAuthoritativeWorkItemAttempt: mocks.getAttempt,
}));
vi.mock("@tedix/db/queries/workstation-lease-bundle", () => ({
	getWorkstationLeaseBundle: mocks.getLease,
}));

import { githubCredentialAuthority } from "./github-credential-authority";

const BODY = {
	attemptId: "attempt_test",
	installationId: 987,
	leaseId: "lease_test",
	organizationId: "org_test",
	repository: "tedix/tedix",
	repositoryId: 123,
	tediId: "tedi_test",
	workItemId: "work_test",
	workstationId: "ws_test",
};

function request(body: unknown = BODY) {
	return new Request("https://tedi/internal/workstation/github/authorize", {
		body: JSON.stringify(body),
		headers: {
			"Content-Type": "application/json",
			"X-Service-Binding": "true",
		},
		method: "POST",
	});
}

describe("GitHub credential authority", () => {
	beforeEach(() => {
		mocks.getAttempt.mockReset().mockResolvedValue({ id: "attempt_test" });
		mocks.getOrganization.mockReset().mockResolvedValue({
			id: "org_test",
			metadata: {
				githubWorkstationCredentials: {
					enabled: true,
					allowedInstallationIds: [987],
				},
			},
		});
		mocks.getTedi.mockReset().mockResolvedValue({
			id: "tedi_test",
			repoConfig: {
				branch: "main",
				githubAppEnabled: true,
				githubInstallationId: 987,
				githubRepositoryId: 123,
				repoUrl: "https://github.com/tedix/tedix.git",
			},
			retiredAt: null,
			status: "active",
		});
		mocks.getLease.mockReset().mockResolvedValue({
			workstation: { id: "ws_test" },
			workstationLease: {
				attemptId: "attempt_test",
				orgId: "org_test",
				participants: [{ status: "active", tediId: "tedi_test" }],
				status: "active",
				workItemId: "work_test",
				workstationId: "ws_test",
			},
		});
	});

	it("authorizes only the exact live lease, attempt fence, and repository IDs", async () => {
		const response = await githubCredentialAuthority.request(
			request(),
			undefined,
			{
				CORE_DATABASE_URL: "postgres://unused/tedix",
				ENVIRONMENT: "test",
			} as never,
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			authorized: true,
			installationId: 987,
			repositoryId: 123,
		});
		expect(mocks.getAttempt).toHaveBeenCalledWith(mocks.fakeDb, {
			attemptId: "attempt_test",
			executor: { id: "tedi_test", type: "tedi" },
			orgId: "org_test",
			workItemId: "work_test",
		});
	});

	describe("a push to the repository only a runner may publish to", () => {
		const push = { ...BODY, intent: "push", repository: "tedix-hq/tedix" };
		const authorize = async (directPushRepositoryIds: number[]) => {
			mocks.getOrganization.mockResolvedValue({
				id: "org_test",
				metadata: {
					githubWorkstationCredentials: {
						enabled: true,
						allowedInstallationIds: [987],
						directPushRepositoryIds,
					},
				},
			});
			mocks.getTedi.mockResolvedValue({
				id: "tedi_test",
				repoConfig: {
					branch: "main",
					githubAppEnabled: true,
					githubInstallationId: 987,
					githubRepositoryId: 123,
					repoUrl: "https://github.com/tedix-hq/tedix.git",
				},
				retiredAt: null,
				status: "active",
			});
			const response = await githubCredentialAuthority.request(
				request(push),
				undefined,
				{
					CORE_DATABASE_URL: "postgres://unused/tedix",
					ENVIRONMENT: "test",
				} as never,
			);
			return (await response.json()) as { authorized: boolean };
		};
		const autoMode = {
			governancePolicy: { autonomy: { version: 1, maxRisk: "high" } },
		};

		it("is refused unless the operator listed the repository and tedis work on their own", async () => {
			mocks.getPolicyPack.mockReset().mockResolvedValue(autoMode);
			expect(await authorize([])).toEqual({
				authorized: false,
				reason: "runner_required",
			});
			expect(await authorize([123])).toMatchObject({ authorized: true });
			mocks.getPolicyPack.mockResolvedValue({
				governancePolicy: { autonomy: { version: 1, maxRisk: "medium" } },
			});
			expect(await authorize([123])).toMatchObject({ authorized: false });
			mocks.getPolicyPack.mockRejectedValue(new Error("unavailable"));
			expect(await authorize([123])).toMatchObject({ authorized: false });
		});
	});

	it.each([
		["null", null, "invalid_request"],
		["a string", "invalid", "invalid_request"],
		["an array", [], "invalid_request"],
		["missing leaseId", { ...BODY, leaseId: undefined }, "correlation_missing"],
	])("rejects a malformed request body (%s)", async (_label, body, reason) => {
		const response = await githubCredentialAuthority.request(
			request(body),
			undefined,
			{
				CORE_DATABASE_URL: "postgres://unused/tedix",
				ENVIRONMENT: "test",
			} as never,
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ authorized: false, reason });
	});

	it("fails closed when the admitted attempt fence is no longer authoritative", async () => {
		mocks.getAttempt.mockRejectedValue(new Error("stale fence"));
		const response = await githubCredentialAuthority.request(
			request(),
			undefined,
			{
				CORE_DATABASE_URL: "postgres://unused/tedix",
				ENVIRONMENT: "test",
			} as never,
		);

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			authorized: false,
			reason: "attempt_not_authoritative",
		});
	});

	it.each([
		["organization", { enabled: false }, "organization_disabled"],
		[
			"unverified installation (none recorded)",
			{ enabled: true },
			"installation_not_verified",
		],
		[
			"unverified installation (another organization's)",
			{ enabled: true, allowedInstallationIds: [555] },
			"installation_not_verified",
		],
		[
			"installation",
			{
				enabled: true,
				allowedInstallationIds: [987],
				disabledInstallationIds: [987],
			},
			"installation_disabled",
		],
		[
			"repository",
			{
				enabled: true,
				allowedInstallationIds: [987],
				disabledRepositoryIds: [123],
			},
			"repository_disabled",
		],
	] as const)(
		"enforces the %s kill control",
		async (_label, controls, reason) => {
			mocks.getOrganization.mockResolvedValue({
				id: "org_test",
				metadata: { githubWorkstationCredentials: controls },
			});
			const response = await githubCredentialAuthority.request(
				request(),
				undefined,
				{
					CORE_DATABASE_URL: "postgres://unused/tedix",
					ENVIRONMENT: "test",
				} as never,
			);

			expect(response.status).toBe(403);
			expect(await response.json()).toMatchObject({
				authorized: false,
				reason,
			});
		},
	);
});
