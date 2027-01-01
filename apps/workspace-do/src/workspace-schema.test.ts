import { expect, test } from "bun:test";
import type { WorkspaceStorage } from "./runtime";
import {
	migrateWorkspaceSchema,
	WORKSPACE_SCHEMA_VERSION,
} from "./workspace-schema";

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
	).toEqual({ version: 27, tables: "8129b1720b07" });
});
