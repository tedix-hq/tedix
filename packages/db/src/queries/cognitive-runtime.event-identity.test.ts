/**
 * `tedi_runtime_events` identity contract.
 *
 * `insertTediRuntimeEvent` writes with `onConflictDoNothing` on `id`, so an
 * event id a run has already written is discarded without an error and without
 * a trace. That is the correct behaviour for a retried publish, and it is also
 * how a run's telemetry can stop while the run keeps going: if a Durable
 * Object restarts and the runtime's per-run call counter restarts with it,
 * every later `tool.started` / `tool.completed` row carries an id the run has
 * already used.
 *
 * Both halves are pinned here: the drop is real, and distinct ids are all
 * enumerable however many a turn produces.
 */

import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getTediRuntimeEventById,
	insertTediRuntimeEvent,
	type TediRuntimeEventInsert,
} from "./tedi-runtime-event-writes";
import { listTediRuntimeEventsForRouter } from "./tedi-runtime-events";

const TEDI_ID = "tedi-1";
const RUN_ID = "tedi-1:mcp:delegate-1";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org-1', 'Example', 'example'), ('org-other', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('tedi-1', 'org-1', 'First', 'first'), ('tedi-2', 'org-1', 'Second', 'second');
	`);
	return db;
}

function toolEvent(
	id: string,
	overrides: Partial<TediRuntimeEventInsert> = {},
): TediRuntimeEventInsert {
	return {
		id,
		organizationId: "org-1",
		tediId: TEDI_ID,
		kind: "tool.started",
		conversationId: "cto:agent:main:delegation-1",
		runId: RUN_ID,
		runtimeBackend: "cloudflare-agents",
		createdAt: "2026-09-17T09:34:20.960Z",
		...overrides,
	};
}

describe("tedi runtime event identity", () => {
	it("scopes exact retry lookup to both organization and tedi", async () => {
		const db = await fixture();
		await insertTediRuntimeEvent(db, toolEvent("owned-event"));
		expect(
			await getTediRuntimeEventById(
				db,
				{
					organizationId: "org-1",
					tediId: TEDI_ID,
				},
				"owned-event",
			),
		).not.toBeNull();
		expect(
			await getTediRuntimeEventById(
				db,
				{
					organizationId: "org-other",
					tediId: TEDI_ID,
				},
				"owned-event",
			),
		).toBeNull();
		expect(
			await getTediRuntimeEventById(
				db,
				{
					organizationId: "org-1",
					tediId: "tedi-other",
				},
				"owned-event",
			),
		).toBeNull();
	});
	it("drops a re-issued event id and keeps the row already written", async () => {
		const db = await fixture();
		const first = await insertTediRuntimeEvent(
			db,
			toolEvent(`${RUN_ID}:native-tool.0.started`, {
				payload: { name: "open_computer" },
			}),
		);
		expect(first?.payload).toMatchObject({ name: "open_computer" });

		// What a restarted per-run counter did: the same id, a different call.
		const second = await insertTediRuntimeEvent(
			db,
			toolEvent(`${RUN_ID}:native-tool.0.started`, {
				payload: { name: "exec" },
				createdAt: "2026-09-17T09:40:50.000Z",
			}),
		);
		expect(second).toBeNull();

		const rows = await listTediRuntimeEventsForRouter(db, {
			organizationId: "org-1",
			tediId: TEDI_ID,
			runId: RUN_ID,
			limit: 100,
		});
		expect(rows).toHaveLength(1);
		expect(rows[0]?.payload).toMatchObject({ name: "open_computer" });
	});

	it("enumerates and pages distinct event IDs from a long turn", async () => {
		const db = await fixture();
		const calls = 60;
		for (let call = 0; call < calls; call += 1) {
			const key = `toolu_${call.toString().padStart(4, "0")}`;
			await insertTediRuntimeEvent(
				db,
				toolEvent(`${RUN_ID}:native-tool.${key}.started`, {
					payload: { name: "exec" },
				}),
			);
			await insertTediRuntimeEvent(
				db,
				toolEvent(`${RUN_ID}:native-tool.${key}.completed`, {
					kind: "tool.completed",
					payload: { name: "exec" },
				}),
			);
		}

		const rows = await listTediRuntimeEventsForRouter(db, {
			organizationId: "org-1",
			tediId: TEDI_ID,
			runId: RUN_ID,
			limit: 500,
		});
		expect(rows).toHaveLength(calls * 2);
		expect(rows.filter((row) => row.kind === "tool.started")).toHaveLength(
			calls,
		);

		for (const [id, other] of [
			["other-tedi", { tediId: "tedi-2" }],
			["other-conversation", { conversationId: "conversation-2" }],
			["other-run", { runId: "run-2" }],
		] as const) {
			await insertTediRuntimeEvent(db, toolEvent(`z-${id}`, other));
		}

		const filters = {
			organizationId: "org-1",
			tediId: TEDI_ID,
			conversationId: "cto:agent:main:delegation-1",
			runId: RUN_ID,
			kind: "tool.started",
			order: "desc",
			limit: calls / 2,
		} as const;
		const first = await listTediRuntimeEventsForRouter(db, filters);
		const last = first.at(-1)!;
		const second = await listTediRuntimeEventsForRouter(db, {
			...filters,
			before: { createdAt: last.createdAt, id: last.id },
		});
		expect([...first, ...second].map((row) => row.id)).toEqual(
			rows
				.filter((row) => row.kind === "tool.started")
				.map((row) => row.id)
				.sort()
				.reverse(),
		);
	});
});
