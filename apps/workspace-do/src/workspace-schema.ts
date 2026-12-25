import { ACTIVITY_SCHEMA } from "./activity-records";
import { LEDGER_SCHEMA } from "./accountability-adapter";
import { EVENT_LEDGER_SCHEMA } from "./event-ledger";
import { MEMORY_SCHEMA } from "./memory-schema";
import { PERSON_CHATS_SCHEMA } from "./person-chats";
import type { WorkspaceStorage } from "./runtime";
import { STAGED_SCHEMA } from "./staged-change-schema";
import { WEB_SCHEMA } from "./web";

/** WorkspaceDO-owned tables, separate from TenantStore's generated chain. */
export const WORKSPACE_SCHEMA_VERSION = 10;

const CHAT_SCHEMA = `
CREATE TABLE IF NOT EXISTS conversations (
	id TEXT PRIMARY KEY,
	title TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	last_turn_at TEXT,
	archived_at TEXT,
	pinned_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	conversation_id TEXT NOT NULL,
	turn_id TEXT NOT NULL,
	at TEXT NOT NULL,
	message TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id, seq);
CREATE TABLE IF NOT EXISTS turns (
	turn_id TEXT PRIMARY KEY,
	conversation_id TEXT NOT NULL,
	started_at TEXT NOT NULL,
	finished_at TEXT,
	status TEXT NOT NULL,
	actor_id TEXT NOT NULL,
	actor_kind TEXT NOT NULL,
	tedi_id TEXT,
	text TEXT,
	error TEXT,
	first_seq INTEGER
);
CREATE INDEX IF NOT EXISTS turns_conversation ON turns(conversation_id);
CREATE TABLE IF NOT EXISTS binding_calls (
	turn_id TEXT NOT NULL REFERENCES turns(turn_id) ON DELETE CASCADE,
	call_key TEXT NOT NULL,
	run_id TEXT NOT NULL,
	conversation_id TEXT NOT NULL,
	tool TEXT NOT NULL,
	args_hash TEXT NOT NULL,
	status TEXT NOT NULL,
	result TEXT,
	PRIMARY KEY(turn_id, call_key)
);
CREATE INDEX IF NOT EXISTS binding_calls_pending ON binding_calls(run_id) WHERE status = 'claimed';
CREATE TABLE IF NOT EXISTS approvals (
	approval_id TEXT PRIMARY KEY,
	turn_id TEXT NOT NULL,
	conversation_id TEXT NOT NULL,
	step_id TEXT NOT NULL,
	binding TEXT NOT NULL,
	method TEXT NOT NULL,
	args TEXT NOT NULL,
	resource TEXT NOT NULL,
	args_hash TEXT NOT NULL,
	actor_id TEXT NOT NULL,
	actor_kind TEXT NOT NULL,
	tedi_id TEXT,
	status TEXT NOT NULL,
	decided_by TEXT,
	decided_at TEXT,
	action_class TEXT
);
CREATE TABLE IF NOT EXISTS command_rules (
	id TEXT PRIMARY KEY,
	user_id TEXT NOT NULL,
	command_scope TEXT NOT NULL,
	UNIQUE (user_id, command_scope)
);
CREATE TABLE IF NOT EXISTS queued_messages (
	message_id TEXT PRIMARY KEY,
	conversation_id TEXT NOT NULL,
	at TEXT NOT NULL,
	status TEXT NOT NULL,
	turn_id TEXT NOT NULL,
	seq INTEGER NOT NULL,
	actor_id TEXT NOT NULL,
	actor_kind TEXT NOT NULL,
	model_text TEXT NOT NULL,
	request TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS queued_messages_waiting ON queued_messages(conversation_id, status);
CREATE TABLE IF NOT EXISTS chat_schedules (
	id TEXT PRIMARY KEY,
	conversation_id TEXT NOT NULL,
	source_turn_id TEXT NOT NULL,
	actor_id TEXT NOT NULL,
	kind TEXT NOT NULL,
	text TEXT NOT NULL,
	delay_ms INTEGER NOT NULL,
	repeat_ms INTEGER NOT NULL,
	due_at INTEGER NOT NULL,
	UNIQUE (source_turn_id, kind, text, delay_ms, repeat_ms)
);
CREATE INDEX IF NOT EXISTS chat_schedules_due ON chat_schedules(due_at);
CREATE INDEX IF NOT EXISTS chat_schedules_conversation ON chat_schedules(conversation_id, actor_id);
`;

// Leftovers of removed trials.
const LEFTOVER_SCHEMA = `
DROP TABLE IF EXISTS calendar_owner_configuration;
DROP TABLE IF EXISTS calendar_owner_delegation;
DROP TABLE IF EXISTS calendar_owner_delivery;
DROP TABLE IF EXISTS feed_owner_cursor;
DROP INDEX IF EXISTS feed_owner_output_index_current_idx;
DROP TABLE IF EXISTS feed_owner_output_index;
`;
const LEFTOVER_FACET_KEY_PREFIX = "turn-facet-outbox:";
const LEFTOVER_KEY_PREFIXES = [
	"turn-checkpoint:",
	LEFTOVER_FACET_KEY_PREFIX,
	"workspace-skill-collaboration-owner",
	"workspace-skill-collaboration-restored",
];
const LEFTOVER_COPY_PREFIX = "kernel-conversation-projection:";
/** Leftover keys removed in one start, so a large store stays within its limits. */
const LEFTOVER_KEY_PAGE = 1000;

/** False when a full page was removed and more may remain for the next start. */
function dropLeftoverKeys(storage: WorkspaceStorage): boolean {
	if (!storage.listKeys) return true;
	let budget = LEFTOVER_KEY_PAGE;
	for (const prefix of LEFTOVER_KEY_PREFIXES) {
		const keys = storage.listKeys(prefix, budget);
		for (const key of keys) {
			// Each of these keys names a child store that was left behind with it.
			if (prefix === LEFTOVER_FACET_KEY_PREFIX)
				storage.deleteFacet?.(`turn:${key.slice(prefix.length)}`);
			storage.delete(key);
		}
		budget -= keys.length;
		if (budget <= 0) return false;
	}
	const copies = storage.listKeys(LEFTOVER_COPY_PREFIX, budget);
	for (const key of copies) {
		storage.delete(`${key.length}:${key}:pins`);
		storage.delete(`${key.length}:${key}:policy`);
		storage.delete(key);
	}
	return copies.length < budget;
}

export function readWorkspaceSchemaVersion(storage: WorkspaceStorage): {
	version: number;
	appliedAt: string | null;
} {
	const [row] = storage.exec<{ version: number; applied_at: string }>(
		"SELECT version, applied_at FROM workspace_schema_version WHERE slot = 1",
	);
	return { version: row?.version ?? 0, appliedAt: row?.applied_at ?? null };
}

/** Call inside storage.transactionSync so a failed upgrade never advances the version. */
export function migrateWorkspaceSchema(storage: WorkspaceStorage): void {
	storage.run(`CREATE TABLE IF NOT EXISTS workspace_schema_version (
		slot INTEGER PRIMARY KEY CHECK (slot = 1),
		version INTEGER NOT NULL,
		applied_at TEXT NOT NULL
	)`);
	const { version } = readWorkspaceSchemaVersion(storage);
	if (version > WORKSPACE_SCHEMA_VERSION)
		throw new Error("Workspace schema is newer than this Worker");
	if (version === WORKSPACE_SCHEMA_VERSION) return;

	storage.run(CHAT_SCHEMA);
	storage.run(WEB_SCHEMA);
	storage.run(PERSON_CHATS_SCHEMA);
	storage.run(EVENT_LEDGER_SCHEMA);
	storage.run(LEDGER_SCHEMA);
	storage.run(STAGED_SCHEMA);
	storage.run(MEMORY_SCHEMA);
	storage.run(ACTIVITY_SCHEMA);
	// CREATE TABLE IF NOT EXISTS leaves an older table's columns alone. Local
	// installs upgrade from any saved version, and some stores are already
	// marked version 8 without these columns, so check every one.
	for (const [table, column, type] of [
		["conversations", "pinned_at", "TEXT"],
		["person_chats", "pinned_at", "TEXT"],
		["person_chats", "tedi_id", "TEXT"],
		["change_records", "record_digest", "TEXT"],
		["change_records", "chain_hash", "TEXT"],
		["turns", "progress_seq", "INTEGER NOT NULL DEFAULT 0"],
	] as const) {
		if (
			!storage
				.exec<{ name: string }>(`PRAGMA table_info(${table})`)
				.some((entry) => entry.name === column)
		)
			storage.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
	}
	storage.run(LEFTOVER_SCHEMA);
	// The version advances once every leftover key is gone.
	if (!dropLeftoverKeys(storage)) return;
	storage.run(
		"INSERT OR REPLACE INTO workspace_schema_version (slot, version, applied_at) VALUES (1, ?, ?)",
		WORKSPACE_SCHEMA_VERSION,
		new Date().toISOString(),
	);
}
