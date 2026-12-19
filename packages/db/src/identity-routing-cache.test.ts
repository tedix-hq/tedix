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
import { createMigratedPGlite, createPGliteFacade } from "./test/pglite-facade";
import { eq } from "drizzle-orm";
import { coreTable } from "./core-store/client";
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
	deletionInventorySources,
	organizationStorageDeletions,
	organizationStorageReceipts,
	organizationStorageWrites,
	identityRoutingCacheKeys,
	workspaceDeletionReceipts,
} from "./schema/deletion-inventory";
import {
	getApiKeyByHash,
	getApiKeyByPreviousHash,
} from "./queries/api-keys/reads";
import { recordApiKeyUsageBatch } from "./queries/api-keys/usage";
import { getOrganizationById } from "./queries/organizations/records";
import { getMemberByUserId } from "./queries/member-reads";
import { getAppBySlugForOrg } from "./queries/apps";
import { resolvePrincipalIdentity } from "./queries/principal-identities";
import { readIdentityRoutingCacheVersion } from "./queries/auth-context-cache";
import {
	createIdentityRoutingCacheKeyRegistrar,
	listIdentityRoutingCacheKeys,
	pruneExpiredIdentityRoutingCacheKeys,
	registerIdentityRoutingCacheKeys,
} from "./queries/deletion-inventory/identity-routing-cache-keys";
import {
	assertOrganizationStorageDrained,
	beginOrganizationStorageDeletion,
	delegateOrganizationStorageFenceChecks,
	isOrganizationStorageDeleted,
	organizationStorageFenceDeadline,
	readOrganizationStorageFence,
	shareOrganizationStorageFenceChecks,
	withOrganizationStorageWrite,
} from "./queries/deletion-inventory/storage-fence";
import {
	readOrganizationStorageReceipts,
	readWorkspaceDeletionReceipts,
	recordOrganizationStorageReceipt,
	recordWorkspaceDeletionReceipt,
} from "./queries/deletion-inventory/receipts";
import {
	readDeletionInventorySources,
	recordDeletionInventorySource,
} from "./queries/deletion-inventory/sources";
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

function ledgerFixture() {
	const ledgerSqlite = new DatabaseSync(":memory:");
	cleanups.push(() => ledgerSqlite.close());
	ledgerSqlite.exec(
		schemaDdl(
			organizationStorageDeletions,
			organizationStorageWrites,
			organizationStorageReceipts,
			workspaceDeletionReceipts,
			deletionInventorySources,
			identityRoutingCacheKeys,
		),
	);
	const ledgerPrepare = vi.fn((text: string) => ledgerSqlite.prepare(text));
	const newBinding = () =>
		createD1Facade({
			prepare: ledgerPrepare,
			exec: (text) => ledgerSqlite.exec(text),
		});
	const ledgerBinding = newBinding();
	const newLedgerClient = () => createDbClient(ledgerBinding);
	return {
		ledger: newLedgerClient(),
		ledgerSqlite,
		changes: () =>
			Number(
				ledgerSqlite.prepare("SELECT total_changes() AS count").get()?.count,
			),
		newLedgerClient,
		// Separate binding objects have separate in-memory fence checks.
		newIsolateLedger: () => createDbClient(newBinding()),
		fenceReads: () =>
			ledgerPrepare.mock.calls.filter(([sql]) =>
				sql.includes('from "organization_storage_deletions"'),
			).length,
		directoryWrites: () =>
			ledgerPrepare.mock.calls.filter(([sql]) =>
				sql.startsWith('insert into "identity_routing_cache_keys"'),
			).length,
	};
}

function cacheFixture() {
	const entries = new Map<string, string>();
	const kv = {
		get: vi.fn(async (key: string) => entries.get(key) ?? null),
		put: vi.fn(async (key: string, value: string) => {
			entries.set(key, value);
		}),
	};
	return { ...ledgerFixture(), entries, kv };
}

async function fixture(store: "d1" | "postgres") {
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
	return {
		...cacheFixture(),
		db,
		execute,
		newCoreClient,
		count: () => queries,
	};
}

/** The ledger queries on D1, or on the migrated core Postgres schema (DELETION_LEDGER_STORE=postgres). */
async function ledgerStoreFixture(store: "d1" | "postgres") {
	if (store === "d1") {
		const d1 = ledgerFixture();
		return {
			...d1,
			execute: (text: string) => d1.ledgerSqlite.exec(text),
			newIsolateLedger: d1.newIsolateLedger,
		};
	}
	const pg = await createMigratedPGlite();
	cleanups.push(pg.close);
	const statements: string[] = [];
	const query = pg.engine.query.bind(pg.engine);
	vi.spyOn(pg.engine, "query").mockImplementation(
		(...args: Parameters<typeof query>) => {
			statements.push(args[0]);
			return query(...args);
		},
	);
	return {
		ledger: pg.db as unknown as DbClient,
		execute: (text: string) => pg.engine.exec(text),
		changes: undefined,
		// One engine stands in for every isolate; registrars keep their own state.
		newIsolateLedger: () => pg.db as unknown as DbClient,
		directoryWrites: () =>
			statements.filter((sql) =>
				sql.startsWith('insert into "identity_routing_cache_keys"'),
			).length,
	};
}

async function storedExpiry(ledger: DbClient, key: string) {
	const keys = coreTable(ledger, identityRoutingCacheKeys);
	return (
		await ledger
			.select({ expiresAt: keys.expiresAt })
			.from(keys)
			.where(eq(keys.key, key))
	).map(({ expiresAt }) => expiresAt);
}

for (const store of ["d1", "postgres"] as const)
	describe(`${store} deletion ledger`, () => {
		it("keeps live directory entries and prunes the oldest expired keys in bounded batches", async () => {
			const { ledger, execute } = await ledgerStoreFixture(store);
			const now = Date.parse("2026-12-11T20:00:00Z");
			const register = (key: string, offset: number) =>
				registerIdentityRoutingCacheKeys(
					ledger,
					["org-one"],
					key,
					new Date(now + offset).toISOString(),
				);
			await register("prunable", -120_000);
			await register("refresh", 240_000);
			await register("refresh", -120_000);
			// A registration never shortens a live row.
			expect(await storedExpiry(ledger, "refresh")).toEqual([
				new Date(now + 240_000).toISOString(),
			]);
			await register("grace", -30_000);
			await execute(`
				WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM seq WHERE n < 1000)
				INSERT INTO identity_routing_cache_keys
				SELECT 'org-two', CAST(n AS TEXT), '2026-12-11T19:57:00.000Z' FROM seq
			`);
			expect(await pruneExpiredIdentityRoutingCacheKeys(ledger, now)).toBe(
				1000,
			);
			expect(await listIdentityRoutingCacheKeys(ledger, "org-two")).toEqual([]);
			expect(await pruneExpiredIdentityRoutingCacheKeys(ledger, now)).toBe(1);
			expect(
				(await listIdentityRoutingCacheKeys(ledger, "org-one"))
					.map(({ key }) => key)
					.sort(),
			).toEqual(["grace", "refresh"]);
		});

		it("coalesces concurrent directory registrations and uses stored expiry after a restart", async () => {
			const { ledger, changes, directoryWrites, newIsolateLedger } =
				await ledgerStoreFixture(store);
			const register = createIdentityRoutingCacheKeyRegistrar();
			const key = "shared-key";
			const now = Date.now();
			const minimum = now + 360_000;
			const lease = now + 3_600_000;
			const owners = ["org-one", "org-two"];
			expect(
				await Promise.all([
					register(ledger, owners, key, minimum, lease),
					register(ledger, owners, key, minimum, lease),
				]),
			).toEqual([lease, 0]);

			const restarted = createIdentityRoutingCacheKeyRegistrar();
			const isolate = newIsolateLedger();
			expect(
				await restarted(isolate, owners, key, minimum + 60_000, lease + 60_000),
			).toBe(lease);
			expect(directoryWrites()).toBe(1);

			// Only the owner whose row no longer covers the fill should be renewed.
			const laterLease = lease + 3_600_000;
			await registerIdentityRoutingCacheKeys(
				ledger,
				["org-two"],
				key,
				new Date(laterLease).toISOString(),
			);
			const before = changes?.();
			expect(
				await restarted(isolate, owners, key, lease + 60_000, laterLease),
			).toBe(laterLease);
			if (changes) expect(changes() - before!).toBe(1);
			expect(await storedExpiry(ledger, key)).toEqual([
				new Date(laterLease).toISOString(),
				new Date(laterLease).toISOString(),
			]);
		});

		it("fences storage writes, holds long writes for the drain check and keeps receipts once", async () => {
			const { ledger } = await ledgerStoreFixture(store);
			const organizationId = `org-fenced-${store}`;
			expect(
				await organizationStorageFenceDeadline(ledger, organizationId),
			).toBeGreaterThan(Date.now());
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			let finish!: () => void;
			const write = withOrganizationStorageWrite(
				ledger,
				organizationId,
				"r2",
				() => new Promise<void>((resolve) => (finish = resolve)),
			);
			await vi.advanceTimersByTimeAsync(30_000);
			vi.useRealTimers();
			await vi.waitFor(() =>
				expect(
					assertOrganizationStorageDrained(ledger, organizationId),
				).rejects.toThrow("still in flight"),
			);
			finish();
			await write;
			await assertOrganizationStorageDrained(ledger, organizationId);

			const fence = await beginOrganizationStorageDeletion(
				ledger,
				organizationId,
			);
			expect(fence.startedAt).toMatch(
				/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/,
			);
			expect(
				await beginOrganizationStorageDeletion(ledger, organizationId),
			).toEqual(fence);
			expect(await isOrganizationStorageDeleted(ledger, organizationId)).toBe(
				true,
			);

			for (let i = 0; i < 2; i++) {
				await recordOrganizationStorageReceipt(
					ledger,
					organizationId,
					"kv",
					"IDENTITY_ROUTING_KV",
				);
				await recordWorkspaceDeletionReceipt(ledger, {
					organizationId,
					workspaceId: "workspace-one",
					operationId: fence.operationId,
					completedAt: `2026-12-1${i}T00:00:00.000Z`,
				});
			}
			expect(
				(await readOrganizationStorageReceipts(ledger, organizationId)).map(
					({ source, target }) => [source, target],
				),
			).toEqual([["kv", "IDENTITY_ROUTING_KV"]]);
			expect(
				await readWorkspaceDeletionReceipts(ledger, organizationId),
			).toEqual([
				{
					organizationId,
					workspaceId: "workspace-one",
					operationId: fence.operationId,
					completedAt: "2026-12-10T00:00:00.000Z",
				},
			]);
		});

		it("replaces a retryable inventory source once and keeps a recorded one", async () => {
			const { ledger } = await ledgerStoreFixture(store);
			const operation = {
				owner: { kind: "organization", organizationId: "org-one" },
				operationId: "operation-one",
				version: 1,
			} as const;
			const result = (status: "recorded" | "retryable", profileName: string) =>
				({
					source: "kv",
					status,
					targets: [{ kind: "agent-memory", profileName }],
					unresolved: [],
				}) as unknown as Parameters<typeof recordDeletionInventorySource>[2];
			await recordDeletionInventorySource(
				ledger,
				operation,
				result("retryable", "first"),
			);
			await recordDeletionInventorySource(
				ledger,
				operation,
				result("recorded", "second"),
			);
			await recordDeletionInventorySource(
				ledger,
				operation,
				result("recorded", "third"),
			);
			expect(await readDeletionInventorySources(ledger, operation)).toEqual([
				result("recorded", "second"),
			]);
		});
	});

it("refreshes primary storage reads off the request path and rejects KV hits once the purge fence is visible", async () => {
	const {
		entries,
		kv,
		ledger,
		fenceReads,
		newCoreClient,
		newLedgerClient,
		newIsolateLedger,
	} = await fixture("d1");
	const load = vi.fn(async () => ({ id: "org-one" }));
	const read = (requestLedger = newLedgerClient()) => {
		const db = newCoreClient();
		configureIdentityRoutingCache(db, kv, requestLedger);
		return readIdentityRoutingValue(db, ["organization-id", "org-one"], load);
	};
	await read();
	const initialReads = fenceReads();
	load.mockClear();

	vi.setSystemTime(Date.now() + 30_000);
	await read();
	expect(load).not.toHaveBeenCalled();
	expect(fenceReads()).toBe(initialReads);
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
	expect(fenceReads()).toBe(initialReads + 1);

	vi.setSystemTime(Date.now() + 7_201_000);
	const requestDb = newCoreClient();
	configureIdentityRoutingCache(requestDb, kv, newLedgerClient());
	const readInRequest = () =>
		readIdentityRoutingValue(requestDb, ["organization-id", "org-one"], load);
	await Promise.all([readInRequest(), readInRequest()]);
	expect(fenceReads()).toBe(initialReads + 2);

	// A fresh isolate may miss the shared hint while the routing entry is still live.
	await beginOrganizationStorageDeletion(ledger, "org-one");
	for (const key of entries.keys())
		if (!key.startsWith("identity-routing:")) entries.delete(key);
	vi.setSystemTime(Date.now() + 61_000);
	load.mockResolvedValueOnce({ id: "source-result" });
	kv.put.mockClear();
	expect(await read(newIsolateLedger())).toEqual({ id: "source-result" });
	expect(kv.put).not.toHaveBeenCalled();
});

it("lets a new isolate adopt a recent passing fence check without extending it", async () => {
	const { kv, ledger, fenceReads, newIsolateLedger } = cacheFixture();
	const isolate = () => {
		const client = newIsolateLedger();
		shareOrganizationStorageFenceChecks(client, kv);
		return client;
	};
	const first = await organizationStorageFenceDeadline(isolate(), "org-one");

	vi.setSystemTime(Date.now() + 120_000);
	expect(await organizationStorageFenceDeadline(isolate(), "org-one")).toBe(
		first,
	);
	expect(fenceReads()).toBe(1);

	// A copy older than the refresh point is ignored, so the purge fence is seen.
	await beginOrganizationStorageDeletion(ledger, "org-one");
	vi.setSystemTime(Date.now() + 3_500_000);
	expect(await organizationStorageFenceDeadline(isolate(), "org-one")).toBe(0);
	expect(kv.put).toHaveBeenCalledTimes(1);
});

it("adopts a delegated fence deadline once per organization and never one past its own reuse window", async () => {
	const { ledger, fenceReads, newIsolateLedger } = ledgerFixture();
	vi.setSystemTime(Date.now());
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
	expect(fenceReads()).toBe(0);

	// A deadline beyond the purge grace, or a failed call, uses the primary.
	for (const organization of ["org-two", "org-three"]) {
		await beginOrganizationStorageDeletion(ledger, organization);
		expect(await organizationStorageFenceDeadline(isolate, organization)).toBe(
			0,
		);
	}
});

it("returns source results while one guarded fill runs through cleanup", async () => {
	const {
		kv,
		ledger,
		ledgerSqlite,
		directoryWrites,
		newCoreClient,
		newLedgerClient,
	} = await fixture("d1");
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
			ledgerSqlite.prepare("SELECT * FROM organization_storage_writes").all(),
		).toEqual([]);
		for (const scope of ["second", "third", "fourth"]) await read(scope);
		expect(await read("overflow")).toEqual(value);
		expect(background).toHaveLength(4);
	} finally {
		release();
		await Promise.all(background);
	}
	await read();
	expect(background).toHaveLength(4);
	await read("overflow");
	expect(background).toHaveLength(5);
	await Promise.all(background);
	const written = directoryWrites();
	// A refill after the cooldown publishes to KV without rewriting the live directory row.
	vi.setSystemTime(Date.now() + 61_000);
	await read();
	expect(background).toHaveLength(6);
	await Promise.all(background);
	expect(directoryWrites()).toBe(written);
});

for (const store of ["d1", "postgres"] as const)
	describe(store, () => {
		let setup: Awaited<ReturnType<typeof fixture>>;
		beforeEach(async () => {
			setup = await fixture(store);
		});

		it("serves warm identity/routing payloads with one primary query and rejects stale revoke/downgrade facts", async () => {
			const { db, execute, kv, ledger, count } = setup;
			const read = () =>
				withIdentityRoutingSnapshot(db, async () => ({
					key: await getApiKeyByHash(db, "hash-one"),
					org: await getOrganizationById(db, "org-one"),
					member: await getMemberByUserId(db, "org-one", "subject-one"),
					app: await getAppBySlugForOrg(db, "app", "org-one"),
				}));
			const original = await read();
			configureIdentityRoutingCache(db, kv, ledger);
			await read();
			const before = count();
			expect(await read()).toEqual(original);
			expect(count() - before).toBe(1);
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
				return { organizationId: "org-one", role: "owner" };
			});
			expect(kv.put).not.toHaveBeenCalled();
			kv.get.mockRejectedValueOnce(new Error("KV unavailable"));
			expect((await getOrganizationById(db, "org-one"))?.id).toBe("org-one");
			await execute("DROP TABLE auth_context_cache_state");
			await expect(getOrganizationById(db, "org-one")).rejects.toThrow();
		});
	});
