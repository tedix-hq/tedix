/// <reference types="@cloudflare/vitest-plugin/types" />
import { expect, test, vi } from "vite-plus/test";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { createDialect } from "@emdash-cms/cloudflare/db/do-sql";
import { Kysely } from "../../cms/templates/tedix/node_modules/kysely";

import type { EmDashDB, EmDashDBStub } from "./emdash-db";
import { TenantEmDashDB } from "./tenant-storage";

const collection = {
	collectionId: "pages-id",
	collectionSlug: "pages",
	leaseToken: "exact-lease",
};
const fenceInput = {
	...collection,
	action: "fence" as const,
	forceDelete: false,
};
const registryInput = { ...collection, action: "registry" as const };

type GuardDatabase = Pick<
	EmDashDBStub,
	"query" | "executeCollectionDeletionGuard"
> &
	DurableObjectStub<EmDashDB>;

async function guardDatabase(phase: "fence" | "registry") {
	const { DB_DO } = env as unknown as {
		DB_DO: DurableObjectNamespace<EmDashDB>;
	};
	const name = `guard-test-${crypto.randomUUID()}`;
	const db = DB_DO.get(DB_DO.idFromName(name)) as unknown as GuardDatabase;
	await db.query(
		`CREATE TABLE _emdash_media_usage_collection_deletions (
			collection_id TEXT NOT NULL PRIMARY KEY,
			collection_slug TEXT NOT NULL UNIQUE,
			force_delete INTEGER NOT NULL,
			state TEXT NOT NULL,
			phase TEXT NOT NULL,
			lease_token TEXT,
			lease_expires_at TEXT,
			updated_at TEXT NOT NULL DEFAULT ''
		)`,
	);
	await db.query(
		`INSERT INTO _emdash_media_usage_collection_deletions
			(collection_id, collection_slug, force_delete, state, phase, lease_token, lease_expires_at)
		VALUES (?, ?, 0, 'leased', ?, ?, '2999-01-01T00:00:00.000Z')`,
		[
			collection.collectionId,
			collection.collectionSlug,
			phase,
			collection.leaseToken,
		],
	);
	await db.query(
		"CREATE TABLE _emdash_collections (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE)",
	);
	await db.query("INSERT INTO _emdash_collections VALUES (?, ?)", [
		collection.collectionId,
		collection.collectionSlug,
	]);
	return { db, name };
}

async function registryState(db: GuardDatabase) {
	const registry = await db.query("SELECT id FROM _emdash_collections");
	const deletions = await db.query(
		"SELECT phase FROM _emdash_media_usage_collection_deletions",
	);
	return { collections: registry.rows, deletions: deletions.rows };
}

test("sends the guard request to the owning tenant under its restore permit", async () => {
	const identity = { siteId: "site-1", slug: "tenant-a", restoreEpoch: 0 };
	const props = { ...identity, name: identity.slug };
	const executeCollectionDeletionGuardWithRestorePermit = vi.fn();
	const runWithRestorePermit = vi.fn(
		(_identity: unknown, run: () => Promise<void>) => run(),
	);
	const entrypoint = Object.assign(Object.create(TenantEmDashDB.prototype), {
		ctx: { props },
		env: {
			DB_DO: {
				getByName(name: string) {
					if (name !== identity.slug)
						throw new Error(`Unexpected tenant: ${name}`);
					return {
						executeCollectionDeletionGuardWithRestorePermit,
						runWithRestorePermit,
					};
				},
			},
		},
	}) as TenantEmDashDB;

	await entrypoint.executeCollectionDeletionGuard(fenceInput);
	expect(runWithRestorePermit).toHaveBeenCalledWith(
		identity,
		expect.any(Function),
	);
	expect(
		executeCollectionDeletionGuardWithRestorePermit,
	).toHaveBeenCalledExactlyOnceWith(props, fenceInput);
});

test("fencing an empty collection persists its deleting capture state", async () => {
	const { db } = await guardDatabase("fence");
	await db.query(
		`CREATE TABLE _emdash_media_usage_index_status (
			adapter_id TEXT NOT NULL,
			scope_type TEXT NOT NULL,
			scope_key TEXT NOT NULL,
			collection_id TEXT NOT NULL,
			capture_state TEXT,
			updated_at TEXT NOT NULL DEFAULT '',
			PRIMARY KEY (adapter_id, scope_type, scope_key)
		)`,
	);
	await db.query(
		`INSERT INTO _emdash_media_usage_index_status
			(adapter_id, scope_type, scope_key, collection_id, capture_state)
		VALUES ('content-media', 'collection', ?, ?, 'active')`,
		[collection.collectionSlug, collection.collectionId],
	);
	await db.query("CREATE TABLE ec_pages (id TEXT, deleted_at TEXT)");

	expect(await db.executeCollectionDeletionGuard(fenceInput)).toEqual({
		outcome: "fenced",
	});
	const status = await db.query(
		"SELECT capture_state FROM _emdash_media_usage_index_status",
	);
	expect(status.rows).toEqual([{ capture_state: "deleting" }]);
});

test("the Durable Object dialect reports one updated row to Kysely", async () => {
	const { name } = await guardDatabase("registry");
	const db = new Kysely<{
		_emdash_media_usage_collection_deletions: {
			collection_id: string;
			phase: string;
		};
	}>({ dialect: createDialect({ binding: "DB_DO", name }) });
	try {
		const result = await db
			.updateTable("_emdash_media_usage_collection_deletions")
			.set({ phase: "work" })
			.where("collection_id", "=", collection.collectionId)
			.executeTakeFirst();
		expect(result.numUpdatedRows).toBe(1n);
	} finally {
		await db.destroy();
	}
});

test.each([
	{ row: "present", previouslyDeleted: false },
	{ row: "already deleted", previouslyDeleted: true },
])(
	"checkpoints registry deletion with the registry row $row",
	async ({ previouslyDeleted }) => {
		const { db } = await guardDatabase("registry");
		if (previouslyDeleted) await db.query("DELETE FROM _emdash_collections");

		expect(await db.executeCollectionDeletionGuard(registryInput)).toEqual({
			outcome: "registry_deleted",
		});
		expect(await registryState(db)).toEqual({
			collections: [],
			deletions: [{ phase: "table" }],
		});
	},
);

test("rejects a stale lease without changing the registry or checkpoint", async () => {
	const { db } = await guardDatabase("registry");
	const before = await registryState(db);
	expect(
		await db.executeCollectionDeletionGuard({
			...registryInput,
			leaseToken: "stale-lease",
		}),
	).toEqual({ outcome: "stale" });
	expect(await registryState(db)).toEqual(before);
});

test("rolls the checkpoint back when registry deletion fails", async () => {
	const { db } = await guardDatabase("registry");
	await db.query(
		"CREATE TRIGGER reject_registry_delete BEFORE DELETE ON _emdash_collections BEGIN SELECT RAISE(ABORT, 'forced registry failure'); END",
	);
	const before = await registryState(db);
	await runInDurableObject(db, async (instance: EmDashDB) => {
		await expect(
			instance.executeCollectionDeletionGuard(registryInput),
		).rejects.toThrow("forced registry failure");
	});
	expect(await registryState(db)).toEqual(before);
});

test("drops the content and search tables after the registry checkpoint", async () => {
	const { db } = await guardDatabase("registry");
	await db.query("CREATE TABLE ec_pages (id TEXT, deleted_at TEXT)");
	await db.query(
		"CREATE VIRTUAL TABLE _emdash_fts_pages USING fts5(id UNINDEXED, title)",
	);
	await db.query(
		"CREATE TRIGGER _emdash_fts_pages_insert AFTER INSERT ON ec_pages BEGIN INSERT INTO _emdash_fts_pages (id, title) VALUES (new.id, ''); END",
	);
	await db.executeCollectionDeletionGuard(registryInput);
	expect(
		await db.executeCollectionDeletionGuard({ ...collection, action: "drop" }),
	).toEqual({ outcome: "dropped" });
	const tables = await db.query(
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('ec_pages', '_emdash_fts_pages')",
	);
	expect(tables.rows).toEqual([]);
});
