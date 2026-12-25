import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { tenantStoreStub } from "@tedix/db/tenant-store/router";
import { expect, test } from "vite-plus/test";
import type { WorkspaceRpc } from "../src/workspace-rpc";
import type { WorkspaceEnv } from "../src/env";
import { sweepWorkspaceSchemaVersions } from "../src/schema-sweep";
import {
	migrateWorkspaceSchema,
	WORKSPACE_SCHEMA_VERSION,
} from "../src/workspace-schema";
import type { WorkspaceStorage } from "../src/runtime";
import { personChatsName } from "../src/person-chats";

const testEnv = env as unknown as WorkspaceEnv;

test("creates command rules on reopen of a pre-command-rule v5 store", async () => {
	const ws = tenantStoreStub(testEnv.WORKSPACE, testEnv, {
		organizationId: "org_test",
		workspaceId: crypto.randomUUID(),
	});
	await runInDurableObject(ws, (_instance, { storage }) => {
		storage.sql.exec("DROP TABLE command_rules");
		storage.sql.exec("UPDATE workspace_schema_version SET version = 5");
	});

	await evictDurableObject(ws);

	await runInDurableObject(ws, (_instance, { storage }) => {
		expect(
			storage.sql
				.exec(
					"SELECT id, command_scope FROM command_rules WHERE user_id = ?",
					"person",
				)
				.toArray(),
		).toEqual([]);
	});
	const rpc = ws as unknown as WorkspaceRpc;
	expect((await rpc.readOwnSchemaVersion()).version).toBe(
		WORKSPACE_SCHEMA_VERSION,
	);
});

test("a v9 store drops the tables and keys of removed trials when it reopens", async () => {
	const ws = tenantStoreStub(testEnv.WORKSPACE, testEnv, {
		organizationId: "org_test",
		workspaceId: crypto.randomUUID(),
	});
	const copy = "kernel-conversation-projection:chat";
	const leftoverKeys = [
		"turn-checkpoint:turn",
		"turn-facet-outbox:turn",
		"workspace-skill-collaboration-owner",
		"workspace-skill-collaboration-restored",
		copy,
		`${copy.length}:${copy}:pins`,
		`${copy.length}:${copy}:policy`,
	];
	await runInDurableObject(ws, (_instance, { storage }) => {
		storage.sql.exec(
			"CREATE TABLE calendar_owner_delivery (id TEXT); CREATE TABLE feed_owner_output_index (output_id TEXT, is_current INTEGER); CREATE INDEX feed_owner_output_index_current_idx ON feed_owner_output_index (is_current)",
		);
		for (const key of leftoverKeys) storage.kv.put(key, true);
		storage.kv.put("work-link:kept", true);
		storage.sql.exec("UPDATE workspace_schema_version SET version = 9");
	});
	await evictDurableObject(ws);
	await runInDurableObject(ws, (_instance, { storage }) => {
		expect(
			storage.sql
				.exec(
					"SELECT name FROM sqlite_master WHERE name LIKE 'calendar_owner%' OR name LIKE 'feed_owner%'",
				)
				.toArray(),
		).toEqual([]);
		expect(leftoverKeys.filter((key) => storage.kv.get(key))).toEqual([]);
		expect(storage.kv.get("work-link:kept")).toBe(true);
	});
	expect(
		(await (ws as unknown as WorkspaceRpc).readOwnSchemaVersion()).version,
	).toBe(WORKSPACE_SCHEMA_VERSION);
});

test("a chat index that a release marked v8 without its columns lists its chats", async () => {
	const owner = { organizationId: "org_test", userId: crypto.randomUUID() };
	const index = testEnv.WORKSPACE.getByName(personChatsName(owner));
	await runInDurableObject(index, (_instance, { storage }) => {
		storage.sql.exec("ALTER TABLE person_chats DROP COLUMN pinned_at");
		storage.sql.exec("ALTER TABLE person_chats DROP COLUMN tedi_id");
		storage.sql.exec("ALTER TABLE conversations DROP COLUMN pinned_at");
		storage.sql.exec("UPDATE workspace_schema_version SET version = 8");
		storage.sql.exec(
			"INSERT INTO person_chats (workspace_id, conversation_id, title, last_message_at) VALUES ('space', 'chat', 'November chat', '2026-11-22T17:10:00.000Z')",
		);
	});
	await evictDurableObject(index);
	expect(
		await (index as unknown as WorkspaceRpc).listPersonChats(owner),
	).toEqual([
		{
			workspaceId: "space",
			conversationId: "chat",
			title: "November chat",
			lastMessageAt: "2026-11-22T17:10:00.000Z",
		},
	]);
	await runInDurableObject(index, (_instance, { storage }) => {
		expect(
			storage.sql.exec("SELECT pinned_at FROM conversations").toArray(),
		).toEqual([]);
	});
});

test("a v6 transcript survives migration and replay of a facet message batch", async () => {
	const scope = {
		organizationId: "org_test",
		workspaceId: crypto.randomUUID(),
	};
	const ws = tenantStoreStub(testEnv.WORKSPACE, testEnv, scope);
	const old = { role: "user", content: "Earlier message", timestamp: 1 };
	await runInDurableObject(ws, (_instance, { storage }) => {
		storage.sql.exec("ALTER TABLE turns DROP COLUMN progress_seq");
		storage.sql.exec("UPDATE workspace_schema_version SET version = 6");
		storage.sql.exec(
			"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES ('chat', 'old', 'then', ?)",
			JSON.stringify(old),
		);
	});
	await evictDurableObject(ws);
	await runInDurableObject(ws, (instance, { storage }) => {
		storage.sql.exec(
			"INSERT INTO turns (turn_id, conversation_id, started_at, status, actor_id, actor_kind) VALUES ('next', 'chat', 'now', 'running', 'person', 'user')",
		);
		const message = {
			role: "user" as const,
			content: "Next message",
			timestamp: 2,
		};
		const save = (sequence: number) =>
			instance.saveTurnProgress(
				scope,
				"next",
				{ messages: [message] },
				sequence,
			);
		expect(() => save(2)).toThrow("Missing earlier turn progress");
		save(1);
		save(1);
		expect(
			Array.from(
				storage.sql.exec("SELECT message FROM messages ORDER BY seq").raw(),
			),
		).toEqual([[JSON.stringify(old)], [JSON.stringify(message)]]);
	});
});

test("sweeps new and existing object IDs and reports an unreadable ID", async () => {
	const existing = tenantStoreStub(testEnv.WORKSPACE, testEnv, {
		organizationId: "org_test",
		workspaceId: crypto.randomUUID(),
	});
	const fresh = testEnv.WORKSPACE.newUniqueId();
	const result = await sweepWorkspaceSchemaVersions(testEnv, [
		existing.id.toString(),
		fresh.toString(),
		"invalid",
	]);
	expect(result.expectedVersion).toBe(WORKSPACE_SCHEMA_VERSION);
	expect(result.stores).toEqual([
		{
			objectId: existing.id.toString(),
			version: WORKSPACE_SCHEMA_VERSION,
			appliedAt: expect.any(String),
			zeroUsageReplies: 0,
		},
		{
			objectId: fresh.toString(),
			version: WORKSPACE_SCHEMA_VERSION,
			appliedAt: expect.any(String),
			zeroUsageReplies: 0,
		},
		{ objectId: "invalid", error: "unavailable" },
	]);
});

test("a failed version write rolls back the schema upgrade", async () => {
	const ws = tenantStoreStub(testEnv.WORKSPACE, testEnv, {
		organizationId: "org_test",
		workspaceId: crypto.randomUUID(),
	});
	await runInDurableObject(ws, async (_instance, state) => {
		state.storage.sql.exec("UPDATE workspace_schema_version SET version = 6");
		state.storage.sql.exec("ALTER TABLE turns DROP COLUMN progress_seq");
		const storage: WorkspaceStorage = {
			exec<T>(sql: string, ...params: unknown[]) {
				return state.storage.sql
					.exec(sql, ...(params as SqlStorageValue[]))
					.toArray() as T[];
			},
			run(sql, ...params) {
				if (sql.startsWith("INSERT OR REPLACE INTO workspace_schema_version"))
					throw new Error("Injected version write failure");
				state.storage.sql.exec(sql, ...(params as SqlStorageValue[]));
			},
			get: (key) => state.storage.kv.get(key),
			put: (key, value) => state.storage.kv.put(key, value),
			delete: (key) => {
				state.storage.kv.delete(key);
			},
		};
		expect(() =>
			state.storage.transactionSync(() => migrateWorkspaceSchema(storage)),
		).toThrow("Injected version write failure");
		expect(
			state.storage.sql
				.exec("SELECT version FROM workspace_schema_version")
				.toArray(),
		).toEqual([{ version: 6 }]);
		expect(
			state.storage.sql
				.exec("PRAGMA table_info(turns)")
				.toArray()
				.some((column) => column.name === "progress_seq"),
		).toBe(false);
	});
});
