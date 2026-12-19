import { DatabaseSync } from "node:sqlite";
import type {
	WorkspaceChangeInput,
	WorkspaceChangeQueueMessage,
} from "@tedix/api-contract/schemas/workspace-feed";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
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
	const { db, engine, close } = await createMigratedPostgres();
	using sqlite = new DatabaseSync(":memory:");
	try {
		await engine.query(
			"INSERT INTO organizations (id, name, slug) VALUES ($1, 'Fixture', 'fixture')",
			[ORG],
		);
		await engine.query(
			`INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id)
			 VALUES ($1, $2, 'Fixture', 'user', 'fixture-user')`,
			[WS, ORG],
		);
		const ledger = createWorkspaceFeedLedger(sqlStorage(sqlite), {
			workspaceId: WS,
		});
		const { queue, sent } = fakeQueue();
		const feed = createWorkspaceFeed({ ledger, queue });
		await feed.emit(change(1));
		await feed.emit(change(2));
		expect(
			await createWorkspaceFeedConsumer({ db }).consume(asMessages(sent)),
		).toEqual({
			applied: 2,
			outcomes: ["applied", "applied"],
		});
		await engine.query(
			"DELETE FROM workspace_activity WHERE workspace_id = $1",
			[WS],
		);
		const report = await reconcileWorkspaceFeed(db, ORG, await feed.snapshot());
		expect(report.drift.length).toBeGreaterThan(0);
		expect(report.rebuildRequired).toBe(true);
		expect(report.replayFromSeq).toBeNull();
	} finally {
		await close();
	}
});
