import { expect, it, vi } from "vite-plus/test";
import {
	hashTediBodyGenerationToken,
	verifyTediBodyGenerationToken,
} from "./tedi-body-generation";
import { createTediIdentity } from "./tedi-identity";

it("rejects a matching body generation token after expiry", async () => {
	const token = "tbg_test_proof";
	await expect(
		verifyTediBodyGenerationToken({
			expectedHash: await hashTediBodyGenerationToken(token),
			now: new Date("2026-06-16T10:01:01.000Z"),
			token,
			tokenExpiresAt: "2026-06-16T10:01:00.000Z",
		}),
	).resolves.toBe(false);
});

it("gives new access keys a future hard expiry of at most 90 days", async () => {
	const accessKeyCreate = vi
		.fn<(name: string, expireTime: number) => Promise<unknown>>()
		.mockResolvedValue({
			ok: true,
			data: { key: { id: "key-1" }, cleartext: "ak_1" },
		});
	const client = {
		management: {
			accessKey: { create: accessKeyCreate },
			user: {
				addTenant: async () => ({ ok: true }),
				addTenantRoles: async () => ({ ok: true }),
				create: async () => ({ ok: true, data: { userId: "user-1" } }),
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

	const expireTime = accessKeyCreate.mock.calls[0]?.[1];
	expect(expireTime).toBeGreaterThan(before);
	expect(expireTime).toBeLessThanOrEqual(
		Math.floor(Date.now() / 1000) + 90 * 24 * 60 * 60,
	);
});

it("deletes the new user and issues no key when Descope rejects tenant assignment", async () => {
	const accessKeyCreate = vi.fn();
	const deleteUser = vi.fn().mockResolvedValue({ ok: true });
	const client = {
		management: {
			accessKey: { create: accessKeyCreate },
			user: {
				addTenant: async () => ({ ok: false }),
				addTenantRoles: async () => ({ ok: true }),
				create: async () => ({ ok: true, data: { userId: "user-1" } }),
				delete: deleteUser,
			},
		},
	};

	await expect(
		createTediIdentity(client as never, {
			displayName: "CTO",
			slug: "cto",
			tediId: "tedi-1",
			tenantId: "tenant-1",
		}),
	).rejects.toThrow();

	expect(deleteUser).toHaveBeenCalledWith("tedi:cto");
	expect(accessKeyCreate).not.toHaveBeenCalled();
});
