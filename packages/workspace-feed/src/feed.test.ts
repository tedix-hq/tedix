import { DatabaseSync } from "node:sqlite";
import type {
	WorkspaceChangeInput,
	WorkspaceChangeQueueMessage,
} from "@tedix/api-contract/schemas/workspace-feed";
import { createDbQueryClient } from "@tedix/db/query-client";
import { kernelConversations } from "@tedix/db/schema/kernel-conversations";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import {
	workspaceActivity,
	workspaceFeedCursors,
	workspaceOutputIndex,
} from "@tedix/db/schema/workspace-feed";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it } from "vite-plus/test";
import {
	createWorkspaceFeedConsumer,
	type WorkspaceFeedMessage,
} from "./consumer";
import { createWorkspaceFeed, type WorkspaceFeedQueue } from "./feed";
import {
	createWorkspaceFeedLedger,
	type WorkspaceFeedSqlStorage,
} from "./ledger";
import { reconcileWorkspaceFeed } from "./reconcile";

const ORG = "00000000-0000-4000-8000-000000000001";
const WS = "00000000-0000-4000-8000-000000000002";
const OUTPUT = "00000000-0000-4000-8000-000000000010";

/** `node:sqlite` driven through the Durable Object `SqlStorage` shape. */
function sqlStorage(db: DatabaseSync): WorkspaceFeedSqlStorage {
	return {
		exec(query, ...bindings) {
			const statement = db.prepare(query);
			const rows = /^\s*select/i.test(query)
				? (statement.all(...(bindings as never[])) as never[])
				: (statement.run(...(bindings as never[])), []);
			return { toArray: () => rows };
		},
	};
}

function coreDb() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF;");
	sqlite.exec("CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);");
	sqlite.exec(
		schemaDdl(
			osWorkspaces,
			kernelConversations,
			workspaceFeedCursors,
			workspaceActivity,
			workspaceOutputIndex,
		),
	);
	return createDbQueryClient(createD1Facade(sqlite));
}

function fakeQueue() {
	const sent: WorkspaceChangeQueueMessage[] = [];
	const queue: WorkspaceFeedQueue = {
		async send(message) {
			sent.push(message);
		},
	};
	return { queue, sent };
}

function change(revision: number): WorkspaceChangeInput {
	return {
		workspaceId: WS,
		organizationId: ORG,
		kind: "output",
		id: OUTPUT,
		revision,
		actor: { kind: "tedi", id: "tedi-1" },
		changeRecordId: `rev-${revision}`,
		at: `2026-11-07T10:00:0${revision}.000Z`,
	};
}

function asMessages(bodies: unknown[]): WorkspaceFeedMessage[] {
	return bodies.map((body) => ({ body, ack: () => {}, retry: () => {} }));
}

it("reports missing history below the cursor as requiring rebuild, not successful replay", async () => {
	const ledger = createWorkspaceFeedLedger(
		sqlStorage(new DatabaseSync(":memory:")),
		{ workspaceId: WS },
	);
	const { queue, sent } = fakeQueue();
	const feed = createWorkspaceFeed({ ledger, queue });
	await feed.emit(change(1));
	await feed.emit(change(2));
	const db = coreDb();
	await createWorkspaceFeedConsumer({ db }).consume(asMessages(sent));
	await db.delete(workspaceActivity);
	const report = await reconcileWorkspaceFeed(db, ORG, await feed.snapshot());
	expect(report.drift.length).toBeGreaterThan(0);
	expect(report.rebuildRequired).toBe(true);
	expect(report.replayFromSeq).toBeNull();
});
