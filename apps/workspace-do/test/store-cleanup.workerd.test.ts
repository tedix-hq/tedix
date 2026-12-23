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

const testEnv = env as unknown as WorkspaceEnv;

test.each([true, false])(
	"versions a store and runs legacy repairs only once (legacy: %s)",
	async (legacy) => {
		const scope = {
			organizationId: "org_test",
			workspaceId: crypto.randomUUID(),
		};
		const ws = tenantStoreStub(testEnv.WORKSPACE, testEnv, scope);
		const before = await runInDurableObject(ws, async (_instance, state) => {
			await state.storage.put({
				"output-authority": "object",
				"output-import-generation": 3,
				"moved-chat-visible-archives": true,
				"moved-chat-event:e1": { kept: false },
				"unrelated-setting": { enabled: false, values: [1, "kept"] },
			});
			if (legacy) {
				state.storage.sql.exec("DELETE FROM workspace_schema_version");
				state.storage.sql.exec(
					"ALTER TABLE change_records DROP COLUMN record_digest",
				);
			}
			return state.storage.list();
		});
		const expected = new Map(before);
		// Only a store below v2 still has these retired keys to drop.
		if (legacy) {
			expected.delete("moved-chat-visible-archives");
			expected.delete("moved-chat-event:e1");
		}
		await evictDurableObject(ws);
		const rpc = ws as unknown as WorkspaceRpc;
		const version = await rpc.readOwnSchemaVersion();
		expect(version.version).toBe(WORKSPACE_SCHEMA_VERSION);
		expect(version.appliedAt).toEqual(expect.any(String));
		await runInDurableObject(ws, async (_instance, state) => {
			expect(await state.storage.list()).toEqual(expected);
			if (legacy) {
				expect(
					state.storage.sql
						.exec("SELECT record_digest FROM change_records")
						.toArray(),
				).toEqual([]);
			}
			await state.storage.put("moved-chat-visible-archives", true);
		});
		await evictDurableObject(ws);
		expect(await rpc.readOwnSchemaVersion()).toEqual(version);
		await runInDurableObject(ws, async (_instance, state) => {
			expect(await state.storage.get("moved-chat-visible-archives")).toBe(true);
		});
	},
);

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

test("a failed version write rolls back the schema upgrade and retired-key deletion", async () => {
	const ws = tenantStoreStub(testEnv.WORKSPACE, testEnv, {
		organizationId: "org_test",
		workspaceId: crypto.randomUUID(),
	});
	await runInDurableObject(ws, async (_instance, state) => {
		state.storage.sql.exec("DELETE FROM workspace_schema_version");
		state.storage.sql.exec(
			"ALTER TABLE change_records DROP COLUMN record_digest",
		);
		await state.storage.put("moved-chat-visible-archives", true);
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
		).toEqual([]);
		expect(
			state.storage.sql
				.exec("PRAGMA table_info(change_records)")
				.toArray()
				.some((column) => column.name === "record_digest"),
		).toBe(false);
		expect(await state.storage.get("moved-chat-visible-archives")).toBe(true);
	});
});
