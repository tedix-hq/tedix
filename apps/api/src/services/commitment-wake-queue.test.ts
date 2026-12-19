import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { tediRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import {
	advanceCommitmentWakeCheckpoint,
	listDueCommitmentWakes,
} from "@tedix/db/queries/work-items/commitment-wakes";
import { dispatchCommitmentWakes } from "../jobs/commitment-wakes";
import { handleAutomationEventMessage } from "../jobs/automation-event-dispatch";

const after = "2026-10-22T08:00:00.000Z";
const changed = "2026-10-22T08:01:00.000Z";
const through = "2026-10-22T08:02:00.000Z";
const now = Date.parse(through) + 30_000;
// Older than the commitment run cooldown, so only an unfinished run keeps a tedi busy.
const busySince = "2026-10-22T05:00:00.000Z";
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
	const fetch = vi.fn(async (_request: Request) =>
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
	it("wakes the Work owner with the Work ID when the lane event also identifies another runner's request", async () => {
		const f = fixture();
		f.sqlite.exec(`
			INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ('runner','org-one','runner','Runner','aih_m2m','fixture','platform','fixture');
			INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at)
			VALUES ('stale-event','org-one','work','lane.stale','system','tedix','${changed}');
			INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			VALUES ('stale-event','org-one','work','coordination','Lane stale','Check the lease','system','tedix','external_agent','runner','${changed}');
		`);
		await dispatchCommitmentWakes(f.env, now);
		await handleAutomationEventMessage(f.env, f.messages[0]);
		const [request] = f.fetch.mock.calls[0]!;
		const { text, metadata } = (await request.json()) as {
			text: string;
			metadata: Record<string, unknown>;
		};
		expect(text).toContain('"workItemId":"work"');
		expect(JSON.stringify({ text, metadata })).not.toContain("stale-event");
	});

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
		expect(await handleAutomationEventMessage(f.env, wake)).toBe("ack");
		expect(f.fetch).not.toHaveBeenCalled();
		expect(console.log).toHaveBeenCalledWith(
			"commitment.wake.receipt",
			expect.objectContaining({ id: wake.id, outcome: "ack", observed: 0 }),
		);
		expect(
			f.sqlite
				.prepare(
					"SELECT completed_at FROM commitment_wake_outbox WHERE source_id='settled'",
				)
				.get(),
		).toEqual({ completed_at: new Date(now).toISOString() });
	});

	it.each(["busy", "runStateUnavailable"] as const)(
		"defers %s on the outbox schedule and records a terminal receipt",
		async (cause) => {
			const f = fixture();
			f.sqlite.exec(
				`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES ('event','org-one','work','work.accepted','user','human','${changed}');`,
			);
			const started = {
				id: "active-start",
				organizationId: "org-one",
				tediId: "worker",
				conversationId: "worker:commitments:worker",
				runId: "previous-wake",
				runtimeBackend: "cloudflare-agents" as const,
				// Started long enough ago that only its unfinished state defers the wake.
				createdAt: new Date(Date.parse(changed) - 7_200_000).toISOString(),
			};
			if (cause === "busy") {
				await f.db
					.insert(tediRuntimeEvents)
					.values({ ...started, kind: "run.started" });
			} else {
				const binding = f.env.DB;
				const prepare = binding.prepare.bind(binding);
				vi.spyOn(binding, "prepare").mockImplementation((query) => {
					if (/from "tedi_runtime_events"/.test(query))
						throw new Error("D1_ERROR: D1 DB is overloaded. Too many requests");
					return prepare(query);
				});
			}
			const clock = vi.mocked(Date.now);
			const wake = {
				kind: "commitment_wake",
				id: `work_event:event:${changed}`,
			};
			expect((await dispatchCommitmentWakes(f.env, now)).queued).toBe(1);
			expect(await handleAutomationEventMessage(f.env, wake)).toBe("ack");
			expect(console.log).toHaveBeenCalledWith(
				"commitment.wake.receipt",
				expect.objectContaining({
					id: wake.id,
					outcome: "deferred",
					distinctDeferredWakes: 1,
					busy: cause === "busy" ? 1 : 0,
					runStateUnavailable: cause === "runStateUnavailable" ? 1 : 0,
				}),
			);
			expect(f.fetch).not.toHaveBeenCalled();
			clock.mockReturnValue(now + 120_000);
			expect((await dispatchCommitmentWakes(f.env, Date.now())).queued).toBe(0);

			clock.mockReturnValue(now + 600_000);
			expect((await dispatchCommitmentWakes(f.env, Date.now())).queued).toBe(1);
			if (cause === "busy") {
				await f.db.insert(tediRuntimeEvents).values({
					...started,
					id: "active-end",
					kind: "run.completed",
				});
			}
			expect(await handleAutomationEventMessage(f.env, wake)).toBe("ack");
			if (cause === "busy") {
				expect(f.fetch).toHaveBeenCalledOnce();
				expect(console.log).toHaveBeenCalledWith(
					"commitment.wake.receipt",
					expect.objectContaining({ id: wake.id, outcome: "ack" }),
				);
			} else {
				clock.mockReturnValue(now + 1_200_000);
				expect((await dispatchCommitmentWakes(f.env, Date.now())).queued).toBe(
					1,
				);
				expect(await handleAutomationEventMessage(f.env, wake)).toBe("ack");
				expect(f.fetch).not.toHaveBeenCalled();
				expect(console.log).toHaveBeenCalledWith(
					"commitment.wake.receipt",
					expect.objectContaining({
						id: wake.id,
						outcome: "expired",
						reason: "max_age_after_deferral",
						runStateUnavailable: 1,
					}),
				);
			}
			expect(
				(await dispatchCommitmentWakes(f.env, Date.now() + 600_000)).queued,
			).toBe(0);
		},
	);

	it("files the owner's follow-up but wakes the tedi only for requests it can read", async () => {
		const f = fixture();
		for (const trigger of [
			"work_interaction_insert_guard",
			"work_interaction_update_guard",
		])
			f.sqlite.exec(`DROP TRIGGER ${trigger}`);
		f.sqlite.exec(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,due_at,created_at) VALUES
			 ('owners-ask','org-one','work','question','open','Owner ask','Ready?','user','other','user','human','${changed}','${after}');`,
		);
		await advanceCommitmentWakeCheckpoint(f.db, after);
		await dispatchCommitmentWakes(f.env, now);
		const handle = async (id: string) =>
			handleAutomationEventMessage(f.env, { kind: "commitment_wake", id });
		const wake = `interaction:owners-ask:${changed}`;
		expect(await handle(wake)).toBe("ack");
		expect(f.fetch).not.toHaveBeenCalled();
		expect(console.log).toHaveBeenCalledWith(
			"commitment.wake.receipt",
			expect.objectContaining({
				id: wake,
				observed: 1,
				nothingToAct: 1,
				dispatched: 0,
				outcome: "ack",
			}),
		);

		// The same request created by the tedi is its own to read.
		f.sqlite.exec(
			`UPDATE work_interactions SET creator_type='tedi', creator_id='personal'; UPDATE commitment_wake_outbox SET completed_at=NULL WHERE id='${wake}'`,
		);
		expect(await handle(wake)).toBe("ack");
		expect(f.fetch).toHaveBeenCalledOnce();
	});

	it("folds Work events a busy session missed past the age limit into one wake delivered when it is idle", async () => {
		const f = fixture();
		const later = "2026-10-22T08:01:30.000Z";
		f.sqlite.exec(
			`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES ('event','org-one','work','work.accepted','user','human','${changed}'),
			 ('event-2','org-one','work','work.specification_updated','user','human','${later}');`,
		);
		const started = {
			id: "active-start",
			organizationId: "org-one",
			tediId: "worker",
			conversationId: "worker:commitments:worker",
			runId: "previous-wake",
			runtimeBackend: "cloudflare-agents" as const,
			createdAt: busySince,
		};
		await f.db
			.insert(tediRuntimeEvents)
			.values({ ...started, kind: "run.started" });
		const clock = vi.mocked(Date.now);
		const pending = () =>
			f.sqlite
				.prepare(
					"SELECT id, due_at FROM commitment_wake_outbox WHERE completed_at IS NULL ORDER BY id",
				)
				.all();
		const handle = async (id: string) =>
			handleAutomationEventMessage(f.env, { kind: "commitment_wake", id });
		clock.mockReturnValue(now + 1_200_000);
		expect((await dispatchCommitmentWakes(f.env, Date.now())).queued).toBe(2);
		expect(await handle(`work_event:event-2:${later}`)).toBe("ack");
		expect(await handle(`work_event:event:${changed}`)).toBe("ack");
		expect(f.fetch).not.toHaveBeenCalled();
		expect(console.log).toHaveBeenCalledWith(
			"commitment.wake.receipt",
			expect.objectContaining({ outcome: "coalesced", coalescedSessions: 1 }),
		);
		expect(console.log).not.toHaveBeenCalledWith(
			"commitment.wake.receipt",
			expect.objectContaining({ reason: "max_age_after_deferral" }),
		);
		const session = "commitment_session:org-one:worker";
		expect(pending()).toEqual([{ id: session, due_at: later }]);

		// Still busy: the session wake waits without expiring.
		clock.mockReturnValue(now + 3_600_000);
		expect((await dispatchCommitmentWakes(f.env, Date.now())).queued).toBe(1);
		expect(await handle(session)).toBe("ack");
		expect(pending()).toHaveLength(1);

		await f.db
			.insert(tediRuntimeEvents)
			.values({ ...started, id: "active-end", kind: "run.completed" });
		clock.mockReturnValue(now + 4_800_000);
		expect((await dispatchCommitmentWakes(f.env, Date.now())).queued).toBe(1);
		expect(await handle(session)).toBe("ack");
		expect(f.fetch).toHaveBeenCalledOnce();
		const request = (f.fetch.mock.calls[0] as unknown as [Request])[0];
		const { text } = (await request.json()) as { text: string };
		expect(text).toContain(`"state":"work.accepted","changedAt":"${changed}"`);
		expect(text).toContain(
			`"state":"work.specification_updated","changedAt":"${later}"`,
		);
		expect(console.log).toHaveBeenCalledWith(
			"commitment.wake.receipt",
			expect.objectContaining({ id: session, observed: 2, outcome: "ack" }),
		);
		expect(pending()).toEqual([]);
	});
});
