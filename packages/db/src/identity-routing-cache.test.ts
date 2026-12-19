import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { readMigrationFiles } from "drizzle-orm/migrator";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "./client";
import { createD1Facade } from "./test/d1-facade";
import { createPGliteFacade } from "./test/pglite-facade";
import { schemaDdl } from "./test/schema-ddl";
import { apiKeys, apiKeyUsageReceipts } from "./schema/api-keys";
import { apps } from "./schema/apps";
import { organizations } from "./schema/organizations";
import { organizationMembers } from "./schema/organization-members";
import { principalIdentities } from "./schema/principal-identities";
import { users } from "./schema/users";
import { appCatalog } from "./schema/catalog";
import { authContextCacheState } from "./schema/auth-context-cache";
import {
	organizationStorageDeletions,
	organizationStorageWrites,
	identityRoutingCacheKeys,
} from "./schema/deletion-inventory";
import {
	getApiKeyByHash,
	getApiKeyByPreviousHash,
	recordApiKeyUsageBatch,
} from "./queries/api-keys";
import { getOrganizationById } from "./queries/organizations/records";
import { getMemberByUserId } from "./queries/member-reads";
import { getAppBySlugForOrg } from "./queries/apps";
import { resolvePrincipalIdentity } from "./queries/principal-identities";
import { readIdentityRoutingCacheVersion } from "./queries/auth-context-cache";
import {
	beginOrganizationStorageDeletion,
	createIdentityRoutingCacheKeyRegistrar,
	delegateOrganizationStorageFenceChecks,
	listIdentityRoutingCacheKeys,
	pruneExpiredIdentityRoutingCacheKeys,
	organizationStorageFenceDeadline,
	readOrganizationStorageFence,
	registerIdentityRoutingCacheKeys,
	shareOrganizationStorageFenceChecks,
} from "./queries/deletion-inventory";
import {
	configureIdentityRoutingCache,
	readIdentityRoutingValue,
	withIdentityRoutingSnapshot,
} from "./identity-routing-cache";

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const close of cleanups.splice(0)) await close();
});

async function fixture(store: "d1" | "postgres") {
	const ledgerSqlite = new DatabaseSync(":memory:");
	ledgerSqlite.exec(
		schemaDdl(
			organizationStorageDeletions,
			organizationStorageWrites,
			identityRoutingCacheKeys,
		),
	);
	const ledgerPrepare = vi.fn((text: string) => ledgerSqlite.prepare(text));
	const ledgerBinding = createD1Facade({
		prepare: ledgerPrepare,
		exec: (text) => ledgerSqlite.exec(text),
	});
	const ledger = createDbClient(ledgerBinding);
	cleanups.push(() => ledgerSqlite.close());
	let db: DbClient;
	let newCoreClient = () => db;
	let execute: (text: string) => unknown | Promise<unknown>;
	let queries = 0;
	if (store === "postgres") {
		const pg = await createPGliteFacade();
		cleanups.push(pg.close);
		db = pg.db;
		execute = (text) => pg.engine.exec(text);
		const [baseline, ...migrations] = readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../drizzle-pg", import.meta.url),
			),
		});
		// Load the initial schema in one call. Later migrations may contain
		// CONCURRENTLY statements that must execute on their own.
		await execute(baseline!.sql.join("\n"));
		for (const migration of migrations)
			for (const statement of migration.sql) await execute(statement);
		const query = pg.engine.query.bind(pg.engine);
		vi.spyOn(pg.engine, "query").mockImplementation(
			(...args: Parameters<typeof query>) => {
				queries++;
				return query(...args);
			},
		);
	} else {
		const sqlite = new DatabaseSync(":memory:");
		cleanups.push(() => sqlite.close());
		execute = (text) => sqlite.exec(text);
		sqlite.exec(
			schemaDdl(
				authContextCacheState,
				organizations,
				organizationMembers,
				principalIdentities,
				users,
				appCatalog,
				apps,
				apiKeys,
				apiKeyUsageReceipts,
			),
		);
		sqlite.exec(
			readFileSync(
				new URL(
					"../drizzle/20261128185838_identity_routing_cache/migration.sql",
					import.meta.url,
				),
				"utf8",
			),
		);
		const coreBinding = createD1Facade({
			prepare: (text) => {
				queries++;
				return sqlite.prepare(text);
			},
			exec: (text) => sqlite.exec(text),
		});
		newCoreClient = () => createDbClient(coreBinding);
		db = newCoreClient();
	}
	await execute(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-one', 'One', 'one'), ('org-two', 'Two', 'two')",
	);
	await execute(
		"INSERT INTO organization_members (id, organization_id, descope_user_id, email, role) VALUES ('member-one', 'org-one', 'subject-one', 'one@example.test', 'owner')",
	);
	await execute(
		"INSERT INTO api_keys (id, organization_id, name, key_hash, key_preview) VALUES ('key-one', 'org-one', 'Test key', 'hash-one', 'test')",
	);
	await execute(
		"INSERT INTO apps (id, organization_id, name, slug) VALUES ('app-one', 'org-one', 'App', 'app')",
	);
	const entries = new Map<string, string>();
	const kv = {
		get: vi.fn(async (key: string) => entries.get(key) ?? null),
		put: vi.fn(async (key: string, value: string) => {
			entries.set(key, value);
		}),
	};
	return {
		db,
		execute,
		entries,
		kv,
		ledger,
		ledgerPrepare,
		newCoreClient,
		newLedgerClient: () => createDbClient(ledgerBinding),
		// A separate binding object has its own fence checks, like a new isolate.
		newIsolateLedger: () =>
			createDbClient(
				createD1Facade({
					prepare: ledgerPrepare,
					exec: (text) => ledgerSqlite.exec(text),
				}),
			),
		count: () => queries,
	};
}

it("keeps live directory entries and prunes the oldest expired keys in bounded batches", async () => {
	const sqlite = new DatabaseSync(":memory:");
	cleanups.push(() => sqlite.close());
	sqlite.exec(schemaDdl(identityRoutingCacheKeys));
	const ledger = createDbClient(createD1Facade(sqlite));
	const now = Date.parse("2026-12-11T20:00:00Z");
	await registerIdentityRoutingCacheKeys(
		ledger,
		["org-one"],
		"prunable",
		"2026-12-11T19:58:00.000Z",
	);
	await registerIdentityRoutingCacheKeys(
		ledger,
		["org-one"],
		"refresh",
		"2026-12-11T20:04:00.000Z",
	);
	const changes = () =>
		sqlite.prepare("SELECT total_changes() AS count").get()?.count;
	const before = changes();
	await registerIdentityRoutingCacheKeys(
		ledger,
		["org-one"],
		"refresh",
		"2026-12-11T20:04:00.000Z",
	);
	await registerIdentityRoutingCacheKeys(
		ledger,
		["org-one"],
		"refresh",
		"2026-12-11T19:58:00.000Z",
	);
	expect(changes()).toBe(before);
	await registerIdentityRoutingCacheKeys(
		ledger,
		["org-one"],
		"grace",
		"2026-12-11T19:59:30.000Z",
	);
	sqlite.exec(`
		WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 1000)
		INSERT INTO identity_routing_cache_keys
		SELECT 'org-two', CAST(n AS TEXT), '2026-12-11T19:57:00.000Z' FROM seq
	`);
	expect(await pruneExpiredIdentityRoutingCacheKeys(ledger, now)).toBe(1000);
	expect(await pruneExpiredIdentityRoutingCacheKeys(ledger, now)).toBe(1);
	expect(await listIdentityRoutingCacheKeys(ledger, "org-one")).toEqual([
		{ key: "grace" },
		{ key: "refresh" },
	]);
});

it("coalesces concurrent directory registrations and uses stored expiry after a restart", async () => {
	const { ledger, ledgerPrepare, newIsolateLedger } = await fixture("d1");
	const register = createIdentityRoutingCacheKeyRegistrar(ledger);
	const key = "shared-key";
	const now = Date.now();
	const minimum = now + 360_000;
	const lease = now + 3_600_000;
	const owners = ["org-one", "org-two"];
	const first = register(owners, key, minimum, lease);
	const duplicates = Array.from({ length: 28 }, () =>
		register(owners, key, minimum, lease),
	);
	expect(await Promise.all([first, ...duplicates])).toEqual([
		lease,
		...Array(28).fill(0),
	]);
	const inserts = () =>
		ledgerPrepare.mock.calls.filter(([sql]) =>
			sql.startsWith('insert into "identity_routing_cache_keys"'),
		);
	expect(inserts()).toHaveLength(1);

	const restarted = createIdentityRoutingCacheKeyRegistrar(newIsolateLedger());
	expect(await restarted(owners, key, minimum + 60_000, lease + 60_000)).toBe(
		lease,
	);
	expect(inserts()).toHaveLength(1);

	// Only the owner whose row no longer covers the fill should be renewed.
	const laterLease = lease + 3_600_000;
	await registerIdentityRoutingCacheKeys(
		ledger,
		["org-two"],
		key,
		new Date(laterLease).toISOString(),
	);
	ledgerPrepare.mockClear();
	expect(await restarted(owners, key, lease + 60_000, laterLease)).toBe(
		laterLease,
	);
	expect(inserts()).toHaveLength(1);
	expect(inserts()[0]?.[0]).toContain("values (?, ?, ?) on conflict");
});

it("refreshes primary storage reads off the request path and rejects KV hits once the purge fence is visible", async () => {
	const { entries, kv, ledger, ledgerPrepare, newCoreClient, newLedgerClient } =
		await fixture("d1");
	const load = vi.fn(async () => ({ id: "org-one" }));
	const read = () => {
		const db = newCoreClient();
		configureIdentityRoutingCache(db, kv, newLedgerClient());
		return readIdentityRoutingValue(db, ["organization-id", "org-one"], load);
	};
	await read();
	await read();
	ledgerPrepare.mockClear();
	load.mockClear();

	await read();
	expect(ledgerPrepare).not.toHaveBeenCalled();
	expect(load).not.toHaveBeenCalled();
	vi.setSystemTime(Date.now() + 30_000);
	await read();
	expect(ledgerPrepare).not.toHaveBeenCalled();
	const fenceReads = () =>
		ledgerPrepare.mock.calls.filter(([sql]) =>
			sql.includes('from "organization_storage_deletions"'),
		);
	// An aging check still admits while one detached query refreshes it.
	vi.setSystemTime(Date.now() + 4_171_000);
	const aging = readOrganizationStorageFence(ledger, "org-one")!;
	expect(aging).toBeGreaterThan(Date.now());
	expect(readOrganizationStorageFence(ledger, "org-one")).toBe(aging);
	await vi.waitFor(() =>
		expect(readOrganizationStorageFence(ledger, "org-one")).toBeGreaterThan(
			aging,
		),
	);
	expect(fenceReads()).toHaveLength(1);

	ledgerPrepare.mockClear();
	vi.setSystemTime(Date.now() + 7_201_000);
	const requestDb = newCoreClient();
	configureIdentityRoutingCache(requestDb, kv, newLedgerClient());
	const readInRequest = () =>
		readIdentityRoutingValue(requestDb, ["organization-id", "org-one"], load);
	await Promise.all([readInRequest(), readInRequest()]);
	expect(fenceReads()).toHaveLength(1);

	await beginOrganizationStorageDeletion(ledger, "org-one");
	// KV can still contain the old entry while a purge waits out its grace period.
	expect(
		[...entries.keys()].filter((key) => key.startsWith("identity-routing:")),
	).toHaveLength(1);
	vi.setSystemTime(Date.now() + 7_201_000);
	load.mockResolvedValueOnce({ id: "source-result" });
	kv.put.mockClear();
	ledgerPrepare.mockClear();
	expect(await read()).toEqual({ id: "source-result" });
	expect(kv.put).not.toHaveBeenCalled();
	expect(
		ledgerPrepare.mock.calls.some(([sql]) =>
			sql.startsWith('insert into "organization_storage_writes"'),
		),
	).toBe(false);
});

it("lets a new isolate adopt a recent passing fence check without extending it", async () => {
	const { kv, ledger, ledgerPrepare, newIsolateLedger } = await fixture("d1");
	const fenceReads = () =>
		ledgerPrepare.mock.calls.filter(([sql]) =>
			sql.startsWith(
				'select "organization_id" from "organization_storage_deletions"',
			),
		);
	const isolate = () => {
		const client = newIsolateLedger();
		shareOrganizationStorageFenceChecks(client, kv);
		return client;
	};
	const first = await organizationStorageFenceDeadline(isolate(), "org-one");
	expect(fenceReads()).toHaveLength(1);

	vi.setSystemTime(Date.now() + 120_000);
	expect(await organizationStorageFenceDeadline(isolate(), "org-one")).toBe(
		first,
	);
	expect(fenceReads()).toHaveLength(1);

	// A copy older than the refresh point is ignored, so the purge fence is seen.
	await beginOrganizationStorageDeletion(ledger, "org-one");
	vi.setSystemTime(Date.now() + 3_500_000);
	expect(await organizationStorageFenceDeadline(isolate(), "org-one")).toBe(0);
	expect(fenceReads()).toHaveLength(2);
	expect(kv.put).toHaveBeenCalledTimes(1);
});

it("adopts a delegated fence deadline once per organization and never one past its own reuse window", async () => {
	const { ledgerPrepare, newIsolateLedger } = await fixture("d1");
	vi.setSystemTime(Date.now());
	const fenceReads = () =>
		ledgerPrepare.mock.calls.filter(([sql]) =>
			sql.includes('from "organization_storage_deletions"'),
		);
	const shared = Date.now() + 3_000_000;
	const source = vi.fn(async (organizationId: string) => {
		if (organizationId === "org-one") return shared;
		if (organizationId === "org-two") return Date.now() + 7_300_000;
		throw new Error("API unavailable");
	});
	const isolate = newIsolateLedger();
	delegateOrganizationStorageFenceChecks(isolate, source);

	const [first, second] = await Promise.all([
		organizationStorageFenceDeadline(isolate, "org-one"),
		organizationStorageFenceDeadline(isolate, "org-one"),
	]);
	expect([first, second]).toEqual([shared, shared]);
	expect(source).toHaveBeenCalledTimes(1);
	expect(fenceReads()).toHaveLength(0);

	// A deadline beyond the purge grace, or a failed call, uses the primary.
	expect(await organizationStorageFenceDeadline(isolate, "org-two")).toBe(
		Date.now() + 7_200_000,
	);
	expect(await organizationStorageFenceDeadline(isolate, "org-three")).toBe(
		Date.now() + 7_200_000,
	);
	expect(fenceReads()).toHaveLength(2);
});

it("returns source results while one guarded fill runs through cleanup", async () => {
	const { kv, ledger, ledgerPrepare, newCoreClient, newLedgerClient } =
		await fixture("d1");
	let markStarted!: () => void;
	let release!: () => void;
	const started = new Promise<void>((resolve) => {
		markStarted = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	kv.put.mockImplementation(async (key) => {
		if (!key.startsWith("identity-routing:")) return;
		markStarted();
		await released;
	});
	const value = [{ organizationId: "org-one" }, { organizationId: "org-two" }];
	const background: Promise<void>[] = [];
	const read = (scope = "first") => {
		const db = newCoreClient();
		configureIdentityRoutingCache(db, kv, newLedgerClient(), (fill) => {
			background.push(fill);
		});
		return readIdentityRoutingValue(
			db,
			["shared-routing-test", scope],
			async () => value,
		);
	};
	const filling = read();
	try {
		expect(await filling).toEqual(value);
		await started;
		vi.setSystemTime(Date.now() + 61_000);
		expect(await read()).toEqual(value);
		expect(background).toHaveLength(1);
		// Every owner is in the purge directory before KV publication, in one write.
		const orgOneKeys = await listIdentityRoutingCacheKeys(ledger, "org-one");
		expect(orgOneKeys).toHaveLength(1);
		expect(await listIdentityRoutingCacheKeys(ledger, "org-two")).toEqual(
			orgOneKeys,
		);
		expect(
			ledgerPrepare.mock.calls.filter(([sql]) =>
				sql.startsWith('insert into "identity_routing_cache_keys"'),
			),
		).toHaveLength(1);
		expect(
			ledgerPrepare.mock.calls.some(([sql]) =>
				sql.includes('"organization_storage_writes"'),
			),
		).toBe(false);
		for (const scope of ["second", "third", "fourth", "overflow"])
			expect(await read(scope)).toEqual(value);
		expect(background).toHaveLength(4);
	} finally {
		release();
		await Promise.all(background);
	}
	expect(await read()).toEqual(value);
	expect(background).toHaveLength(4);
	expect(await read("overflow")).toEqual(value);
	expect(background).toHaveLength(5);
	await Promise.all(background);
	const inserts = () =>
		ledgerPrepare.mock.calls.filter(([sql]) =>
			sql.startsWith('insert into "identity_routing_cache_keys"'),
		).length;
	const written = inserts();
	// A refill after the cooldown publishes to KV without rewriting the live directory row.
	vi.setSystemTime(Date.now() + 61_000);
	expect(await read()).toEqual(value);
	expect(background).toHaveLength(6);
	await Promise.all(background);
	expect(inserts()).toBe(written);
});

for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let setup: Awaited<ReturnType<typeof fixture>>;
		beforeEach(async () => {
			setup = await fixture(store);
		});

		it("serves warm identity/routing payloads with one primary query and rejects stale revoke/downgrade facts", async () => {
			const { db, execute, entries, kv, ledger, count } = setup;
			const read = () =>
				withIdentityRoutingSnapshot(db, async () => ({
					key: await getApiKeyByHash(db, "hash-one"),
					org: await getOrganizationById(db, "org-one"),
					member: await getMemberByUserId(db, "org-one", "subject-one"),
					app: await getAppBySlugForOrg(db, "app", "org-one"),
				}));
			let before = count();
			const original = await read();
			expect(count() - before).toBe(4);
			configureIdentityRoutingCache(db, kv, ledger);
			await read();
			before = count();
			expect(await read()).toEqual(original);
			expect(count() - before).toBe(1);
			const oldEntries = [...entries.keys()];
			const version = await readIdentityRoutingCacheVersion(db);
			await recordApiKeyUsageBatch(
				db,
				{ id: "key-one", organizationId: "org-one" },
				[{ id: crypto.randomUUID(), observedAt: new Date().toISOString() }],
			);
			expect(await readIdentityRoutingCacheVersion(db)).toBe(version);
			await execute(
				"UPDATE organization_members SET role = 'viewer', custom_permissions = '[]' WHERE id = 'member-one'",
			);
			expect((await read()).member?.role).toBe("viewer");
			expect((await read()).member?.customPermissions).toEqual([]);
			await execute(
				"UPDATE api_keys SET status = 'revoked' WHERE id = 'key-one'",
			);
			expect((await read()).key?.status).toBe("revoked");
			await execute(
				"UPDATE organizations SET metadata = '{\"secretEgressMode\":\"block\"}' WHERE id = 'org-one'",
			);
			expect((await read()).org?.metadata?.secretEgressMode).toBe("block");
			await execute("UPDATE apps SET name = 'Updated' WHERE id = 'app-one'");
			const changed = await read();
			expect(changed.app?.name).toBe("Updated");
			expect(oldEntries.every((key) => entries.has(key))).toBe(true);
			expect(await getAppBySlugForOrg(db, "app", "org-two")).toBeNull();
			expect(
				await getMemberByUserId(db, "org-two", "subject-one"),
			).toBeUndefined();
			await execute(
				"UPDATE organization_members SET status = 'deactivated' WHERE id = 'member-one'",
			);
			expect((await read()).member?.status).toBe("deactivated");
			await execute(
				"INSERT INTO principal_identities (id, organization_id, provider, issuer, subject, principal_type, principal_id, created_at, updated_at) VALUES ('identity-one', 'org-one', 'descope', 'issuer', 'subject', 'organization', 'org-one', '2026-11-01', '2026-11-01')",
			);
			const identity = {
				provider: "descope",
				issuer: "issuer",
				subject: "subject",
			};
			expect(await resolvePrincipalIdentity(db, identity, {})).toBeDefined();
			expect(
				await resolvePrincipalIdentity(db, identity, {
					organizationId: undefined,
				}),
			).toBeUndefined();
			await execute(
				"UPDATE principal_identities SET status = 'revoked' WHERE id = 'identity-one'",
			);
			expect(await resolvePrincipalIdentity(db, identity, {})).toBeUndefined();
		});

		it("expires rotated keys, avoids caching a racing load, and fails closed when the primary fence fails", async () => {
			const { db, execute, kv, ledger } = setup;
			configureIdentityRoutingCache(db, kv, ledger);
			const expiresAt = new Date(Date.now() + 2000).toISOString();
			await execute(
				`UPDATE api_keys SET previous_key_hash = 'old-hash', previous_key_expires_at = '${expiresAt}' WHERE id = 'key-one'`,
			);
			expect(await getApiKeyByPreviousHash(db, "old-hash")).toBeDefined();
			vi.setSystemTime(Date.parse(expiresAt) + 1);
			expect(await getApiKeyByPreviousHash(db, "old-hash")).toBeUndefined();
			vi.useRealTimers();
			kv.put.mockClear();
			await readIdentityRoutingValue(db, ["race"], async () => {
				await execute(
					"UPDATE organization_members SET role = 'viewer' WHERE id = 'member-one'",
				);
				return { role: "owner" };
			});
			expect(kv.put).not.toHaveBeenCalled();
			kv.get.mockRejectedValueOnce(new Error("KV unavailable"));
			expect((await getOrganizationById(db, "org-one"))?.id).toBe("org-one");
			await execute("DROP TABLE auth_context_cache_state");
			await expect(getOrganizationById(db, "org-one")).rejects.toThrow();
		});
	});
