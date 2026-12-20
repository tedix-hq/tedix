import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { listReadyWork } from "./scheduler";

const ORG = "org-fictional";
const NOW = "2026-11-16T12:00:00.000Z";
const LATER = "2099-01-01T00:00:00.000Z";

async function seed(engine: PostgresTestEngine, highRisk: number) {
	await engine.query(
		"INSERT INTO organizations(id,name,slug) VALUES($1,'Fictional','fictional')",
		[ORG],
	);
	for (const user of ["requester", "approver"]) {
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
		"INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi',$1,'Tedi','tedi')",
		[ORG],
	);
	const insertItem = (...params: unknown[]) =>
		engine.query(
			"INSERT INTO work_items(id,org_id,title,disposition,risk_level,work_class,purpose_exception_expires_at,admission_spec_revision,created_at,accepted_at,executor_type,executor_id) VALUES($1,$2,$3,'accepted',$4,'maintenance',$5,$6,$7,$8,'external_agent','runner')",
			params,
		);
	const insertApproval = (...params: unknown[]) =>
		engine.query(
			"INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at,resolved_at) VALUES($1,$2,$3,1,'risk:high','admission',$4,'user','requester','user','approver','pending','Reviewed',$5,$6,$7)",
			params,
		);
	const insertDecision = (...params: unknown[]) =>
		engine.query(
			"INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES($1,$2,2,'approved','user','approver','Reviewed',$3)",
			params,
		);
	const created = "2026-11-16T00:00:00.000Z";
	for (let i = 0; i < highRisk; i++) {
		const id = `high-${i}`;
		await insertItem(id, ORG, id, "high", LATER, `rev-${id}`, created, created);
		await insertApproval(
			`approval-${id}`,
			ORG,
			id,
			{},
			LATER,
			created,
			created,
		);
		await insertDecision(`decision-${id}`, `approval-${id}`, created);
	}
	for (const risk of ["low", "medium"]) {
		const id = `${risk}-item`;
		await insertItem(id, ORG, id, risk, LATER, `rev-${id}`, created, created);
	}
}

async function countApprovalFactQueries(highRisk: number) {
	let approvalFactQueries = 0;
	const { db, engine, close } = await createMigratedPostgres((query) => {
		if (
			/work_approval_proposals|owner_delegation|external_agent_principals|dispatcher_health_reports/.test(
				query,
			) &&
			/^\s*select/i.test(query)
		)
			approvalFactQueries++;
	});
	onTestFinished(close);
	await seed(engine, highRisk);
	const queue = await listReadyWork(db, {
		orgId: ORG,
		executorType: "tedi",
		executorId: "tedi",
		now: NOW,
	});
	const {
		rows: [proposals],
	} = await engine.query<{ n: number }>(
		"SELECT count(*)::int AS n FROM work_approval_proposals WHERE org_id=$1",
		[ORG],
	);
	return {
		approvalFactQueries,
		candidates: queue.evaluatedCandidates,
		proposals: proposals?.n,
	};
}

describe("ready-work risk approvals", () => {
	it("reads approval facts in a fixed number of queries however many high-risk candidates there are", async () => {
		const few = await countApprovalFactQueries(2);
		const many = await countApprovalFactQueries(30);
		expect(few.candidates).toBe(4);
		expect(many.candidates).toBe(32);
		expect(few.approvalFactQueries).toBeGreaterThan(0);
		expect(many.approvalFactQueries).toBe(few.approvalFactQueries);
		// Approved Work needs no new request.
		expect(many.proposals).toBe(30);
	});
});
