import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	attestTediDescopeSubject: vi.fn(),
	ensureTediAihClientForApp: vi.fn(),
	validateTediAihClientForApp: vi.fn(),
	getManagementClient: vi.fn(() => ({}) as never),
	getAssignedAppRoles: vi.fn(),
	getAssignedAppRolesOrThrow: vi.fn(),
	getAppRoleStateForMutation: vi.fn(),
	grantAppOperator: vi.fn(async () => undefined),
	grantAppObserver: vi.fn(async () => undefined),
	deleteAppRelation: vi.fn(async () => undefined),
	revokeAppAccess: vi.fn(async () => undefined),
	emitAuditEvent: vi.fn(async () => undefined),
	getAppById: vi.fn(),
	getTediById: vi.fn(),
	getAppsByOrganization: vi.fn(),
}));

vi.mock("@tedix/db/queries/apps", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getAppsByOrganization: mocks.getAppsByOrganization,
	};
});

vi.mock("../../lib/tedi-aih-client-sync", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		attestTediDescopeSubject: mocks.attestTediDescopeSubject,
		ensureTediAihClientForApp: mocks.ensureTediAihClientForApp,
		validateTediAihClientForApp: mocks.validateTediAihClientForApp,
	};
});

vi.mock("@tedix/auth/client", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, getManagementClient: mocks.getManagementClient };
});

vi.mock("@tedix/auth/fga", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getAssignedAppRoles: mocks.getAssignedAppRoles,
		getAssignedAppRolesOrThrow: mocks.getAssignedAppRolesOrThrow,
	};
});

vi.mock("@tedix/auth/fga-app-access", () => ({
	getAppRoleStateForMutation: mocks.getAppRoleStateForMutation,
	grantAppOperator: mocks.grantAppOperator,
	grantAppObserver: mocks.grantAppObserver,
	deleteAppRelation: mocks.deleteAppRelation,
	revokeAppAccess: mocks.revokeAppAccess,
}));

vi.mock("../audit-helpers", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return { ...actual, emitAuditEvent: mocks.emitAuditEvent };
});

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getAppById: mocks.getAppById,
		getAppByIdForOrganization: mocks.getAppById,
	};
});

vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => {
	const actual = await importOriginal<Record<string, unknown>>();
	return {
		...actual,
		getTediById: mocks.getTediById,
		getTediByIdForOrganization: mocks.getTediById,
	};
});

import { tediAppAssignmentsContractRouter } from "./tedi-app-assignments";

const ORG_ID = "3f4d1c7a-8b2e-4f61-9a0d-5c6e7f8a9b01";
const APP_ID = "0b90b0e2-14da-4a34-bd35-a416ab604f25";
const TEDI_ID = "9c1de3f4-5a6b-4c7d-8e9f-0a1b2c3d4e5f";
const ASSIGNMENT_ID = `fga:${TEDI_ID}:${APP_ID}`;
const APP = {
	id: APP_ID,
	name: "Test App",
	slug: "test-app",
	organizationId: ORG_ID,
	metadata: {},
};
const OPERATOR = { operator: true, observer: false };
const OBSERVER = { operator: false, observer: true };
const createInput = {
	appId: APP_ID,
	tediId: TEDI_ID,
	role: "operator",
} as const;
const updateInput = { assignmentId: ASSIGNMENT_ID, role: "observer" } as const;

function context(): BaseContext {
	return {
		apiKey: {
			id: "key-1",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["platform:admin", "tedis:read", "tedis:write"],
		},
		authType: "apikey",
		db: {} as BaseContext["db"],
		env: {
			ENVIRONMENT: "test",
			DESCOPE_PROJECT_ID: "P-test",
			DESCOPE_MANAGEMENT_KEY: "K-test",
			SECRETS_MASTER_KEY: "M-test",
		} as unknown as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/tedi-app-assignments"),
	} as BaseContext;
}

function client() {
	return createRouterClient(tediAppAssignmentsContractRouter, {
		context: context(),
	});
}

function auditActions() {
	return mocks.emitAuditEvent.mock.calls.map(([, event]) => event.action);
}

const SKIPPED_SYNC = {
	status: "skipped" as const,
	appId: APP_ID,
	appSlug: "no-mcp-app",
	tediId: TEDI_ID,
	scopes: ["mcp:catalog", "mcp:observe"],
	reason: "App has no mcpConfig.descopeResourceId",
};

const CREATED_SYNC = {
	status: "created" as const,
	appId: APP_ID,
	appSlug: "mcp-app",
	tediId: TEDI_ID,
	mcpServerId: "MS-app",
	clientId: "client-abc",
	scopes: ["mcp:catalog", "mcp:observe"],
	secretNames: {
		clientIdName: "MCP_APP_CLIENT_ID",
		clientSecretName: "MCP_APP_CLIENT_SECRET",
	},
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getAppById.mockResolvedValue(APP);
	mocks.getTediById.mockResolvedValue({
		id: TEDI_ID,
		name: "Test Tedi",
		slug: "test-tedi",
		organizationId: ORG_ID,
		descopeUserId: "descope-user-1",
		mcpCapabilityProfile: "standard",
	});
	mocks.getAssignedAppRoles.mockResolvedValue({});
	mocks.getAppRoleStateForMutation.mockResolvedValue(OPERATOR);
});

it("returns a fixed batch repair error and logs only safe exception metadata", async () => {
	const identity = {
		source: "descope_management_api",
		subjectId: "descope-user-1",
		subjectIdMatches: true,
		expectedLoginId: "test-tedi",
		loginIdPresent: true,
		entityTypeMatches: true,
		tediIdMatches: true,
		verified: true,
		checkedAt: "2026-01-01T00:00:00Z",
	};
	mocks.attestTediDescopeSubject.mockResolvedValueOnce(identity);
	mocks.getAssignedAppRolesOrThrow.mockResolvedValueOnce({
		[APP_ID]: "observer",
	});
	mocks.validateTediAihClientForApp.mockResolvedValueOnce({
		status: "invalid",
		ok: false,
		appId: APP_ID,
		appSlug: "test-app",
		tediId: TEDI_ID,
		role: "observer",
		clientName: "test-client",
		expectedScopes: ["mcp:catalog"],
		clientScopes: [],
		missingScopes: ["mcp:catalog"],
		extraScopes: [],
		secrets: {
			appClientId: false,
			appClientSecret: false,
			resourceClientId: false,
			resourceClientSecret: false,
		},
		identity,
		evidenceRefs: [],
	});
	const providerMessage = "Descope rejected test provider credential";
	const causeMessage = "provider payload";
	mocks.ensureTediAihClientForApp.mockRejectedValueOnce(
		new Error(providerMessage, { cause: new TypeError(causeMessage) }),
	);
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	try {
		const result = await client().repairMcpAccessBatch({
			appId: APP_ID,
			tediId: TEDI_ID,
		});

		expect(result.failed).toBe(1);
		expect(result.items[0]?.error).toBe("AIH repair failed");
		expect(warn).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "tedi_mcp_access_repair_failed",
				exception: { type: "Error", cause: { type: "TypeError" } },
			}),
		);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(providerMessage);
		expect(JSON.stringify(warn.mock.calls)).not.toContain(causeMessage);
	} finally {
		warn.mockRestore();
	}
});

it.each(["validateMcpAccess", "validateMcpAccessBatch"] as const)(
	"%s rejects conflicting app selectors",
	async (procedure) => {
		await expect(
			client()[procedure]({
				appId: APP_ID,
				appSlug: "another-app",
				tediId: TEDI_ID,
			}),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: "appId and appSlug refer to different apps",
		});
	},
);

describe("create surfaces the AIH client sync outcome", () => {
	it("reports a skipped sync in the returned payload, not only in a log", async () => {
		mocks.ensureTediAihClientForApp.mockResolvedValueOnce(SKIPPED_SYNC);

		await expect(client().create(createInput)).resolves.toMatchObject({
			id: ASSIGNMENT_ID,
			role: "operator",
			aihClientSync: { status: "skipped", reason: SKIPPED_SYNC.reason },
		});
		expect(mocks.grantAppOperator).toHaveBeenCalledBefore(
			mocks.ensureTediAihClientForApp,
		);
		expect(auditActions()).toEqual([
			"tedi_app_assignment.grant_requested",
			"tedi_app_assignment.granted",
		]);
	});

	it("returns the client identity when sync creates credentials", async () => {
		mocks.ensureTediAihClientForApp.mockResolvedValueOnce(CREATED_SYNC);

		await expect(client().create(createInput)).resolves.toMatchObject({
			aihClientSync: { status: "created", clientId: CREATED_SYNC.clientId },
		});
	});

	it("does not claim a grant in the audit trail when Descope rejects it", async () => {
		mocks.grantAppOperator.mockRejectedValueOnce(
			new Error("Descope unavailable"),
		);
		await expect(client().create(createInput)).rejects.toThrow();
		expect(auditActions()).toEqual(["tedi_app_assignment.grant_requested"]);
		expect(mocks.ensureTediAihClientForApp).not.toHaveBeenCalled();
	});

	it("does not call Descope when the requested audit event cannot be stored", async () => {
		mocks.emitAuditEvent.mockRejectedValueOnce(new Error("audit unavailable"));
		await expect(client().create(createInput)).rejects.toThrow();
		expect(mocks.grantAppOperator).not.toHaveBeenCalled();
	});
});

describe("updateRole", () => {
	function confirmRoleChange() {
		mocks.getAppRoleStateForMutation
			.mockResolvedValueOnce(OPERATOR)
			.mockResolvedValueOnce(OBSERVER);
	}

	it("reports a skipped re-scope in the returned payload", async () => {
		mocks.ensureTediAihClientForApp.mockResolvedValueOnce(SKIPPED_SYNC);
		confirmRoleChange();

		await expect(client().updateRole(updateInput)).resolves.toMatchObject({
			role: "observer",
			aihClientSync: { status: "skipped", reason: SKIPPED_SYNC.reason },
		});
		expect(mocks.grantAppObserver).toHaveBeenCalledBefore(
			mocks.deleteAppRelation,
		);
		expect(mocks.deleteAppRelation).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			"descope-user-1",
			APP_ID,
			"operator",
		);
		expect(mocks.revokeAppAccess).not.toHaveBeenCalled();
		expect(auditActions()).toEqual([
			"tedi_app_assignment.role_change_requested",
			"tedi_app_assignment.role_changed",
		]);
	});

	it("reports an applied re-scope distinctly", async () => {
		mocks.ensureTediAihClientForApp.mockResolvedValueOnce({
			...CREATED_SYNC,
			status: "updated",
		});
		confirmRoleChange();

		await expect(client().updateRole(updateInput)).resolves.toMatchObject({
			aihClientSync: { status: "updated", clientId: CREATED_SYNC.clientId },
		});
	});

	it("preserves the old relation when the replacement grant fails", async () => {
		mocks.grantAppObserver.mockRejectedValueOnce(
			new Error("Descope unavailable"),
		);

		await expect(client().updateRole(updateInput)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Role change failed; original access was restored",
		});
		expect(mocks.deleteAppRelation).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			"descope-user-1",
			APP_ID,
			"observer",
		);
		expect(mocks.revokeAppAccess).not.toHaveBeenCalled();
	});

	it("requires reconciliation when provider readback cannot confirm recovery", async () => {
		confirmRoleChange();
		mocks.deleteAppRelation.mockRejectedValue(new Error("Descope unavailable"));

		await expect(client().updateRole(updateInput)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Role change failed; access requires reconciliation",
		});
		expect(auditActions()).toEqual([
			"tedi_app_assignment.role_change_requested",
			"tedi_app_assignment.role_change_recovery_failed",
		]);
		expect(mocks.ensureTediAihClientForApp).not.toHaveBeenCalled();
	});

	it("rejects an unconfirmed target state and restores the original relation", async () => {
		mocks.getAppRoleStateForMutation
			.mockResolvedValueOnce(OPERATOR)
			.mockResolvedValueOnce({ operator: true, observer: true });

		await expect(client().updateRole(updateInput)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
			message: "Role change failed; original access was restored",
		});
		expect(mocks.grantAppOperator).toHaveBeenCalledWith(
			expect.anything(),
			"descope-user-1",
			APP_ID,
		);
		expect(mocks.deleteAppRelation).toHaveBeenCalledWith(
			expect.anything(),
			"descope-user-1",
			APP_ID,
			"observer",
		);
		expect(auditActions()).toEqual([
			"tedi_app_assignment.role_change_requested",
			"tedi_app_assignment.role_change_rolled_back",
		]);
	});

	it.each([
		["unverified", () => Promise.reject(new Error("provider unavailable"))],
		["absent", async () => ({ operator: false, observer: false })],
	] as const)(
		"refuses mutation when the current assignment is %s",
		async (_, readRole) => {
			mocks.getAppRoleStateForMutation.mockImplementationOnce(readRole);

			await expect(client().updateRole(updateInput)).rejects.toThrow();
			expect(mocks.grantAppObserver).not.toHaveBeenCalled();
			expect(mocks.deleteAppRelation).not.toHaveBeenCalled();
			expect(mocks.emitAuditEvent).not.toHaveBeenCalled();
		},
	);

	it("does not rewrite an already-correct relation", async () => {
		mocks.getAppRoleStateForMutation.mockResolvedValueOnce(OBSERVER);
		mocks.ensureTediAihClientForApp.mockResolvedValueOnce(SKIPPED_SYNC);

		await client().updateRole(updateInput);
		expect(mocks.grantAppObserver).not.toHaveBeenCalled();
		expect(mocks.deleteAppRelation).not.toHaveBeenCalled();
		expect(mocks.emitAuditEvent).not.toHaveBeenCalled();
	});
});

it("records the actor and old role after Descope revokes the assignment", async () => {
	mocks.getAssignedAppRoles.mockResolvedValueOnce({ [APP_ID]: "observer" });
	await client().delete({ assignmentId: ASSIGNMENT_ID });

	expect(auditActions()).toEqual([
		"tedi_app_assignment.revoke_requested",
		"tedi_app_assignment.revoked",
	]);
	expect(mocks.emitAuditEvent.mock.calls[1]?.[1]).toMatchObject({
		organizationId: ORG_ID,
		actorId: "key-1",
		actorType: "api_key",
		resourceId: ASSIGNMENT_ID,
		metadata: { previousRole: "observer" },
	});
	const revocation = mocks.revokeAppAccess.mock.invocationCallOrder[0]!;
	const [requested, completed] = mocks.emitAuditEvent.mock.invocationCallOrder;
	expect(requested).toBeLessThan(revocation);
	expect(completed).toBeGreaterThan(revocation);
});

it("reconciles a desired observer without downgrading an existing operator", async () => {
	mocks.getAppsByOrganization.mockResolvedValue([
		{
			...APP,
			metadata: {
				mcpConfig: {
					assignmentConfig: { mode: "profile-default", role: "observer" },
				},
			},
		},
	]);
	mocks.getAssignedAppRoles.mockResolvedValueOnce({ [APP_ID]: "operator" });
	mocks.ensureTediAihClientForApp.mockResolvedValueOnce(CREATED_SYNC);

	const result = await client().reconcileManagedByTedi({
		tediId: TEDI_ID,
		dryRun: false,
		pruneExtra: true,
	});

	expect(result.unchanged).toMatchObject([{ appId: APP_ID }]);
	expect(result.aihClientSyncs).toMatchObject([
		{ appId: APP_ID, status: "created" },
	]);
	expect(mocks.revokeAppAccess).not.toHaveBeenCalled();
	expect(mocks.grantAppObserver).not.toHaveBeenCalled();
	expect(mocks.ensureTediAihClientForApp).toHaveBeenCalledWith(
		expect.objectContaining({ role: "operator" }),
	);
});
