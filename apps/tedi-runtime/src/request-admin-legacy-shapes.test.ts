import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { ensureRuntimeAdmissionTables } from "@tedix/db/runtime-admission-store/store";
import {
	ensureSessionEntriesTables,
	openSessionEntriesStore,
} from "@tedix/db/session-entries-store/store";
import { createDurableSqliteFixture } from "@tedix/db/test/durable-sqlite-fixture";
import { readRuntimeLegacyShapes } from "./request-admin-legacy-shapes";

function host(options: {
	kv?: Record<string, unknown>;
	schedules?: Array<Record<string, unknown>>;
	pendingDailyEntries?: unknown[];
	setup?: (db: Database) => void;
}) {
	const db = new Database(":memory:");
	options.setup?.(db);
	const values = new Map(Object.entries(options.kv ?? {}));
	const list = async (opts: {
		prefix: string;
		startAfter?: string;
		limit?: number;
	}) =>
		new Map(
			[...values]
				.filter(
					([key]) =>
						key.startsWith(opts.prefix) &&
						(!opts.startAfter || key > opts.startAfter),
				)
				.sort(([a], [b]) => a.localeCompare(b))
				.slice(0, opts.limit),
		);
	const storage = Object.assign(
		createDurableSqliteFixture(
			db as unknown as Parameters<typeof createDurableSqliteFixture>[0],
		),
		{ list, kv: { get: (key: string) => values.get(key) } },
	);
	return {
		db,
		storage,
		host: {
			ctx: { storage },
			state: { pendingDailyEntries: options.pendingDailyEntries ?? [] },
			listSchedules: async () => options.schedules ?? [],
		} as unknown as Parameters<typeof readRuntimeLegacyShapes>[0],
	};
}

// An object holding only current shapes reports zero everywhere.
{
	const { host: current, storage } = host({
		kv: {
			"ledger-outbox:a": { class: "terminal", event: {} },
			"runtime-admission-artifacts-pending": {
				snapshot: [{}],
				keys: ["k"],
			},
		},
		schedules: [
			{
				id: "s1",
				callback: "onCronFire",
				type: "scheduled",
				payload: {
					sessionKey: "workspace-reminder:x",
					guestReminder: { userId: "u", text: "t" },
				},
			},
		],
	});
	ensureRuntimeAdmissionTables(storage);
	ensureSessionEntriesTables(openSessionEntriesStore(storage));
	assert.deepEqual(await readRuntimeLegacyShapes(current), {
		guestRemindersWithoutOwner: 0,
		subAgentRowsNotPathV2: 0,
		outboxEntriesWithoutClass: 0,
		pendingDailyEntries: 0,
		legacyPendingPush: 0,
		runtimeAdmissionPredatesChain: 0,
		sessionEntriesPredateChain: 0,
	});
}

// Every older shape the runtime still reads is counted.
{
	const { host: legacy } = host({
		setup: (db) => {
			db.run(
				"CREATE TABLE cf_agents_sub_agents (class TEXT, name TEXT, identity_version TEXT, identity_name TEXT)",
			);
			db.run(
				"INSERT INTO cf_agents_sub_agents VALUES ('ConversationFacet','a',NULL,NULL),('ConversationFacet','b','legacy',NULL),('ConversationFacet','c','path-v2','c')",
			);
			db.run("CREATE TABLE runtime_admission (id INTEGER PRIMARY KEY)");
			db.run("CREATE TABLE session_entries (id TEXT PRIMARY KEY)");
		},
		kv: {
			"ledger-outbox:a": { event: {} },
			"ledger-outbox:b": { class: "observational", event: {} },
			"runtime-admission-artifacts-pending": { snapshot: [{}] },
		},
		schedules: [
			{
				id: "s1",
				callback: "onCronFire",
				type: "scheduled",
				payload: { sessionKey: "workspace-reminder:x" },
			},
		],
		pendingDailyEntries: [{}, {}],
	});
	assert.deepEqual(await readRuntimeLegacyShapes(legacy), {
		guestRemindersWithoutOwner: 1,
		subAgentRowsNotPathV2: 2,
		outboxEntriesWithoutClass: 1,
		pendingDailyEntries: 2,
		legacyPendingPush: 1,
		runtimeAdmissionPredatesChain: 1,
		sessionEntriesPredateChain: 1,
	});
}

// A pending push with keys but no snapshot must not abort the census.
{
	const { db, host: malformed } = host({
		kv: { "runtime-admission-artifacts-pending": { keys: ["k"] } },
	});
	try {
		assert.equal(
			(await readRuntimeLegacyShapes(malformed)).legacyPendingPush,
			1,
		);
	} finally {
		db.close();
	}
}
