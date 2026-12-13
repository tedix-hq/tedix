import { AsyncLocalStorage } from "node:async_hooks";
import type { DbQueryClient } from "./query-client";
import {
	isOrganizationStorageDeleted,
	registerIdentityRoutingCacheKey,
	withOrganizationStorageWrite,
} from "./queries/deletion-inventory";
import { getD1BindingKey } from "./slow-query";

/** KV contains payloads; the uncached primary generation remains the authority. */
export interface IdentityRoutingKv {
	get(key: string): Promise<string | null>;
	put(
		key: string,
		value: string,
		options: { expiration: number },
	): Promise<unknown>;
}

type FillState = { until: number };

const bindings = new WeakMap<
	DbQueryClient,
	{
		kv: IdentityRoutingKv;
		ledger: DbQueryClient;
		waitUntil?: (promise: Promise<void>) => void;
		readAllowedUntil: Map<string, number>;
		requestStorageReads: Map<string, Promise<number>>;
		filling: Map<string, FillState>;
	}
>();
// Core clients are request-scoped. Share only plain state through stable binding identities.
const storageReads = new WeakMap<object, Map<string, number>>();
const cacheFills = new WeakMap<IdentityRoutingKv, Map<string, FillState>>();
const FILL_COOLDOWN_MS = 60_000;
const TTL_SECONDS = 300;
// A purge deletes KV entries six minutes after its fence starts
// (organization-storage-purge.ts), so a KV read reuses a fence check for at
// most a sixth of that grace.
const STORAGE_READ_TTL_MS = 60_000;
const MAX_STORAGE_READ_ENTRIES = 1_024;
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
) {
	if (!kv) return;
	const ledgerKey = getD1BindingKey(ledger.$client);
	let readAllowedUntil = storageReads.get(ledgerKey);
	if (!readAllowedUntil) {
		readAllowedUntil = new Map();
		storageReads.set(ledgerKey, readAllowedUntil);
	}
	let filling = cacheFills.get(kv);
	if (!filling) {
		filling = new Map();
		cacheFills.set(kv, filling);
	}
	bindings.set(db, {
		kv,
		ledger,
		waitUntil,
		readAllowedUntil,
		requestStorageReads: new Map(),
		filling,
	});
}

export function identityRoutingCacheConfigured(db: DbQueryClient) {
	return bindings.has(db);
}

/** Applies only to KV reads. The purge's six-minute KV grace outlasts this TTL. */
async function refreshStorageReadDeadline(
	ledger: DbQueryClient,
	readAllowedUntil: Map<string, number>,
	owner: string,
) {
	const now = Date.now();

	// Anchor freshness before the primary query so a delayed result cannot
	// extend the time during which a pre-fence observation can be reused.
	const deleted = await isOrganizationStorageDeleted(ledger, owner);
	return rememberStorageReadDeadline(readAllowedUntil, owner, now, deleted);
}

function rememberStorageReadDeadline(
	readAllowedUntil: Map<string, number>,
	owner: string,
	startedAt: number,
	deleted: boolean,
) {
	const deadline =
		deleted || readAllowedUntil.get(owner) === 0
			? 0
			: startedAt + STORAGE_READ_TTL_MS;
	readAllowedUntil.delete(owner);
	readAllowedUntil.set(owner, deadline);
	if (readAllowedUntil.size > MAX_STORAGE_READ_ENTRIES) {
		const oldest = readAllowedUntil.keys().next();
		if (!oldest.done) readAllowedUntil.delete(oldest.value);
	}
	return deadline;
}

export async function readIdentityRoutingValue<T>(
	db: DbQueryClient,
	scope: unknown[],
	load: () => Promise<T>,
	valueExpiresAt?: (value: T) => number,
): Promise<T> {
	const binding = bindings.get(db);
	if (!binding) return load();
	const {
		kv,
		ledger,
		waitUntil,
		readAllowedUntil,
		requestStorageReads,
		filling,
	} = binding;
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
				entry.expiresAt > Date.now() &&
				(valueExpiresAt?.(entry.value) ?? Infinity) > Date.now()
			) {
				const deadlines = await Promise.all(
					entry.owners.map((owner) => {
						const cached = readAllowedUntil.get(owner);
						if (cached === 0 || (cached !== undefined && cached > Date.now()))
							return cached;
						let read = requestStorageReads.get(owner);
						if (!read) {
							read = refreshStorageReadDeadline(
								ledger,
								readAllowedUntil,
								owner,
							);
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
	const value = await load();
	// KV can still miss after a successful put. Return the fresh source value
	// without repeating the directory writes for this exact generation.
	if ((filling.get(key)?.until ?? 0) > Date.now()) return value;
	if (
		value !== undefined &&
		value !== null &&
		(valueExpiresAt?.(value) ?? Infinity) > Date.now() &&
		(await readVersion(db)) === version &&
		(filling.get(key)?.until ?? 0) <= Date.now()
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
		if (
			body.length <= 524288 &&
			owners.length &&
			owners.every((owner) => readAllowedUntil.get(owner) !== 0)
		) {
			const put = async (index: number): Promise<void> => {
				const owner = owners[index];
				if (!owner) {
					await kv.put(key, body, { expiration });
					return;
				}
				const startedAt = Date.now();
				await withOrganizationStorageWrite(ledger, owner, "kv", async () => {
					// Admission already checked the same primary deletion fence.
					// Reuse it for reads only. Every write still needs admission.
					rememberStorageReadDeadline(
						readAllowedUntil,
						owner,
						startedAt,
						false,
					);
					await registerIdentityRoutingCacheKey(
						ledger,
						owner,
						key,
						directoryExpiresAt,
					);
					await put(index + 1);
				});
			};
			// A concurrent miss can use its source result without repeating
			// admission or awaiting I/O owned by another Worker request.
			filling.delete(key);
			const state = { until: Infinity };
			filling.set(key, state);
			if (filling.size > MAX_STORAGE_READ_ENTRIES)
				filling.delete(filling.keys().next().value!);
			const fill = put(0).then(
				() => {
					state.until = Date.now() + FILL_COOLDOWN_MS;
				},
				() => {
					// A failed fill should not delay the next attempt.
					if (filling.get(key) === state) filling.delete(key);
				},
			);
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
