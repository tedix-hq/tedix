import { createRouterClient, os } from "@orpc/server";
import {
	getTediSecret,
	upsertTediAccessKeySecrets,
} from "@tedix/db/queries/tedi-secrets";
import { organizations } from "@tedix/db/schema-pg/tables/access";
import { tediSecrets, tedis } from "@tedix/db/schema-pg/tables/tedis";
import {
	decryptTediSecret,
	encryptTediSecret,
} from "@tedix/db/utils/secrets-encryption";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { createApiPostgresFixture } from "../__tests__/api-postgres";
import { rotateAccessKeyProcedure } from "./access-key";

const { createAccessKey, deactivateAccessKey, invalidateConfig } = vi.hoisted(
	() => ({
		createAccessKey: vi.fn(),
		deactivateAccessKey: vi.fn(),
		invalidateConfig: vi.fn(),
	}),
);

vi.mock("../../orpc-forwarded-identity", async (original) => ({
	...(await original<typeof import("../../orpc-forwarded-identity")>()),
	withAuth: os
		.$context<BaseContext>()
		.middleware(({ context, next }) => next({ context })),
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({
		management: {
			accessKey: { create: createAccessKey, deactivate: deactivateAccessKey },
		},
	}),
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
const MASTER_KEY = btoa("k".repeat(32));

/** A tedi whose stored access key is months old. */
async function seedTedi(descopeUserId: string | null = "test-descope-user") {
	const store = await createApiPostgresFixture();
	await store.seed(organizations, [
		{ id: ORG, name: "Example", slug: "example" },
	]);
	await store.seed(tedis, [
		{
			id: TEDI,
			organizationId: ORG,
			name: "Test",
			slug: "test-tedi",
			descopeUserId,
		},
	]);
	await upsertTediAccessKeySecrets(store.db, {
		tediId: TEDI,
		encryptedAccessKey: await encryptTediSecret(MASTER_KEY, TEDI, "old-key"),
		encryptedAccessKeyId: await encryptTediSecret(
			MASTER_KEY,
			TEDI,
			"old-key-id",
		),
	});
	await store.pg
		.update(tediSecrets)
		.set({ updatedAt: "2026-01-01T00:00:00.000Z" });
	return store.db;
}

function rotateAccessKey(db: BaseContext["db"]) {
	const context = {
		db,
		env: {
			SECRETS_MASTER_KEY: MASTER_KEY,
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
	const db = await seedTedi();
	createAccessKey.mockRejectedValueOnce(new Error("private provider details"));
	const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

	await expect(rotateAccessKey(db)).rejects.toMatchObject({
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
	const db = await seedTedi(null);

	await expect(rotateAccessKey(db)).rejects.toMatchObject({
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
		const db = await seedTedi();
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

		const result = await rotateAccessKey(db);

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

it("mints one key for simultaneous and just-late rotation requests", async () => {
	const db = await seedTedi();
	let minted = 0;
	createAccessKey.mockImplementation(async () => {
		const n = ++minted;
		await new Promise((resolve) => setTimeout(resolve, 50));
		return {
			ok: true,
			data: { key: { id: `new-key-id-${n}` }, cleartext: `new-key-${n}` },
		};
	});
	deactivateAccessKey.mockResolvedValue({ ok: true });
	invalidateConfig.mockResolvedValue(true);

	const results = await Promise.all(
		Array.from({ length: 4 }, () => rotateAccessKey(db)),
	);
	// An isolate that read the old key can still ask after the others finished.
	results.push(await rotateAccessKey(db));

	expect(results.map((result) => result.descopeKeyId)).toEqual(
		Array(5).fill("new-key-id-1"),
	);
	expect(createAccessKey).toHaveBeenCalledOnce();
	expect(deactivateAccessKey).toHaveBeenCalledExactlyOnceWith("old-key-id");
	const stored = async (name: string) =>
		decryptTediSecret(
			MASTER_KEY,
			TEDI,
			(await getTediSecret(db, TEDI, name))!.encryptedValue,
		);
	expect(await stored("DESCOPE_ACCESS_KEY")).toBe("new-key-1");
	expect(await stored("DESCOPE_ACCESS_KEY_ID")).toBe("new-key-id-1");
});
