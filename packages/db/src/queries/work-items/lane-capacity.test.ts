import { getAdmittedTaskContract } from "./task-contract";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-items";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { createChildWorkItem } from "./child-delegation";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listReadyWork } from "./scheduler";
import { deriveWorkItemReadiness } from "./readiness";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { installCoreChangeSink } from "../../core-store/work-change";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { type PreviewWorkAdmissionParams } from "./admissions";
import {
	evaluateAndRecordWorkAdmission,
	previewWorkAdmission,
} from "./admission-record";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import type { LaneExecutionPolicy } from "@tedix/api-contract/schemas/lane-execution";
import { grantLaneAttempt } from "./lane-attempt-grants";

const now = "2026-08-20T01:00:00.000Z";
const taskContract = {
	version: 2 as const,
	goal: "Verify the result",
	successCriterion: [{ path: ["valid"], equals: true }],
	budget: { maxTokens: 1000, maxCostUsd: 1 },
	remainingDepth: 1,
	errorAllowance: 1,
	returnFormat: {
		type: "object" as const,
		properties: { valid: { type: "boolean" as const } },
		required: ["valid"],
		additionalProperties: false as const,
	},
	deadline: "2026-08-20T01:02:00.000Z",
};
const taskResult = {
	output: { valid: true },
	usage: { tokens: 1, costUsd: 0.00001 },
	errors: 0,
};
// Build the full migrated template before timing admission, then clone it per test.
createMigratedSqlite().close();
function fixture() {
	const sqlite = createMigratedSqlite();
	sqlite.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Example','example');
		INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org','Executor','executor');
		INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES
		('shared','org','lanes','capacity',20,'${now}'),
		('makers','org','makers','capacity',18,'${now}'),
		('executor','org','executor','capacity',20,'${now}');
		INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('org-budget','org','organization','org',200,10,'USD','${now}');
	`);
	const db = createDbQueryClient(
		createD1Facade(sqlite, { maxBoundParams: 100 }),
	);
	const insertWork =
		sqlite.prepare(`INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,metadata,delegation_depth,max_attempts,created_at,risk_level)
		VALUES(?,'org',?,'accepted','hygiene','2026-09-01T00:00:00.000Z','revision',?,?,?,'2026-08-20T00:00:00.000Z',?)`);
	const insertRequirement = sqlite.prepare(
		`INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org',?,?,1,?,?)`,
	);
	const insertBudget = sqlite.prepare(
		`INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES(?,'org','work_item',?,100,10,'USD',?)`,
	);
	function seed(
		id: string,
		role: LaneExecutionPolicy["role"] = "maker",
		change: Partial<LaneExecutionPolicy> = {},
		riskLevel = "low",
	) {
		const policy: LaneExecutionPolicy = {
			version: 1,
			role,
			sharedResourceKeys: ["lanes"],
			makerResourceKey: "makers",
			reservedSlots: 2,
			budgetEnvelopeIds: ["org-budget", `budget-${id}`],
			maxAttempts: 3,
			maxDelegationDepth: 2,
			delegationDepth: 0,
			executors: [
				{
					id: "worker",
					kind: "tedi",
					principalType: "tedi",
					principalId: "tedi",
					resourceKey: "executor",
					costMicros: 10,
					capabilities: [],
				},
			],
			...change,
		};
		const { delegationDepth, maxAttempts, ...persistedPolicy } = policy;
		insertWork.run(
			id,
			id,
			JSON.stringify({ laneExecution: persistedPolicy }),
			delegationDepth,
			maxAttempts,
			riskLevel,
		);
		for (const resource of [
			"lanes",
			"executor",
			...(role === "maker" ? ["makers"] : []),
		])
			insertRequirement.run(id, resource, now, now);
		insertBudget.run(`budget-${id}`, id, now);
		return policy;
	}
	async function admit(id: string, suffix = "") {
		return evaluateAndRecordWorkAdmission(db, {
			id: `admit-${id}${suffix}`,
			orgId: "org",
			workItemId: id,
			expectedWorkItemVersion: 1,
			expectedAdmissionSpecRevision: "revision",
			executorType: "tedi",
			executorId: "tedi",
			leaseTtlMs: 60_000,
			now,
		});
	}
	async function start(id: string, suffix = "") {
		const admission = await admit(id, suffix);
		return startWorkItemAttempt(db, {
			priceRunnerSample: async () => null,
			orgId: "org",
			workItemId: id,
			admissionId: admission.id,
			executor: { type: "tedi", id: "tedi" },
			expiresAt: admission.expiresAt,
			startedAt: now,
		});
	}
	function link(child: string, parent: string) {
		sqlite
			.prepare("UPDATE work_items SET parent_work_item_id=? WHERE id=?")
			.run(parent, child);
	}
	function setPolicy(id: string, policy: LaneExecutionPolicy | undefined) {
		sqlite
			.prepare(
				"UPDATE work_items SET metadata=?,delegation_depth=?,max_attempts=? WHERE id=?",
			)
			.run(
				JSON.stringify(
					policy
						? {
								laneExecution: Object.fromEntries(
									Object.entries(policy).filter(
										([key]) =>
											key !== "delegationDepth" && key !== "maxAttempts",
									),
								),
							}
						: {},
				),
				policy?.delegationDepth ?? null,
				policy?.maxAttempts ?? null,
				id,
			);
	}
	function preview(
		id: string,
		change: Partial<PreviewWorkAdmissionParams> = {},
	) {
		return previewWorkAdmission(db, {
			orgId: "org",
			workItemId: id,
			expectedWorkItemVersion: 1,
			expectedAdmissionSpecRevision: "revision",
			executorType: "tedi",
			executorId: "tedi",
			now,
			...change,
		});
	}
	return { sqlite, db, seed, admit, start, link, setPolicy, preview };
}

describe("shared lane admission on migrated D1", () => {
	it.each(["ready", "budget", "resources", "depth"])(
		"previews %s without recording admission, reservations or an Attempt",
		async (mode) => {
			const f = fixture();
			const policy = f.seed("one");
			if (mode === "budget")
				f.sqlite.exec(
					"UPDATE work_budget_envelopes SET limit_micros=10,version=version+1 WHERE id='org-budget'",
				);
			if (mode === "resources")
				f.sqlite.exec(
					"UPDATE work_resource_pools SET capacity=1,version=version+1 WHERE id='executor'",
				);
			if (mode === "budget" || mode === "resources") {
				f.seed("competing");
				expect((await f.admit("competing")).decision).toBe("admitted");
			}
			if (mode === "depth") {
				policy.delegationDepth = 1;
				f.setPolicy("one", policy);
			}
			const tables = [
				"work_admissions",
				"work_resource_reservations",
				"work_budget_reservations",
				"work_attempts",
			];
			const counts = () =>
				tables.map((table) =>
					f.sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get(),
				);
			const before = counts();
			const result = await f.preview("one");
			expect(result.rejection?.code).toBe(
				mode === "ready"
					? undefined
					: mode === "depth"
						? "evaluation_required"
						: mode === "budget"
							? "budget_blocked"
							: "resource_blocked",
			);
			expect(counts()).toEqual(before);
			if (mode === "ready") {
				f.sqlite.exec(
					"UPDATE work_budget_envelopes SET limit_micros=10,version=version+1 WHERE id='org-budget'",
				);
				f.seed("competing");
				expect((await f.admit("competing")).decision).toBe("admitted");
				expect((await f.admit("one")).rejectionCode).toBe("budget_blocked");
			}
		},
	);

	it("requires an active exact external principal and session for previews", async () => {
		const f = fixture();
		f.seed("one");
		f.setPolicy("one", undefined);
		f.sqlite
			.exec(`INSERT INTO external_agent_principals(id,organization_id,key,display_name,status,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('agent','org','agent','Agent','active','owner_user','owner','user','owner');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,status,started_at,last_seen_at) VALUES('session','org','agent','codex:session','codex','fixture','fixture','fixture','fixture','explicit','active','${now}','${now}');`);
		const actor = {
			executorType: "external_agent" as const,
			executorId: "agent",
			executorSessionId: "session",
			externalSessionKey: "codex:session",
		};
		expect((await f.preview("one", actor)).rejection).toBeUndefined();
		await expect(
			f.preview("one", { ...actor, externalSessionKey: "other" }),
		).rejects.toThrow("session fence");
		await expect(
			f.preview("one", { ...actor, executorSessionId: undefined }),
		).rejects.toThrow("exact session key");
		f.sqlite.exec(
			`UPDATE external_agent_sessions SET status='ended',ended_at='${now}' WHERE id='session'`,
		);
		await expect(f.preview("one", actor)).rejects.toThrow("session fence");
		f.sqlite.exec(
			"UPDATE external_agent_principals SET status='suspended' WHERE id='agent'",
		);
		await expect(f.preview("one", actor)).rejects.toThrow("not active");
	});

	it.each([
		"omitted",
		"invalid",
		"reset_depth",
		"raised_depth",
		"raised_attempts",
		"shared_resource",
		"maker_resource",
		"reserved_slots",
		"budget",
	])("rejects a governed child that weakens %s", async (mode) => {
		const f = fixture();
		f.seed("parent", "closure", { budgetEnvelopeIds: ["org-budget"] });
		const child = f.seed("child", "verification", { delegationDepth: 1 });
		f.link("child", "parent");
		if (mode === "reset_depth") child.delegationDepth = 0;
		if (mode === "raised_depth") child.maxDelegationDepth = 3;
		if (mode === "raised_attempts") child.maxAttempts = 4;
		if (mode === "shared_resource") child.sharedResourceKeys = ["replacement"];
		if (mode === "maker_resource") child.makerResourceKey = "replacement";
		if (mode === "reserved_slots") child.reservedSlots = 1;
		if (mode === "budget") child.budgetEnvelopeIds = ["budget-child"];
		f.setPolicy("child", mode === "omitted" ? undefined : child);
		if (mode === "invalid")
			f.sqlite.exec(
				"UPDATE work_items SET metadata='{\"laneExecution\":{}}' WHERE id='child'",
			);
		const result = await f.admit("child");
		expect(result.decision).toBe("rejected");
		expect(result.rejectionCode).toBe("evaluation_required");
		expect(
			f.sqlite
				.prepare("SELECT COUNT(*) AS count FROM work_budget_reservations")
				.get(),
		).toEqual({ count: 0 });
	});

	it("keeps verification eligible under the same case budget and enforces its shared ceiling", async () => {
		const f = fixture();
		f.sqlite
			.exec(`INSERT INTO work_cases(id,org_id,title,kind,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES('case','org','Task','delivery','tedi','tedi','${now}','${now}');
		INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('task-budget','org','case','case',20,10,'USD','${now}');`);
		f.seed("parent", "closure", { budgetEnvelopeIds: ["task-budget"] });
		for (const [id, role] of [
			["implement", "maker"],
			["verify", "verification"],
			["overflow", "verification"],
		] as const) {
			f.seed(id, role, {
				delegationDepth: 1,
				maxAttempts: 2,
				budgetEnvelopeIds: ["task-budget"],
			});
			f.link(id, "parent");
		}
		for (const id of ["parent", "implement", "verify", "overflow"])
			f.sqlite
				.prepare(
					"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES(?,'org','case',?,?)",
				)
				.run(`case-${id}`, id, now);
		expect((await f.admit("implement")).decision).toBe("admitted");
		expect((await f.admit("verify")).decision).toBe("admitted");
		expect((await f.admit("overflow")).decision).toBe("rejected");
		expect(
			f.sqlite
				.prepare(
					"SELECT SUM(amount_micros) AS reserved FROM work_budget_reservations WHERE envelope_id='task-budget'",
				)
				.get(),
		).toEqual({ reserved: 20 });
	});

	it.each(["missing", "cross_org", "cycle", "over_cap"])(
		"fails closed for %s ancestry even without a leaf policy",
		async (mode) => {
			const f = fixture();
			f.seed("child");
			f.setPolicy("child", undefined);
			if (mode === "missing") f.link("child", "missing");
			if (mode === "cross_org") {
				f.sqlite.exec(
					`INSERT INTO organizations(id,name,slug) VALUES('other','Other','other'); INSERT INTO work_items(id,org_id,title,admission_spec_revision,created_at) VALUES('foreign','other','Foreign','foreign-revision','${now}')`,
				);
				f.link("child", "foreign");
			}
			if (mode === "cycle") {
				f.seed("parent");
				f.setPolicy("parent", undefined);
				f.link("child", "parent");
				f.link("parent", "child");
			}
			if (mode === "over_cap") {
				let child = "child";
				for (let i = 0; i < 11; i++) {
					const parent = `ancestor-${i}`;
					f.seed(parent);
					f.setPolicy(parent, undefined);
					f.link(child, parent);
					child = parent;
				}
			}
			expect((await f.admit("child")).rejectionCode).toBe(
				"evaluation_required",
			);
		},
	);

	it("cannot restart a policy below an ungoverned intermediate Work", async () => {
		const f = fixture();
		f.seed("parent", "closure", { budgetEnvelopeIds: ["org-budget"] });
		f.seed("middle");
		f.setPolicy("middle", undefined);
		f.seed("child");
		f.link("middle", "parent");
		f.link("child", "middle");
		expect((await f.admit("child")).rejectionReason).toContain("retain");
	});

	it("starts a governed delivery at depth zero below an ordinary parent", async () => {
		const f = fixture();
		f.seed("ordinary");
		f.setPolicy("ordinary", undefined);
		f.seed("delivery");
		f.link("delivery", "ordinary");
		expect((await f.admit("delivery")).decision).toBe("admitted");
	});

	it("does not impose lane policy on unrelated shallow Work", async () => {
		const f = fixture();
		for (const id of ["parent", "child"]) {
			f.seed(id);
			f.setPolicy(id, undefined);
		}
		f.link("child", "parent");
		expect((await f.admit("child")).decision).toBe("admitted");
	});

	it("admits only 18 racing makers while preserving verification and closure slots", async () => {
		const f = fixture();
		const makers = Array.from({ length: 19 }, (_, index) => `maker-${index}`);
		makers.forEach((id) => f.seed(id));
		const results = await Promise.allSettled(makers.map((id) => f.admit(id)));
		expect(
			results.filter(
				(r) => r.status === "fulfilled" && r.value.decision === "admitted",
			),
		).toHaveLength(18);
		expect(
			f.sqlite
				.prepare(
					"SELECT SUM(quantity) AS count FROM work_resource_reservations WHERE pool_id='makers' AND state='active'",
				)
				.get(),
		).toEqual({ count: 18 });
		expect(
			f.sqlite
				.prepare(
					"SELECT SUM(amount_micros) AS reserved FROM work_budget_reservations WHERE envelope_id='org-budget' AND state='active'",
				)
				.get(),
		).toEqual({ reserved: 180 });
		f.seed("verify", "verification");
		f.seed("close", "closure");
		expect((await f.admit("verify")).decision).toBe("admitted");
		expect((await f.admit("close")).decision).toBe("admitted");
		f.seed("overflow", "closure");
		expect((await f.admit("overflow")).decision).toBe("rejected");
		expect(
			f.sqlite
				.prepare(
					"SELECT SUM(quantity) AS count FROM work_resource_reservations WHERE pool_id='shared' AND state='active'",
				)
				.get(),
		).toEqual({ count: 20 });
	});

	it.each(["failed", "cancelled", "succeeded"] as const)(
		"releases only the %s Attempt's slots and preserves terminal replay",
		async (outcome) => {
			const f = fixture();
			f.seed("one");
			f.seed("other");
			const one = await f.start("one");
			await f.start("other");
			const settle = () =>
				settleWorkItemAttempt(f.db, {
					orgId: "org",
					workItemId: "one",
					attemptId: one.attempt.id,
					executor: { type: "tedi", id: "tedi" },
					outcome,
					costMicros: 4,
					settledAt: "2026-08-20T01:00:10.000Z",
				});
			await settle();
			const read = () =>
				f.sqlite
					.prepare(
						"SELECT admission_id,state,quantity,version FROM work_resource_reservations ORDER BY id",
					)
					.all();
			const before = read();
			await settle().catch(() => undefined);
			expect(read()).toEqual(before);
			expect(
				f.sqlite
					.prepare(
						"SELECT COUNT(*) AS count FROM work_resource_reservations WHERE admission_id=? AND state='active'",
					)
					.get(one.attempt.admissionId),
			).toEqual({ count: 0 });
			expect(
				f.sqlite
					.prepare(
						"SELECT COUNT(*) AS count FROM work_resource_reservations WHERE work_item_id='other' AND state='active'",
					)
					.get(),
			).toEqual({ count: 3 });
			expect(
				f.sqlite
					.prepare(
						"SELECT state,consumed_micros FROM work_budget_reservations WHERE work_item_id='one'",
					)
					.get(),
			).toEqual({ state: "consumed", consumed_micros: 4 });
		},
	);

	it("restores one Attempt per LEAD grant and records the granting session", async () => {
		const f = fixture();
		f.seed("one", "maker", { maxAttempts: 1 });
		const settle = async (attemptId: string, outcome: "failed" | "cancelled") =>
			settleWorkItemAttempt(f.db, {
				orgId: "org",
				workItemId: "one",
				attemptId,
				executor: { type: "tedi", id: "tedi" },
				outcome,
				metadata:
					outcome === "failed"
						? { dispatchVersion: 1, failureSource: "agent" }
						: undefined,
				settledAt: "2026-08-20T01:00:10.000Z",
			});
		const grant = (attemptId: string) =>
			grantLaneAttempt(f.db, {
				orgId: "org",
				workItemId: "one",
				attemptId,
				expectedWorkItemVersion: 1,
				actor: {
					type: "external_agent",
					id: "lead",
					sessionId: "lead-session",
				},
				reason: "The dispatcher wasted this Attempt",
				now,
			});
		// A cancelled run (deferred or waiting) did not execute the brief.
		const deferred = await f.start("one");
		await settle(deferred.attempt.id, "cancelled");
		await expect(grant(deferred.attempt.id)).rejects.toThrow(
			/failed, rejected or expired/,
		);
		const failed = (await f.start("one", "-second")).attempt.id;
		await settle(failed, "failed");
		expect((await f.admit("one", "-exhausted")).rejectionReason).toBe(
			"Attempt retry limit (1) exhausted; the owner must grant one extra Attempt with work attempt-grant one.",
		);
		const recorded = await grant(failed);
		expect(recorded).toMatchObject({ attemptId: failed, workItemId: "one" });
		expect(
			f.sqlite
				.prepare(
					"SELECT actor_type, actor_id, actor_session_id, json_extract(payload,'$.reason') AS reason FROM work_events WHERE id=?",
				)
				.get(recorded.id),
		).toEqual({
			actor_type: "external_agent",
			actor_id: "lead",
			actor_session_id: "lead-session",
			reason: "The dispatcher wasted this Attempt",
		});
		// The same Attempt cannot be replaced twice.
		await expect(grant(failed)).rejects.toThrow(/only once/);
		expect((await f.admit("one", "-granted")).decision).toBe("admitted");
	});

	it("lets a LEAD replace an exhausted lane's incomplete (rejected) Attempt", async () => {
		const f = fixture();
		f.seed("one", "maker", { maxAttempts: 1 });
		const incomplete = (await f.start("one")).attempt.id;
		await settleWorkItemAttempt(f.db, {
			orgId: "org",
			workItemId: "one",
			attemptId: incomplete,
			executor: { type: "tedi", id: "tedi" },
			outcome: "rejected",
			metadata: { dispatchVersion: 1, failureSource: "agent" },
			settledAt: "2026-08-20T01:00:10.000Z",
		});
		await expect(
			grantLaneAttempt(f.db, {
				orgId: "org",
				workItemId: "one",
				attemptId: incomplete,
				expectedWorkItemVersion: 1,
				actor: { type: "external_agent", id: "lead", sessionId: "s" },
				reason: "Restore the run after an incomplete result",
				now,
			}),
		).resolves.toMatchObject({ attemptId: incomplete });
	});

	it.each([
		{ stamped: 1, admitted: false },
		{ stamped: 0, admitted: true },
	])(
		"a rejected verdict stamped for revision $stamped blocks a rerun only on that revision",
		async ({ stamped, admitted }) => {
			const f = fixture();
			f.seed("one", "maker", { maxAttempts: 2 });
			const settle = async (
				attemptId: string,
				outcome: "failed" | "rejected",
				dispatchVersion: number,
			) =>
				settleWorkItemAttempt(f.db, {
					orgId: "org",
					workItemId: "one",
					attemptId,
					executor: { type: "tedi", id: "tedi" },
					outcome,
					metadata: { dispatchVersion },
					settledAt: "2026-08-20T01:00:10.000Z",
				});
			// A crash spends budget but leaves a retry.
			await settle((await f.start("one")).attempt.id, "failed", 1);
			const verdictRun = await f.start("one", "-second");
			await settle(verdictRun.attempt.id, "rejected", stamped);
			expect(
				f.sqlite
					.prepare("SELECT outcome,runtime_state FROM work_attempts WHERE id=?")
					.get(verdictRun.attempt.id),
			).toEqual({ outcome: "rejected", runtime_state: "failed" });
			const next = await f.admit("one", "-next");
			if (admitted) expect(next.decision).toBe("admitted");
			else expect(next.rejectionReason).toMatch(/verdict stands/);
		},
	);

	it.each([
		"missing_resource",
		"unknown_price",
		"missing_budget",
		"depth",
		"retries",
	])("fails closed for %s", async (mode) => {
		const f = fixture();
		const policy = f.seed("one");
		if (mode === "missing_resource")
			f.sqlite.exec(
				"DELETE FROM work_resource_requirements WHERE resource_key='makers'",
			);
		if (mode === "unknown_price") policy.executors[0]!.costMicros = null;
		if (mode === "missing_budget")
			policy.budgetEnvelopeIds = ["unavailable-budget"];
		if (mode === "depth") policy.delegationDepth = 3;
		if (mode === "retries") {
			const first = await f.start("one");
			await settleWorkItemAttempt(f.db, {
				orgId: "org",
				workItemId: "one",
				attemptId: first.attempt.id,
				executor: { type: "tedi", id: "tedi" },
				outcome: "failed",
				metadata: { dispatchVersion: 1, failureSource: "agent" },
				settledAt: "2026-08-20T01:00:10.000Z",
			});
			policy.maxAttempts = 1;
		}
		f.setPolicy("one", policy);
		expect((await f.admit("one", "-retry")).decision).toBe("rejected");
		expect(
			f.sqlite
				.prepare(
					"SELECT COUNT(*) AS count FROM work_resource_reservations WHERE state='active'",
				)
				.get(),
		).toEqual({ count: 0 });
	});
});

it("admits a child on its running parent's grant, shares root limits and reports back", async () => {
	const f = fixture();
	try {
		f.seed("root", "maker", { maxDelegationDepth: 1 }, "high");
		f.sqlite.exec(
			`UPDATE work_items SET acceptance_contract='{"version":1,"doneLooksLike":"Finish the bounded task"}', accountable_owner_type='user', accountable_owner_id='owner' WHERE id='root';
			INSERT INTO tedis(id,organization_id,name,slug) VALUES('reviewer','org','Reviewer','reviewer');
			INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at)
			VALUES('root-approval','org','root',1,'risk:high','admission','{}','tedi','tedi','tedi','reviewer','pending','Review bounded scope','2026-09-01T00:00:00.000Z','${now}');
			INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at)
			VALUES('root-decision','root-approval',2,'approved','tedi','reviewer','Reviewed bounded scope','${now}');`,
		);
		const predecessor = "22222222-2222-4222-8222-222222222222";
		f.seed(predecessor);
		await f.start(predecessor);
		f.sqlite
			.prepare("UPDATE work_items SET acceptance_contract=? WHERE id='root'")
			.run(
				JSON.stringify({
					version: 1,
					doneLooksLike: taskContract.goal,
					taskContract,
				}),
			);
		const rootRun = await f.start("root");
		const root = (await getWorkItemById(f.db, "root", "org"))!;
		const input = CreateWorkItemInputSchema.parse({
			title: "Verify the result",
			taskContract: {
				...taskContract,
				remainingDepth: 0,
				budget: { maxTokens: 100, maxCostUsd: 0.1 },
			},
			workKind: "coding",
			blockedByWorkItemIds: [predecessor],
			parentWorkItemId: "11111111-1111-4111-8111-111111111111",
		});
		const changes = vi.fn();
		installCoreChangeSink(changes);
		onTestFinished(() => installCoreChangeSink());
		const child = (await createChildWorkItem(f.db, {
			input,
			parent: root,
			actor: { type: "tedi", id: "tedi" },
			now,
		}))!;
		expect(child.disposition).toBe("accepted");
		expect(child.parentWorkItemId).toBe(root.id);
		expect(changes).toHaveBeenCalledExactlyOnceWith([
			{ orgId: "org", workItemId: child.id },
		]);
		const admit = (item: typeof child, suffix: string) =>
			evaluateAndRecordWorkAdmission(f.db, {
				id: suffix,
				orgId: "org",
				workItemId: item.id,
				expectedWorkItemVersion: item.version,
				expectedAdmissionSpecRevision: item.admissionSpecRevision,
				executorType: "tedi",
				executorId: "tedi",
				leaseTtlMs: 60_000,
				now,
			});
		expect(await admit(child, "blocked-child")).toMatchObject({
			decision: "rejected",
			rejectionCode: "dependencies_blocked",
		});
		f.sqlite
			.prepare("UPDATE work_items SET disposition='completed' WHERE id=?")
			.run(predecessor);
		const queued = await listReadyWork(f.db, {
			orgId: "org",
			executorType: "tedi",
			executorId: "tedi",
			now,
		});
		expect(queued.data.map((row) => row.workItem.id)).toContain(child.id);
		expect(
			await deriveWorkItemReadiness(f.db, {
				orgId: "org",
				workItemId: child.id,
				derivedAt: now,
				availableCapabilities: [],
				budgetAdmissible: true,
				resourcesAvailable: true,
			}),
		).toMatchObject({ state: "ready" });
		const admission = await admit(child, "child-admission");
		expect(admission.decision).toBe("admitted");
		const run = await startWorkItemAttempt(f.db, {
			priceRunnerSample: async () => null,
			orgId: "org",
			workItemId: child.id,
			admissionId: admission.id,
			executor: { type: "tedi", id: "tedi" },
			expiresAt: admission.expiresAt,
			startedAt: now,
		});
		await expect(
			createChildWorkItem(f.db, {
				input,
				parent: child,
				actor: { type: "tedi", id: "tedi" },
				now,
			}),
		).rejects.toThrow(/depth exhausted/);
		changes.mockClear();
		await settleWorkItemAttempt(f.db, {
			orgId: "org",
			workItemId: child.id,
			attemptId: run.attempt.id,
			executor: { type: "tedi", id: "tedi" },
			outcome: "succeeded",
			summary: "The result matches the contract",
			metadata: { taskResult },
			settledAt: now,
			costMicros: 10,
		});
		// The report reaches the root; the handed-in child also signals its new
		// review item.
		expect(changes).toHaveBeenNthCalledWith(1, [
			{ orgId: "org", workItemId: root.id },
		]);
		expect(
			f.sqlite
				.prepare("SELECT body FROM work_attempt_messages WHERE attempt_id=?")
				.get(rootRun.attempt.id),
		).toMatchObject({
			body: expect.stringContaining("The result matches the contract"),
		});
		const sibling = (await createChildWorkItem(f.db, {
			input,
			parent: root,
			actor: { type: "tedi", id: "tedi" },
			now,
		}))!;
		const siblingAdmission = await admit(sibling, "sibling-admission");
		expect(siblingAdmission.decision).toBe("admitted");
		await startWorkItemAttempt(f.db, {
			priceRunnerSample: async () => null,
			orgId: "org",
			workItemId: sibling.id,
			admissionId: siblingAdmission.id,
			executor: { type: "tedi", id: "tedi" },
			expiresAt: siblingAdmission.expiresAt,
			startedAt: now,
		});
		const last = (await createChildWorkItem(f.db, {
			input,
			parent: root,
			actor: { type: "tedi", id: "tedi" },
			now,
		}))!;
		expect(await admit(last, "exhausted-root")).toMatchObject({
			decision: "rejected",
			rejectionCode: "budget_blocked",
		});
	} finally {
		f.sqlite.close();
	}
});

it("pins task terms, rejects excess child limits and invalid results, and caps heartbeat expiry", async () => {
	const f = fixture();
	try {
		f.seed("root");
		f.sqlite
			.prepare("UPDATE work_items SET acceptance_contract=? WHERE id='root'")
			.run(
				JSON.stringify({
					version: 1,
					doneLooksLike: taskContract.goal,
					taskContract,
				}),
			);
		const admission = await evaluateAndRecordWorkAdmission(f.db, {
			id: "root-admission",
			orgId: "org",
			workItemId: "root",
			expectedWorkItemVersion: 1,
			expectedAdmissionSpecRevision: "revision",
			executorType: "tedi",
			executorId: "tedi",
			leaseTtlMs: 300_000,
			now,
		});
		expect(admission.expiresAt).toBe(taskContract.deadline);
		const run = await startWorkItemAttempt(f.db, {
			priceRunnerSample: async () => null,
			orgId: "org",
			workItemId: "root",
			admissionId: admission.id,
			executor: { type: "tedi", id: "tedi" },
			expiresAt: admission.expiresAt,
			startedAt: now,
		});
		expect(run.attempt.metadata.taskContract).toEqual(taskContract);
		const root = (await getWorkItemById(f.db, "root", "org"))!;
		const childTerms = {
			...taskContract,
			remainingDepth: 0,
			budget: { maxTokens: 600, maxCostUsd: 0.6 },
		};
		const input = CreateWorkItemInputSchema.parse({
			title: "Check result",
			taskContract: childTerms,
		});
		for (const invalid of [
			{ ...childTerms, remainingDepth: 1 },
			{ ...childTerms, budget: { maxTokens: 1001, maxCostUsd: 0.6 } },
			{ ...childTerms, budget: { maxTokens: 600, maxCostUsd: 1.01 } },
			{ ...childTerms, errorAllowance: 2 },
			{ ...childTerms, deadline: "2026-08-20T01:03:00.000Z" },
		]) {
			await expect(
				createChildWorkItem(f.db, {
					input: { ...input, taskContract: invalid },
					parent: root,
					actor: { type: "tedi", id: "tedi" },
					now,
				}),
			).rejects.toThrow();
		}
		expect(
			f.sqlite
				.prepare(
					"SELECT count(*) AS n FROM work_items WHERE parent_work_item_id='root'",
				)
				.get(),
		).toEqual({ n: 0 });
		const child = (await createChildWorkItem(f.db, {
			input,
			parent: root,
			actor: { type: "tedi", id: "tedi" },
			now,
		}))!;
		expect(child.acceptanceContract?.taskContract).toEqual(childTerms);
		f.sqlite
			.prepare("UPDATE work_items SET acceptance_contract=? WHERE id=?")
			.run(
				JSON.stringify({
					version: 1,
					taskContract: {
						...childTerms,
						budget: { maxTokens: 0, maxCostUsd: 0 },
					},
				}),
				child.id,
			);
		await expect(
			createChildWorkItem(f.db, {
				input,
				parent: root,
				actor: { type: "tedi", id: "tedi" },
				now,
			}),
		).rejects.toThrow();
		expect(
			f.sqlite
				.prepare(
					"SELECT count(*) AS n FROM work_items WHERE parent_work_item_id='root'",
				)
				.get(),
		).toEqual({ n: 1 });
		f.sqlite
			.prepare("UPDATE work_items SET acceptance_contract=? WHERE id=?")
			.run(
				JSON.stringify({
					version: 1,
					taskContract: {
						...childTerms,
						budget: { maxTokens: 700, maxCostUsd: 0.7 },
					},
				}),
				child.id,
			);
		const changed = (await getWorkItemById(f.db, child.id, "org"))!;
		expect(
			await evaluateAndRecordWorkAdmission(f.db, {
				id: "changed-child",
				orgId: "org",
				workItemId: child.id,
				expectedWorkItemVersion: changed.version,
				expectedAdmissionSpecRevision: changed.admissionSpecRevision,
				executorType: "tedi",
				executorId: "tedi",
				leaseTtlMs: 60_000,
				now,
			}),
		).toMatchObject({
			decision: "rejected",
			rejectionReason: "Child task budget exceeds its delegation allocation",
		});
		// Editing current Work or supplying a replacement snapshot cannot weaken the admitted result check.
		f.sqlite
			.prepare("UPDATE work_items SET acceptance_contract=? WHERE id='root'")
			.run(
				JSON.stringify({
					version: 1,
					taskContract: {
						...taskContract,
						successCriterion: [{ path: ["valid"], equals: false }],
					},
				}),
			);
		const invalidResults: JsonValue[] = [
			{ ...taskResult, output: { valid: false } },
			{ ...taskResult, output: { valid: "true" } },
			{ ...taskResult, output: { valid: true, extra: true } },
			{ ...taskResult, errors: 2 },
			{ ...taskResult, usage: { tokens: 1001, costUsd: 0 } },
		];
		for (const invalid of invalidResults) {
			await expect(
				settleWorkItemAttempt(f.db, {
					orgId: "org",
					workItemId: "root",
					attemptId: run.attempt.id,
					executor: { type: "tedi", id: "tedi" },
					outcome: "succeeded",
					metadata: {
						taskResult: invalid,
						taskContract: {
							...taskContract,
							successCriterion: [{ path: ["valid"], equals: false }],
						},
					},
					settledAt: now,
				}),
			).rejects.toThrow();
		}
		expect(
			f.sqlite
				.prepare("SELECT outcome,runtime_state FROM work_attempts WHERE id=?")
				.get(run.attempt.id),
		).toEqual({ outcome: null, runtime_state: "running" });
		const heartbeat = await heartbeatWorkItemAttempt(f.db, {
			orgId: "org",
			workItemId: "root",
			attemptId: run.attempt.id,
			executor: { type: "tedi", id: "tedi" },
			heartbeatAt: "2026-08-20T01:00:30.000Z",
			leaseTtlMs: 300_000,
		});
		expect(heartbeat.expiresAt).toBe(taskContract.deadline);
		const settled = await settleWorkItemAttempt(f.db, {
			orgId: "org",
			workItemId: "root",
			attemptId: run.attempt.id,
			executor: { type: "tedi", id: "tedi" },
			outcome: "succeeded",
			metadata: { taskResult, taskContract: null },
			settledAt: "2026-08-20T01:00:31.000Z",
		});
		expect(settled.attempt.outcome).toBe("succeeded");
		expect(settled.attempt.metadata.taskContract).toEqual(taskContract);
	} finally {
		f.sqlite.close();
	}
});

it("pins a default contract on ordinary parent admission without changing ordinary settlement", async () => {
	const f = fixture();
	try {
		f.seed("root");
		f.sqlite
			.prepare("UPDATE work_items SET acceptance_contract=? WHERE id='root'")
			.run(
				JSON.stringify({
					version: 1,
					doneLooksLike: "Finish the ordinary task",
				}),
			);
		const run = await f.start("root");
		const terms = await getAdmittedTaskContract(f.db, run.attempt);
		expect(terms).toMatchObject({
			version: 2,
			goal: "root\n\nFinish the ordinary task",
			budget: { maxTokens: 0, maxCostUsd: 0 },
			remainingDepth: 3,
		});
		expect(run.attempt.metadata.taskContract).toBeUndefined();
		const root = (await getWorkItemById(f.db, "root", "org"))!;
		const input = CreateWorkItemInputSchema.parse({
			title: "Child",
			taskContract: { ...terms!, remainingDepth: 0 },
		});
		const child = await createChildWorkItem(f.db, {
			parent: root,
			input,
			actor: { type: "tedi", id: "tedi" },
			now,
		});
		expect(child?.acceptanceContract?.taskContract).toEqual(input.taskContract);
		await expect(
			createChildWorkItem(f.db, {
				parent: root,
				input: CreateWorkItemInputSchema.parse({ title: "Missing terms" }),
				actor: { type: "tedi", id: "tedi" },
				now,
			}),
		).rejects.toThrow("NOT_ELIGIBLE: task_contract_required:");
		await settleWorkItemAttempt(f.db, {
			orgId: "org",
			workItemId: "root",
			attemptId: run.attempt.id,
			executor: { type: "tedi", id: "tedi" },
			outcome: "succeeded",
			summary: "Ordinary settlement",
			settledAt: now,
		});
	} finally {
		f.sqlite.close();
	}
});

it("settles owner-adopted Work with an empty allocation under ordinary spending rules and keeps its deadline", async () => {
	const f = fixture();
	try {
		f.seed("adopted");
		const terms = { ...taskContract, budget: { maxTokens: 0, maxCostUsd: 0 } };
		f.sqlite
			.prepare(
				`UPDATE work_items SET acceptance_contract=?, metadata=json_set(metadata, '$.ownerAdoptedDelegation', json(?)) WHERE id='adopted'`,
			)
			.run(
				JSON.stringify({
					version: 1,
					doneLooksLike: "Finish",
					taskContract: terms,
				}),
				JSON.stringify({
					parentAttemptId: "old-parent",
					adoptedAt: now,
					adoptedBy: "owner",
				}),
			);
		const run = await f.start("adopted");
		expect(await getAdmittedTaskContract(f.db, run.attempt)).toEqual(terms);
		const heartbeat = await heartbeatWorkItemAttempt(f.db, {
			orgId: "org",
			workItemId: "adopted",
			attemptId: run.attempt.id,
			executor: { type: "tedi", id: "tedi" },
			heartbeatAt: "2026-08-20T01:00:30.000Z",
			leaseTtlMs: 180_000,
		});
		expect(heartbeat.expiresAt).toBe(terms.deadline);
		const settled = await settleWorkItemAttempt(f.db, {
			orgId: "org",
			workItemId: "adopted",
			attemptId: run.attempt.id,
			executor: { type: "tedi", id: "tedi" },
			outcome: "succeeded",
			costMicros: 5,
			settledAt: "2026-08-20T01:00:31.000Z",
		});
		expect(settled.attempt.outcome).toBe("succeeded");
	} finally {
		f.sqlite.close();
	}
});

it("reports contract refusals in readiness and scheduling without spending child attempts", async () => {
	const f = fixture();
	try {
		f.seed("legacy");
		f.sqlite
			.prepare(
				"UPDATE work_items SET parent_work_item_id='root', metadata=? WHERE id='legacy'",
			)
			.run(
				JSON.stringify({
					childDelegation: {
						parentAttemptId: "old-parent",
						parentRevision: "revision",
						approvalMode: "auto",
					},
				}),
			);
		const readiness = await deriveWorkItemReadiness(f.db, {
			orgId: "org",
			workItemId: "legacy",
			derivedAt: now,
		});
		expect(readiness).toMatchObject({
			ready: false,
			state: "task_contract_blocked",
			reasons: [
				{
					code: "task_contract_blocked",
					detail: "Delegated Work requires a complete task contract",
				},
			],
		});
		expect(
			readiness.gates.find((g) => g.gate === "task_contract"),
		).toMatchObject({ evaluation: "failed" });
		const queue = await listReadyWork(f.db, {
			orgId: "org",
			executorType: "tedi",
			executorId: "tedi",
			now,
		});
		expect(queue.data).toHaveLength(0);
		expect(queue.ineligibleByReason.task_contract_blocked).toBe(1);
		for (let i = 0; i < 3; i++) {
			expect(await f.admit("legacy", String(i))).toMatchObject({
				decision: "rejected",
				rejectionCode: "task_contract_blocked",
			});
			await expect(f.start("legacy", `start-${i}`)).rejects.toThrow();
		}
		expect(
			f.sqlite
				.prepare(
					"SELECT count(*) AS count FROM work_attempts WHERE work_item_id='legacy'",
				)
				.get(),
		).toEqual({ count: 0 });
		// Adding terms cannot manufacture the historical parent grant.
		f.sqlite
			.prepare("UPDATE work_items SET acceptance_contract=? WHERE id='legacy'")
			.run(JSON.stringify({ version: 1, taskContract }));
		expect((await f.preview("legacy")).rejection).toEqual({
			code: "task_contract_blocked",
			reason: "Parent has no admitted task contract",
		});
	} finally {
		f.sqlite.close();
	}
});
