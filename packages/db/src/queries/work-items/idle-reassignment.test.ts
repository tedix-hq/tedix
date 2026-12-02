import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import {
	workItems,
	workAttempts,
	workItemComments,
	workEvents,
} from "../../schema/work-items";
import { workInteractions } from "../../schema/work-factory";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { reassignIdleWork } from "./idle-reassignment";

const now = "2026-11-07T22:00:00.000Z";
function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			workItems,
			workAttempts,
			workItemComments,
			workInteractions,
			workEvents,
		),
	);
	sqlite
		.prepare(
			"INSERT INTO work_items(id,org_id,title,description,created_at,disposition,version,project_id,acceptance_contract,metadata,executor_type,executor_id,dispatch_state) VALUES(?,?,?,?,?,?,?,?,?,?,'external_agent','codex','ready')",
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
				"INSERT INTO work_attempts(id,org_id,work_item_id,attempt_number,runtime_state,outcome,executor_type,executor_id,started_at,heartbeat_at,metadata) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
			)
			.run(
				`attempt-${n}`,
				"org-acme",
				"work",
				n,
				outcome ? "settled" : "running",
				outcome,
				"external_agent",
				"example-agent",
				now,
				now,
				JSON.stringify({ dispatchVersion: version, failureSource: "agent" }),
			);
	return { sqlite, db, input, attempt };
}

it("selects an Auto review despite its non-blocking deadline card, leaving the request open", async () => {
	const { sqlite, db, input } = fixture();
	try {
		sqlite.exec(
			"UPDATE work_items SET executor_id='any-local', review_of_work_item_id='original'",
		);
		sqlite
			.prepare(
				"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata) VALUES('deadline','org-acme','work','question','Deadline','Review deadline','system','deadline-decisions','user','owner',?,?)",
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
	} finally {
		sqlite.close();
	}
});

it("reassigns at the threshold with one visible reason and ignores a lost lease in the failure count", async () => {
	const { sqlite, db, input, attempt } = fixture();
	try {
		attempt(1);
		attempt(2, "expired");
		const result = await reassignIdleWork(db, input);
		expect(result.version).toBe(3);
		expect(result.admissionSpecRevision).not.toBe("legacy");
		expect(result.executorId).toBe("opencode");
		expect(sqlite.prepare("SELECT body FROM work_item_comments").all()).toEqual(
			[
				{
					body: expect.stringContaining(
						"Reassigned from codex to opencode: no codex runner is running",
					),
				},
			],
		);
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
	} finally {
		sqlite.close();
	}
});

it("moves Work whose wording names a tool, and writes the plain reason", async () => {
	const { sqlite, db, input } = fixture();
	try {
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
	} finally {
		sqlite.close();
	}
});

it("lets a runner reporting its tool unavailable move Work past a cancelled Attempt, not an unreachable takeover", async () => {
	const { sqlite, db, input, attempt } = fixture();
	try {
		attempt(1, "cancelled");
		await expect(reassignIdleWork(db, input)).rejects.toThrow();
		const moved = await reassignIdleWork(db, {
			...input,
			reason: "unavailable",
			detail:
				"Codex is out of credits or at its usage limit until about 23:18 UTC",
		});
		expect(moved.executorId).toBe("opencode");
	} finally {
		sqlite.close();
	}
});

it.each(["opencode", "thread-host", "local-review"] as const)(
	"moves Work to the decision model pick %s without waiting, from any-local too",
	async (executor) => {
		const { sqlite, db, input } = fixture();
		try {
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
		} finally {
			sqlite.close();
		}
	},
);

it("reassigns when the last open coordination request expires without changing either request", async () => {
	const { sqlite, db, input } = fixture();
	try {
		const insert = sqlite.prepare(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at,expires_at) VALUES(?,'org-acme','work','coordination','Route work','Choose a runner','user','example-owner',?,?)",
		);
		insert.run("earlier", input.unavailableSince, input.unavailableSince);
		insert.run("latest", input.unavailableSince, now);
		const requests = sqlite.prepare("SELECT * FROM work_interactions").all();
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
		expect(moved.executorId).toBe("opencode");
		expect(sqlite.prepare("SELECT * FROM work_interactions").all()).toEqual(
			requests,
		);
	} finally {
		sqlite.close();
	}
});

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
	try {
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
					"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at) VALUES('ask','org-acme','work','question','Owner input','Need input','user','example-owner',?)",
				)
				.run(now);
		if (reason === "deadline on original")
			sqlite.exec(
				`UPDATE work_interactions SET metadata='{"source":"deadline-decisions"}' WHERE id='ask'`,
			);
		if (reason === "capability")
			sqlite.exec(`UPDATE work_items SET required_capabilities='["browser"]'`);
		if (reason === "authority")
			sqlite.exec(`UPDATE work_items SET required_authorities='["owner"]'`);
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
		await expect(reassignIdleWork(db, input)).rejects.toThrow();
		expect(
			sqlite.prepare("SELECT executor_id AS executor FROM work_items").get()
				?.executor,
		).toBe("codex");
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM work_item_comments").get()?.n,
		).toBe(0);
	} finally {
		sqlite.close();
	}
});
