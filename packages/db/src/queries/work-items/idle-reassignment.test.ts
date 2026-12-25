import { expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import { reassignIdleWork } from "./idle-reassignment";
import { deriveWorkItemReadiness } from "./readiness";
import { updateWorkItemSpecification } from "./work-item-specification";
import { runnerRecoveryStatements } from "./attempt-settlement-effects";
import { sql } from "drizzle-orm";

const now = "2026-11-07T22:00:00.000Z";
const idleSince = "2026-11-07T21:45:00.000Z";

async function fixture(harness = "codex") {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org-acme','Acme','acme'), ('other-org','Other','other');
		INSERT INTO users (id,email) VALUES ('owner','owner@example.test');
		INSERT INTO projects (id,org_id,key,name,created_at) VALUES ('project','org-acme','P','Project','${now}');
		INSERT INTO organization_members (id,organization_id,descope_user_id,user_id,email,role,status)
		VALUES ('m-owner','org-acme','owner','owner','owner@example.test','owner','active');
		INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('t3','org-acme','t3','Lane','active','api_key','key','user','owner'),
			('example-agent','org-acme','example-agent','Runner','active','api_key','example-key','user','owner');
		INSERT INTO external_agent_sessions
			(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
		VALUES ('session','org-acme','example-agent','${harness}:session','${harness}','1','fixture','fixture','1','verified','${now}','${now}');
		INSERT INTO work_items
			(id,org_id,title,description,created_at,disposition,version,project_id,acceptance_contract,executor_type,executor_id,dispatch_state,admission_spec_revision)
		VALUES ('work','org-acme','Fix widget','Codex found the sizing bug','${now}','accepted',3,'project','{"version":1,"doneLooksLike":"Sizing corrected"}','external_agent','codex','ready','original-spec');
	`);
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
	const attempt = async (
		n: number,
		outcome: string | null = "failed",
		metadata = {},
	) => {
		const admissionId = `admission-${n}`;
		const expiresAt = "2026-11-07T22:05:00.000Z";
		await engine.query(
			`INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
			SELECT $1,org_id,id,version,admission_spec_revision,'external_agent','example-agent','session','${harness}:session','admitted',$2,$3,$2
				FROM work_items WHERE id='work'`,
			[admissionId, now, expiresAt],
		);
		await engine.query(
			`INSERT INTO work_attempts
				(id,admission_id,org_id,work_item_id,attempt_number,runtime_state,outcome,executor_type,executor_id,executor_session_id,external_session_key,started_at,heartbeat_at,finished_at,expires_at,metadata)
			VALUES ($1,$2,'org-acme','work',$3,$4,$5,'external_agent','example-agent','session','${harness}:session',$6,$6,$7,$8,$9)`,
			[
				`attempt-${n}`,
				admissionId,
				n,
				outcome === "succeeded" ? "finished" : (outcome ?? "running"),
				outcome,
				now,
				outcome ? now : null,
				expiresAt,
				{ dispatchVersion: 3, failureSource: "agent", ...metadata },
			],
		);
	};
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
		engine.query(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at,metadata)
			VALUES($1,'org-acme','work',$2,'Route work','Choose a runner','system','tedix',$3,$4,$5,$6,$7)`,
			[
				id,
				kind,
				target,
				target === "user" ? "owner" : target === "external_agent" ? "t3" : null,
				idleSince,
				expiresAt,
				metadata,
			],
		);
	return { engine, db, input, attempt, request };
}

async function capabilityHandoff(harness = "codex") {
	const f = await fixture(harness);
	await f.engine.exec(`
		UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner',
			metadata='{"runBlock":{"kind":"capability","version":3,"reroute":false,"interactionId":"old","detail":"Waiting for an executor with missing checkout"}}';
		INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
		VALUES ('old','org-acme','work','handoff','Review a Work blocker','Waiting for an executor with missing checkout. Review routing or arrange access before another run.','system','tedix','external_agent','t3','${now}','{"source":"work-run-block"}');
	`);
	return f;
}

it.each([
	["owner", "user", { startAt: null }, "cancelled"],
	[
		"owner",
		"user",
		{ executorReference: { type: "external_agent" as const, id: "opencode" } },
		"cancelled",
	],
	["other-admin", "user", { startAt: null }, "cancelled"],
	["owner", "tedi", { startAt: null }, "cancelled"],
	// The request stays open for its reader, but no longer holds the Work.
	["owner", "user", { description: "Grant is in place" }, "open"],
	["owner", "user", { priority: "high" as const }, "open"],
])(
	"releases a capability wait when %s edits %s-owned Work %j",
	async (actorId, ownerType, edit, status) => {
		const { db, engine, input } = await capabilityHandoff();
		await engine.query(
			"UPDATE work_items SET accountable_owner_type=$1, work_class='maintenance', purpose_exception_expires_at='2027-01-01T00:00:00.000Z'",
			[ownerType],
		);
		const read = () =>
			deriveWorkItemReadiness(db, { ...input, derivedAt: now });
		expect(await read()).toMatchObject({
			ready: false,
			reasons: [{ detail: expect.stringContaining("missing checkout") }],
		});
		await updateWorkItemSpecification(db, {
			orgId: input.orgId,
			workItemId: input.workItemId,
			actor: { type: "user", id: actorId },
			...edit,
		});
		const after = await read();
		expect(after.ready).toBe(true);
		// Nothing left over stops the runner from choosing a tool either.
		expect(after.reassignmentWait).toBeUndefined();
		expect(
			(
				await engine.query(
					"SELECT status FROM work_interactions WHERE id='old'",
				)
			).rows[0],
		).toEqual({ status });
	},
);

it.each([
	["missing source checkout", "codex", "cancelled"],
	["codex expired sign-in", "codex", "cancelled"],
	["newer credential store version", "codex", "cancelled"],
	["runner:missing-checkout", "codex", "cancelled"],
	["claude sign-in expired", "claude-code", "cancelled"],
	["claude sign-in expired", "codex", "open"],
	["gmail expired sign-in", "codex", "open"],
])("checks recovery of %s on %s", async (capability, harness, status) => {
	const { db, engine, attempt } = await capabilityHandoff(harness);
	await attempt(1, "cancelled", {
		laneResult: {
			outcome: "blocked",
			blocked: { kind: "capability", capability },
		},
	});
	const recover = async (key: string, startedAt: string) => {
		const [first, ...rest] = runnerRecoveryStatements(
			db,
			{
				orgId: "org-acme",
				executorId: "example-agent",
				externalSessionKey: key,
				startedAt,
			},
			"2026-11-08T01:00:00.000Z",
			sql`true`,
		);
		await db.batch([first!, ...rest]);
		return (
			await engine.query("SELECT status FROM work_interactions WHERE id='old'")
		).rows[0];
	};
	const later = "2026-11-08T00:00:00.000Z";
	expect(await recover(`${harness}:next`, now)).toEqual({ status: "open" });
	expect(await recover("t3:next", later)).toEqual({ status: "open" });
	expect(await recover(`${harness}:next`, later)).toEqual({ status });
});

it("moves at the idle threshold, keeps the failure tally, and records only the successful move", async () => {
	const { engine, db, input, attempt } = await fixture();
	await attempt(1);
	await attempt(2);
	await attempt(3, "expired");
	const moved = await reassignIdleWork(db, input);
	expect(moved).toMatchObject({ version: 3, executorId: "opencode" });
	expect(moved.admissionSpecRevision).not.toBe("original-spec");

	await attempt(4);
	await expect(
		reassignIdleWork(db, {
			...input,
			fromExecutor: "opencode",
			executor: "t3",
		}),
	).rejects.toThrow(/assignment preserved/);
	expect(
		(await engine.query("SELECT executor_id FROM work_items")).rows[0],
	).toEqual({
		executor_id: "opencode",
	});
	expect(
		(await engine.query("SELECT body FROM work_item_comments")).rows,
	).toEqual([{ body: expect.stringContaining("no codex runner is running") }]);
	expect(
		(
			await engine.query(`SELECT event_type,
			(payload #>> '{executor,id}') AS executor_id,
			(payload #>> '{previousExecutor,id}') AS previous_id FROM work_events`)
		).rows,
	).toEqual([
		{
			event_type: "work.assigned",
			executor_id: "opencode",
			previous_id: "codex",
		},
	]);
});

it("lets a runner reporting unavailability move past a cancelled Attempt, but blocks an unreachable takeover", async () => {
	const { engine, db, input, attempt } = await fixture();
	await attempt(1, "cancelled");
	await expect(reassignIdleWork(db, input)).rejects.toThrow(
		/assignment preserved/,
	);
	const detail = "Codex is out of credits until 23:18 UTC";
	await reassignIdleWork(db, { ...input, reason: "unavailable", detail });
	expect(
		(await engine.query("SELECT body FROM work_item_comments")).rows,
	).toEqual([{ body: expect.stringContaining(detail) }]);
});

it("routes any-local Work immediately past settled Attempts and a status follow-up, but respects a live lease", async () => {
	const { engine, db, input, attempt, request } = await fixture();
	await engine.exec("UPDATE work_items SET executor_id='any-local'");
	await attempt(1, "succeeded");
	await attempt(2, "cancelled");
	await request("follow-up", { metadata: { source: "commitment_followup" } });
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
	await attempt(3, null);
	for (const reason of ["chosen", "unreachable"] as const) {
		await expect(
			reassignIdleWork(db, { ...input, fromExecutor: "t3", reason }),
		).rejects.toThrow(/assignment preserved/);
	}
});

it("ignores a deadline card only for the detached Auto fix and leaves it open", async () => {
	const { engine, db, input, request } = await fixture();
	await request("deadline", {
		target: "user",
		metadata: { source: "deadline-decisions" },
	});
	const pick = { ...input, reason: "chosen" as const };
	await expect(reassignIdleWork(db, pick)).rejects.toThrow(
		/assignment preserved/,
	);
	await engine.exec(
		`UPDATE work_items SET executor_id='any-local', metadata='{"reviewStep":"fix"}'`,
	);
	await reassignIdleWork(db, { ...pick, fromExecutor: "any-local" });
	expect(
		(await engine.query("SELECT status FROM work_interactions")).rows[0],
	).toEqual({
		status: "open",
	});
});

it("identifies the live coordination request and reassigns when it expires despite an open proposal digest", async () => {
	const { db, engine, input, request } = await fixture();
	await engine.exec(
		"UPDATE work_items SET accountable_owner_type='user', accountable_owner_id='owner'",
	);
	const beforeExpiry = "2026-11-07T21:59:59.999Z";
	await request("earlier", { kind: "coordination", expiresAt: idleSince });
	await request("latest", { kind: "coordination", expiresAt: now });
	await request("digest", {
		kind: "coordination",
		metadata: { schema: "tedix.work-proposal-digest.v1" },
	});
	const readiness = await deriveWorkItemReadiness(db, {
		orgId: input.orgId,
		workItemId: input.workItemId,
		derivedAt: beforeExpiry,
	});
	expect(readiness.reassignmentWait).toContain("interaction-cancel latest");
	expect(readiness.reasons).toEqual([]);
	expect(readiness.ready).toBe(true);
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
		const { engine, db, input, request } = await fixture();
		const pick = { ...input, executor: "t3", reason: "chosen" as const };
		await request("runner", { kind, target: "external_agent" });
		await reassignIdleWork(db, pick);
		await request("person", { kind, target: "user" });
		await expect(
			reassignIdleWork(db, {
				...pick,
				fromExecutor: "t3",
				executor: "opencode",
			}),
		).rejects.toThrow(/assignment preserved/);
		expect(
			(await engine.query("SELECT status FROM work_interactions")).rows,
		).toEqual([{ status: "open" }, { status: "open" }]);
	},
);

it.each<{
	name: string;
	overrides?: Partial<Awaited<ReturnType<typeof fixture>>["input"]>;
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
		const { engine, db, input } = await fixture();
		if (workFields) await engine.exec(`UPDATE work_items SET ${workFields}`);
		await expect(
			reassignIdleWork(db, { ...input, ...overrides }),
		).rejects.toMatchObject({ code });
		expect(
			(await engine.query("SELECT executor_id FROM work_items")).rows[0],
		).toEqual({
			executor_id: "codex",
		});
	},
);
