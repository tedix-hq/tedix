import type { WorkspaceChangeEvent } from "@tedix/api-contract/schemas/workspace-feed";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { expect, it } from "vite-plus/test";
import {
	createWorkspaceFeedConsumer,
	WORKSPACE_FEED_GAP_RETRY_SECONDS,
	type WorkspaceFeedMessage,
} from "./consumer";
import { toWorkspaceChangeMessage } from "./event";

const ORG = "00000000-0000-4000-8000-000000000001";
const WS = "00000000-0000-4000-8000-000000000002";
const OUTPUT = "00000000-0000-4000-8000-000000000010";

function change(seq: number): WorkspaceChangeEvent {
	return {
		workspaceId: WS,
		organizationId: ORG,
		kind: "output",
		id: OUTPUT,
		revision: seq,
		actor: { kind: "tedi", id: "tedi-1" },
		changeRecordId: `rev-${seq}`,
		at: `2026-11-07T10:00:0${seq}.000Z`,
		seq,
		summary: {},
	};
}

/** Queue messages for these sequence numbers, recording how each one is settled. */
function deliver(...seqs: number[]) {
	const settled: string[] = [];
	const messages = seqs.map((seq): WorkspaceFeedMessage => ({
		body: toWorkspaceChangeMessage(change(seq)),
		ack: () => settled.push(`ack ${seq}`),
		retry: (options) =>
			settled.push(`retry ${seq} after ${options?.delaySeconds}s`),
	}));
	return { messages, settled };
}

it("applies changes in order, retries early ones and acknowledges repeats", async () => {
	const { db, engine, close } = await createMigratedPostgres();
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
		const consumer = createWorkspaceFeedConsumer({ db });

		const early = deliver(3);
		expect(await consumer.consume(early.messages)).toEqual({
			applied: 0,
			outcomes: ["gap"],
		});
		expect(early.settled).toEqual([
			`retry 3 after ${WORKSPACE_FEED_GAP_RETRY_SECONDS}s`,
		]);

		const shuffled = deliver(2, 1, 2);
		expect(await consumer.consume(shuffled.messages)).toEqual({
			applied: 2,
			outcomes: ["applied", "applied", "duplicate"],
		});
		expect(shuffled.settled).toEqual(["ack 2", "ack 1", "ack 2"]);

		const redelivered = deliver(3, 1);
		expect(await consumer.consume(redelivered.messages)).toEqual({
			applied: 1,
			outcomes: ["applied", "duplicate"],
		});
		expect(redelivered.settled).toEqual(["ack 3", "ack 1"]);

		const { rows } = await engine.query(
			"SELECT seq FROM workspace_activity WHERE workspace_id = $1 ORDER BY seq",
			[WS],
		);
		expect(rows.map((row) => Number((row as { seq: unknown }).seq))).toEqual([
			1, 2, 3,
		]);
	} finally {
		await close();
	}
});
