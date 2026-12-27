import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	createMigratedPostgres,
	createPostgresSessionStore,
} from "../../test/test-postgres";
import { evaluateAndRecordWorkAdmission } from "./admission-record";
import { replaceWorkAdmissionSpecification } from "./admission-specifications";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { deriveWorkItemReadiness } from "./readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";
import { listReadyWork } from "./scheduler";
import { startWorkItemAttempt } from "./attempts";
import { decideWorkApproval, readWorkApprovalReceipt } from "./approvals";

const ORG = "org-fictional";
const ITEM = "work-fictional";
const LATER = "2099-01-01T00:00:00.000Z";
const NOW = "2026-11-16T12:00:00.000Z";
const EXECUTOR = { type: "external_agent", id: "fictional-executor" } as const;

function executorSession(harness: "codex" | "claude-code" = "codex") {
	return {
		executorType: EXECUTOR.type,
		executorId: EXECUTOR.id,
		executorSessionId: `${harness}-session`,
		externalSessionKey: `${harness}:fixture`,
	};
}

async function fixture({ approve = true, expiresAt = LATER } = {}) {
	const { db, engine, url, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.query(
		"INSERT INTO organizations(id,name,slug) VALUES($1,'Fictional','fictional')",
		[ORG],
	);
	for (const user of ["fictional-requester", "fictional-cto"]) {
		await engine.query("INSERT INTO users(id,email) VALUES($1,$2)", [
			user,
			`${user}@example.com`,
		]);
		await engine.query(
			"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES($1,$2,$3,$4,$5,'active')",
			[user, ORG, user, user, `${user}@example.com`],
		);
	}
	await engine.query(
		"INSERT INTO projects(id,org_id,key,name,created_at) VALUES('area',$1,'AREA','Area','2026-10-20T00:00:00.000Z')",
		[ORG],
	);
	await engine.query(
		`INSERT INTO work_items(id,org_id,project_id,title,disposition,risk_level,work_class,purpose_exception_expires_at,admission_spec_revision,created_at,accepted_at,executor_type,executor_id)
			VALUES($1,$2,'area','Fictional high-risk change','accepted','high','maintenance',$3,'rev-approved','2026-10-20T00:00:00.000Z','2026-10-20T00:00:00.000Z','external_agent','codex')`,
		[ITEM, ORG, LATER],
	);
	const propose = (id: string, version: number, expiry: string, at: string) =>
		engine.query(
			`INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at)
				VALUES($1,$2,$3,$4,'risk:high','admission',$5,'user','fictional-requester','user','fictional-cto','pending','Reviewed scope',$6,$7)`,
			[id, ORG, ITEM, version, {}, expiry, at],
		);
	const approveProposal = (id: string, at: string) =>
		engine.query(
			`INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at)
				VALUES($1,$2,2,'approved','user','fictional-cto','Reviewed scope',$3)`,
			[`${id}-decision`, id, at],
		);
	const reviewedAt = "2026-10-20T00:00:00.000Z";
	await propose("proposal", 1, expiresAt, reviewedAt);
	if (approve) await approveProposal("proposal", reviewedAt);

	await engine.query(
		"INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES($1,$2,'executor','Executor','api_key','fixture-key','system','fixture')",
		[EXECUTOR.id, ORG],
	);
	const insertSession = (params: string[]) =>
		engine.query(
			"INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES($1,$2,$3,$4,$5,'1','fixture','fixture','1','verified','2026-11-16T00:00:00.000Z','2026-11-16T00:00:00.000Z')",
			params,
		);
	for (const harness of ["codex", "claude-code"] as const) {
		const session = executorSession(harness);
		await insertSession([
			session.executorSessionId,
			ORG,
			session.executorId,
			session.externalSessionKey,
			harness,
		]);
	}
	const update = (
		changes: Omit<
			Parameters<typeof updateWorkItemSpecification>[1],
			"orgId" | "workItemId" | "actor"
		>,
	) =>
		updateWorkItemSpecification(db, {
			orgId: ORG,
			workItemId: ITEM,
			actor: { type: "system", id: "fictional-planner" },
			...changes,
		});
	const admit = async (session = executorSession()) => {
		const item = (await getWorkItemById(db, ITEM, ORG))!;
		return evaluateAndRecordWorkAdmission(db, {
			id: crypto.randomUUID(),
			orgId: ORG,
			workItemId: ITEM,
			expectedWorkItemVersion: item.version,
			expectedAdmissionSpecRevision: item.admissionSpecRevision,
			...session,
			leaseTtlMs: 60000,
			now: NOW,
		});
	};
	return { db, engine, url, update, admit, propose, approveProposal };
}

describe("approval freshness through lane planning", () => {
	it("labels, a hold and a resume preserve the reviewed approval through attempt start", async () => {
		const { db, engine, update, admit } = await fixture();
		await update({
			planning: { complexity: "hard", size: "small", estimateHours: 3 },
		});
		await update({ laneDispatch: { state: "held" } });
		const held = await deriveWorkItemReadiness(db, {
			orgId: ORG,
			workItemId: ITEM,
			budgetAdmissible: true,
			resourcesAvailable: true,
		});
		expect(held.state).toBe("evaluation_required");

		// Repeating the current executor is planning, not a reassignment.
		await update({
			executorReference: { type: "external_agent", id: "codex" },
			laneDispatch: { state: "ready" },
			riskLevel: "high",
		});
		const receipt = await readWorkApprovalReceipt(db, {
			orgId: ORG,
			proposalId: "proposal",
		});
		expect(receipt?.proposal.workItemVersion).toBe(1);
		const projection = await listWorkItemReadinessProjection(db, {
			orgId: ORG,
			observedAt: NOW,
		});
		expect(projection.data[0]?.readiness.state).toBe("ready");
		const session = executorSession();
		const scheduled = await listReadyWork(db, {
			orgId: ORG,
			...session,
			now: NOW,
		});
		expect(scheduled.data.map((row) => row.workItem.id)).toContain(ITEM);
		const admission = await admit();
		const started = await startWorkItemAttempt(db, {
			priceRunnerSample: async () => null,
			orgId: ORG,
			workItemId: ITEM,
			admissionId: admission.id,
			executor: EXECUTOR,
			sessionId: session.executorSessionId,
			externalSessionKey: session.externalSessionKey,
			expiresAt: admission.expiresAt,
			startedAt: NOW,
		});
		expect(started.attempt.runtimeState).toBe("running");
		expect(
			(
				await engine.query(
					"SELECT admission_id, runtime_state FROM work_attempts WHERE org_id=$1 AND id=$2",
					[ORG, started.attempt.id],
				)
			).rows,
		).toEqual([{ admission_id: admission.id, runtime_state: "running" }]);
	});

	it.each([
		[
			"a reassignment",
			{
				executorReference: {
					type: "external_agent" as const,
					id: "claude-code",
				},
			},
		],
		["a risk change", { riskLevel: "critical" as const }],
		["a capability change", { requiredCapabilities: ["deploy"] }],
		["an authority change", { requiredAuthorities: ["finance:approve"] }],
		["a brief change", { description: "A wider brief" }],
	])("planning with %s still invalidates the approval", async (_, change) => {
		const { engine, update, admit } = await fixture();
		await update({
			laneDispatch: { state: "ready" },
			...change,
		});
		if ("requiredCapabilities" in change) {
			await engine.query(
				"INSERT INTO org_capabilities(id,organization_id,slug,name,status,pace_layer,created_at) VALUES('deploy',$1,'deploy','Deploy','active','record','2026-11-16T00:00:00.000Z')",
				[ORG],
			);
			await engine.query(
				"INSERT INTO capability_links(id,organization_id,entity_kind,entity_id,capability_id,created_at) VALUES('link',$1,'external_agent',$2,'deploy','2026-11-16T00:00:00.000Z')",
				[ORG, EXECUTOR.id],
			);
		}
		const session = executorSession(
			"executorReference" in change ? "claude-code" : "codex",
		);
		expect((await admit(session)).rejectionCode).toBe("approval_blocked");
	});

	it("Postgres refuses a direct admission after the reviewed brief changes", async () => {
		const { engine, update } = await fixture();
		await update({
			laneDispatch: { state: "ready" },
			description: "A wider brief",
		});
		const session = executorSession();
		await expect(
			engine.query(
				"INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) SELECT 'raw-stale',org_id,id,version,admission_spec_revision,$1,$2,$3,$4,'admitted','2026-11-16T12:00:00.000Z','2026-11-16T12:01:00.000Z','2026-11-16T12:00:00.000Z' FROM work_items WHERE id=$5",
				[
					session.executorType,
					session.executorId,
					session.executorSessionId,
					session.externalSessionKey,
					ITEM,
				],
			),
		).rejects.toMatchObject({
			code: "23514",
			message: "admission approval missing",
		});
	});

	it("resource replacement invalidates approval and later planning cannot revive it", async () => {
		const { db, engine, update, admit } = await fixture();
		const item = await update({ laneDispatch: { state: "ready" } });
		await engine.query(
			"INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool',$1,'browser','exclusive',1,'2026-11-16T00:00:00.000Z')",
			[ORG],
		);
		await replaceWorkAdmissionSpecification(db, {
			orgId: ORG,
			workItemId: ITEM,
			expectedWorkItemVersion: item.version,
			expectedAdmissionSpecRevision: item.admissionSpecRevision,
			specification: {
				resources: [{ resourceKey: "browser", quantity: 1 }],
				budget: null,
			},
			now: "2026-11-16T01:00:00.000Z",
		});
		await update({ laneDispatch: { state: "ready" } });
		expect((await admit()).rejectionCode).toBe("approval_blocked");
	});

	it("a contract change without a revision rotation breaks the planning chain", async () => {
		const { engine, update, admit } = await fixture();
		await update({ laneDispatch: { state: "ready" } });
		await engine.query(
			"UPDATE work_items SET acceptance_contract=$1,version=version+1 WHERE id=$2",
			[{ version: 1, doneLooksLike: "Wider contract" }, ITEM],
		);
		await update({ laneDispatch: { state: "ready" } });
		expect((await admit()).rejectionCode).toBe("approval_blocked");
	});

	it("cannot resolve a pending admission proposal after planning changes its reviewed version", async () => {
		const { db, update, approveProposal } = await fixture({ approve: false });
		await update({ laneDispatch: { state: "ready" } });
		await expect(
			decideWorkApproval(db, {
				id: "late-decision",
				orgId: ORG,
				proposalId: "proposal",
				expectedVersion: 1,
				decision: "approved",
				deciderType: "user",
				deciderId: "fictional-cto",
				rationale: "Stale version",
				now: "2026-11-16T11:00:00.000Z",
			}),
		).rejects.toThrow();
		await expect(
			approveProposal("proposal", "2026-11-16T11:00:00.000Z"),
		).rejects.toMatchObject({
			code: "23514",
			message: "stale admission approval decision",
		});
	});

	it("does not extend an approval expiry through planning", async () => {
		const { update, admit } = await fixture({
			expiresAt: "2026-11-16T11:59:00.000Z",
		});
		await update({ laneDispatch: { state: "ready" } });
		expect((await admit()).rejectionCode).toBe("approval_blocked");
	});

	it("preserves an approval issued between two planning updates", async () => {
		const { update, admit, propose, approveProposal } = await fixture({
			approve: false,
		});
		const held = await update({ laneDispatch: { state: "held" } });
		const reviewedAt = "2026-11-16T10:00:00.000Z";
		await propose("second", held.version, LATER, reviewedAt);
		await approveProposal("second", reviewedAt);
		await update({ laneDispatch: { state: "ready" } });
		expect((await admit()).decision).toBe("admitted");
	});

	it.each([undefined, 2])(
		"a planning writer losing its CAS cannot certify a peer's version (expected %s)",
		async (expectedWorkItemVersion) => {
			const { db, engine, url, update, admit } = await fixture();
			const peer = await createPostgresSessionStore(url);
			const batch = db.batch.bind(db);
			// A stray receipt would make the peer's unreviewed version eligible.
			vi.spyOn(db, "batch").mockImplementationOnce(async (statements) => {
				await peer.engine.query(
					"UPDATE work_items SET acceptance_contract=$1,version=2 WHERE id=$2",
					[{ version: 1, doneLooksLike: "Peer widened scope" }, ITEM],
				);
				return batch(statements);
			});
			try {
				await expect(
					update({ laneDispatch: { state: "ready" }, expectedWorkItemVersion }),
				).rejects.toMatchObject({ code: "NOT_READY" });
				expect(
					(
						await engine.query(
							"SELECT version::int, acceptance_contract FROM work_items WHERE org_id=$1 AND id=$2",
							[ORG, ITEM],
						)
					).rows,
				).toEqual([
					{
						version: 2,
						acceptance_contract: {
							version: 1,
							doneLooksLike: "Peer widened scope",
						},
					},
				]);
				expect(
					(
						await engine.query(
							"SELECT id FROM work_events WHERE org_id=$1 AND work_item_id=$2 AND event_type='work.specification_updated'",
							[ORG, ITEM],
						)
					).rows,
				).toEqual([]);
				expect((await admit()).rejectionCode).toBe("approval_blocked");
			} finally {
				await peer.close();
			}
		},
	);
});
