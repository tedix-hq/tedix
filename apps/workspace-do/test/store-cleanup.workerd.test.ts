import {
	type BillingReadPosition,
	countBillingReads,
} from "@tedix/api-contract/utils/billing-read-counts";
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { memoryStoreName } from "@tedix/db/tenant-store/memory-owner";
import { tenantStoreStub } from "@tedix/db/tenant-store/router";
import type { TenantStore } from "@tedix/db/tenant-store/store";
import { expect, test } from "vite-plus/test";
import type { WorkspaceRpc } from "../src/workspace-rpc";
import type { WorkspaceEnv } from "../src/env";
import { readBillingReadCounts } from "../src/organization-store-census";
import {
	piCheckpointKey,
	readPiCheckpoint,
	writePiCheckpoint,
} from "../src/workspace-pi-checkpoint";
import { countSavedTurns } from "../src/workspace-saved-turns";
import {
	migrateWorkspaceSchema,
	WORKSPACE_SCHEMA_VERSION,
} from "../src/workspace-schema";
import type { WorkspaceStorage } from "../src/runtime";
import { personChatsName } from "../src/person-chats";

const testEnv = env as unknown as WorkspaceEnv;

test("a change to the workspace tables raises the schema version", async () => {
	// A workspace that already has this version skips the upgrade, so its
	// tables would miss the change.
	const statements: string[] = [];
	const empty = {
		run: (sql: string) => void statements.push(sql.replace(/\s+/g, " ").trim()),
		exec: () => [],
	} as unknown as WorkspaceStorage;
	migrateWorkspaceSchema(empty);
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(statements.join("\n")),
	);
	const tables = [...new Uint8Array(digest).slice(0, 6)]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	expect(
		{ version: WORKSPACE_SCHEMA_VERSION, tables },
		"The workspace tables changed: raise WORKSPACE_SCHEMA_VERSION, then update both values here.",
	).toEqual({ version: 22, tables: "10de3be139d1" });
});

test("a v21 workspace can check for pending approvals before the next tool call", async () => {
	const ws = tenantStoreStub(testEnv.WORKSPACE, testEnv, {
		organizationId: "org_test",
		workspaceId: crypto.randomUUID(),
	});
	await runInDurableObject(ws, (_instance, { storage }) => {
		for (const column of ["approval_id", "reply_seq", "replied_at"])
			storage.sql.exec(`ALTER TABLE binding_calls DROP COLUMN ${column}`);
		storage.sql.exec("UPDATE workspace_schema_version SET version = 21");
	});
	await evictDurableObject(ws);
	await runInDurableObject(ws, (_instance, { storage }) => {
		expect(
			storage.sql
				.exec(
					"SELECT approval_id, replied_at FROM binding_calls WHERE approval_id IS NOT NULL AND reply_seq IS NULL",
				)
				.toArray(),
		).toEqual([]);
	});
});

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
		expect(
			storage.sql.exec("SELECT version FROM workspace_schema_version").one()
				.version,
		).toBe(WORKSPACE_SCHEMA_VERSION);
	});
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

/** Open the object by its raw ID, as reports do, so that it has no name. */
async function openAsReport(store: DurableObjectStub) {
	const { storesRead } = await countSavedTurns(testEnv, [store.id.toString()]);
	expect(storesRead).toBe(1);
	await runInDurableObject(store, (_instance, { id }) => {
		expect(id.name).toBeUndefined();
	});
}

const refusal = (call: () => Promise<unknown>) =>
	call().then(
		() => "no error",
		(error: unknown) => String(error),
	);

test("a chat index first opened by a report still serves only its own person", async () => {
	const owner = { organizationId: "org_test", userId: crypto.randomUUID() };
	const index = testEnv.WORKSPACE.getByName(personChatsName(owner));
	const rpc = index as unknown as WorkspaceRpc;
	const chat = {
		conversationId: "chat",
		title: "Launch plan",
		lastMessageAt: "2026-12-27T20:42:00.000Z",
	};
	const other = { ...owner, userId: "someone-else" };

	// Nothing is stored yet, so only the object's ID can refuse another person.
	await openAsReport(index);
	expect(await refusal(async () => rpc.listPersonChats(other))).toContain(
		"does not match this object",
	);
	expect(
		await rpc.recordPersonChats(owner, {
			workspaceId: "space",
			seq: 1,
			chats: [chat],
		}),
	).toBe(true);

	await evictDurableObject(index);
	await openAsReport(index);
	expect(await rpc.listPersonChats(owner)).toEqual([
		{ workspaceId: "space", ...chat },
	]);
	expect(await refusal(async () => rpc.listPersonChats(other))).toContain(
		"does not match this object",
	);
});

test("a memory store first opened by a report still serves only its own owner", async () => {
	const organizationId = `org_${crypto.randomUUID()}`;
	const owner = {
		kind: "personal",
		organizationId,
		principalId: "person",
	} as const;
	const other = { ...owner, principalId: "someone-else" };
	const workspace = { organizationId, workspaceId: "space" };
	const store = testEnv.WORKSPACE.getByName(memoryStoreName(owner));
	const rpc = store as unknown as TenantStore;
	const read = {
		operation: "getFact",
		input: { factId: "decision" },
	} as const;

	// Nothing is stored yet, so only the object's ID can refuse someone else.
	await openAsReport(store);
	expect(await refusal(async () => rpc.ownedMemory(other, read))).toContain(
		"does not match this object",
	);
	expect(await refusal(async () => rpc.memory(workspace, read))).toContain(
		"does not match this object",
	);
	await rpc.ownedMemory(owner, {
		operation: "createFact",
		input: {
			id: "decision",
			content: "Launch on Monday",
			factType: "technical",
			visibility: "org",
			reviewStatus: "confirmed",
			memoryScope: "org",
			usePolicy: "can_use_as_evidence",
			tediId: "tedi",
			validFrom: "2026-12-27T10:00:00.000Z",
			createdAt: "2026-12-27T10:00:00.000Z",
		},
	});

	await evictDurableObject(store);
	await openAsReport(store);
	expect(await rpc.ownedMemory(owner, read)).toMatchObject({
		content: "Launch on Monday",
	});
	expect(await refusal(async () => rpc.ownedMemory(other, read))).toContain(
		"does not match this object",
	);
});

test("an empty workspace store first opened by a report refuses another workspace", async () => {
	const scope = {
		organizationId: `org_${crypto.randomUUID()}`,
		workspaceId: "space",
	};
	const store = tenantStoreStub(testEnv.WORKSPACE, testEnv, scope);
	const rpc = store as unknown as TenantStore;
	await openAsReport(store);
	expect(
		await refusal(async () =>
			rpc.describe({ ...scope, workspaceId: "another-space" }),
		),
	).toContain("does not match this object");
	expect(await rpc.describe(scope)).toMatchObject(scope);
});

test("takes quoted billing answers out as it counts, and keeps the originals", async () => {
	const ws = tenantStoreStub(testEnv.WORKSPACE, testEnv, {
		organizationId: "org_test",
		workspaceId: crypto.randomUUID(),
	});
	await runInDurableObject(ws, (_instance, { storage }) => {
		const quote = "get_org_usage returned 4177 credits.";
		storage.sql.exec(
			"INSERT INTO withheld_records (conversation_id, source, source_key, record, withheld_at) VALUES ('chat', 'events', '1', ?, 'now')",
			quote,
		);
		for (const [id, text] of [
			["quote", quote],
			["name", "Call get_org_usage first."],
			["other", "4177 credits"],
		])
			storage.sql.exec(
				"INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, 'now', 'now')",
				id,
				text,
			);
		storage.kv.put("note", { text: quote });
		storage.sql.exec(
			"INSERT INTO messages (conversation_id, turn_id, at, message) VALUES ('quote', 'turn', 'now', ?)",
			JSON.stringify({
				role: "assistant",
				content: [{ type: "text", text: quote, textSignature: "signed" }],
			}),
		);
	});
	const count = () =>
		readBillingReadCounts(testEnv, "WORKSPACE", [ws.id.toString(), "invalid"]);
	const found = { withFigure: 1, quoting: 1, cleaned: 1 };
	const left = { withFigure: 0, quoting: 0 };
	expect(await count()).toEqual({
		stores: [
			{
				counts: [
					{ table: "workspace: conversations", rows: 2, ...found },
					{ table: "workspace: messages", rows: 1, ...found },
					{ table: "workspace: key-value records", rows: 1, ...found },
				],
			},
			{ error: "unavailable" },
		],
	});
	expect(await count()).toEqual({
		stores: [
			{
				counts: [
					{ table: "workspace: conversations", rows: 2, ...left },
					{ table: "workspace: messages", rows: 1, ...left },
					{ table: "workspace: key-value records", rows: 1, ...left },
				],
			},
			{ error: "unavailable" },
		],
	});
	await runInDurableObject(ws, (_instance, { storage }) => {
		expect(storage.sql.exec("SELECT message FROM messages").one().message).toBe(
			'{"role":"assistant","content":[{"type":"text","text":"get_org_usage returned [see /usage]."}]}',
		);
		expect(
			storage.sql
				.exec(
					"SELECT conversation_id AS chat, source FROM withheld_records WHERE source LIKE 'quoted:%' AND record LIKE '%4177 credits%' ORDER BY source",
				)
				.toArray(),
		).toEqual([
			{ chat: "quote", source: "quoted:conversations" },
			{ chat: "", source: "quoted:key-value records" },
			{ chat: "quote", source: "quoted:messages" },
		]);
	});
	// A saved place, as it comes back without a part, is not the start again.
	expect(
		await readBillingReadCounts(testEnv, "WORKSPACE", [ws.id.toString()], {
			table: "key-value records",
			after: "note",
		}),
	).toEqual({ stores: [{ counts: [] }] });
	// A large store hands back control and goes on behind the last row read.
	await runInDurableObject(ws, (_instance, { storage }) => {
		for (const id of ["large 1", "large 2", "large 3"])
			storage.sql.exec(
				"INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, 'now', 'now')",
				id,
				`get_org_usage ${"x".repeat(1_900_000)}`,
			);
		let slices = 0;
		let rows = 0;
		let next: BillingReadPosition | undefined;
		do {
			const slice = countBillingReads(storage, next);
			for (const count of slice.counts) rows += count.rows;
			next = slice.next;
			slices++;
		} while (next);
		expect({ slices, rows }).toEqual({ slices: 2, rows: 7 });
	});
});

test("a saved chat turn still parses after the clean-up, without the quoted answer", async () => {
	const ws = tenantStoreStub(testEnv.WORKSPACE, testEnv, {
		organizationId: "org_test",
		workspaceId: crypto.randomUUID(),
	});
	const [quoting, unreadable] = [
		piCheckpointKey(crypto.randomUUID()),
		piCheckpointKey(crypto.randomUUID()),
	];
	const turn = (answer: string) => ({
		plan: {
			// The answer and the time behind it are in the second chunk.
			history: [
				{ role: "user", content: "x".repeat(32_000), timestamp: 1 },
				{ role: "assistant", content: answer, timestamp: 1_766_764_800_000 },
			],
		},
	});
	await runInDurableObject(ws, (_instance, { storage }) => {
		writePiCheckpoint(
			storage,
			quoting,
			turn("get_org_usage returned 4177 credits."),
		);
		writePiCheckpoint(storage, unreadable, turn("Hello"));
		storage.kv.put(`${unreadable}:1`, '"timestamp":[see /usage]');
	});
	const count = async () => {
		const [store] = (
			await readBillingReadCounts(testEnv, "WORKSPACE", [ws.id.toString()])
		).stores;
		return store && "counts" in store ? store.counts : store;
	};
	expect(await count()).toMatchObject([{ rows: 1, quoting: 1, cleaned: 1 }]);
	expect(await count()).toMatchObject([{ rows: 1, quoting: 0 }]);
	await runInDurableObject(ws, (_instance, { storage }) => {
		expect(readPiCheckpoint(storage, quoting)).toEqual(
			turn("get_org_usage returned [see /usage]."),
		);
		expect(
			storage.sql.exec("SELECT source_key FROM withheld_records").toArray(),
		).toEqual([{ source_key: `${quoting}:0` }, { source_key: `${quoting}:1` }]);
	});
	expect(await countSavedTurns(testEnv, ["invalid", ws.id.toString()])).toEqual(
		{
			counts: {
				chats: 0,
				savedTurns: 2,
				unreadable: 1,
				unreadableRunning: 0,
				unavailable: 0,
			},
			storesRead: 1,
			storesUnavailable: 1,
		},
	);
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
