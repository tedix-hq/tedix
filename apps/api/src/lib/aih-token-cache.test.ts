import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

let cache: typeof import("./aih-token-cache");

const now = 1_000;
const scope = { tediId: "tedi-example", mcpServerId: "server-example" };
const entry = { token: "synthetic-token", expiresAt: now + 10_000 };
const parts = (index = 0) => ({
	...scope,
	clientId: `client-${index}`,
	credentialVersion: "version-1",
	now,
});

beforeEach(async () => {
	vi.resetModules();
	cache = await import("./aih-token-cache");
});

describe("AIH token cache", () => {
	it("removes entries on reads at the exact expiry boundary", () => {
		cache.setCachedAihToken(parts(), entry);
		expect(
			cache.getCachedAihToken({ ...parts(), now: entry.expiresAt - 1 }) !==
				null,
		).toBe(true);
		expect(
			cache.getCachedAihToken({ ...parts(), now: entry.expiresAt }),
		).toBeNull();
		expect(cache.clearAihTokenCacheForTediServer(scope)).toBe(0);
	});

	it("isolates credential versions and clears all versions of one client", () => {
		cache.setCachedAihToken(parts(), entry);
		const next = { ...parts(), credentialVersion: "version-2" };
		expect(cache.getCachedAihToken(next)).toBeNull();
		cache.setCachedAihToken(next, { ...entry, expiresAt: entry.expiresAt + 1 });
		cache.setCachedAihToken(parts(1), entry);
		expect(cache.getCachedAihToken(parts())).toEqual(entry);
		expect(
			cache.clearAihTokenCacheForTediServer({ ...scope, clientId: "client-0" }),
		).toBe(2);
		expect(cache.getCachedAihToken(next)).toBeNull();
		expect(cache.getCachedAihToken(parts(1)) !== null).toBe(true);
	});

	it("clears only the exact tedi and server", () => {
		const identities = [
			parts(),
			parts(1),
			{ ...parts(), tediId: "other-tedi" },
			{ ...parts(), mcpServerId: "other-server" },
		];
		for (const identity of identities) cache.setCachedAihToken(identity, entry);
		expect(cache.clearAihTokenCacheForTediServer(scope)).toBe(2);
		for (const identity of identities.slice(2)) {
			expect(cache.getCachedAihToken(identity) !== null).toBe(true);
		}
	});

	it("keeps delimiter-containing identities distinct during lookup and clearing", () => {
		const identities = [
			{ ...parts(), tediId: "a:b", mcpServerId: "c", clientId: "d" },
			{ ...parts(), tediId: "a", mcpServerId: "b:c", clientId: "d" },
			{ ...parts(), tediId: "a", mcpServerId: "b", clientId: "c:d" },
		];
		for (const [index, identity] of identities.entries()) {
			cache.setCachedAihToken(identity, {
				...entry,
				expiresAt: entry.expiresAt + index,
			});
		}
		for (const [index, identity] of identities.entries()) {
			expect(cache.getCachedAihToken(identity)?.expiresAt).toBe(
				entry.expiresAt + index,
			);
		}
		expect(cache.clearAihTokenCacheForTediServer(identities[0])).toBe(1);
		for (const identity of identities.slice(1)) {
			expect(cache.getCachedAihToken(identity) !== null).toBe(true);
		}
	});
});
