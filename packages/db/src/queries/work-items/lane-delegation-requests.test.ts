import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import {
	retireStaleLaneDelegationRequests,
	settleLaneDelegationRequests,
} from "./lane-delegation-requests";

const NOW = "2026-11-06T12:00:00.000Z";

function fixture(answered = false) {
	const sqlite = createMigratedSqlite();
	sqlite.exec(
		"INSERT INTO organizations (id,name,slug) VALUES ('org','Org','org')",
	);
	const member = sqlite.prepare(
		"INSERT INTO organization_members (id,organization_id,user_id,descope_user_id,email,role,status) VALUES (?,'org',?,?,?,'member','active')",
	);
	for (const user of ["owner", "op-a", "op-b", "op-c"])
		member.run(`member-${user}`, user, `${user}-sub`, `${user}@example.test`);
	const work = sqlite.prepare(
		"INSERT INTO work_items (id,org_id,title,disposition,version,metadata,created_at,admission_spec_revision) VALUES (?,'org',?,?,?,?,?,'test')",
	);
	work.run("work", "Fictional task", "accepted", 3, "{}", NOW);
	work.run("done", "Finished task", "completed", 2, "{}", NOW);
	work.run("other", "Other task", "accepted", 1, "{}", NOW);
	work.run("handed", "Hand-delegated task", "accepted", 1, "{}", NOW);
	sqlite.exec(
		"UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner', executor_type='external_agent', executor_id='codex'",
	);
	sqlite
		.prepare(
			"INSERT INTO work_item_comments (id,org_id,work_item_id,author_type,author_id,body,created_at) VALUES ('note','org','handed','user','owner',?,?)",
		)
		.run(
			"Looks fine.\nDelegation: codex work-version=1 Rotate only the fictional staging key.",
			NOW,
		);
	const ask = sqlite.prepare(`INSERT INTO work_interactions
		(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,status,metadata,created_at)
		VALUES (?,'org',?,'question',?,'?','user',?,'user','owner',?,?,?)`);
	const lane = (version: number, executor = "codex") =>
		JSON.stringify({
			source: "lane-dispatch-blocker",
			laneBlocker: { kind: "owner_delegation", executor, workVersion: version },
		});
	ask.run(
		"old-version",
		"work",
		"A",
		"op-a",
		"open",
		lane(2),
		"2026-11-06T10:00:00.000Z",
	);
	ask.run(
		"current",
		"work",
		"B",
		"op-b",
		"open",
		lane(3),
		"2026-11-06T11:00:00.000Z",
	);
	ask.run(
		"current-dup",
		"work",
		"B2",
		"op-c",
		"open",
		lane(3),
		"2026-11-06T11:10:00.000Z",
	);
	ask.run(
		"hand-delegated",
		"handed",
		"G",
		"op-a",
		"open",
		lane(1),
		"2026-11-06T11:00:00.000Z",
	);
	ask.run(
		"finished",
		"done",
		"C",
		"op-a",
		"open",
		lane(2),
		"2026-11-06T11:00:00.000Z",
	);
	ask.run(
		"moved-lane",
		"other",
		"D",
		"op-a",
		"open",
		lane(1, "claude-code"),
		"2026-11-06T11:00:00.000Z",
	);
	ask.run(
		"kept",
		"other",
		"E",
		"op-a",
		"open",
		lane(1),
		"2026-11-06T11:00:00.000Z",
	);
	ask.run(
		"unrelated",
		"done",
		"F",
		"op-a",
		"open",
		"{}",
		"2026-11-06T11:00:00.000Z",
	);
	if (answered)
		sqlite.exec(
			"INSERT INTO work_interaction_responses (id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,metadata,responded_at) VALUES ('answer','org','current',2,'answer','user','owner','Yes','answer',1,'{}','2026-11-06T11:30:00.000Z')",
		);
	const status = (id: string) =>
		(
			sqlite
				.prepare("SELECT status FROM work_interactions WHERE id=?")
				.get(id) as { status: string }
		).status;
	return { sqlite, status, db: createDbQueryClient(createD1Facade(sqlite)) };
}

it("keeps one lane permission card per task version, whichever login asks", async () => {
	const { db, status } = fixture();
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
	expect(status("old-version")).toBe("cancelled");
	expect(status("current-dup")).toBe("cancelled");
	expect(status("current")).toBe("open");
});

it("does not ask again once the same version was answered", async () => {
	const { db } = fixture(true);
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
	const { db, status } = fixture();
	expect(await retireStaleLaneDelegationRequests(db, { now: NOW })).toBe(5);
	expect(status("current-dup")).toBe("cancelled");
	expect(status("hand-delegated")).toBe("cancelled");
	expect(status("old-version")).toBe("cancelled");
	expect(status("finished")).toBe("cancelled");
	expect(status("moved-lane")).toBe("cancelled");
	expect(status("current")).toBe("open");
	expect(status("kept")).toBe("open");
	expect(status("unrelated")).toBe("open");
});
