import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { reassignIdleWork } from "./idle-reassignment";
import { deriveWorkItemReadiness } from "./readiness";

const now = "2026-11-07T22:00:00.000Z";
const idleSince = "2026-11-07T21:45:00.000Z";

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seed Attempts directly; admission is outside this suite.
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status)
			VALUES('m-owner','org-acme','owner','owner','owner@example.test','owner','active');
		INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES('t3','org-acme','t3','Lane','active','api_key','key','user','owner');`);
	sqlite
		.prepare(`INSERT INTO work_items(id,org_id,title,description,created_at,disposition,version,project_id,acceptance_contract,metadata,executor_type,executor_id,dispatch_state,admission_spec_revision)
		VALUES('work','org-acme','Fix widget','Codex found the sizing bug',?,'accepted',3,'project','{"version":1,"doneLooksLike":"Sizing corrected"}','{}','external_agent','codex','ready','original-spec')`)
		.run(now);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const input = {
		orgId: "org-acme",
		workItemId: "work",
		expectedVersion: 3,
		executor: "opencode",
		fromExecutor: "codex",
		unavailableSince: idleSince,
		minimumIdleMinutes: 15,
		reason: "unreachable" as const,
		now,
	};
	const attempt = (n: number, outcome: string | null = "failed") =>
		sqlite
			.prepare(`INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,runtime_state,outcome,executor_type,executor_id,executor_session_id,started_at,heartbeat_at,finished_at,metadata)
			VALUES(?,'org-acme','work',?,?,?,'external_agent','example-agent','session',?,?,?,'{"dispatchVersion":3,"failureSource":"agent"}')`)
			.run(
				`attempt-${n}`,
				n,
				outcome === "succeeded" ? "finished" : (outcome ?? "running"),
				outcome,
				now,
				now,
				outcome ? now : null,
			);
	const request = (
		id: string,
		{
			kind = "question",
			target = null,
			expiresAt = null,
			metadata = {},
		}: {
			kind?: "question" | "coordination";
			target?: "user" | "external_agent" | null;
			expiresAt?: string | null;
			metadata?: Record<string, string>;
		} = {},
	) =>
		sqlite
			.prepare(`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at,metadata)
			VALUES(?,'org-acme','work',?,'Route work','Choose a runner','system','tedix',?,?,?,?,?)`)
			.run(
				id,
				kind,
				target,
				target === "user" ? "owner" : target === "external_agent" ? "t3" : null,
				idleSince,
				expiresAt,
				JSON.stringify(metadata),
			);
	return { sqlite, db, input, attempt, request };
}

it("moves at the idle threshold, keeps the failure tally, and records only the successful move", async () => {
	const { sqlite, db, input, attempt } = fixture();
	attempt(1);
	attempt(2);
	attempt(3, "expired");
	const moved = await reassignIdleWork(db, input);
	expect(moved).toMatchObject({ version: 3, executorId: "opencode" });
	expect(moved.admissionSpecRevision).not.toBe("original-spec");

	attempt(4);
	await expect(
		reassignIdleWork(db, {
			...input,
			fromExecutor: "opencode",
			executor: "t3",
		}),
	).rejects.toThrow(/assignment preserved/);
	expect(sqlite.prepare("SELECT executor_id FROM work_items").get()).toEqual({
		executor_id: "opencode",
	});
	expect(sqlite.prepare("SELECT body FROM work_item_comments").all()).toEqual([
		{ body: expect.stringContaining("no codex runner is running") },
	]);
	expect(
		sqlite
			.prepare(`SELECT event_type,
			json_extract(payload,'$.executor.id') AS executor_id,
			json_extract(payload,'$.previousExecutor.id') AS previous_id FROM work_events`)
			.all(),
	).toEqual([
		{
			event_type: "work.assigned",
			executor_id: "opencode",
			previous_id: "codex",
		},
	]);
});

it("lets a runner reporting unavailability move past a cancelled Attempt, but blocks an unreachable takeover", async () => {
	const { sqlite, db, input, attempt } = fixture();
	attempt(1, "cancelled");
	await expect(reassignIdleWork(db, input)).rejects.toThrow(
		/assignment preserved/,
	);
	const detail = "Codex is out of credits until 23:18 UTC";
	await reassignIdleWork(db, { ...input, reason: "unavailable", detail });
	expect(sqlite.prepare("SELECT body FROM work_item_comments").all()).toEqual([
		{ body: expect.stringContaining(detail) },
	]);
});

it("routes any-local Work immediately past settled Attempts and a status follow-up, but respects a live lease", async () => {
	const { sqlite, db, input, attempt, request } = fixture();
	sqlite.exec("UPDATE work_items SET executor_id='any-local'");
	attempt(1, "succeeded");
	attempt(2, "cancelled");
	request("follow-up", { metadata: { source: "commitment_followup" } });
	const routingPick = {
		executor: "t3",
		model: "provider/model",
		effort: "high",
		decider: "Clef",
		reason: "Fits a routine edit",
	} as const;
	const pick = {
		...input,
		executor: routingPick.executor,
		fromExecutor: "any-local",
		unavailableSince: now,
		reason: "chosen" as const,
		routingPick,
	};
	const moved = await reassignIdleWork(db, pick);
	expect(moved.executorId).toBe("t3");
	expect(moved.metadata?.idleReassignment).toMatchObject({ routingPick });
	attempt(3, null);
	for (const reason of ["chosen", "unreachable"] as const) {
		await expect(
			reassignIdleWork(db, { ...input, fromExecutor: "t3", reason }),
		).rejects.toThrow(/assignment preserved/);
	}
});

it("ignores a deadline card only for the detached Auto fix and leaves it open", async () => {
	const { sqlite, db, input, request } = fixture();
	request("deadline", {
		target: "user",
		metadata: { source: "deadline-decisions" },
	});
	const pick = { ...input, reason: "chosen" as const };
	await expect(reassignIdleWork(db, pick)).rejects.toThrow(
		/assignment preserved/,
	);
	sqlite.exec(
		`UPDATE work_items SET executor_id='any-local', metadata='{"reviewStep":"fix"}'`,
	);
	await reassignIdleWork(db, { ...pick, fromExecutor: "any-local" });
	expect(sqlite.prepare("SELECT status FROM work_interactions").get()).toEqual({
		status: "open",
	});
});

it("identifies the live coordination request and reassigns when it expires despite an open proposal digest", async () => {
	const { db, input, request } = fixture();
	const beforeExpiry = "2026-11-07T21:59:59.999Z";
	request("earlier", { kind: "coordination", expiresAt: idleSince });
	request("latest", { kind: "coordination", expiresAt: now });
	request("digest", {
		kind: "coordination",
		metadata: { schema: "tedix.work-proposal-digest.v1" },
	});
	const readiness = await deriveWorkItemReadiness(db, {
		orgId: input.orgId,
		workItemId: input.workItemId,
		derivedAt: beforeExpiry,
	});
	expect(readiness.reassignmentWait).toContain("interaction-cancel latest");
	await expect(
		reassignIdleWork(db, {
			...input,
			now: beforeExpiry,
			minimumIdleMinutes: 1,
		}),
	).rejects.toThrow(/assignment preserved/);
	await reassignIdleWork(db, input);
});

it.each(["coordination", "question"] as const)(
	"ignores an open %s to a runner while still waiting for a person",
	async (kind) => {
		const { sqlite, db, input, request } = fixture();
		const pick = { ...input, executor: "t3", reason: "chosen" as const };
		request("runner", { kind, target: "external_agent" });
		await reassignIdleWork(db, pick);
		request("person", { kind, target: "user" });
		await expect(
			reassignIdleWork(db, {
				...pick,
				fromExecutor: "t3",
				executor: "opencode",
			}),
		).rejects.toThrow(/assignment preserved/);
		expect(
			sqlite.prepare("SELECT status FROM work_interactions").all(),
		).toEqual([{ status: "open" }, { status: "open" }]);
	},
);

it.each<{
	name: string;
	overrides?: Partial<ReturnType<typeof fixture>["input"]>;
	workFields?: string;
	code?: "NOT_FOUND";
}>([
	{ name: "short idle window", overrides: { minimumIdleMinutes: 16 } },
	{ name: "stale version", overrides: { expectedVersion: 2 } },
	{ name: "stale executor", overrides: { fromExecutor: "t3" } },
	{
		name: "wrong organization",
		overrides: { orgId: "other-org" },
		code: "NOT_FOUND",
	},
	{ name: "human assignment", workFields: "executor_type='human'" },
	{
		name: "missing capability",
		workFields: `required_capabilities='["browser"]', admission_spec_revision='changed', version=4`,
		overrides: { expectedVersion: 4 },
	},
	{
		name: "required authority",
		workFields: `required_authorities='["owner"]', admission_spec_revision='changed', version=4`,
		overrides: { expectedVersion: 4 },
	},
	{ name: "pinned executor", workFields: `metadata='{"onlyExecutor":true}'` },
	{
		name: "stored harness tag",
		workFields: `metadata='{"tags":["requires:codex"]}'`,
	},
	{
		name: "stored executor requirement",
		workFields: `metadata='{"requiredExecutor":"codex"}'`,
	},
	{ name: "held dispatch", workFields: "dispatch_state='held'" },
	{ name: "future start", workFields: "start_at='2026-11-08T00:00:00.000Z'" },
	{ name: "unaccepted work", workFields: "disposition='proposed'" },
])(
	"preserves assignment for $name",
	async ({ overrides, workFields, code = "NOT_READY" }) => {
		const { sqlite, db, input } = fixture();
		if (workFields) sqlite.exec(`UPDATE work_items SET ${workFields}`);
		await expect(
			reassignIdleWork(db, { ...input, ...overrides }),
		).rejects.toMatchObject({ code });
		expect(sqlite.prepare("SELECT executor_id FROM work_items").get()).toEqual({
			executor_id: "codex",
		});
	},
);
