import { TediMcpAccessHealthSchema } from "@tedix/api-contract/schemas/tedi-app-assignments";
import { expect, it, vi } from "vite-plus/test";
import {
	runTediMcpAccessBatchOnTargets,
	toTediMcpAccessHealth,
} from "./tedi-mcp-access";

const mocks = vi.hoisted(() => ({
	getRoles: vi.fn(),
	attest: vi.fn(),
	validate: vi.fn(),
	repair: vi.fn(),
}));

vi.mock("@tedix/auth/client", () => ({ getManagementClient: () => ({}) }));
vi.mock("@tedix/auth/fga", () => ({
	getAssignedAppRolesOrThrow: mocks.getRoles,
}));
vi.mock("../lib/tedi-aih-client-sync", () => ({
	attestTediDescopeSubject: mocks.attest,
	validateTediAihClientForApp: mocks.validate,
	ensureTediAihClientForApp: mocks.repair,
	deleteTediAihClientForApp: vi.fn(),
}));

type BatchParams = Parameters<typeof runTediMcpAccessBatchOnTargets>[0];

function makeTedi(slug: string) {
	return { id: crypto.randomUUID(), slug, descopeUserId: slug };
}

function makeApp(slug: string) {
	return {
		id: crypto.randomUUID(),
		slug,
		metadata: { mcpConfig: { descopeResourceId: slug } },
	};
}

function batchParams(
	apps: ReturnType<typeof makeApp>[],
	tedis: ReturnType<typeof makeTedi>[],
): BatchParams {
	return {
		db: {} as BatchParams["db"],
		env: {
			DESCOPE_PROJECT_ID: "project",
			DESCOPE_MANAGEMENT_KEY: "management",
			SECRETS_MASTER_KEY: "master",
		} as BatchParams["env"],
		orgId: crypto.randomUUID(),
		input: { dryRun: true, includeValid: true },
		apps: apps as BatchParams["apps"],
		tedis: tedis as BatchParams["tedis"],
		repairInvalid: true,
	};
}

it("returns assignment and role lookup failures alongside successful validations", async () => {
	const failedRoleRead = makeTedi("failed-role-read");
	const failedAttestation = makeTedi("failed-attestation");
	const healthyTedi = makeTedi("healthy");
	const badApp = makeApp("bad-app");
	const goodApp = makeApp("good-app");
	const checkedAt = new Date().toISOString();
	const identity = {
		source: "descope_management_api",
		subjectId: healthyTedi.descopeUserId,
		subjectIdMatches: true,
		expectedLoginId: healthyTedi.slug,
		loginIdPresent: true,
		entityTypeMatches: true,
		tediIdMatches: true,
		verified: true,
		checkedAt,
	};
	mocks.getRoles
		.mockRejectedValueOnce(new Error("role lookup failed"))
		.mockResolvedValueOnce({ [goodApp.id]: "observer" })
		.mockResolvedValueOnce({
			[badApp.id]: "observer",
			[goodApp.id]: "observer",
		});
	mocks.attest
		.mockRejectedValueOnce(new Error("attestation failed"))
		.mockResolvedValueOnce(identity);
	mocks.validate
		.mockRejectedValueOnce(new Error("validation failed"))
		.mockResolvedValueOnce({
			status: "valid",
			ok: true,
			appId: goodApp.id,
			appSlug: goodApp.slug,
			tediId: healthyTedi.id,
			role: "observer",
			clientName: healthyTedi.slug,
			expectedScopes: [],
			clientScopes: [],
			missingScopes: [],
			extraScopes: [],
			secrets: {
				appClientId: true,
				appClientSecret: true,
				resourceClientId: true,
				resourceClientSecret: true,
			},
			identity,
			evidenceRefs: [],
		});

	const result = await runTediMcpAccessBatchOnTargets(
		batchParams(
			[badApp, goodApp],
			[failedRoleRead, failedAttestation, healthyTedi],
		),
	);
	const health = TediMcpAccessHealthSchema.parse(toTediMcpAccessHealth(result));

	expect(health).toMatchObject({
		totalAssignments: 3,
		valid: 1,
		invalid: 0,
		failed: 3,
		healthy: false,
		items: [
			{ tediId: failedRoleRead.id, error: expect.any(String) },
			{
				assignment: { tediId: failedAttestation.id, appId: goodApp.id },
				error: expect.any(String),
			},
			{
				assignment: { tediId: healthyTedi.id, appId: badApp.id },
				error: expect.any(String),
			},
			{
				assignment: { tediId: healthyTedi.id, appId: goodApp.id },
				validation: { status: "valid" },
			},
		],
	});
	expect(mocks.repair).not.toHaveBeenCalled();
});

it("reports missing decryption configuration as a failed item on a dry run", async () => {
	const app = makeApp("app");
	const tedi = makeTedi("tedi");
	const params = batchParams([app], [tedi]);
	params.env.SECRETS_MASTER_KEY = "";
	mocks.getRoles.mockResolvedValueOnce({ [app.id]: "observer" });

	await expect(runTediMcpAccessBatchOnTargets(params)).resolves.toMatchObject({
		dryRun: true,
		totalAssignments: 1,
		failed: 1,
		items: [
			{
				assignment: { tediId: tedi.id, appId: app.id },
				error: "SECRETS_MASTER_KEY not configured",
			},
		],
	});
});
