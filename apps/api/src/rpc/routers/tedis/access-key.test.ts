import { createRouterClient, os } from "@orpc/server";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { rotateAccessKeyProcedure } from "./access-key";

const { lookupTedi, createAccessKey } = vi.hoisted(() => ({
	lookupTedi: vi.fn(),
	createAccessKey: vi.fn(),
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
	getTediSecret: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({
		management: { accessKey: { create: createAccessKey } },
	}),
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
