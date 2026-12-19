import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { tediRationaleRecords } from "../schema/rationale-records";
import { tediRuntimeEvents } from "../schema/runtime-event-ledgers";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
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

function fixture(
	...tables: Array<typeof tediRationaleRecords | typeof tediRuntimeEvents>
) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(schemaDdl({ foreignKeys: false }, ...tables));
	return { db: createDbClient(createD1Facade(sqlite)), sqlite };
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
	const { db } = fixture(tediRationaleRecords);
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
	await expect(getRationaleRecordById(db, id)).resolves.toEqual(original);

	await expect(
		completeRationaleRecord(db, id, orgId, completion),
	).resolves.toMatchObject(completion);
	await expect(deleteRationaleRecord(db, id, orgId)).resolves.toBe(true);
	await expect(getRationaleRecordById(db, id)).resolves.toBeUndefined();
});

it("selects the latest non-pending rationale for the requested tedi and category", async () => {
	const { db, sqlite } = fixture(tediRationaleRecords);
	const insert = sqlite.prepare(`INSERT INTO tedi_rationale_records
		(id, tedi_id, org_id, action, rationale, category, outcome_status, created_at)
		VALUES (?, ?, 'org', 'Review', 'Example', ?, ?, ?)`);
	insert.run("old", "tedi", "review", "success", "2026-11-01");
	insert.run("failure", "tedi", "review", "failure", "2026-11-02");
	insert.run("unverified", "tedi", "review", "unverified", "2026-11-03");
	insert.run("pending", "tedi", "review", "pending", "2026-11-04");
	insert.run("other-tedi", "other", "review", "success", "2026-11-04");
	insert.run("other-category", "tedi", "other", "success", "2026-11-04");
	const rows = await getRecentCompletedByCategory(db, "tedi", "review", 2);
	expect(rows.map((row) => row.id)).toEqual(["unverified", "failure"]);
});

it("counts only terminal tool events for the requested organization, tedi, and run", async () => {
	const { db, sqlite } = fixture(tediRuntimeEvents);
	const insert = sqlite.prepare(`INSERT INTO tedi_runtime_events
		(id, organization_id, tedi_id, run_id, kind, payload, runtime_backend, created_at)
		VALUES (?, ?, ?, ?, ?, '{}', 'cloudflare', '2026-01-01')`);
	insert.run("e1", "org-1", "tedi-1", "run-1", "tool.completed");
	insert.run("e2", "org-1", "tedi-1", "run-1", "tool.failed");
	insert.run("e3", "org-1", "tedi-1", "run-1", "run.started");
	insert.run("e4", "org-1", "tedi-1", "run-2", "tool.completed");
	insert.run("e5", "org-2", "tedi-1", "run-1", "tool.completed");
	insert.run("e6", "org-1", "tedi-2", "run-1", "tool.completed");
	await expect(
		countRationaleRunToolEvents(db, {
			tediId: "tedi-1",
			orgId: "org-1",
			runId: "run-1",
		}),
	).resolves.toBe(2);
});

it("returns the original persisted rationale on primary-key replay", async () => {
	const { db } = fixture(tediRationaleRecords);
	const input = { ...rationale, runId: "run-1" };
	const first = await createRationaleRecordIdempotent(db, input);
	expect(first).toMatchObject({
		created: true,
		record: { ...input, outcomeStatus: "pending" },
	});
	await expect(
		createRationaleRecordIdempotent(db, { ...input, rationale: "Replay" }),
	).resolves.toEqual({ created: false, record: first.record });
	await expect(getRationaleRecordById(db, input.id)).resolves.toEqual(
		first.record,
	);
});

it("rejects missing execution links on both create paths", async () => {
	const { db } = fixture(tediRationaleRecords);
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
		getRationaleRecordById(db, rationale.id),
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
		const { db } = fixture(tediRationaleRecords);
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
		await expect(getRationaleRecordById(db, id)).resolves.toMatchObject({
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
