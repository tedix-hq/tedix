import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	advanceCommitmentWakeCheckpoint,
	listDueCommitmentWakes,
} from "@tedix/db/queries/work-items/commitment-changes";
import { dispatchCommitmentWakes } from "../jobs/commitment-wakes";
import { handleAutomationEventMessage } from "../jobs/automation-events";

const after = "2026-10-22T08:00:00.000Z";
const changed = "2026-10-22T08:01:00.000Z";
const through = "2026-10-22T08:02:00.000Z";
const now = Date.parse(through) + 30_000;
createMigratedSqlite({ foreignKeys: false }).close();

function fixture() {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(Date, "now").mockReturnValue(now);
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`INSERT INTO tedis(id,organization_id,name,slug,status,scope,owner_user_id)
	 VALUES ('worker','org-one','Worker','worker','active','organization',null),
	 ('personal','org-one','Personal','personal','active','personal','human');
	 INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status)
	 VALUES ('member','org-one','human','provider-human','human@example.test','active');
	 INSERT INTO work_items(admission_spec_revision,id,org_id,title,created_at,accepted_at,disposition,accountable_owner_type,accountable_owner_id)
	 VALUES ('test-spec','work','org-one','Commitment','${after}','${after}','accepted','tedi','worker');`);
	const plans: string[] = [];
	const binding = createD1Facade(
		{
			prepare(query) {
				if (/^select\b/i.test(query))
					plans.push(
						...sqlite
							.prepare(`EXPLAIN QUERY PLAN ${query}`)
							.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
							.map((row) => String(row.detail)),
					);
				return sqlite.prepare(query);
			},
		},
		{ maxBoundParams: 100 },
	);
	const db = createDbClient(binding);
	const messages: unknown[] = [];
	const sendBatch = vi.fn(async (batch: { body: unknown }[]) => {
		messages.push(...batch.map((m) => m.body));
	});
	const fetch = vi.fn(async () =>
		Response.json({ accepted: true, run_id: "accepted" }),
	);
	const env = {
		DB: binding,
		ENVIRONMENT: "production",
		AUTOMATION_EVENTS: { sendBatch },
		TEDI_SERVICE: { fetch },
	} as unknown as CloudflareEnv;
	return { sqlite, db, messages, sendBatch, fetch, env, plans };
}

afterEach(() => vi.restoreAllMocks());

describe("commitment writer outbox", () => {
	it("publishes IDs without delivery, retries failed sends, and keeps receipt deduplication across catch-up", async () => {
		const f = fixture();
		f.sqlite.exec(
			`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES ('event','org-one','work','work.accepted','user','human','${changed}');`,
		);
		await advanceCommitmentWakeCheckpoint(f.db, after);
		f.sendBatch.mockRejectedValueOnce(new Error("queue unavailable"));
		await expect(dispatchCommitmentWakes(f.env, now)).rejects.toThrow(
			"queue unavailable",
		);
		expect(
			await listDueCommitmentWakes(f.db, through, "production"),
		).toHaveLength(1);
		expect(await dispatchCommitmentWakes(f.env, now)).toEqual({
			queued: 1,
			catchupQueued: 1,
		});
		expect(f.fetch).not.toHaveBeenCalled();
		expect(f.plans).toContainEqual(
			expect.stringContaining("USING INDEX idx_commitment_wake_outbox_pending"),
		);
		expect(
			f.plans.some((line) => /SCAN commitment_wake_outbox\b/.test(line)),
		).toBe(false);
		expect(
			await listDueCommitmentWakes(f.db, through, "production"),
		).toHaveLength(0);
		const wake = f.messages.find(
			(m) => (m as { kind: string }).kind === "commitment_wake",
		);
		expect(await handleAutomationEventMessage(f.env, wake)).toBe("ack");
		expect(f.fetch).toHaveBeenCalledOnce();
		expect(console.log).toHaveBeenCalledWith(
			"commitment.wake.receipt",
			expect.objectContaining({ dispatched: 1, outcome: "ack" }),
		);
		expect(await handleAutomationEventMessage(f.env, wake)).toBe("ack");
		expect(await handleAutomationEventMessage(f.env, f.messages.at(-1))).toBe(
			"ack",
		);
		expect(
			await listDueCommitmentWakes(
				f.db,
				new Date(now + 600_000).toISOString(),
				"production",
			),
		).toHaveLength(0);
		expect(f.fetch).toHaveBeenCalledOnce();
		expect(
			f.sqlite
				.prepare(
					"SELECT completed_at FROM commitment_wake_outbox WHERE source_id='event'",
				)
				.get(),
		).toEqual({ completed_at: new Date(now).toISOString() });
	});

	it("acknowledges a queued successful settlement after its Work closes without delivering it", async () => {
		const f = fixture();
		f.sqlite.exec(
			`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES ('settled','org-one','work','attempt.settled','external_agent','runner','{"outcome":"succeeded"}','${changed}');`,
		);
		await dispatchCommitmentWakes(f.env, now);
		const wake = {
			kind: "commitment_wake",
			id: `work_event:settled:${changed}`,
		};
		expect(f.messages).toContainEqual(wake);
		f.sqlite.exec(
			"UPDATE work_items SET disposition='completed' WHERE id='work'",
		);
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		expect(await handleAutomationEventMessage(f.env, wake)).toBe("ack");
		expect(f.fetch).not.toHaveBeenCalled();
		expect(console.log).not.toHaveBeenCalledWith(
			"commitment.wake.receipt",
			expect.anything(),
		);
		expect(
			f.sqlite
				.prepare(
					"SELECT completed_at FROM commitment_wake_outbox WHERE source_id='settled'",
				)
				.get(),
		).toEqual({ completed_at: new Date(now).toISOString() });
	});
});
