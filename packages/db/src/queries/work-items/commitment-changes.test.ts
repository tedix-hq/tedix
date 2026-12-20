import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../../client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedPostgres } from "../../test/test-postgres";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { getCommitmentFollowupTarget } from "./commitment-digests";
import { listCommitmentChanges } from "./commitment-change-list";

const after = "2026-10-22T08:00:00.000Z";
const through = "2026-10-22T08:02:00.000Z";
const due = "2026-10-22T08:01:00.000Z";

const seed = `
		INSERT INTO tedis(id,organization_id,name,slug,status,scope,owner_user_id)
		VALUES ('personal','org-one','Personal','personal','active','personal','human');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status)
		VALUES ('member','org-one','human','provider-user','human@example.test','active');
		INSERT INTO work_items(id,org_id,title,created_at,accepted_at,disposition,accountable_owner_type,accountable_owner_id,admission_spec_revision)
		VALUES ('idle','org-one','Send proposal','2026-10-20T08:01:00.000Z','2026-10-20T08:01:00.000Z','accepted','user','human','test');
	`;

function legacyD1Fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	// Seeds write and flip Attempt and interaction states directly; their
	// lifecycles are outside these read queries.
	for (const trigger of [
		"work_attempt_admission_insert_guard",
		"work_interaction_insert_guard",
		"work_interaction_update_guard",
	])
		sqlite.exec(`DROP TRIGGER ${trigger}`);
	sqlite.exec(seed);
	const db = createDbClient(createD1Facade(sqlite, { maxBoundParams: 100 }));
	return { sqlite, db };
}

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org-one','Org','org');
		INSERT INTO users (id,email) VALUES ('human','human@example.test');
	`);
	await engine.exec(seed);
	return { db, engine };
}

describe("member commitment changes", () => {
	it("returns an idle accepted item for its member's personal tedi", async () => {
		const { db } = await fixture();
		expect(
			await listCommitmentChanges(db, after, through, "production"),
		).toEqual([
			expect.objectContaining({
				objectId: "idle",
				state: "idle",
				tediId: "personal",
			}),
		]);
	});

	it("excludes active Attempts, terminal Work, and other members", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`
			INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ('admission','org-one','idle',1,'test','tedi','personal','admitted','${after}','2026-10-22T09:00:00.000Z','${after}');
			INSERT INTO work_attempts
				(id,admission_id,org_id,work_item_id,attempt_number,executor_type,executor_id,runtime_state,started_at,heartbeat_at,expires_at)
			VALUES ('attempt','admission','org-one','idle',1,'tedi','personal','running','${after}','${after}','2026-10-22T09:00:00.000Z');
		`);
		expect(
			await listCommitmentChanges(db, after, through, "production"),
		).toEqual([]);
		await engine.exec(
			"DELETE FROM work_attempts; UPDATE work_items SET disposition='completed'",
		);
		expect(
			await listCommitmentChanges(db, after, through, "production"),
		).toEqual([]);
		await engine.exec(
			"UPDATE work_items SET disposition='accepted', accountable_owner_id='someone-else'",
		);
		expect(
			await listCommitmentChanges(db, after, through, "production"),
		).toEqual([]);
	});

	it("sends no query after the caller gives up on a slow first statement", async () => {
		const { sqlite } = legacyD1Fixture();
		const facade = createD1Facade(sqlite);
		let executed = 0;
		let started!: () => void;
		const firstStarted = new Promise<void>((resolve) => (started = resolve));
		let release!: () => void;
		const firstHeld = new Promise<void>((resolve) => (release = resolve));
		const prepare = facade.prepare.bind(facade);
		facade.prepare = (query) => {
			const statement = prepare(query);
			const raw = statement.raw.bind(statement);
			const all = statement.all.bind(statement);
			const hold = async () => {
				if (executed++ > 0) return;
				started();
				await firstHeld;
			};
			return Object.assign(statement, {
				raw: async (...args: Parameters<typeof raw>) => {
					await hold();
					return raw(...args);
				},
				all: async () => {
					await hold();
					return all();
				},
			}) as typeof statement;
		};
		const controller = new AbortController();
		const read = listCommitmentChanges(
			createDbClient(facade),
			after,
			through,
			"production",
			{ limit: 100, cursor: null, signal: controller.signal },
		);
		await firstStarted;
		controller.abort();
		release();
		await expect(read).rejects.toThrow();
		expect(executed).toBe(1);
	});

	it("returns an overdue member interaction and deadline, excluding resolved interactions", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`UPDATE work_items SET accepted_at='${after}', deadline='${due}';
		INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,due_at,created_at)
		VALUES ('ask','org-one','idle','question','open','Proposal','Ready?','user','human','user','human','${due}','${after}');`);
		const changes = await listCommitmentChanges(
			db,
			after,
			through,
			"production",
		);
		expect(
			changes.map(({ objectId, state }) => [objectId, state]).sort(),
		).toEqual([
			["ask", "overdue"],
			["idle", "overdue"],
		]);
		await engine.exec(`
			INSERT INTO work_interaction_responses
				(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at)
			VALUES ('answer','org-one','ask',2,'answer','user','human','Ready','answer',true,'${through}');
		`);
		expect(
			(await listCommitmentChanges(db, after, through, "production")).map(
				(x) => x.objectId,
			),
		).toEqual(["idle"]);
	});

	it("reads every kind of change for one tedi through its session wake", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`UPDATE work_items SET accepted_at='${after}', deadline='${due}';
		INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,due_at,created_at)
		VALUES ('ask','org-one','idle','question','open','Proposal','Ready?','user','human','user','human','${due}','${after}');`);
		const session = (tediId: string) => ({
			id: `commitment_session:org-one:${tediId}`,
			orgId: "org-one",
			sourceKind: "work_event" as const,
			sourceId: tediId,
			changeKey: null,
		});
		const read = (tediId: string) =>
			listCommitmentChanges(db, after, through, "production", {
				limit: 25,
				cursor: null,
				source: session(tediId),
			});
		expect(
			(await read("personal"))
				.map(({ objectId, state }) => [objectId, state])
				.sort(),
		).toEqual([
			["ask", "overdue"],
			["idle", "overdue"],
		]);
		expect(await read("other")).toEqual([]);
	});

	it("returns unanswered interactions without a deadline after 48 hours", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`UPDATE work_items SET accepted_at='${after}';
		INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
		VALUES ('ask','org-one','idle','question','open','Proposal','Ready?','tedi','personal','user','human','2026-10-20T08:01:00.000Z');`);
		expect(
			await listCommitmentChanges(db, after, through, "production"),
		).toEqual([expect.objectContaining({ objectId: "ask", state: "idle" })]);
	});

	it("returns a dated memory commitment only while it is current", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`UPDATE work_items SET accepted_at='${after}';
		INSERT INTO memory_facts(id,organization_id,tedi_id,content,fact_type,metadata)
		VALUES ('promise','org-one','personal','I will send the proposal','commitment','{"dueAt":"${due}","personId":"human"}');`);
		expect(
			await listCommitmentChanges(db, after, through, "production"),
		).toEqual([
			expect.objectContaining({
				kind: "memory",
				objectId: "promise",
				state: "overdue",
			}),
		]);
		await engine.exec(
			"UPDATE memory_facts SET archived_at='2026-10-22T08:01:30.000Z'",
		);
		expect(
			await listCommitmentChanges(db, after, through, "production"),
		).toEqual([]);
	});

	it("wakes a tedi for an approval a person resolved, not for a policy decision", async () => {
		const { engine, db } = await fixture();
		await engine.exec(`UPDATE work_items SET accepted_at='${after}';
		INSERT INTO tedi_approval_requests(id,tedi_id,org_id,action_type,description,payload,status,created_at,expires_at,resolved_at,resolved_by)
		VALUES ('by-person','personal','org-one','mcp.tool_call','Send email','{}','approved','${after}','${through}','${due}','human'),
		('by-policy','personal','org-one','mcp.tool_call','Report status','{}','approved','${due}','${through}','${due}','policy');`);
		expect(
			await listCommitmentChanges(db, after, through, "production"),
		).toEqual([
			expect.objectContaining({ kind: "approval", objectId: "by-person" }),
		]);
	});
});

describe("existing follow-up cards", () => {
	it.each(["question", "coordination", "approval", "handoff"])(
		"reuses the newest open %s on the same Work regardless of recipient",
		async (kind) => {
			const { db, sqlite } = legacyD1Fixture();
			sqlite
				.prepare(`INSERT INTO work_interactions(id,org_id,work_item_id,kind,status,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
   VALUES ('existing','org-one','idle',?,'open','Current ask','Next?','tedi','personal','tedi','other-agent','2026-10-22T08:01:59.000Z')`)
				.run(kind);
			const change = {
				key: "idle",
				orgId: "org-one",
				tediId: "personal",
				slug: "personal",
				kind: "work" as const,
				objectId: "idle",
				state: "idle",
				changedAt: through,
			};
			expect(
				await getCommitmentFollowupTarget(db, change, through),
			).toMatchObject({ openInteractionId: "existing" });
			sqlite.exec("UPDATE work_interactions SET status='resolved'");
			expect(
				await getCommitmentFollowupTarget(db, change, through),
			).toMatchObject({ openInteractionId: null });
			sqlite.exec(
				`UPDATE work_interactions SET status='open',expires_at='${after}'`,
			);
			expect(
				await getCommitmentFollowupTarget(db, change, through),
			).toMatchObject({ openInteractionId: null });
			sqlite.exec(
				"UPDATE work_interactions SET expires_at=null,org_id='other-org'",
			);
			expect(
				await getCommitmentFollowupTarget(db, change, through),
			).toMatchObject({ openInteractionId: null });
		},
	);
});
