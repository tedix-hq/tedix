import { getAdmittedTaskContract } from "./task-contract";
import { CreateWorkItemInputSchema } from "@tedix/api-contract/schemas/work-item-input";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { createChildWorkItem } from "./create-child-work-item";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { listReadyWork } from "./scheduler";
import { deriveWorkItemReadiness } from "./readiness";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { installCoreChangeSink } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import {
	applyMigrations,
	corePostgresMigrations,
	createMigratedPostgres,
	createPostgresSessionStore,
	createTestPostgres,
} from "../../test/test-postgres";
import { type PreviewWorkAdmissionParams } from "./admissions";
import {
	evaluateAndRecordWorkAdmission,
	previewWorkAdmission,
} from "./admission-record";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";
import { pauseWorkItemAttempt, resumeWorkItemAttempt } from "./attempt-pause";
import { settleWorkItemAttempt } from "./attempt-settlement";
import { startWorkItemAttempt } from "./attempts";
import type { LaneExecutionPolicy } from "@tedix/api-contract/schemas/lane-execution";
import { listWorkItemReadinessProjection } from "./readiness-projection";
import { grantLaneAttempt } from "./lane-attempt-grants";
import { grantSharedRun } from "./shared-run-limit";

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
const agentFailure = { dispatchVersion: 1, failureSource: "agent" };
type Attempt = Awaited<ReturnType<typeof startWorkItemAttempt>>["attempt"];
type Settlement = Parameters<typeof settleWorkItemAttempt>[1];
type ChildWorkParams = Parameters<typeof createChildWorkItem>[1];
const executor = { type: "tedi", id: "tedi" } as const;

function laneMetadata(policy?: LaneExecutionPolicy) {
	if (!policy) return {};
	const { delegationDepth, maxAttempts, ...laneExecution } = policy;
	return { laneExecution };
}

async function fixture() {
	const { db, engine, url, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Example','example');
		INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org','Executor','executor');
		INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES
		('shared','org','lanes','capacity',20,'${now}'),
		('makers','org','makers','capacity',18,'${now}'),
		('executor','org','executor','capacity',20,'${now}');
		INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('org-budget','org','organization','org',200,10,'USD','${now}');
	`);
	const insertWork = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,metadata,delegation_depth,max_attempts,created_at,risk_level)
		VALUES($1,'org',$2,'accepted','hygiene','2026-09-01T00:00:00.000Z','revision',$3,$4,$5,'2026-08-20T00:00:00.000Z',$6)`,
			params,
		);
	const insertRequirement = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org',$1,$2,1,$3,$4)`,
			params,
		);
	const insertBudget = (...params: unknown[]) =>
		engine.query(
			`INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES($1,'org','work_item',$2,100,10,'USD',$3)`,
			params,
		);
	async function seed(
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
		await insertWork(
			id,
			id,
			laneMetadata(policy),
			policy.delegationDepth,
			policy.maxAttempts,
			riskLevel,
		);
		for (const resource of [
			"lanes",
			"executor",
			...(role === "maker" ? ["makers"] : []),
		])
			await insertRequirement(id, resource, now, now);
		await insertBudget(`budget-${id}`, id, now);
		return policy;
	}
	function admit(
		work:
			| string
			| { id: string; version: number; admissionSpecRevision: string },
		suffix = "",
		leaseTtlMs = 60_000,
		client: DbQueryClient = db,
		at = now,
	) {
		const item =
			typeof work === "string"
				? { id: work, version: 1, admissionSpecRevision: "revision" }
				: work;
		return evaluateAndRecordWorkAdmission(client, {
			id: `admit-${item.id}${suffix}`,
			orgId: "org",
			workItemId: item.id,
			expectedWorkItemVersion: item.version,
			expectedAdmissionSpecRevision: item.admissionSpecRevision,
			executorType: "tedi",
			executorId: "tedi",
			leaseTtlMs,
			now: at,
		});
	}
	async function start(id: string, suffix = "") {
		return startAdmitted(await admit(id, suffix));
	}
	function startAdmitted(admission: Awaited<ReturnType<typeof admit>>) {
		return startWorkItemAttempt(db, {
			priceRunnerSample: async () => null,
			orgId: "org",
			workItemId: admission.workItemId,
			admissionId: admission.id,
			executor,
			expiresAt: admission.expiresAt,
			startedAt: now,
		});
	}
	function settle(
		attempt: Attempt,
		outcome: Settlement["outcome"],
		options: Pick<
			Settlement,
			"costMicros" | "metadata" | "settledAt" | "summary"
		> = {},
	) {
		return settleWorkItemAttempt(db, {
			orgId: "org",
			workItemId: attempt.workItemId,
			attemptId: attempt.id,
			executor,
			outcome,
			settledAt: "2026-08-20T01:00:10.000Z",
			...options,
		});
	}
	function heartbeat(attempt: Attempt, leaseTtlMs: number) {
		return heartbeatWorkItemAttempt(db, {
			orgId: "org",
			workItemId: attempt.workItemId,
			attemptId: attempt.id,
			executor,
			heartbeatAt: "2026-08-20T01:00:30.000Z",
			leaseTtlMs,
		});
	}
	async function setContract(id: string, contract: JsonValue) {
		await engine.query(
			"UPDATE work_items SET acceptance_contract=$1 WHERE id=$2",
			[contract, id],
		);
	}
	async function link(child: string, parent: string) {
		await engine.query(
			"UPDATE work_items SET parent_work_item_id=$1 WHERE id=$2",
			[parent, child],
		);
	}
	async function setPolicy(
		id: string,
		policy: LaneExecutionPolicy | undefined,
	) {
		await engine.query(
			"UPDATE work_items SET metadata=$1,delegation_depth=$2,max_attempts=$3 WHERE id=$4",
			[
				laneMetadata(policy),
				policy?.delegationDepth ?? null,
				policy?.maxAttempts ?? null,
				id,
			],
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
	function createChild(
		parent: ChildWorkParams["parent"],
		input: ChildWorkParams["input"],
	) {
		return createChildWorkItem(db, { parent, input, actor: executor, now });
	}
	return {
		engine,
		url,
		db,
		seed,
		admit,
		start,
		startAdmitted,
		settle,
		heartbeat,
		link,
		setContract,
		setPolicy,
		preview,
		createChild,
	};
}

describe("shared lane admission on migrated Postgres", () => {
	it("previews open and exhausted capacity without writing admissions, reservations or Attempts", async () => {
		const f = await fixture();
		await f.seed("one");
		await f.seed("competing");
		await f.engine.exec(
			"UPDATE work_resource_pools SET capacity=1,version=version+1 WHERE id='executor'",
		);
		const counts = async () =>
			(
				await f.engine.query(`SELECT
				(SELECT count(*) FROM work_admissions) AS admissions,
				(SELECT count(*) FROM work_resource_reservations) AS resources,
				(SELECT count(*) FROM work_budget_reservations) AS budgets,
				(SELECT count(*) FROM work_attempts) AS attempts`)
			).rows[0];

		const empty = await counts();
		expect((await f.preview("one")).rejection).toBeUndefined();
		expect(await counts()).toEqual(empty);
		expect((await f.admit("competing")).decision).toBe("admitted");
		const occupied = await counts();
		expect((await f.preview("one")).rejection?.code).toBe("resource_blocked");
		expect(await counts()).toEqual(occupied);
	});

	it("requires an active exact external principal and session for previews", async () => {
		const f = await fixture();
		await f.seed("one");
		await f.setPolicy("one", undefined);
		await f.engine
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
		await f.engine.exec(
			`UPDATE external_agent_sessions SET status='ended',ended_at='${now}' WHERE id='session'`,
		);
		await expect(f.preview("one", actor)).rejects.toThrow("session fence");
		await f.engine.exec(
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
		const f = await fixture();
		await f.seed("parent", "closure", { budgetEnvelopeIds: ["org-budget"] });
		const child = await f.seed("child", "verification", { delegationDepth: 1 });
		await f.link("child", "parent");
		if (mode === "reset_depth") child.delegationDepth = 0;
		if (mode === "raised_depth") child.maxDelegationDepth = 3;
		if (mode === "raised_attempts") child.maxAttempts = 4;
		if (mode === "shared_resource") child.sharedResourceKeys = ["replacement"];
		if (mode === "maker_resource") child.makerResourceKey = "replacement";
		if (mode === "reserved_slots") child.reservedSlots = 1;
		if (mode === "budget") child.budgetEnvelopeIds = ["budget-child"];
		await f.setPolicy("child", mode === "omitted" ? undefined : child);
		if (mode === "invalid")
			await f.engine.exec(
				"UPDATE work_items SET metadata='{\"laneExecution\":{}}' WHERE id='child'",
			);
		expect((await f.admit("child")).rejectionCode).toBe("evaluation_required");
		expect(
			(
				await f.engine.query(
					"SELECT COUNT(*)::int AS count FROM work_budget_reservations",
				)
			).rows[0],
		).toEqual({ count: 0 });
	});

	it("keeps verification eligible under the same case budget and enforces its shared ceiling", async () => {
		const f = await fixture();
		await f.engine
			.exec(`INSERT INTO work_cases(id,org_id,title,kind,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES('case','org','Task','delivery','tedi','tedi','${now}','${now}');
		INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('task-budget','org','case','case',20,10,'USD','${now}');`);
		await f.seed("parent", "closure", { budgetEnvelopeIds: ["task-budget"] });
		for (const [id, role] of [
			["implement", "maker"],
			["verify", "verification"],
			["overflow", "verification"],
		] as const) {
			await f.seed(id, role, {
				delegationDepth: 1,
				maxAttempts: 2,
				budgetEnvelopeIds: ["task-budget"],
			});
			await f.link(id, "parent");
		}
		for (const id of ["parent", "implement", "verify", "overflow"])
			await f.engine.query(
				"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES($1,'org','case',$2,$3)",
				[`case-${id}`, id, now],
			);
		expect((await f.admit("implement")).decision).toBe("admitted");
		expect((await f.admit("verify")).decision).toBe("admitted");
		expect((await f.admit("overflow")).decision).toBe("rejected");
		expect(
			(
				await f.engine.query(
					"SELECT SUM(amount_micros)::int AS reserved FROM work_budget_reservations WHERE envelope_id='task-budget'",
				)
			).rows[0],
		).toEqual({ reserved: 20 });
	});

	it.each(["missing", "cross_org", "cycle", "over_cap"])(
		"fails closed for %s ancestry even without a leaf policy",
		async (mode) => {
			const f = await fixture();
			await f.seed("child");
			await f.setPolicy("child", undefined);
			if (mode === "missing") await f.link("child", "missing");
			if (mode === "cross_org") {
				await f.engine.exec(
					`INSERT INTO organizations(id,name,slug) VALUES('other','Other','other'); INSERT INTO work_items(id,org_id,title,admission_spec_revision,created_at) VALUES('foreign','other','Foreign','foreign-revision','${now}')`,
				);
				await f.link("child", "foreign");
			}
			if (mode === "cycle") {
				await f.seed("parent");
				await f.setPolicy("parent", undefined);
				await f.link("child", "parent");
				await f.link("parent", "child");
			}
			if (mode === "over_cap") {
				let child = "child";
				for (let i = 0; i < 11; i++) {
					const parent = `ancestor-${i}`;
					await f.seed(parent);
					await f.setPolicy(parent, undefined);
					await f.link(child, parent);
					child = parent;
				}
			}
			expect((await f.admit("child")).rejectionCode).toBe(
				"evaluation_required",
			);
		},
	);

	it.each([
		{
			scenario: "governed child with a governed grandparent",
			governedChild: true,
			governedGrandparent: true,
		},
		{
			scenario: "governed delivery at depth zero",
			governedChild: true,
			governedGrandparent: false,
		},
		{
			scenario: "unrelated shallow Work",
			governedChild: false,
			governedGrandparent: false,
		},
	])(
		"checks lane policy for $scenario below an ordinary parent",
		async ({ governedChild, governedGrandparent }) => {
			const f = await fixture();
			await f.seed("parent");
			await f.setPolicy("parent", undefined);
			await f.seed("child");
			if (!governedChild) await f.setPolicy("child", undefined);
			if (governedGrandparent) {
				await f.seed("grandparent", "closure", {
					budgetEnvelopeIds: ["org-budget"],
				});
				await f.link("parent", "grandparent");
			}
			await f.link("child", "parent");
			const result = await f.admit("child");
			if (governedGrandparent) {
				expect(result.decision).toBe("rejected");
				expect(result.rejectionReason).toContain("retain");
			} else {
				expect(result.decision).toBe("admitted");
			}
		},
	);

	it("admits only 18 racing makers while preserving verification and closure slots", async () => {
		const f = await fixture();
		const makers = Array.from({ length: 19 }, (_, index) => `maker-${index}`);
		for (const id of makers) await f.seed(id);
		const peer = await createPostgresSessionStore(f.url);
		const results = await Promise.allSettled(
			makers.map((id, index) =>
				f.admit(id, "", 60_000, index % 2 ? peer.db : f.db),
			),
		);
		await peer.close();
		expect(
			results.filter(
				(r) => r.status === "fulfilled" && r.value.decision === "admitted",
			),
		).toHaveLength(18);
		expect(
			(
				await f.engine.query(
					"SELECT SUM(quantity)::int AS count FROM work_resource_reservations WHERE pool_id='makers' AND state='active'",
				)
			).rows[0],
		).toEqual({ count: 18 });
		expect(
			(
				await f.engine.query(
					"SELECT SUM(amount_micros)::int AS reserved FROM work_budget_reservations WHERE envelope_id='org-budget' AND state='active'",
				)
			).rows[0],
		).toEqual({ reserved: 180 });
		await f.seed("verify", "verification");
		await f.seed("close", "closure");
		expect((await f.admit("verify")).decision).toBe("admitted");
		expect((await f.admit("close")).decision).toBe("admitted");
		await f.seed("overflow", "closure");
		expect((await f.admit("overflow")).decision).toBe("rejected");
		expect(
			(
				await f.engine.query(
					"SELECT SUM(quantity)::int AS count FROM work_resource_reservations WHERE pool_id='shared' AND state='active'",
				)
			).rows[0],
		).toEqual({ count: 20 });
	});

	it("keeps a run's slot and budget through a pause made before its first heartbeat", async () => {
		const f = await fixture();
		await f.engine.exec(
			`UPDATE work_resource_pools SET capacity=1,version=2,updated_at='${now}' WHERE id='makers'`,
		);
		await f.seed("one");
		await f.seed("urgent");
		const { attempt } = await f.start("one");
		const target = {
			orgId: "org",
			workItemId: "one",
			attemptId: attempt.id,
		};
		const holds = async () =>
			(
				await f.engine.query(
					`SELECT DISTINCT expires_at FROM (
						SELECT expires_at FROM work_resource_reservations WHERE admission_id=$1 AND state='active'
						UNION ALL SELECT expires_at FROM work_budget_reservations WHERE admission_id=$1 AND state='active'
						UNION ALL SELECT expires_at FROM work_attempts WHERE admission_id=$1
					) AS lease`,
					[attempt.admissionId],
				)
			).rows;
		await pauseWorkItemAttempt(f.db, {
			...target,
			requester: executor,
			holder: executor,
			reason: "Urgent Work needs the machine",
			holdMs: 60 * 60_000,
			pausedAt: "2026-08-20T01:00:01.000Z",
		});
		expect(await holds()).toEqual([{ expires_at: "2026-08-20T02:00:01.000Z" }]);
		// The start's one-minute lease is over; the pause still holds the slot.
		const contend = (suffix: string, at: string) =>
			f.admit("urgent", suffix, 60_000, f.db, at);
		expect(
			(await contend("-paused", "2026-08-20T01:30:00.000Z")).decision,
		).toBe("rejected");
		await resumeWorkItemAttempt(f.db, {
			...target,
			executor,
			leaseTtlMs: 5 * 60_000,
			resumedAt: "2026-08-20T01:40:00.000Z",
		});
		expect(await holds()).toEqual([{ expires_at: "2026-08-20T01:45:00.000Z" }]);
		await f.settle(attempt, "succeeded", {
			settledAt: "2026-08-20T01:41:00.000Z",
		});
		expect(
			(await contend("-settled", "2026-08-20T01:42:00.000Z")).decision,
		).toBe("admitted");
	});

	it.each(["failed", "cancelled", "succeeded"] as const)(
		"releases only the %s Attempt's slots and preserves terminal replay",
		async (outcome) => {
			const f = await fixture();
			await f.seed("one");
			await f.seed("other");
			const one = await f.start("one");
			await f.start("other");
			const settle = () => f.settle(one.attempt, outcome, { costMicros: 4 });
			await settle();
			const read = async () =>
				(
					await f.engine.query(
						"SELECT admission_id,state,quantity,version FROM work_resource_reservations ORDER BY id",
					)
				).rows;
			const before = await read();
			await settle().catch(() => undefined);
			expect(await read()).toEqual(before);
			expect(
				(
					await f.engine.query(
						"SELECT COUNT(*)::int AS count FROM work_resource_reservations WHERE admission_id=$1 AND state='active'",
						[one.attempt.admissionId],
					)
				).rows[0],
			).toEqual({ count: 0 });
			expect(
				(
					await f.engine.query(
						"SELECT COUNT(*)::int AS count FROM work_resource_reservations WHERE work_item_id='other' AND state='active'",
					)
				).rows[0],
			).toEqual({ count: 3 });
			expect(
				(
					await f.engine.query(
						"SELECT state,consumed_micros::int FROM work_budget_reservations WHERE work_item_id='one'",
					)
				).rows[0],
			).toEqual({ state: "consumed", consumed_micros: 4 });
		},
	);

	it.each([
		["failed", /retry limit \(1\).*tedix work attempt-grant one/, "admitted"],
		["rejected", /verdict stands/, "rejected"],
	] as const)(
		"records one LEAD grant for a %s Attempt and respects revision holds",
		async (outcome, hold, decision) => {
			const f = await fixture();
			await f.seed("one", "maker", { maxAttempts: 1 });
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
			await f.settle(deferred.attempt, "cancelled");
			await expect(grant(deferred.attempt.id)).rejects.toThrow(
				/failed, rejected or expired/,
			);
			const { attempt } = await f.start("one", "-second");
			await f.settle(attempt, outcome, { metadata: agentFailure });
			expect((await f.preview("one")).rejection?.reason).toMatch(hold);
			const recorded = await grant(attempt.id);
			expect(
				(
					await f.engine.query(
						"SELECT actor_type, actor_id, actor_session_id, (payload->>'reason') AS reason FROM work_events WHERE id=$1",
						[recorded.id],
					)
				).rows[0],
			).toEqual({
				actor_type: "external_agent",
				actor_id: "lead",
				actor_session_id: "lead-session",
				reason: "The dispatcher wasted this Attempt",
			});
			// The same Attempt cannot be replaced twice.
			await expect(grant(attempt.id)).rejects.toThrow(/only once/);
			expect((await f.admit("one", "-granted")).decision).toBe(decision);
		},
	);

	it.each([
		{ stamped: 1, admitted: false },
		{ stamped: 0, admitted: true },
	])(
		"a rejected verdict stamped for revision $stamped blocks a rerun only on that revision",
		async ({ stamped, admitted }) => {
			const f = await fixture();
			await f.seed("one", "maker", { maxAttempts: 2 });
			// A crash spends budget but leaves a retry.
			const crash = await f.start("one");
			await f.settle(crash.attempt, "failed", {
				metadata: { dispatchVersion: 1 },
			});
			const verdictRun = await f.start("one", "-second");
			await f.settle(verdictRun.attempt, "rejected", {
				metadata: { dispatchVersion: stamped },
			});
			expect(
				(
					await f.engine.query(
						"SELECT outcome,runtime_state FROM work_attempts WHERE id=$1",
						[verdictRun.attempt.id],
					)
				).rows[0],
			).toEqual({ outcome: "rejected", runtime_state: "failed" });
			const next = await f.admit("one", "-next");
			if (admitted) expect(next.decision).toBe("admitted");
			else expect(next.rejectionReason).toMatch(/verdict stands/);
		},
	);

	it.each(["missing_resource", "unknown_price", "missing_budget", "depth"])(
		"fails closed for %s",
		async (mode) => {
			const f = await fixture();
			const policy = await f.seed("one");
			if (mode === "missing_resource")
				await f.engine.exec(
					"DELETE FROM work_resource_requirements WHERE resource_key='makers'",
				);
			if (mode === "unknown_price") policy.executors[0]!.costMicros = null;
			if (mode === "missing_budget")
				policy.budgetEnvelopeIds = ["unavailable-budget"];
			if (mode === "depth") policy.delegationDepth = 3;
			await f.setPolicy("one", policy);
			expect((await f.admit("one", "-retry")).decision).toBe("rejected");
			expect(
				(
					await f.engine.query(
						"SELECT COUNT(*)::int AS count FROM work_resource_reservations WHERE state='active'",
					)
				).rows[0],
			).toEqual({ count: 0 });
		},
	);
});

it("repairs stored delegation roots on upgrade and keeps the indexed key in sync", async () => {
	const migrations = corePostgresMigrations();
	const migration = migrations.findIndex((entry) =>
		entry.name.endsWith("_sync-work-delegation-root"),
	);
	expect(migration).toBeGreaterThan(0);
	const { engine, url, close } = await createTestPostgres();
	onTestFinished(close);
	await applyMigrations(url, migrations.slice(0, migration));
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('org','Example','example');
		INSERT INTO work_items(id,org_id,title,metadata,delegation_root_id,created_at,admission_spec_revision)
		SELECT id,'org',id,metadata::jsonb,root_id,'${now}','test'
		FROM (VALUES
			('native','{"childDelegation":{"rootId":"root"}}',NULL),
			('copied','{"childDelegation":{"rootId":"root"}}','root'),
			('stale','{}','root')
		) AS rows(id,metadata,root_id);
	`);
	await applyMigrations(url, migrations.slice(migration, migration + 1));
	const storedRoots = async () =>
		(
			await engine.query(
				"SELECT id, delegation_root_id FROM work_items ORDER BY id",
			)
		).rows;
	expect(await storedRoots()).toEqual([
		{ id: "copied", delegation_root_id: "root" },
		{ id: "native", delegation_root_id: "root" },
		{ id: "stale", delegation_root_id: null },
	]);
	await engine.query("UPDATE work_items SET metadata=$1 WHERE id='native'", [
		{ childDelegation: { rootId: "new-root" } },
	]);
	expect(await storedRoots()).toContainEqual({
		id: "native",
		delegation_root_id: "new-root",
	});
});

it("admits a child on its running parent's grant, shares root limits and reports back", async () => {
	const f = await fixture();
	await f.seed("root", "maker", { maxDelegationDepth: 1 }, "high");
	await f.engine.exec(
		`UPDATE work_items SET acceptance_contract='{"version":1,"doneLooksLike":"Finish the bounded task"}', accountable_owner_type='user', accountable_owner_id='owner' WHERE id='root';
			INSERT INTO tedis(id,organization_id,name,slug) VALUES('reviewer','org','Reviewer','reviewer');
			INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at)
			VALUES('root-approval','org','root',1,'risk:high','admission','{}','tedi','tedi','tedi','reviewer','pending','Review bounded scope','2026-09-01T00:00:00.000Z','${now}');
			INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at)
			VALUES('root-decision','root-approval',2,'approved','tedi','reviewer','Reviewed bounded scope','${now}');`,
	);
	const predecessor = "22222222-2222-4222-8222-222222222222";
	await f.seed(predecessor);
	await f.start(predecessor);
	await f.setContract("root", {
		version: 1,
		doneLooksLike: taskContract.goal,
		taskContract,
	});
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
	const create = () => f.createChild(root, input);
	const child = (await create())!;
	expect(child.parentWorkItemId).toBe(root.id);
	expect(
		(
			await f.engine.query(
				"SELECT delegation_root_id FROM work_items WHERE id=$1",
				[child.id],
			)
		).rows[0],
	).toEqual({ delegation_root_id: root.id });
	expect(changes).toHaveBeenCalledExactlyOnceWith([
		{ orgId: "org", workItemId: child.id },
	]);
	expect(await f.admit(child, "-blocked")).toMatchObject({
		decision: "rejected",
		rejectionCode: "dependencies_blocked",
	});
	await f.engine.query(
		"UPDATE work_items SET disposition='completed' WHERE id=$1",
		[predecessor],
	);
	const queued = await listReadyWork(f.db, {
		orgId: "org",
		executorType: "tedi",
		executorId: "tedi",
		now,
	});
	expect(queued.data.map((row) => row.workItem.id)).toContain(child.id);
	const run = await f.startAdmitted(await f.admit(child));
	await expect(f.createChild(child, input)).rejects.toThrow(/depth exhausted/);
	changes.mockClear();
	await f.settle(run.attempt, "succeeded", {
		summary: "The result matches the contract",
		metadata: { taskResult },
		settledAt: now,
		costMicros: 10,
	});
	expect(changes).toHaveBeenCalledWith([{ orgId: "org", workItemId: root.id }]);
	expect(
		(
			await f.engine.query(
				"SELECT body FROM work_attempt_messages WHERE attempt_id=$1",
				[rootRun.attempt.id],
			)
		).rows[0],
	).toMatchObject({
		body: expect.stringContaining("The result matches the contract"),
	});
	const sibling = (await create())!;
	await f.startAdmitted(await f.admit(sibling));
	const last = (await create())!;
	const refused = await f.admit(last);
	expect(refused).toMatchObject({
		decision: "rejected",
		rejectionCode: "budget_blocked",
		rejectionReason: expect.stringContaining("used 3 of 3 runs"),
	});
	const at = { orgId: "org", workItemId: last.id, derivedAt: now };
	const held = {
		state: "budget_blocked",
		runLimit: { workItemVersion: last.version, used: 3, limit: 3 },
		reasons: [{ code: "budget_blocked", detail: refused.rejectionReason }],
	};
	expect(await deriveWorkItemReadiness(f.db, at)).toMatchObject(held);
	const list = await listWorkItemReadinessProjection(f.db, {
		orgId: "org",
		workItemIds: [last.id],
		observedAt: now,
	});
	expect(list.data[0]?.readiness).toMatchObject(held);
	// The root's own run is live, so its readiness names that run instead.
	expect(
		await deriveWorkItemReadiness(f.db, { ...at, workItemId: "root" }),
	).toMatchObject({ state: "already_running" });

	const grant = {
		orgId: "org",
		workItemId: last.id,
		userId: "owner",
		expectedWorkItemVersion: last.version,
		requireAccountableOwner: true,
		reason: "Allow one more run",
		now,
	};
	await expect(
		grantLaneAttempt(f.db, {
			...grant,
			attemptId: run.attempt.id,
			actor: { type: "user", id: "owner" },
			requireFailureLimit: true,
		}),
	).rejects.toThrow("used 3 of 3 runs");
	const setRootOwner = (owner: string) =>
		f.engine.query(
			"UPDATE work_items SET accountable_owner_id=$1 WHERE id='root'",
			[owner],
		);
	// Owning the child alone cannot raise the limit of another person's root.
	await setRootOwner("someone-else");
	await expect(grantSharedRun(f.db, grant)).rejects.toThrow(/CONFLICT/);
	await setRootOwner("owner");
	const grants = await Promise.allSettled([
		grantSharedRun(f.db, grant),
		grantSharedRun(f.db, grant),
	]);
	expect(grants.map(({ status }) => status).sort()).toEqual([
		"fulfilled",
		"rejected",
	]);
	expect((await deriveWorkItemReadiness(f.db, at)).state).not.toBe(
		"budget_blocked",
	);
	expect((await f.admit(last, "-granted")).decision).toBe("admitted");

	// Work that is its own root reads the count together with its own row.
	await f.settle(rootRun.attempt, "failed");
	await f.engine.exec(`UPDATE work_items SET max_attempts=1 WHERE id='root';
		UPDATE work_items SET disposition='completed' WHERE parent_work_item_id='root';`);
	const rootHeld = {
		state: "budget_blocked",
		runLimit: { used: 3, limit: 2 },
	};
	expect(
		await deriveWorkItemReadiness(f.db, { ...at, workItemId: "root" }),
	).toMatchObject(rootHeld);
	const rootList = await listWorkItemReadinessProjection(f.db, {
		orgId: "org",
		workItemIds: ["root"],
		observedAt: now,
	});
	expect(rootList.data[0]?.readiness).toMatchObject(rootHeld);
	// One grant is enough even when the tree is already past its limit.
	await grantSharedRun(f.db, {
		...grant,
		workItemId: "root",
		expectedWorkItemVersion: 1,
	});
	expect(
		(await deriveWorkItemReadiness(f.db, { ...at, workItemId: "root" })).state,
	).not.toBe("budget_blocked");
});

it("pins task terms, rejects excess child limits and invalid results, and caps heartbeat expiry", async () => {
	const f = await fixture();
	await f.seed("root");
	await f.setContract("root", {
		version: 1,
		doneLooksLike: taskContract.goal,
		taskContract,
	});
	const admission = await f.admit("root", "", 300_000);
	expect(admission.expiresAt).toBe(taskContract.deadline);
	const run = await f.startAdmitted(admission);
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
	const children = async () =>
		(
			await f.engine.query(
				"SELECT id FROM work_items WHERE parent_work_item_id='root'",
			)
		).rows;
	for (const invalid of [
		{ ...childTerms, remainingDepth: 1 },
		{ ...childTerms, budget: { maxTokens: 1001, maxCostUsd: 0.6 } },
		{ ...childTerms, budget: { maxTokens: 600, maxCostUsd: 1.01 } },
		{ ...childTerms, errorAllowance: 2 },
		{ ...childTerms, deadline: "2026-08-20T01:03:00.000Z" },
	]) {
		await expect(
			f.createChild(root, { ...input, taskContract: invalid }),
		).rejects.toThrow();
	}
	expect(await children()).toEqual([]);
	const child = (await f.createChild(root, input))!;
	expect(child.acceptanceContract?.taskContract).toEqual(childTerms);
	await f.setContract(child.id, {
		version: 1,
		taskContract: { ...childTerms, budget: { maxTokens: 0, maxCostUsd: 0 } },
	});
	await expect(f.createChild(root, input)).rejects.toThrow();
	expect(await children()).toEqual([{ id: child.id }]);
	await f.setContract(child.id, {
		version: 1,
		taskContract: {
			...childTerms,
			budget: { maxTokens: 700, maxCostUsd: 0.7 },
		},
	});
	const changed = (await getWorkItemById(f.db, child.id, "org"))!;
	expect(await f.admit(changed)).toMatchObject({
		decision: "rejected",
		rejectionReason: "Child task budget exceeds its delegation allocation",
	});
	// Editing current Work or supplying a replacement snapshot cannot weaken the admitted result check.
	const replacementTerms = {
		...taskContract,
		successCriterion: [{ path: ["valid"], equals: false }],
	};
	await f.setContract("root", { version: 1, taskContract: replacementTerms });
	const invalidResults: JsonValue[] = [
		{ ...taskResult, output: { valid: false } },
		{ ...taskResult, output: { valid: "true" } },
		{ ...taskResult, output: { valid: true, extra: true } },
		{ ...taskResult, errors: 2 },
		{ ...taskResult, usage: { tokens: 1001, costUsd: 0 } },
	];
	for (const invalid of invalidResults) {
		await expect(
			f.settle(run.attempt, "succeeded", {
				metadata: { taskResult: invalid, taskContract: replacementTerms },
				settledAt: now,
			}),
		).rejects.toThrow();
	}
	await expect(
		f.settle(run.attempt, "succeeded", { settledAt: now }),
	).rejects.toThrow("Task result is missing or invalid");
	expect(
		(
			await f.engine.query(
				"SELECT outcome,runtime_state FROM work_attempts WHERE id=$1",
				[run.attempt.id],
			)
		).rows[0],
	).toEqual({ outcome: null, runtime_state: "running" });
	const heartbeat = await f.heartbeat(run.attempt, 300_000);
	expect(heartbeat.expiresAt).toBe(taskContract.deadline);
	const settled = await f.settle(run.attempt, "succeeded", {
		metadata: { taskResult, taskContract: null },
		settledAt: "2026-08-20T01:00:31.000Z",
	});
	expect(settled.attempt.outcome).toBe("succeeded");
	expect(settled.attempt.metadata.taskContract).toEqual(taskContract);
});

it("pins a default contract on ordinary parent admission without changing ordinary settlement", async () => {
	const f = await fixture();
	await f.seed("root");
	await f.setContract("root", {
		version: 1,
		doneLooksLike: "Finish the ordinary task",
	});
	const run = await f.start("root");
	const terms = await getAdmittedTaskContract(f.db, run.attempt);
	expect(terms).toMatchObject({
		version: 2,
		goal: "root\n\nFinish the ordinary task",
		budget: { maxTokens: 0, maxCostUsd: 0 },
		remainingDepth: 3,
	});
	expect(run.attempt.metadata.taskContract).toBeNull();
	const root = (await getWorkItemById(f.db, "root", "org"))!;
	const input = CreateWorkItemInputSchema.parse({
		title: "Child",
		taskContract: { ...terms!, remainingDepth: 0 },
	});
	const child = await f.createChild(root, input);
	expect(child?.acceptanceContract?.taskContract).toEqual(input.taskContract);
	await expect(
		f.createChild(
			root,
			CreateWorkItemInputSchema.parse({ title: "Missing terms" }),
		),
	).rejects.toThrow("NOT_ELIGIBLE: task_contract_required:");
	await f.settle(run.attempt, "succeeded", {
		summary: "Ordinary settlement",
		settledAt: now,
	});
});

it("maps a Postgres title not-null violation on cause to NOT_ELIGIBLE", async () => {
	const f = await fixture();
	await f.seed("root");
	await f.setContract("root", { version: 1, taskContract });
	await f.start("root");
	const root = (await getWorkItemById(f.db, "root", "org"))!;
	const input = CreateWorkItemInputSchema.parse({
		title: "Raced child",
		taskContract: { ...taskContract, remainingDepth: 0 },
	});
	const pgError = Object.assign(
		new Error(
			'null value in column "title" of relation "work_items" violates not-null constraint',
		),
		{ code: "23502", column: "title" },
	);
	vi.spyOn(f.db, "batch").mockRejectedValueOnce(
		new Error("Failed query: insert into work_items", { cause: pgError }),
	);
	await expect(f.createChild(root, input)).rejects.toThrow(
		"NOT_ELIGIBLE: Parent delegation or descendant limits changed during creation",
	);
});

it("settles owner-adopted Work with an empty allocation under ordinary spending rules and keeps its deadline", async () => {
	const f = await fixture();
	await f.seed("adopted");
	const terms = { ...taskContract, budget: { maxTokens: 0, maxCostUsd: 0 } };
	await f.engine.query(
		`UPDATE work_items SET acceptance_contract=$1, metadata=jsonb_set(metadata, '{ownerAdoptedDelegation}', $2::jsonb) WHERE id='adopted'`,
		[
			{
				version: 1,
				doneLooksLike: "Finish",
				taskContract: terms,
			},
			{
				parentAttemptId: "old-parent",
				adoptedAt: now,
				adoptedBy: "owner",
			},
		],
	);
	const run = await f.start("adopted");
	expect(await getAdmittedTaskContract(f.db, run.attempt)).toEqual(terms);
	const heartbeat = await f.heartbeat(run.attempt, 180_000);
	expect(heartbeat.expiresAt).toBe(terms.deadline);
	const settled = await f.settle(run.attempt, "succeeded", {
		costMicros: 5,
		settledAt: "2026-08-20T01:00:31.000Z",
	});
	expect(settled.attempt.outcome).toBe("succeeded");
});

it("reports contract refusals in readiness and scheduling without spending child attempts", async () => {
	const f = await fixture();
	await f.seed("legacy");
	await f.engine.query(
		"UPDATE work_items SET parent_work_item_id='root', metadata=$1 WHERE id='legacy'",
		[
			{
				childDelegation: {
					parentAttemptId: "old-parent",
					parentRevision: "revision",
					approvalMode: "auto",
				},
			},
		],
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
	const queue = await listReadyWork(f.db, {
		orgId: "org",
		executorType: "tedi",
		executorId: "tedi",
		now,
	});
	expect(queue.data).toHaveLength(0);
	expect(queue.ineligibleByReason.task_contract_blocked).toBe(1);
	const refusal = await f.admit("legacy");
	expect(refusal.rejectionCode).toBe("task_contract_blocked");
	await expect(f.startAdmitted(refusal)).rejects.toThrow();
	expect(
		(
			await f.engine.query(
				"SELECT count(*)::int AS count FROM work_attempts WHERE work_item_id='legacy'",
			)
		).rows[0],
	).toEqual({ count: 0 });
	// Adding terms cannot manufacture the historical parent grant.
	await f.setContract("legacy", { version: 1, taskContract });
	expect((await f.preview("legacy")).rejection).toEqual({
		code: "task_contract_blocked",
		reason: "Parent has no admitted task contract",
	});
});
