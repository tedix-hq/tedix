import { AsyncLocalStorage } from "node:async_hooks";
import type { DbQueryClient } from "./query-client";
import {
	isOrganizationStorageDeleted,
	registerIdentityRoutingCacheKey,
	withOrganizationStorageWrite,
} from "./queries/deletion-inventory";

/** KV contains payloads; the uncached primary generation remains the authority. */
export interface IdentityRoutingKv {
	get(key: string): Promise<string | null>;
	put(
		key: string,
		value: string,
		options: { expiration: number },
	): Promise<unknown>;
}

const bindings = new WeakMap<
	DbQueryClient,
	{ kv: IdentityRoutingKv; ledger: DbQueryClient }
>();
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
	ledger: DbQueryClient = db,
) {
	if (kv) bindings.set(db, { kv, ledger });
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
	const binding = bindings.get(db);
	if (!binding) return load();
	const { kv, ledger } = binding;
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
		"identity-routing:v2:" +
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
				owners: string[];
			};
			if (
				entry.version === version &&
				Array.isArray(entry.owners) &&
				entry.owners.length > 0 &&
				!(
					await Promise.all(
						entry.owners.map((owner) =>
							isOrganizationStorageDeleted(ledger, owner),
						),
					)
				).some(Boolean) &&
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
		const expiration = Math.ceil(Date.now() / 1000) + TTL_SECONDS;
		// Eventual KV visibility can cause repeated fills for the same key.
		// Reuse the directory expiry within a minute to avoid rewriting its row.
		const directoryExpiresAt = new Date(
			Math.ceil(expiration / 60) * 60_000,
		).toISOString();
		const owners = cacheOwners(scope, value);
		const body = JSON.stringify({
			version,
			expiresAt: expiration * 1000,
			value,
			owners,
		});
		// Bound per-entry memory and leave unusually large app metadata on the source path.
		if (body.length <= 524288 && owners.length) {
			const put = async (index: number): Promise<void> => {
				const owner = owners[index];
				if (!owner) {
					await kv.put(key, body, { expiration });
					return;
				}
				await withOrganizationStorageWrite(ledger, owner, "kv", async () => {
					await registerIdentityRoutingCacheKey(
						ledger,
						owner,
						key,
						directoryExpiresAt,
					);
					await put(index + 1);
				});
			};
			await put(0).catch(() => {});
		}
	}
	return value;
}

/** Values spanning tenants are registered under every owner; ownerless results stay uncached. */
function cacheOwners(scope: unknown[], value: unknown): string[] {
	const owners = new Set<string>();
	if (
		[
			"organization-id",
			"organization-metadata",
			"member-subject",
			"member-user",
			"app-org-id",
			"app-org-slug",
		].includes(String(scope[0])) &&
		typeof scope[1] === "string"
	)
		owners.add(scope[1]);
	for (const row of Array.isArray(value) ? value : [value]) {
		if (!row || typeof row !== "object") continue;
		if (typeof row.organizationId === "string") owners.add(row.organizationId);
		if (
			String(scope[0]).startsWith("organization-") &&
			typeof row.id === "string"
		)
			owners.add(row.id);
		if (
			row.principalType === "organization" &&
			typeof row.principalId === "string"
		)
			owners.add(row.principalId);
	}
	return [...owners].sort();
}
