import { AsyncLocalStorage } from "node:async_hooks";
import { coreStoreStats } from "./core-store/scope";
import type { DbQueryClient } from "./query-client";
import { registerIdentityRoutingCacheKeys } from "./queries/deletion-inventory/identity-routing-cache-keys";
import {
	organizationStorageFenceDeadline,
	readOrganizationStorageFence,
	shareOrganizationStorageFenceChecks,
	withOrganizationStorageWrite,
} from "./queries/deletion-inventory/storage-fence";
import { sha256Hex } from "@tedix/worker-kit/crypto";

/** KV contains payloads; the uncached primary generation remains the authority. */
export interface IdentityRoutingKv {
	get(key: string): Promise<string | null>;
	put(
		key: string,
		value: string,
		options: { expiration: number },
	): Promise<unknown>;
}

type RegisterCacheKeys = (
	owners: readonly string[],
	key: string,
	minimumExpiry: number,
	leaseExpiry: number,
) => Promise<number>;

type FillState = {
	active: Set<string>;
	cooldowns: Map<string, number>;
	// Confirmed directory rows, by owner and key. Rows only ever extend.
	directory: Map<string, number>;
};

const bindings = new WeakMap<
	DbQueryClient,
	{
		kv: IdentityRoutingKv;
		ledger: DbQueryClient;
		waitUntil?: (promise: Promise<void>) => void;
		registerKeys?: RegisterCacheKeys;
		requestStorageReads: Map<string, Promise<number>>;
		filling: FillState;
	}
>();
// Core clients are request-scoped. Share only plain state through stable binding identities.
const cacheFills = new WeakMap<IdentityRoutingKv, FillState>();
const FILL_COOLDOWN_MS = 60_000;
const TTL_SECONDS = 300;
// A purge deletes KV entries after its write grace (organization-storage-purge.ts).
// KV reads and storage writes share one isolate fence check that expires within it.
const MAX_FILL_ENTRIES = 1_024;
const MAX_ACTIVE_FILLS = 4;
// Register directory rows well past one KV TTL so most fills skip the D1 write.
const DIRECTORY_LEASE_MS = 3_600_000;
const MAX_DIRECTORY_ENTRIES = 4_096;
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
	waitUntil?: (promise: Promise<void>) => void,
	registerKeys?: RegisterCacheKeys,
) {
	if (!kv) return;
	shareOrganizationStorageFenceChecks(ledger, kv);
	let filling = cacheFills.get(kv);
	if (!filling) {
		filling = { active: new Set(), cooldowns: new Map(), directory: new Map() };
		cacheFills.set(kv, filling);
	}
	bindings.set(db, {
		kv,
		ledger,
		waitUntil,
		registerKeys,
		requestStorageReads: new Map(),
		filling,
	});
}

export function identityRoutingCacheConfigured(db: DbQueryClient) {
	return bindings.has(db);
}

export interface IdentityReadOptions {
	/**
	 * Read the database only. Use it next to identity writes: each write changes
	 * the version in the cache key, so a cached read there always misses.
	 */
	direct?: boolean;
}

export async function readIdentityRoutingValue<T>(
	db: DbQueryClient,
	scope: unknown[],
	load: () => Promise<T>,
	{
		direct,
		valueExpiresAt,
	}: IdentityReadOptions & { valueExpiresAt?: (value: T) => number } = {},
): Promise<T> {
	const binding = direct ? undefined : bindings.get(db);
	if (!binding) return load();
	const { kv, ledger, waitUntil, registerKeys, requestStorageReads, filling } =
		binding;
	const snapshot = snapshots.getStore();
	const version =
		snapshot?.db === db
			? await (snapshot.version ??= readVersion(db))
			: await readVersion(db);
	// The activation row is installed after the invalidation triggers, before release.
	if (!version) return load();
	const key =
		"identity-routing:v2:" +
		(await sha256Hex(JSON.stringify([version, scope])));
	const stats = coreStoreStats();
	const readAt = Date.now();
	const stored = await kv.get(key).catch(() => null);
	if (stats) {
		stats.cacheReads = (stats.cacheReads ?? 0) + 1;
		stats.cacheMs = (stats.cacheMs ?? 0) + Date.now() - readAt;
	}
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
				entry.expiresAt > Date.now() &&
				(valueExpiresAt?.(entry.value) ?? Infinity) > Date.now()
			) {
				const deadlines = await Promise.all(
					entry.owners.map((owner) => {
						const cached = readOrganizationStorageFence(ledger, owner);
						if (cached !== undefined) return cached;
						let read = requestStorageReads.get(owner);
						if (!read) {
							read = organizationStorageFenceDeadline(ledger, owner);
							requestStorageReads.set(owner, read);
						}
						return read;
					}),
				);
				const now = Date.now();
				if (
					deadlines.every((deadline) => deadline > now) &&
					entry.expiresAt > now &&
					(valueExpiresAt?.(entry.value) ?? Infinity) > now
				)
					return entry.value;
			}
		} catch {
			/* A malformed cache value is a miss, never authority. */
		}
	}
	if (stats) stats.cacheMisses = (stats.cacheMisses ?? 0) + 1;
	const value = await load();
	// KV can still miss after a successful put. Return the fresh source value
	// without repeating the directory writes for this exact generation.
	const { active, cooldowns, directory } = filling;
	const canFill = () =>
		active.size < MAX_ACTIVE_FILLS &&
		!active.has(key) &&
		(cooldowns.get(key) ?? 0) <= Date.now();
	// Drop optional fills at capacity. Each admitted fill keeps its own Worker request alive.
	if (!canFill()) return value;
	if (
		value !== undefined &&
		value !== null &&
		(valueExpiresAt?.(value) ?? Infinity) > Date.now() &&
		(await readVersion(db)) === version &&
		canFill()
	) {
		const expiration = Math.ceil(Date.now() / 1000) + TTL_SECONDS;
		// Skip the directory write while this isolate's registration outlives the
		// KV entry by a minute; renew with a long lease once it gets close.
		const directoryExpiresAtMs =
			Math.ceil((Date.now() + DIRECTORY_LEASE_MS) / 60_000) * 60_000;
		const minimumExpiry = expiration * 1000 + 60_000;
		const owners = cacheOwners(scope, value);
		const unregistered = owners.filter(
			(owner) => (directory.get(`${owner}\n${key}`) ?? 0) < minimumExpiry,
		);
		const body = JSON.stringify({
			version,
			expiresAt: expiration * 1000,
			value,
			owners,
		});
		// Bound per-entry memory and leave unusually large app metadata on the source path.
		if (
			body.length <= 524288 &&
			owners.length &&
			owners.every((owner) => readOrganizationStorageFence(ledger, owner) !== 0)
		) {
			const put = async (index: number): Promise<boolean> => {
				const owner = owners[index];
				if (owner) {
					return withOrganizationStorageWrite(ledger, owner, "kv", () =>
						put(index + 1),
					);
				}
				if (unregistered.length) {
					let confirmedExpiry = directoryExpiresAtMs;
					if (registerKeys) {
						confirmedExpiry = await registerKeys(
							unregistered,
							key,
							minimumExpiry,
							directoryExpiresAtMs,
						);
						if (confirmedExpiry < minimumExpiry) return false;
					} else {
						await registerIdentityRoutingCacheKeys(
							ledger,
							unregistered,
							key,
							new Date(directoryExpiresAtMs).toISOString(),
						);
					}
					for (const registered of unregistered) {
						const entry = `${registered}\n${key}`;
						directory.delete(entry);
						directory.set(entry, confirmedExpiry);
						if (directory.size > MAX_DIRECTORY_ENTRIES)
							directory.delete(directory.keys().next().value!);
					}
				}
				await kv.put(key, body, { expiration });
				return true;
			};
			active.add(key);
			const fill = put(0)
				.then(
					(published) => {
						if (!published) return;
						cooldowns.delete(key);
						cooldowns.set(key, Date.now() + FILL_COOLDOWN_MS);
						if (cooldowns.size > MAX_FILL_ENTRIES)
							cooldowns.delete(cooldowns.keys().next().value!);
					},
					// A failed fill should not delay the next attempt.
					() => {},
				)
				.finally(() => {
					active.delete(key);
				});
			// Only the D1 ledger and KV remain. The core client is request-scoped.
			if (waitUntil) waitUntil(fill);
			else await fill;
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
