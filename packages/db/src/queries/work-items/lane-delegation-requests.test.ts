import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	retireStaleLaneDelegationRequests,
	settleLaneDelegationRequests,
} from "./lane-delegation-requests";

const NOW = "2026-11-06T12:00:00.000Z";

async function fixture(answered = false) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org')",
	);
	const member = (...params: unknown[]) =>
		engine.query(
			"INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,role,status) VALUES ($1,'org',$2,$3,$4,'member','active')",
			params,
		);
	for (const user of ["owner", "op-a", "op-b", "op-c"]) {
		await engine.query("INSERT INTO users (id,email) VALUES ($1,$2)", [
			user,
			`${user}@example.test`,
		]);
		await member(`member-${user}`, user, `${user}-sub`, `${user}@example.test`);
	}
	const work = (...params: unknown[]) =>
		engine.query(
			"INSERT INTO work_items (id,org_id,title,disposition,version,metadata,created_at,admission_spec_revision) VALUES ($1,'org',$2,$3,$4,$5,$6,'test')",
			params,
		);
	await work("work", "Fictional task", "accepted", 3, {}, NOW);
	await work("done", "Finished task", "completed", 2, {}, NOW);
	await work("other", "Other task", "accepted", 1, {}, NOW);
	await work("handed", "Hand-delegated task", "accepted", 1, {}, NOW);
	await engine.exec(
		"UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner', executor_type='external_agent', executor_id='codex'",
	);
	await engine.query(
		"INSERT INTO work_item_comments (id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES ('note','org','handed','user','owner',$1,$2)",
		[
			"Looks fine.\nDelegation: codex work-version=1 Rotate only the fictional staging key.",
			NOW,
		],
	);
	const ask = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_interactions
		(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,status,metadata,created_at)
		VALUES ($1,'org',$2,'question',$3,'?','user',$4,'user','owner',$5,$6,$7)`,
			params,
		);
	const lane = (version: number, executor = "codex") => ({
		source: "lane-dispatch-blocker",
		laneBlocker: { kind: "owner_delegation", executor, workVersion: version },
	});
	await ask(
		"old-version",
		"work",
		"A",
		"op-a",
		"open",
		lane(2),
		"2026-11-06T10:00:00.000Z",
	);
	await ask(
		"current",
		"work",
		"B",
		"op-b",
		"open",
		lane(3),
		"2026-11-06T11:00:00.000Z",
	);
	await ask(
		"current-dup",
		"work",
		"B2",
		"op-c",
		"open",
		lane(3),
		"2026-11-06T11:10:00.000Z",
	);
	await ask(
		"hand-delegated",
		"handed",
		"G",
		"op-a",
		"open",
		lane(1),
		"2026-11-06T11:00:00.000Z",
	);
	await ask(
		"finished",
		"done",
		"C",
		"op-a",
		"open",
		lane(2),
		"2026-11-06T11:00:00.000Z",
	);
	await ask(
		"moved-lane",
		"other",
		"D",
		"op-a",
		"open",
		lane(1, "claude-code"),
		"2026-11-06T11:00:00.000Z",
	);
	await ask(
		"kept",
		"other",
		"E",
		"op-a",
		"open",
		lane(1),
		"2026-11-06T11:00:00.000Z",
	);
	await ask(
		"unrelated",
		"done",
		"F",
		"op-a",
		"open",
		{},
		"2026-11-06T11:00:00.000Z",
	);
	if (answered)
		await engine.exec(
			"INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES ('answer','org','current',2,'answer','user','owner','Yes','answer',true,'{}','2026-11-06T11:30:00.000Z')",
		);
	const status = async (id: string) => {
		const {
			rows: [row],
		} = await engine.query<{ status: string }>(
			"SELECT status FROM work_interactions WHERE id=$1",
			[id],
		);
		return row?.status;
	};
	return { engine, status, db };
}

it("keeps one lane permission card per task version, whichever login asks", async () => {
	const { db, status } = await fixture();
	const result = await settleLaneDelegationRequests(db, {
		orgId: "org",
		workItemId: "work",
		workVersion: 3,
		targetType: "user",
		targetId: "owner",
		now: NOW,
	});
	expect(result.retired).toBe(2);
	expect(result.existing?.id).toBe("current");
	expect(await status("old-version")).toBe("cancelled");
	expect(await status("current-dup")).toBe("cancelled");
	expect(await status("current")).toBe("open");
});

it("does not ask again once the same version was answered", async () => {
	const { db } = await fixture(true);
	const result = await settleLaneDelegationRequests(db, {
		orgId: "org",
		workItemId: "work",
		workVersion: 3,
		targetType: "user",
		targetId: "owner",
		now: NOW,
	});
	expect(result.existing?.id).toBe("current");
});

it("retires lane permission cards whose task finished, changed, moved, was already delegated or is asked twice", async () => {
	const { db, status } = await fixture();
	expect(await retireStaleLaneDelegationRequests(db, { now: NOW })).toBe(5);
	expect(await status("current-dup")).toBe("cancelled");
	expect(await status("hand-delegated")).toBe("cancelled");
	expect(await status("old-version")).toBe("cancelled");
	expect(await status("finished")).toBe("cancelled");
	expect(await status("moved-lane")).toBe("cancelled");
	expect(await status("current")).toBe("open");
	expect(await status("kept")).toBe("open");
	expect(await status("unrelated")).toBe("open");
});
