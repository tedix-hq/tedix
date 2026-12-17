import { createRouterClient, os } from "@orpc/server";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { rotateAccessKeyProcedure } from "./access-key";

const { lookupTedi, createAccessKey, deactivateAccessKey, invalidateConfig } =
	vi.hoisted(() => ({
		lookupTedi: vi.fn(),
		createAccessKey: vi.fn(),
		deactivateAccessKey: vi.fn(),
		invalidateConfig: vi.fn(),
	}));

vi.mock("../../orpc-forwarded-identity", async (original) => ({
	...(await original<typeof import("../../orpc-forwarded-identity")>()),
	withAuth: os
		.$context<BaseContext>()
		.middleware(({ context, next }) => next({ context })),
}));
vi.mock("@tedix/db/queries/tedi-reads", () => ({
	getTediByIdForOrganization: lookupTedi,
}));
vi.mock("@tedix/db/queries/tedi-secrets", () => ({
	getTediSecret: async () => ({ encryptedValue: "encrypted-old-key-id" }),
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptTediSecret: async () => "old-key-id",
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({
		management: {
			accessKey: { create: createAccessKey, deactivate: deactivateAccessKey },
		},
	}),
}));
vi.mock("./identity-provisioning", async (original) => ({
	...(await original<typeof import("./identity-provisioning")>()),
	storeEncryptedTediSecret: async () => {},
}));
vi.mock("@tedix/provisioning", async (original) => ({
	...(await original<typeof import("@tedix/provisioning")>()),
	invalidateConfig,
}));
vi.mock("../../audit-helpers", async (original) => ({
	...(await original<typeof import("../../audit-helpers")>()),
	emitAuditEvent: async () => {},
}));

const ORG = "11111111-1111-4111-8111-111111111111";
const TEDI = "22222222-2222-4222-8222-222222222222";

function rotateAccessKey() {
	const context = {
		db: {},
		env: {
			SECRETS_MASTER_KEY: "test-master-key",
			DESCOPE_MANAGEMENT_KEY: "test-management-key",
			DESCOPE_PROJECT_ID: "test-project",
		},
		authType: "tedi",
		organizationId: ORG,
		tediId: TEDI,
		tediScopes: ["apps:write"],
		headers: new Headers(),
		url: new URL("https://api.example.com/rpc/tedis/rotateAccessKey"),
	} as unknown as BaseContext;
	return createRouterClient(rotateAccessKeyProcedure, { context })({
		tediId: TEDI,
	});
}

beforeEach(() => {
	vi.clearAllMocks();
});

afterEach(() => {
	vi.restoreAllMocks();
});

it("reports a Descope rejection as an upstream error with redacted logs", async () => {
	lookupTedi.mockResolvedValue({
		id: TEDI,
		descopeUserId: "test-descope-user",
	});
	createAccessKey.mockRejectedValueOnce(new Error("private provider details"));
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

	await expect(rotateAccessKey()).rejects.toMatchObject({
		code: "BAD_GATEWAY",
		message: "Descope access key rotation failed",
	});
	expect(warn).toHaveBeenCalledWith(expect.any(String), {
		exception: { type: "Error" },
	});
	expect(JSON.stringify(warn.mock.calls)).not.toContain(
		"private provider details",
	);
});

it("reports a missing Descope identity as a conflict without calling Descope", async () => {
	lookupTedi.mockResolvedValue({ id: TEDI, descopeUserId: null });

	await expect(rotateAccessKey()).rejects.toMatchObject({
		code: "CONFLICT",
	});
	expect(createAccessKey).not.toHaveBeenCalled();
});

it.each([
	{ refresh: "throws", oldKeyDeactivated: true },
	{ refresh: "returns false", oldKeyDeactivated: true },
	{ refresh: "succeeds", oldKeyDeactivated: false },
])(
	"reports when runtime refresh $refresh and oldKeyDeactivated is $oldKeyDeactivated",
	async ({ refresh, oldKeyDeactivated }) => {
		lookupTedi.mockResolvedValue({
			id: TEDI,
			slug: "test-tedi",
			descopeUserId: "test-descope-user",
		});
		createAccessKey.mockResolvedValue({
			ok: true,
			data: { key: { id: "new-key-id" }, cleartext: "test-new-key" },
		});
		deactivateAccessKey.mockResolvedValue({ ok: oldKeyDeactivated });
		const runtimeRefreshed = refresh === "succeeds";
		invalidateConfig.mockResolvedValue(runtimeRefreshed);
		if (refresh === "throws") {
			invalidateConfig.mockRejectedValueOnce(new Error("Refresh unavailable"));
			vi.spyOn(console, "warn").mockImplementation(() => {});
		}

		const result = await rotateAccessKey();

		expect(result).toMatchObject({
			success: true,
			oldKeyDeactivated,
			runtimeRefreshed,
		});
		expect(invalidateConfig).toHaveBeenCalled();
		if (runtimeRefreshed) {
			expect(result.message).toContain("runtime refreshed");
			expect(result.message).toContain(
				"Deactivation of the previous key could not be confirmed",
			);
		} else {
			expect(result.message).not.toContain("runtime refreshed");
			expect(result.message).toContain("next config load");
		}
	},
);
