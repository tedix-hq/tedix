import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { runTediAccessKeyRotationTick } from "./tedi-access-key-rotation";

const mocks = vi.hoisted(() => ({
	listDue: vi.fn(),
	getSecret: vi.fn(),
	getSecretById: vi.fn(),
	replaceSecrets: vi.fn(),
	acquireLease: vi.fn(),
	releaseLease: vi.fn(),
	decrypt: vi.fn(),
	encrypt: vi.fn(),
	rotate: vi.fn(),
	deactivate: vi.fn(),
	invalidate: vi.fn(),
	emitAudit: vi.fn(),
}));

vi.mock("@tedix/db/client", () => ({ createDbClient: () => ({}) }));
vi.mock("@tedix/db/queries/tedi-secrets", () => ({
	listTediAccessKeysDueForRotation: mocks.listDue,
	getTediSecret: mocks.getSecret,
	getTediSecretById: mocks.getSecretById,
	replaceTediAccessKeySecrets: mocks.replaceSecrets,
}));
vi.mock("@tedix/db/queries/tedi-runtime-leases", () => ({
	tryAcquireTediRuntimeLease: mocks.acquireLease,
	releaseTediRuntimeLease: mocks.releaseLease,
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptTediSecret: mocks.decrypt,
	encryptTediSecret: mocks.encrypt,
}));
vi.mock("@tedix/auth/tedi-identity", () => ({
	rotateTediAccessKey: mocks.rotate,
}));
vi.mock("@tedix/auth/client", () => ({
	getManagementClient: () => ({
		management: { accessKey: { deactivate: mocks.deactivate } },
	}),
}));
vi.mock("@tedix/provisioning", () => ({
	invalidateConfig: mocks.invalidate,
}));
vi.mock("../rpc/routers/tedis/helpers", () => ({
	getProvisioningConfig: () => ({ workerUrl: "https://cto.tedi.tedix.dev" }),
}));
vi.mock("../rpc/audit-helpers", () => ({ emitAuditEvent: mocks.emitAudit }));

const env = {
	DB: {},
	DESCOPE_PROJECT_ID: "project",
	DESCOPE_MANAGEMENT_KEY: "management-key",
	SECRETS_MASTER_KEY: "master-key",
} as unknown as CloudflareEnv;
const now = new Date("2026-08-20T00:00:00.000Z");
const oldUpdatedAt = "2026-01-01T00:00:00.000Z";

describe("tedi access-key rotation cron", () => {
	beforeEach(() => {
		for (const mock of Object.values(mocks)) mock.mockReset();
		mocks.listDue.mockResolvedValue([
			{
				tediId: "tedi-1",
				organizationId: "org-1",
				slug: "cto",
				descopeUserId: "user-1",
				accessKeySecretId: "secret-key",
				accessKeyUpdatedAt: oldUpdatedAt,
			},
		]);
		mocks.acquireLease.mockResolvedValue(true);
		mocks.getSecretById.mockResolvedValue({
			id: "secret-key",
			updatedAt: oldUpdatedAt,
		});
		mocks.getSecret.mockResolvedValue({
			id: "secret-key-id",
			encryptedValue: "encrypted-old-id",
		});
		mocks.decrypt.mockResolvedValue("old-key-id");
		mocks.rotate.mockResolvedValue({
			descopeKeyId: "new-key-id",
			cleartext: "new-cleartext",
			oldKeyDeactivated: false,
		});
		mocks.encrypt.mockImplementation(
			async (_masterKey, _tediId, value) => `encrypted:${value}`,
		);
		mocks.deactivate.mockResolvedValue({ ok: true });
		mocks.releaseLease.mockResolvedValue(undefined);
	});

	it("persists and refreshes the replacement before deactivating the old key", async () => {
		mocks.invalidate.mockResolvedValue(true);
		const result = await runTediAccessKeyRotationTick(env, "run-1", now);

		expect(mocks.rotate).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				descopeUserId: "user-1",
				tediId: "tedi-1",
				deactivateOld: false,
			}),
		);
		expect(mocks.replaceSecrets).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				encryptedAccessKey: "encrypted:new-cleartext",
				encryptedAccessKeyId: "encrypted:new-key-id",
			}),
		);
		expect(mocks.replaceSecrets.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.invalidate.mock.invocationCallOrder[0],
		);
		expect(mocks.invalidate.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.deactivate.mock.invocationCallOrder[0],
		);
		expect(result).toMatchObject({ rotated: 1, failed: 0 });
		expect(mocks.deactivate).toHaveBeenCalledExactlyOnceWith("old-key-id");
		expect(mocks.emitAudit).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: "org-1",
				action: "tedi.auth.rotate_access_key",
				resourceId: "tedi-1",
			}),
		);
		expect(mocks.releaseLease).toHaveBeenCalledOnce();
	});
	it("retires an unpersisted replacement and leaves the old key active", async () => {
		mocks.replaceSecrets.mockRejectedValue(new Error("D1 unavailable"));

		const result = await runTediAccessKeyRotationTick(env, "run-1", now);

		expect(mocks.deactivate).toHaveBeenCalledExactlyOnceWith("new-key-id");
		expect(mocks.invalidate).not.toHaveBeenCalled();
		expect(result).toMatchObject({ rotated: 0, failed: 1 });
	});
	it.each([
		["returns false", () => mocks.invalidate.mockResolvedValue(false)],
		[
			"throws",
			() => mocks.invalidate.mockRejectedValue(new Error("runtime down")),
		],
	])(
		"defers old-key deactivation and still audits when runtime refresh %s",
		async (_label, stubRefresh) => {
			stubRefresh();

			const result = await runTediAccessKeyRotationTick(env, "run-1", now);

			expect(mocks.replaceSecrets).toHaveBeenCalledOnce();
			expect(mocks.deactivate).not.toHaveBeenCalled();
			expect(result).toMatchObject({
				rotated: 1,
				failed: 0,
				runtimeRefreshFailed: 1,
				oldKeyDeactivationDeferred: 1,
			});
			expect(mocks.emitAudit).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					metadata: expect.objectContaining({
						runtimeRefreshed: false,
						oldKeyDeactivated: false,
					}),
				}),
			);
		},
	);
});
