import { createHash } from "node:crypto";
import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import {
	findRationaleRecordsForQuestion,
	listRationaleRecords,
} from "./rationale-records/list";
import {
	anotherPersonsChatSessions,
	closedChatSessions,
	closedHomeRuns,
	EVERYONE_READER,
} from "./rationale-records/readable-by";
import {
	getRationaleRecordById,
	getRecentCompletedByCategory,
} from "./rationale-records/reads";
import { countRationaleRunToolEvents } from "./rationale-records/run-events";
import {
	skillWorkflowDispatchOutcome,
	skillWorkflowToolCallRefs,
} from "./rationale-records/workflow";
import {
	completeRationaleRecord,
	createRationaleRecord,
	createRationaleRecordIdempotent,
	deleteRationaleRecord,
} from "./rationale-records/writes";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations (id, name, slug) VALUES ('owner-org', 'owner-org', 'owner-org'), ('org', 'org', 'org'), ('org-1', 'org-1', 'org-1'), ('org-2', 'org-2', 'org-2');
		INSERT INTO tedis (id,organization_id,name,slug) VALUES
			('tedi','owner-org','Tedi','tedi'), ('other','org','Other','other'),
			('tedi-1','org-1','Tedi one','one'), ('tedi-2','org-1','Tedi two','two');
	`);
	return { db, engine };
}

const rationale = {
	id: "record",
	tediId: "tedi",
	orgId: "owner-org",
	action: "Review",
	rationale: "Check the change",
	category: "review",
	confidence: 0.8,
	evidence: {},
	createdAt: "2026-11-01",
};

it("only completes and deletes within the record's organization", async () => {
	const { db } = await fixture();
	const { id, orgId } = rationale;
	const original = await createRationaleRecord(db, {
		...rationale,
		workItemId: "work-1",
	});
	const completion = {
		outcome: "Reviewed",
		outcomeStatus: "partial" as const,
		completedAt: "2026-11-02",
	};

	await expect(
		completeRationaleRecord(db, id, "other-org", completion),
	).resolves.toBeUndefined();
	await expect(deleteRationaleRecord(db, id, "other-org")).resolves.toBe(false);
	await expect(getRationaleRecordById(db, id, null)).resolves.toEqual(original);

	await expect(
		completeRationaleRecord(db, id, orgId, completion),
	).resolves.toMatchObject(completion);
	await expect(deleteRationaleRecord(db, id, orgId)).resolves.toBe(true);
	await expect(getRationaleRecordById(db, id, null)).resolves.toBeUndefined();
});

it("selects the latest non-pending rationale for the requested tedi and category", async () => {
	const { db, engine } = await fixture();
	const insert = `INSERT INTO tedi_rationale_records
		(id, tedi_id, org_id, action, rationale, category, outcome_status, created_at, work_item_id)
		VALUES ($1, $2, 'org', 'Review', 'Example', $3, $4, $5, 'work-1')`;
	await engine.query(insert, [
		"old",
		"tedi",
		"review",
		"success",
		"2026-11-01",
	]);
	await engine.query(insert, [
		"failure",
		"tedi",
		"review",
		"failure",
		"2026-11-02",
	]);
	await engine.query(insert, [
		"unverified",
		"tedi",
		"review",
		"unverified",
		"2026-11-03",
	]);
	await engine.query(insert, [
		"pending",
		"tedi",
		"review",
		"pending",
		"2026-11-04",
	]);
	await engine.query(insert, [
		"other-tedi",
		"other",
		"review",
		"success",
		"2026-11-04",
	]);
	await engine.query(insert, [
		"other-category",
		"tedi",
		"other",
		"success",
		"2026-11-04",
	]);
	const rows = await getRecentCompletedByCategory(
		db,
		"tedi",
		"review",
		2,
		EVERYONE_READER,
	);
	expect(rows.map((row) => row.id)).toEqual(["unverified", "failure"]);
});

it("counts only terminal tool events for the requested organization, tedi, and run", async () => {
	const { db, engine } = await fixture();
	const insert = `INSERT INTO tedi_runtime_events
		(id, organization_id, tedi_id, run_id, kind, payload, runtime_backend, created_at)
		VALUES ($1, $2, $3, $4, $5, '{}', 'cloudflare', '2026-01-01')`;
	await engine.query(insert, [
		"e1",
		"org-1",
		"tedi-1",
		"run-1",
		"tool.completed",
	]);
	await engine.query(insert, ["e2", "org-1", "tedi-1", "run-1", "tool.failed"]);
	await engine.query(insert, ["e3", "org-1", "tedi-1", "run-1", "run.started"]);
	await engine.query(insert, [
		"e4",
		"org-1",
		"tedi-1",
		"run-2",
		"tool.completed",
	]);
	await engine.query(insert, [
		"e5",
		"org-2",
		"tedi-1",
		"run-1",
		"tool.completed",
	]);
	await engine.query(insert, [
		"e6",
		"org-1",
		"tedi-2",
		"run-1",
		"tool.completed",
	]);
	await expect(
		countRationaleRunToolEvents(db, {
			tediId: "tedi-1",
			orgId: "org-1",
			runId: "run-1",
		}),
	).resolves.toBe(2);
});

it("returns the original persisted rationale on primary-key replay", async () => {
	const { db } = await fixture();
	const input = { ...rationale, runId: "run-1" };
	const first = await createRationaleRecordIdempotent(db, input);
	expect(first).toMatchObject({
		created: true,
		record: { ...input, outcomeStatus: "pending" },
	});
	await expect(
		createRationaleRecordIdempotent(db, { ...input, rationale: "Replay" }),
	).resolves.toEqual({ created: false, record: first.record });
	await expect(getRationaleRecordById(db, input.id, null)).resolves.toEqual(
		first.record,
	);
});

it("rejects missing execution links on both create paths", async () => {
	const { db } = await fixture();
	await expect(createRationaleRecord(db, rationale)).rejects.toThrow(
		/UNLINKED_RATIONALE/,
	);
	await expect(
		createRationaleRecordIdempotent(db, {
			...rationale,
			runId: " ",
			toolCallRefs: [],
		}),
	).rejects.toThrow(/UNLINKED_RATIONALE/);
	await expect(
		getRationaleRecordById(db, rationale.id, null),
	).resolves.toBeUndefined();
});

it.each([
	{ claim: "success", proofRef: undefined, stored: "unverified" },
	{
		claim: "success",
		proofRef: { kind: "run", ref: "run-1" },
		stored: "success",
	},
	{ claim: "failure", proofRef: undefined, stored: "failure" },
] as const)(
	"stores $claim with proof $proofRef as $stored",
	async ({ claim, proofRef, stored }) => {
		const { db } = await fixture();
		const { id, orgId } = rationale;
		await createRationaleRecord(db, {
			...rationale,
			toolCallRefs: ["run-1:step:0:0:home.list_home_runs"],
		});
		await completeRationaleRecord(db, id, orgId, {
			outcome: "Review finished",
			outcomeStatus: claim,
			proofRef,
			completedAt: "2026-11-02",
		});
		await expect(getRationaleRecordById(db, id, null)).resolves.toMatchObject({
			outcomeStatus: stored,
			proofRef: proofRef ?? null,
		});
	},
);

it("projects a failed workflow without claiming success or supplying proof", () => {
	const result = skillWorkflowDispatchOutcome({
		runId: "run-failed",
		status: "failed",
		error: "Fixture failed",
	});
	expect(result).toMatchObject({
		outcome: expect.stringContaining("Fixture failed"),
		outcomeStatus: "failure",
		proofRef: null,
	});
});

it("keeps the earliest replay receipt and orders call numbers numerically", () => {
	const receipt = (
		attempt: number,
		call: number,
		idempotencyKey: string,
		method: string,
	) => ({
		path: `epochs/0/steps/read/1/attempts/${attempt}/calls/main/${call}.json`,
		outcome: "success",
		contentInline: JSON.stringify({
			kind: "workflow_mcp_call",
			status: "succeeded",
			idempotencyKey,
			namespace: "home",
			method,
		}),
	});
	expect(
		skillWorkflowToolCallRefs("run-1", [
			receipt(10, 2, "logical-read", "replayed_read"),
			receipt(2, 10, "logical-list", "list_home_runs"),
			receipt(2, 2, "logical-read", "read_home_run_set"),
		]),
	).toEqual([
		"run-1:step:0:0:home.read_home_run_set",
		"run-1:step:1:0:home.list_home_runs",
	]);
});

it("answers a question only from the organization's own decisions", async () => {
	const { db } = await fixture();
	await createRationaleRecord(db, {
		...rationale,
		id: "desks",
		action: "Chose the oak desks over the walnut ones",
		workItemId: "work-1",
	});
	await createRationaleRecord(db, {
		...rationale,
		id: "foreign",
		orgId: "org",
		tediId: "other",
		action: "Chose steel desks",
		workItemId: "work-2",
	});
	await createRationaleRecord(db, { ...rationale, workItemId: "work-3" });

	const found = await findRationaleRecordsForQuestion(db, {
		orgId: "owner-org",
		question: "Which desk did we choose? (it's \\ & ! | :*)",
		limit: 5,
		reader: EVERYONE_READER,
	});
	expect(found.map((record) => record.id)).toEqual(["desks"]);
});

it("reads a decision from a workspace chat as that workspace is read", async () => {
	const { db, engine } = await fixture();
	await engine.exec(`
		INSERT INTO tedis (id, organization_id, name, slug, scope, owner_user_id) VALUES
			('own', 'owner-org', 'Own', 'own', 'personal', 'ana');
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id) VALUES
			('private-ws', 'owner-org', 'Private', 'private', 'ana', 'user', 'ana'),
			('team-ws', 'owner-org', 'Team', 'org', 'ana', 'user', 'ana'),
			('bens-ws', 'owner-org', 'Ben', 'private', 'ben', 'user', 'ben');
	`);
	const add = (
		id: string,
		origin: string | undefined,
		more: Partial<Parameters<typeof createRationaleRecord>[1]> = {},
	) =>
		createRationaleRecord(db, {
			...rationale,
			id,
			runId: `run-${id}`,
			evidence: origin ? { sourceSessionId: origin } : {},
			...more,
		});
	await add("private", "workspace:private-ws");
	await add("private-task", "workspace:private-ws", { workItemId: "work-1" });
	await add("team", "workspace:team-ws");
	await add("deleted", "workspace:gone-ws");
	await add("direct", "agent:main:chat-0f", { workItemId: "work-1" });
	await add("guest", undefined, { runId: "tedi:guest:turn" });
	await add("unknown", "something-new:1");
	await add("task", "work:1");
	await add("schedule", "agent:main:cron:daily");
	await add("named-schedule", "agent:main:main", { runId: "t:cron:1" });
	await add("reminder", "workspace-reminder:1", { runId: "t:cron:2" });
	await add("personal", "work:1", { tediId: "own" });
	await add("personal-unknown", "something-new:1", { tediId: "own" });
	await add("personal-own-chat", "workspace:private-ws", { tediId: "own" });
	await add("personal-other-chat", "workspace:bens-ws", { tediId: "own" });

	const readBy = async (
		reader: Parameters<typeof listRationaleRecords>[1]["reader"],
	) =>
		(
			await listRationaleRecords(db, { orgId: "owner-org", limit: 50, reader })
		).data
			.map((record) => record.id)
			.sort();
	const everyone = ["named-schedule", "schedule", "task", "team"];
	expect(await readBy(EVERYONE_READER)).toEqual(everyone);
	expect(await readBy({ userIds: ["ben"] })).toEqual(everyone);
	expect(await readBy({ userIds: ["ana"] })).toEqual(
		[
			...everyone,
			"personal",
			"personal-own-chat",
			"personal-unknown",
			"private",
			"private-task",
		].sort(),
	);
	expect(
		await readBy({ userIds: ["ben"], workspaceIds: ["private-ws"] }),
	).toEqual([...everyone, "private", "private-task"].sort());

	await engine.exec(
		"UPDATE os_workspaces SET visibility = 'org' WHERE id = 'private-ws'",
	);
	expect(await readBy({ userIds: ["ben"] })).toContain("private");
	await engine.exec("DELETE FROM os_workspaces WHERE id = 'private-ws'");
	expect(await readBy({ userIds: ["ana"] })).not.toContain("private");
});

it("closes a tedi's saved chats to people who were not in them", async () => {
	const { db, engine } = await fixture();
	const chat = createHash("sha256").update("home-1").digest("hex").slice(0, 32);
	await engine.exec(`
		INSERT INTO os_workspaces (id, organization_id, name, visibility, owner_user_id, created_by_kind, created_by_id) VALUES
			('private-ws', 'owner-org', 'Private', 'private', 'ana', 'user', 'ana'),
			('team-ws', 'owner-org', 'Team', 'org', 'ana', 'user', 'ana');
		INSERT INTO kernel_conversation_grants (id, organization_id, conversation_id, grantee_descope_user_id, access) VALUES
			('grant', 'owner-org', 'home-1', 'ana', 'owner');
	`);
	const conversations = [
		"tedi:workspace:private-ws",
		"tedi:workspace:team-ws",
		`tedi:agent:main:chat-${chat}`,
		"tedi:core-memory-reflection:tedi",
		"tedi:agent:main:work:1",
		null,
	];
	const closedFor = async (userIds: string[]) =>
		[...(await closedChatSessions(db, conversations, { userIds }))].sort();
	expect(await closedFor(["ana"])).toEqual([conversations[3]]);
	expect(await closedFor(["ben"])).toEqual(
		[conversations[0], conversations[2], conversations[3]].sort(),
	);
	// The owner of a personal tedi keeps all of it but another person's chat.
	const ownerReads = async (userIds: string[]) =>
		[
			...(await anotherPersonsChatSessions(
				db,
				[...conversations, "tedi:workspace:gone-ws", "agent:main:chat-0f"],
				{ userIds },
			)),
		].sort();
	expect(await ownerReads(["ana"])).toEqual([]);
	expect(await ownerReads(["ben"])).toEqual(
		[conversations[0], conversations[2]].sort(),
	);
});

it("closes a run that another person's Home chat handed over", async () => {
	const { db, engine } = await fixture();
	await engine.exec(`
		INSERT INTO kernel_conversations (id, organization_id, conversation_id, origin, last_message_at) VALUES
			('c1', 'owner-org', 'home-1', 'human', '2026-01-01'),
			('c2', 'owner-org', 'home-2', 'human', '2026-01-01'),
			('c3', 'owner-org', 'agent-chat', 'agent', '2026-01-01');
		INSERT INTO kernel_conversation_grants (id, organization_id, conversation_id, grantee_descope_user_id, access) VALUES
			('grant', 'owner-org', 'home-1', 'ana', 'owner');
		INSERT INTO kernel_runtime_runs (id, organization_id, conversation_id, child_run_id) VALUES
			('r1', 'owner-org', 'home-1', 'from-home'),
			('r2', 'owner-org', 'home-2', 'from-unowned-home'),
			('r3', 'owner-org', 'agent-chat', 'from-agent');
	`);
	const runs = ["from-home", "from-unowned-home", "from-agent", "schedule"];
	const closed = async (userId: string, owner?: boolean) =>
		[
			...(await closedHomeRuns(
				db,
				"owner-org",
				[...runs, null],
				{ userIds: [userId] },
				owner,
			)),
		].sort();
	expect(await closed("ana")).toEqual(["from-unowned-home"]);
	expect(await closed("ben")).toEqual(["from-home", "from-unowned-home"]);
	expect(await closed("ben", true)).toEqual(["from-home"]);
	expect(await closed("ana", true)).toEqual([]);
});
