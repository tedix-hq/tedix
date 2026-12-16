import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { listReadyWork } from "./scheduler";

const ORG = "org-fictional";
const NOW = "2026-11-16T12:00:00.000Z";
const LATER = "2099-01-01T00:00:00.000Z";

function seed(highRisk: number) {
	const sqlite = createMigratedSqlite();
	sqlite
		.prepare(
			"INSERT INTO organizations(id,name,slug) VALUES(?,'Fictional','fictional')",
		)
		.run(ORG);
	for (const user of ["requester", "approver"]) {
		sqlite
			.prepare("INSERT INTO users(id,email) VALUES(?,?)")
			.run(user, `${user}@example.com`);
		sqlite
			.prepare(
				"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES(?,?,?,?,?,'active')",
			)
			.run(user, ORG, user, user, `${user}@example.com`);
	}
	sqlite
		.prepare(
			"INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi',?,'Tedi','tedi')",
		)
		.run(ORG);
	const insertItem = sqlite.prepare(
		"INSERT INTO work_items(id,org_id,title,disposition,risk_level,work_class,purpose_exception_expires_at,admission_spec_revision,created_at,accepted_at,executor_type,executor_id) VALUES(?,?,?,'accepted',?,'maintenance',?,?,?,?,'external_agent','runner')",
	);
	const insertApproval = sqlite.prepare(
		"INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at,resolved_at) VALUES(?,?,?,1,'risk:high','admission','{}','user','requester','user','approver','pending','Reviewed',?,?,?)",
	);
	const insertDecision = sqlite.prepare(
		"INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES(?,?,2,'approved','user','approver','Reviewed',?)",
	);
	const created = "2026-11-16T00:00:00.000Z";
	for (let i = 0; i < highRisk; i++) {
		const id = `high-${i}`;
		insertItem.run(id, ORG, id, "high", LATER, `rev-${id}`, created, created);
		insertApproval.run(`approval-${id}`, ORG, id, LATER, created, created);
		insertDecision.run(`decision-${id}`, `approval-${id}`, created);
	}
	for (const risk of ["low", "medium"]) {
		const id = `${risk}-item`;
		insertItem.run(id, ORG, id, risk, LATER, `rev-${id}`, created, created);
	}
	return sqlite;
}

async function countApprovalFactQueries(highRisk: number) {
	const sqlite = seed(highRisk);
	let approvalFactQueries = 0;
	const db = createDbQueryClient(
		createD1Facade(sqlite, {
			onPrepare: (query) => {
				if (
					/work_approval_proposals|owner_delegation|external_agent_principals|dispatcher_health_reports/.test(
						query,
					) &&
					/^\s*select/i.test(query)
				)
					approvalFactQueries++;
			},
		}),
	);
	const queue = await listReadyWork(db, {
		orgId: ORG,
		executorType: "tedi",
		executorId: "tedi",
		now: NOW,
	});
	const proposals = sqlite
		.prepare("SELECT count(*) AS n FROM work_approval_proposals")
		.get() as { n: number };
	sqlite.close();
	return {
		approvalFactQueries,
		candidates: queue.evaluatedCandidates,
		proposals: proposals.n,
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
