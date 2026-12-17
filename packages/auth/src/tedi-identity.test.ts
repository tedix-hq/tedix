import { describe, expect, it, vi } from "vite-plus/test";
import {
	createTediBodyGenerationCredential,
	verifyTediBodyGenerationToken,
} from "./tedi-body-generation";
import {
	createTediIdentity,
	rotateTediAccessKey,
	TEDI_ACCESS_KEY_DEFAULT_TTL_SECONDS,
} from "./tedi-identity";

describe("tedi access key claims", () => {
	it("does not report the old key deactivated when Descope rejects it", async () => {
		const client = {
			management: {
				accessKey: {
					create: vi.fn().mockResolvedValue({
						ok: true,
						data: { key: { id: "key-2" }, cleartext: "ak_2" },
					}),
					deactivate: vi.fn().mockResolvedValue({ ok: false }),
				},
			},
		};

		const result = await rotateTediAccessKey(client as never, {
			descopeUserId: "user-1",
			oldKeyId: "key-1",
			slug: "cto",
			tediId: "tedi-1",
		});

		expect(result.oldKeyDeactivated).toBe(false);
	});

	it("rejects expired or mismatched body generation credentials", async () => {
		const now = new Date("2026-06-16T10:00:00.000Z");
		const credential = await createTediBodyGenerationCredential({
			now,
			randomBytes: new Uint8Array(32).fill(9),
			tokenTtlMs: 60_000,
		});

		await expect(
			verifyTediBodyGenerationToken({
				expectedHash: credential.tokenHash,
				now,
				token: "tbg_wrong",
				tokenExpiresAt: credential.tokenExpiresAt,
			}),
		).resolves.toBe(false);
		await expect(
			verifyTediBodyGenerationToken({
				expectedHash: credential.tokenHash,
				now: new Date("2026-06-16T10:01:01.000Z"),
				token: credential.token,
				tokenExpiresAt: credential.tokenExpiresAt,
			}),
		).resolves.toBe(false);
	});
});

describe("tedi access key bounded expiry", () => {
	it("mints a bounded (non-zero, ~90d) access key on identity creation", async () => {
		const accessKeyCreate = vi.fn().mockResolvedValue({
			ok: true,
			data: { key: { id: "key-1" }, cleartext: "ak_1" },
		});
		const client = {
			management: {
				accessKey: { create: accessKeyCreate },
				user: {
					addTenant: vi.fn().mockResolvedValue({ ok: true }),
					addTenantRoles: vi.fn().mockResolvedValue({ ok: true }),
					create: vi
						.fn()
						.mockResolvedValue({ ok: true, data: { userId: "user-1" } }),
					delete: vi.fn().mockResolvedValue({ ok: true }),
				},
			},
		};

		const before = Math.floor(Date.now() / 1000);
		await createTediIdentity(client as never, {
			displayName: "CTO",
			slug: "cto",
			tediId: "tedi-1",
			tenantId: "tenant-1",
		});

		const expireTime = accessKeyCreate.mock.calls[0]?.[1] as number;
		expect(expireTime).not.toBe(0);
		expect(expireTime).toBeGreaterThanOrEqual(
			before + TEDI_ACCESS_KEY_DEFAULT_TTL_SECONDS,
		);
		expect(expireTime).toBeLessThanOrEqual(
			Math.floor(Date.now() / 1000) + TEDI_ACCESS_KEY_DEFAULT_TTL_SECONDS + 5,
		);
	});
});

describe("tedi identity tenant-assignment rollback", () => {
	function baseClient(overrides: {
		addTenant?: ReturnType<typeof vi.fn>;
		addTenantRoles?: ReturnType<typeof vi.fn>;
		deleteUser?: ReturnType<typeof vi.fn>;
	}) {
		const accessKeyCreate = vi.fn().mockResolvedValue({
			ok: true,
			data: { key: { id: "key-1" }, cleartext: "ak_1" },
		});
		const deleteUser =
			overrides.deleteUser ?? vi.fn().mockResolvedValue({ ok: true });
		return {
			accessKeyCreate,
			deleteUser,
			client: {
				management: {
					accessKey: { create: accessKeyCreate },
					user: {
						addTenant:
							overrides.addTenant ?? vi.fn().mockResolvedValue({ ok: true }),
						addTenantRoles:
							overrides.addTenantRoles ??
							vi.fn().mockResolvedValue({ ok: true }),
						create: vi
							.fn()
							.mockResolvedValue({ ok: true, data: { userId: "user-1" } }),
						delete: deleteUser,
					},
				},
			},
		};
	}

	it("rolls back the created user and throws when addTenant fails", async () => {
		const addTenant = vi.fn().mockResolvedValue({
			ok: false,
			error: { errorCode: "E100", errorDescription: "tenant assign boom" },
		});
		const { client, deleteUser, accessKeyCreate } = baseClient({ addTenant });

		await expect(
			createTediIdentity(client as never, {
				displayName: "CTO",
				slug: "cto",
				tediId: "tedi-1",
				tenantId: "tenant-1",
			}),
		).rejects.toThrow(/Failed to assign tenant to tedi user/);

		expect(deleteUser).toHaveBeenCalledWith("tedi:cto");
		expect(accessKeyCreate).not.toHaveBeenCalled();
	});
});
