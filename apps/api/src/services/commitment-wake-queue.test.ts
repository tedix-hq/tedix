import {
	afterEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { tediRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import { advanceCommitmentWakeCheckpoint } from "@tedix/db/queries/work-items/commitment-wakes";
import { migratedCoreFixture } from "../../test/core-postgres";
import { dispatchCommitmentWakes } from "../jobs/commitment-wakes";
import { handleAutomationEventMessage } from "../jobs/automation-event-dispatch";

const after = "2026-10-22T08:00:00.000Z";
const changed = "2026-10-22T08:01:00.000Z";
const through = "2026-10-22T08:02:00.000Z";
const now = Date.parse(through) + 30_000;
const seededRows = `INSERT INTO organizations(id,name,slug) VALUES ('org-one','One','one');
	 INSERT INTO tedis(id,organization_id,name,slug,status,scope,owner_user_id)
	 VALUES ('worker','org-one','Worker','worker','active','organization',null),
	 ('personal','org-one','Personal','personal','active','personal','human');
	 INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status)
	 VALUES ('member','org-one','human','provider-human','human@example.test','active');
	 INSERT INTO work_items(admission_spec_revision,id,org_id,title,created_at,accepted_at,disposition,accountable_owner_type,accountable_owner_id)
	 VALUES ('test-spec','work','org-one','Commitment','${after}','${after}','accepted','tedi','worker');`;

/**
 * The outbox on the migrated core. `store: "d1"` keeps the cases that exist
 * only there: the SQLite plan of the outbox read under D1's bound-parameter
 * limit, and a transient D1 read failure.
 */
async function fixture(
	store: "postgres" | "d1" = "postgres",
	bindings: Partial<CloudflareEnv> = {},
) {
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(console, "warn").mockImplementation(() => {});
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	const plans: string[] = [];
	let db: DbClient;
	/** Writer triggers fill the outbox from these rows on both stores. */
	let seed: (sql: string) => Promise<void>;
	let core: Partial<CloudflareEnv>;
	let failRunStateReads = () => {};
	if (store === "d1") {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		onTestFinished(() => sqlite.close());
		let unavailable = false;
		failRunStateReads = () => {
			unavailable = true;
		};
		const binding = createD1Facade(
			{
				prepare(query) {
					if (unavailable && /from "tedi_runtime_events"/.test(query))
						throw new Error("D1_ERROR: D1 DB is overloaded. Too many requests");
					if (/^select\b.*from "commitment_wake_outbox"/i.test(query))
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
		db = createDbClient(binding);
		seed = async (sql) => sqlite.exec(sql);
		core = { DB: binding };
	} else {
		const fixture = await migratedCoreFixture();
		db = fixture.db;
		seed = (sql) => fixture.engine.exec(sql);
		core = { CORE_STORE: "postgres", CORE_DATABASE_URL: fixture.url };
	}
	await seed(seededRows);
	const sendBatch = vi.fn(
		async (_batch: { body: { kind: string; id?: string } }[]) => {},
	);
	const fetch = vi.fn(async (_request: Request) =>
		Response.json({ accepted: true, run_id: "accepted" }),
	);
	const env = {
		...core,
		...bindings,
		ENVIRONMENT: "production",
		AUTOMATION_EVENTS: { sendBatch },
		TEDI_SERVICE: { fetch },
	} as unknown as CloudflareEnv;
	async function publish(at = now) {
		clock.mockReturnValue(at);
		await withCoreStore(env, () => dispatchCommitmentWakes(env, at));
		return sendBatch.mock.lastCall![0].map(({ body }) => body);
	}
	const recordAcceptance = () =>
		seed(
			`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES ('event','org-one','work','work.accepted','user','human','${changed}');`,
		);
	const handle = (message: unknown) =>
		withCoreStore(env, () => handleAutomationEventMessage(env, message));
	return {
		seed,
		// D1 writes a Work event's wake in the writer's own statement. Postgres has
		// no such trigger: its catch-up scan retains the same outbox row.
		catchUp: async () => {
			if (store === "postgres") await handle((await publish()).at(-1));
		},
		db,
		sendBatch,
		fetch,
		plans,
		failRunStateReads,
		publish,
		recordAcceptance,
		handle,
	};
}

afterEach(() => vi.restoreAllMocks());

const stores = ["postgres", "d1"] as const;

describe("commitment writer outbox", () => {
	it.each(stores)(
		"wakes the Work owner with the Work ID when the lane event also identifies another runner's request on %s",
		async (store) => {
			const f = await fixture(store);
			await f.seed(`
			INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ('runner','org-one','runner','Runner','aih_m2m','fixture','platform','fixture');
			INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at)
			VALUES ('stale-event','org-one','work','lane.stale','system','tedix','${changed}');
			INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			VALUES ('stale-event','org-one','work','coordination','Lane stale','Check the lease','system','tedix','external_agent','runner','${changed}');
		`);
			await f.catchUp();
			const [wake] = await f.publish();
			await f.handle(wake);
			const [request] = f.fetch.mock.lastCall!;
			const { text, metadata } = (await request.json()) as {
				text: string;
				metadata: Record<string, unknown>;
			};
			expect(text).toContain('"workItemId":"work"');
			expect(JSON.stringify({ text, metadata })).not.toContain("stale-event");
		},
	);

	it.each(stores)(
		"publishes IDs without delivery, retries failed sends, and keeps receipt deduplication across catch-up on %s",
		async (store) => {
			const f = await fixture(store);
			await f.recordAcceptance();
			await advanceCommitmentWakeCheckpoint(f.db, after);
			await f.catchUp();
			f.sendBatch.mockRejectedValueOnce(new Error("queue unavailable"));
			await expect(f.publish()).rejects.toThrow("queue unavailable");
			const [wake, catchup] = await f.publish();
			expect(wake).toEqual({ kind: "commitment_wake", id: expect.any(String) });
			expect(catchup?.kind).toBe("commitment_wake_catchup");
			expect(f.fetch).not.toHaveBeenCalled();
			if (store === "d1")
				expect(f.plans).toContainEqual(
					expect.stringMatching(/\bSEARCH commitment_wake_outbox\b/),
				);
			expect(await f.handle(wake)).toBe("ack");
			expect(f.fetch).toHaveBeenCalledOnce();
			expect(await f.handle(wake)).toBe("ack");
			expect(await f.handle(catchup)).toBe("ack");
			expect(await f.publish(now + 600_000)).not.toContainEqual(wake);
			expect(f.fetch).toHaveBeenCalledOnce();
		},
	);

	it.each(stores)(
		"acknowledges a queued successful settlement after its Work closes without delivering it on %s",
		async (store) => {
			const f = await fixture(store);
			await f.seed(
				`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES ('settled','org-one','work','attempt.settled','external_agent','runner','{"outcome":"succeeded"}','${changed}');`,
			);
			await f.catchUp();
			const [wake] = await f.publish();
			expect(wake?.kind).toBe("commitment_wake");
			await f.seed(
				"UPDATE work_items SET disposition='completed' WHERE id='work'",
			);
			expect(await f.handle(wake)).toBe("ack");
			expect(f.fetch).not.toHaveBeenCalled();
			expect(await f.publish(now + 600_000)).not.toContainEqual(wake);
		},
	);

	it("reschedules a wake when D1 run state cannot be read and drops it after the age limit", async () => {
		const f = await fixture("d1");
		await f.recordAcceptance();
		f.failRunStateReads();

		const [wake] = await f.publish();
		expect(await f.handle(wake)).toBe("ack");
		expect(await f.publish(now + 120_000)).not.toContainEqual(wake);
		expect(await f.publish(now + 1_200_000)).toContainEqual(wake);
		expect(await f.handle(wake)).toBe("ack");
		expect((await f.publish(now + 1_800_000)).map(({ kind }) => kind)).toEqual([
			"commitment_wake_catchup",
		]);
		expect(f.fetch).not.toHaveBeenCalled();
	});

	it("wakes a personal tedi only for requests it can read", async () => {
		const f = await fixture();
		// Seeded past the request writer guard.
		await f.seed(
			`ALTER TABLE work_interactions DISABLE TRIGGER work_interaction_insert_guard;
			 INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,due_at,created_at) VALUES
			 ('owners-ask','org-one','work','question','open','Owner ask','Ready?','user','other','user','human','${changed}','${after}'),
			 ('tedis-ask','org-one','work','question','open','Tedi ask','Ready?','tedi','personal','user','human','${changed}','${after}');`,
		);
		const messages = await f.publish();
		const ownerWake = messages.find(({ id }) =>
			id?.startsWith("interaction:owners-ask:"),
		);
		const tediWake = messages.find(({ id }) =>
			id?.startsWith("interaction:tedis-ask:"),
		);
		expect(ownerWake).toBeDefined();
		expect(await f.handle(ownerWake)).toBe("ack");
		expect(f.fetch).not.toHaveBeenCalled();
		await f.handle(tediWake);
		expect(f.fetch).toHaveBeenCalledOnce();
	});

	it("folds Work events a busy session missed past the age limit into one wake delivered when it is idle", async () => {
		// Runtime events stay in the D1 logs store beside the Postgres core.
		const logs = createMigratedSqlite({ foreignKeys: false });
		onTestFinished(() => logs.close());
		const partition = createD1Facade(logs);
		const prepare = vi.spyOn(partition, "prepare");
		const logDb = createDbClient(partition);
		const f = await fixture("postgres", { LOGS_DB: partition });
		const later = "2026-10-22T08:01:30.000Z";
		await f.recordAcceptance();
		await f.seed(
			`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES ('event-2','org-one','work','work.specification_updated','user','human','${later}');`,
		);
		const started = {
			id: "active-start",
			organizationId: "org-one",
			tediId: "worker",
			conversationId: "worker:commitments:worker",
			runId: "previous-wake",
			runtimeBackend: "cloudflare-agents" as const,
			// Past the cooldown: only the unfinished run keeps this session busy.
			createdAt: "2026-10-22T05:00:00.000Z",
		};
		await logDb.insert(tediRuntimeEvents).values([
			{ ...started, kind: "run.started" },
			{
				...started,
				id: "foreign-end",
				organizationId: "org-two",
				kind: "run.completed",
			},
		]);
		await f.catchUp();
		const workWakes = (await f.publish()).filter(
			({ kind }) => kind === "commitment_wake",
		);
		for (const wake of workWakes) expect(await f.handle(wake)).toBe("ack");

		const agedWakes = (await f.publish(now + 1_200_000)).filter(
			({ kind }) => kind === "commitment_wake",
		);
		expect(new Set(agedWakes.map(({ id }) => id))).toEqual(
			new Set(workWakes.map(({ id }) => id)),
		);
		// Deliver the newer event first; folding the older one must preserve both.
		for (const wake of workWakes.toReversed())
			expect(await f.handle(wake)).toBe("ack");
		const sessionWakes = (await f.publish(now + 3_600_000)).filter(
			({ kind }) => kind === "commitment_wake",
		);
		expect(sessionWakes).toHaveLength(1);
		expect(await f.handle(sessionWakes[0])).toBe("ack");
		expect(f.fetch).not.toHaveBeenCalled();

		await logDb
			.insert(tediRuntimeEvents)
			.values({ ...started, id: "active-end", kind: "run.completed" });
		const [resend] = await f.publish(now + 4_800_000);
		expect(resend).toEqual(sessionWakes[0]);
		expect(await f.handle(resend)).toBe("ack");
		expect(f.fetch).toHaveBeenCalledOnce();
		const [request] = f.fetch.mock.lastCall!;
		const { text } = (await request.json()) as { text: string };
		expect(text).toContain(`"state":"work.accepted","changedAt":"${changed}"`);
		expect(text).toContain(
			`"state":"work.specification_updated","changedAt":"${later}"`,
		);
		expect(await f.publish(now + 5_400_000)).not.toContainEqual(resend);
		expect(prepare).not.toHaveBeenCalledWith(
			expect.stringContaining('from "log_partition"'),
		);
	});
});
