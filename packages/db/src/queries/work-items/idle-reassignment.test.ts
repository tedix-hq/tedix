import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { reassignIdleWork } from "./idle-reassignment";
import { deriveWorkItemReadiness } from "./readiness";

const now = "2026-11-07T22:00:00.000Z";
function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seed Attempts directly; admission is outside this suite.
	sqlite.exec(`DROP TRIGGER work_attempt_admission_insert_guard;
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES
			('m-owner','org-acme','owner','owner','owner@example.test','owner','active'),
			('m-example-owner','org-acme','example-owner','example-owner','example-owner@example.test','owner','active');
		INSERT INTO tedis(id,organization_id,name,slug) VALUES('example-tedi','org-acme','Example','example');`);
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,description,created_at,disposition,version,project_id,acceptance_contract,metadata,executor_type,executor_id,dispatch_state,admission_spec_revision) VALUES(?,?,?,?,?,?,?,?,?,?,'external_agent','codex','ready','test')",
		)
		.run(
			"work",
			"org-acme",
			"Fix widget",
			"Correct widget sizing",
			now,
			"accepted",
			3,
			"project",
			JSON.stringify({ version: 1, doneLooksLike: "Sizing corrected" }),
			JSON.stringify({}),
		);
	const db = createDbQueryClient(createD1Facade(sqlite));
	const input = {
		orgId: "org-acme",
		workItemId: "work",
		expectedVersion: 3,
		executor: "opencode",
		fromExecutor: "codex",
		unavailableSince: "2026-11-07T21:45:00.000Z",
		minimumIdleMinutes: 15,
		reason: "unreachable" as const,
		now,
	};
	const attempt = (n: number, outcome: string | null = "failed", version = 3) =>
		sqlite
			.prepare(
				"INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,runtime_state,outcome,executor_type,executor_id,executor_session_id,started_at,heartbeat_at,finished_at,metadata) VALUES(?,?,?,?,?,?,?,?,'session',?,?,?,?)",
			)
			.run(
				`attempt-${n}`,
				"org-acme",
				"work",
				n,
				outcome ? (outcome === "succeeded" ? "finished" : outcome) : "running",
				outcome,
				"external_agent",
				"example-agent",
				now,
				now,
				outcome ? now : null,
				JSON.stringify({ dispatchVersion: version, failureSource: "agent" }),
			);
	return { sqlite, db, input, attempt };
}

it("selects a detached Auto fix despite its deadline card, leaving the request open", async () => {
	const { sqlite, db, input } = fixture();
	sqlite.exec(
		`UPDATE work_items SET executor_id='any-local', metadata='{"reviewStep":"fix"}'`,
	);
	sqlite
		.prepare(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES('deadline','org-acme','work','question','Deadline','Review deadline','system','tedix','user','owner',?,?)",
		)
		.run(now, JSON.stringify({ source: "deadline-decisions" }));
	const moved = await reassignIdleWork(db, {
		...input,
		fromExecutor: "any-local",
		reason: "chosen",
	});
	expect(moved.executorId).toBe("opencode");
	expect(
		sqlite
			.prepare("SELECT status FROM work_interactions WHERE id='deadline'")
			.get()?.status,
	).toBe("open");
});

it("reassigns at the threshold with one visible reason and ignores a lost lease in the failure count", async () => {
	const { sqlite, db, input, attempt } = fixture();
	attempt(1);
	attempt(2, "expired");
	const result = await reassignIdleWork(db, input);
	expect(result.version).toBe(3);
	expect(result.admissionSpecRevision).not.toBe("legacy");
	expect(result.executorId).toBe("opencode");
	expect(sqlite.prepare("SELECT body FROM work_item_comments").all()).toEqual([
		{
			body: expect.stringContaining(
				"Reassigned from codex to opencode: no codex runner is running",
			),
		},
	]);
	await expect(reassignIdleWork(db, input)).rejects.toThrow();
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM work_item_comments").get()?.n,
	).toBe(1);
	// One `work.item.assigned` ledger row, only for the move that happened.
	expect(
		sqlite
			.prepare(
				"SELECT event_type, json_extract(payload,'$.executor.id') AS executor_id, json_extract(payload,'$.previousExecutor.id') AS previous_id FROM work_events",
			)
			.all(),
	).toEqual([
		{
			event_type: "work.assigned",
			executor_id: "opencode",
			previous_id: "codex",
		},
	]);
	attempt(3);
	attempt(4);
	// The third agent failure on this revision blocks reassignment.
	await expect(
		reassignIdleWork(db, {
			...input,
			executor: "devin",
			fromExecutor: "opencode",
		}),
	).rejects.toThrow();
});

it("moves Work whose wording names a tool, and writes the plain reason", async () => {
	const { sqlite, db, input } = fixture();
	sqlite.exec(
		"UPDATE work_items SET description='Codex found this; complete the OAuth consent check fix'",
	);
	await reassignIdleWork(db, {
		...input,
		reason: "unavailable",
		detail: "Codex is out of credits or at its limit until 21:00 UTC",
	});
	expect(
		sqlite.prepare("SELECT body FROM work_item_comments").get()?.body,
	).toContain(
		"Reassigned from codex to opencode: Codex is out of credits or at its limit until 21:00 UTC",
	);
});

it("lets a runner reporting its tool unavailable move Work past a cancelled Attempt, not an unreachable takeover", async () => {
	const { sqlite, db, input, attempt } = fixture();
	attempt(1, "cancelled");
	await expect(reassignIdleWork(db, input)).rejects.toThrow();
	const moved = await reassignIdleWork(db, {
		...input,
		reason: "unavailable",
		detail:
			"Codex is out of credits or at its usage limit until about 23:18 UTC",
	});
	expect(moved.executorId).toBe("opencode");
});

it.each(["opencode", "t3", "local-review"] as const)(
	"moves Work to the decision model pick %s without waiting, from any-local too",
	async (executor) => {
		const { sqlite, db, input } = fixture();
		sqlite.exec("UPDATE work_items SET executor_id='any-local'");
		// A tedi's status follow-up does not hold the task back.
		sqlite
			.prepare(
				"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at,metadata) VALUES('follow-up','org-acme','work','question','Follow up','Status?','tedi','example-tedi',?,?)",
			)
			.run(now, JSON.stringify({ source: "commitment_followup" }));
		const routingPick = {
			executor,
			model: "provider/model",
			effort: "high",
			decider: "Clef",
			reason: "Fits a routine edit",
		} as const;
		const moved = await reassignIdleWork(db, {
			...input,
			executor,
			fromExecutor: "any-local",
			unavailableSince: now,
			reason: "chosen",
			routingPick,
			detail: "Clef chose OpenCode (82% sure): small routine edits and docs",
		});
		expect(moved.executorId).toBe(executor);
		expect(moved.metadata?.idleReassignment).toMatchObject({
			reason: "chosen",
			version: 3,
			to: executor,
			routingPick,
		});
	},
);

it("reassigns after a coordination request expires even with an open proposal digest", async () => {
	const { sqlite, db, input } = fixture();
	const insert = sqlite.prepare(
		"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at,expires_at) VALUES(?,'org-acme','work','coordination','Route work','Choose a runner','user','example-owner',?,?)",
	);
	insert.run("earlier", input.unavailableSince, input.unavailableSince);
	insert.run("latest", input.unavailableSince, now);
	sqlite
		.prepare(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at,metadata)
			VALUES('digest','org-acme','work','coordination','Work proposals for your decision','Review proposals','system','tedix',?,'{"schema":"tedix.work-proposal-digest.v1"}')`,
		)
		.run(input.unavailableSince);
	const requests = sqlite.prepare("SELECT * FROM work_interactions").all();
	const readiness = (derivedAt: string) =>
		deriveWorkItemReadiness(db, {
			orgId: input.orgId,
			workItemId: input.workItemId,
			derivedAt,
		});
	expect(
		(await readiness("2026-11-07T21:59:59.999Z")).reassignmentWait,
	).toContain(
		`interaction-cancel latest --input '{"expectedRequestVersion":1}'`,
	);
	await expect(
		reassignIdleWork(db, {
			...input,
			now: "2026-11-07T21:59:59.999Z",
			minimumIdleMinutes: 1,
		}),
	).rejects.toThrow();
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM work_item_comments").get()?.n,
	).toBe(0);
	const moved = await reassignIdleWork(db, input);
	expect((await readiness(now)).reassignmentWait).toBeUndefined();
	expect(moved.executorId).toBe("opencode");
	expect(sqlite.prepare("SELECT * FROM work_interactions").all()).toEqual(
		requests,
	);
});

it.each([
	{ kind: "coordination", target: "external_agent", moves: true },
	{ kind: "question", target: "external_agent", moves: true },
	{ kind: "coordination", target: "user", moves: false },
	{ kind: "question", target: "user", moves: false },
])(
	"opencode Work moves to the other lane with an unanswered $kind to $target moves: $moves",
	async ({ kind, target, moves }) => {
		const { sqlite, db, input } = fixture();
		sqlite.exec(`UPDATE work_items SET executor_id='opencode';
			INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('t3','org-acme','t3','Lane','active','api_key','key','user','owner');`);
		sqlite
			.prepare(
				"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES('request','org-acme','work',?,'Route work','Move lane','user','example-owner',?,?,?)",
			)
			.run(
				kind,
				target,
				target === "user" ? "owner" : "t3",
				input.unavailableSince,
			);
		const move = reassignIdleWork(db, {
			...input,
			fromExecutor: "opencode",
			executor: "t3",
			reason: "chosen",
		});
		if (moves) expect((await move).executorId).toBe("t3");
		else await expect(move).rejects.toThrow();
		expect(
			sqlite.prepare("SELECT status FROM work_interactions").get()?.status,
		).toBe("open");
	},
);

it.each([
	"threshold",
	"version",
	"executor",
	"executor type",
	"three failures",
	"live attempt",
	"human wait",
	"deadline on original",
	"deferred",
	"capability",
	"authority",
	"only this tool",
	"harness tag",
	"explicit requirement",
	"held coordinator",
	"future",
	"unaccepted",
	"wrong org",
])("preserves assignment and leaves no receipt for %s", async (reason) => {
	const { sqlite, db, input, attempt } = fixture();
	if (reason === "threshold")
		input.unavailableSince = "2026-11-07T21:46:00.000Z";
	if (reason === "version") input.expectedVersion = 2;
	if (reason === "executor") input.fromExecutor = "devin";
	if (reason === "executor type")
		sqlite.exec("UPDATE work_items SET executor_type='human'");
	if (reason === "wrong org") input.orgId = "other-org";
	if (reason === "three failures") {
		attempt(1);
		attempt(2);
		attempt(3);
	}
	if (reason === "live attempt") attempt(1, null);
	if (reason === "deferred") attempt(1, "cancelled");
	if (reason === "human wait" || reason === "deadline on original")
		sqlite
			.prepare(
				"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at,metadata) VALUES('ask','org-acme','work','question','Owner input','Need input','user','example-owner',?,?)",
			)
			.run(
				now,
				reason === "deadline on original"
					? '{"source":"deadline-decisions"}'
					: "{}",
			);
	// Admission requirements change only with a fresh revision and version.
	const requirement = {
		capability: `required_capabilities='["browser"]'`,
		authority: `required_authorities='["owner"]'`,
	}[reason as string];
	if (requirement) {
		sqlite.exec(
			`UPDATE work_items SET ${requirement}, admission_spec_revision='changed', version=version+1`,
		);
		input.expectedVersion = 4;
	}
	if (reason === "only this tool")
		sqlite.exec(
			`UPDATE work_items SET metadata=json_set(metadata,'$.onlyExecutor',json('true'))`,
		);
	if (reason === "harness tag")
		sqlite.exec(
			`UPDATE work_items SET metadata=json_set(metadata,'$.tags',json('["requires:codex"]'))`,
		);
	if (reason === "explicit requirement")
		sqlite.exec(
			`UPDATE work_items SET metadata=json_set(metadata,'$.requiredExecutor','codex')`,
		);
	if (reason === "held coordinator")
		sqlite.exec("UPDATE work_items SET dispatch_state='held'");
	if (reason === "future")
		sqlite.exec("UPDATE work_items SET start_at='2026-11-08T00:00:00.000Z'");
	if (reason === "unaccepted")
		sqlite.exec("UPDATE work_items SET disposition='proposed'");
	const details: Partial<Record<typeof reason, string>> = {
		threshold: "Assigned executor has not been idle for 15 minutes",
		version: "Work revision changed before reassignment",
		executor: "Work executor changed before reassignment",
		"executor type": "Work is not assigned to an external agent",
		capability: "Target executor lacks required capability browser",
		authority: "Work requires execution authority",
		"only this tool": "Work requires its assigned executor (onlyExecutor)",
		"harness tag": "Work requires its assigned executor (requires: tag)",
		"explicit requirement":
			"Work requires its assigned executor (explicit executor requirement)",
		"held coordinator": "Work dispatch state is held; expected ready",
		unaccepted: "Work is not accepted",
	};
	await expect(reassignIdleWork(db, input)).rejects.toThrow(details[reason]);
	expect(
		sqlite.prepare("SELECT executor_id AS executor FROM work_items").get()
			?.executor,
	).toBe("codex");
	expect(
		sqlite.prepare("SELECT count(*) AS n FROM work_item_comments").get()?.n,
	).toBe(0);
});

it("lets a routing pick move ready any-local Work past settled Attempts, but not a live lease", async () => {
	const { sqlite, db, input, attempt } = fixture();
	sqlite.exec(`UPDATE work_items SET executor_id='any-local'`);
	attempt(1, "succeeded");
	attempt(2, "cancelled");
	const pick = {
		...input,
		fromExecutor: "any-local",
		reason: "chosen" as const,
	};
	expect((await reassignIdleWork(db, pick)).executorId).toBe("opencode");
	sqlite.exec(
		`UPDATE work_items SET executor_id='any-local'; DROP TRIGGER IF EXISTS x;`,
	);
	attempt(3, null);
	await expect(reassignIdleWork(db, pick)).rejects.toThrow(
		/assignment preserved/,
	);
});
