import { AsyncLocalStorage } from "node:async_hooks";
import type { DbQueryClient } from "./query-client";

/** KV contains payloads; the uncached primary generation remains the authority. */
export interface IdentityRoutingKv {
	get(key: string): Promise<string | null>;
	put(
		key: string,
		value: string,
		options: { expirationTtl: number },
	): Promise<unknown>;
}

const bindings = new WeakMap<DbQueryClient, IdentityRoutingKv>();
const TTL_SECONDS = 300;
const snapshots = new AsyncLocalStorage<{
	db: DbQueryClient;
	version?: Promise<string | undefined>;
}>();

async function readVersion(db: DbQueryClient) {
	const { readIdentityRoutingCacheVersion } =
		await import("./queries/auth-context-cache");
	return readIdentityRoutingCacheVersion(db);
}

/** Share one primary fence only within read-only authentication, never across the handler's writes. */
export async function withIdentityRoutingSnapshot<T>(
	db: DbQueryClient,
	read: () => Promise<T>,
): Promise<T> {
	if (!bindings.has(db)) return read();
	return snapshots.run({ db }, read);
}

export function configureIdentityRoutingCache(
	db: DbQueryClient,
	kv: IdentityRoutingKv | undefined,
) {
	if (kv) bindings.set(db, kv);
}

export function identityRoutingCacheConfigured(db: DbQueryClient) {
	return bindings.has(db);
}

export async function readIdentityRoutingValue<T>(
	db: DbQueryClient,
	scope: unknown[],
	load: () => Promise<T>,
	valueExpiresAt?: (value: T) => number,
): Promise<T> {
	const kv = bindings.get(db);
	if (!kv) return load();
	const snapshot = snapshots.getStore();
	const version =
		snapshot?.db === db
			? await (snapshot.version ??= readVersion(db))
			: await readVersion(db);
	// The activation row is installed after the invalidation triggers, before release.
	if (!version) return load();
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify([version, scope])),
	);
	const key =
		"identity-routing:v1:" +
		Array.from(new Uint8Array(digest), (b) =>
			b.toString(16).padStart(2, "0"),
		).join("");
	const stored = await kv.get(key).catch(() => null);
	if (stored) {
		try {
			const entry = JSON.parse(stored) as {
				version: string;
				expiresAt: number;
				value: T;
			};
			if (
				entry.version === version &&
				entry.expiresAt > Date.now() &&
				(valueExpiresAt?.(entry.value) ?? Infinity) > Date.now()
			)
				return entry.value;
		} catch {
			/* A malformed cache value is a miss, never authority. */
		}
	}
	const value = await load();
	if (
		value !== undefined &&
		value !== null &&
		(valueExpiresAt?.(value) ?? Infinity) > Date.now() &&
		(await readVersion(db)) === version
	) {
		const body = JSON.stringify({
			version,
			expiresAt: Date.now() + TTL_SECONDS * 1000,
			value,
		});
		// Bound per-entry memory and leave unusually large app metadata on the source path.
		if (body.length <= 524288)
			await kv.put(key, body, { expirationTtl: TTL_SECONDS }).catch(() => {});
	}
	return value;
}
