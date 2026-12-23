import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import type { WorkBudgetScope } from "../../schema/work-budget";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite as migrated } from "../../test/migrated-sqlite";
import { createWorkItem } from "./work-item-create";
import { acceptWorkItem } from "./work-item-accept";
import { updateWorkItemSpecification } from "@tedix/db/queries/work-items/work-item-specification";
import { deriveWorkItemReadiness } from "./readiness";
import { listWorkItemReadinessProjection } from "./readiness-projection";
import {
	WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
	WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
} from "./admissions";
import {
	evaluateAndRecordWorkAdmission,
	prepareWorkAdmission,
	previewWorkAdmission,
} from "./admission-record";
import { replaceWorkAdmissionSpecification } from "./admission-specifications";
import {
	evaluateWorkAdmissionApprovals,
	requiredWorkAdmissionAuthorities,
} from "./admission-approval-policy";
import { proposeWorkApproval, decideWorkApproval } from "./approvals";
import {
	createOsApprovalRule,
	getOrganizationApprovalPolicy,
	setOsApprovalRuleEnabled,
} from "../os-approval-rules";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import { createApprovalRequest } from "../approvals/create";
import { resolveApprovalRequest } from "../approvals/resolve";
import { heartbeatWorkItemAttempt } from "./attempt-heartbeat";
import { startWorkItemAttempt } from "./attempts";
import {
	createWorkBudgetEnvelope,
	creditBudgetCardCurrent,
	findSessionWorkItem,
	getCreditBudgetsForWorkItem,
	updateWorkBudgetEnvelope,
} from "./budgets";
import { deliverCreditBudgetAlert } from "./credit-budget-alerts";
import { releaseWorkAdmissionHolds } from "./resources";
import { respondToWorkInteraction } from "./interaction-responses";
import { createWorkInteraction } from "./interactions";
import {
	reviewWorkInteraction,
	recordWorkInteractionReviewWake,
} from "./interaction-reviews";
import { listReadyWork } from "./scheduler";
import { listDueWorkInteractionReviews } from "./interaction-reviews";

// Build the template at collection: a cold chain replay inside a timed
// test lets shared-machine load decide the verdict.
migrated().close();

function expectSqlAbort(db: DatabaseSync, statement: string, pattern: RegExp) {
	expect(() => db.exec(statement)).toThrow(pattern);
}
// Scheduler and admission fixtures use a live operational purpose exception.
const LIVE_PURPOSE_EXCEPTION = "2026-09-01T00:00:00.000Z";

const coreSeed = `
		INSERT INTO organizations(id,name,slug) VALUES('org','Org','org');
		INSERT INTO users(id,email) VALUES('user','user@example.com');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('member','org','user','user','user@example.com','active');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('project','org','project','Project','2026-08-20T00:00:00.000Z');
		INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work','org','Work','completed','hygiene','${LIVE_PURPOSE_EXCEPTION}','revision-1','2026-08-20T00:00:00.000Z');
	`;
function seedCore(db: DatabaseSync) {
	db.exec(coreSeed);
}
function migratedWithTedi() {
	const db = migrated();
	seedCore(db);
	db.exec(
		"INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org','Tedi','tedi')",
	);
	return db;
}

function admitWithCapacity(db: DatabaseSync) {
	db.exec(
		`UPDATE work_items SET disposition='accepted' WHERE id='work'; INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','browser','exclusive',1,'2026-08-20T00:00:00.000Z'); INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('envelope','org','work_item','work',100,60,'USD','2026-08-20T00:00:00.000Z'); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'admission','org',id,version,admission_spec_revision,'tedi','tedi','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='work'; INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('rr-admission','org','admission','work','pool',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z'); INSERT INTO work_budget_reservations(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at) VALUES('br-admission','org','admission','work','envelope',1,60,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')`,
	);
}

function seedAdmissionFacts(
	db: DatabaseSync,
	{ resources = 0, budgets = 0 }: { resources?: number; budgets?: number },
) {
	const insertPool = db.prepare(
		"INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES(?,'org',?,'capacity',1,'2026-08-20T00:00:00.000Z')",
	);
	const insertRequirement = db.prepare(
		"INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work',?,1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
	);
	for (let index = 0; index < resources; index++) {
		const key = `resource-${index.toString().padStart(4, "0")}`;
		insertPool.run(`pool-${key}`, key);
		insertRequirement.run(key);
	}
	const insertCase = db.prepare(
		"INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES(?,'org','project',?,'incident','investigating','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
	);
	const insertCaseItem = db.prepare(
		"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES(?,'org',?,'work','2026-08-20T00:00:00.000Z')",
	);
	const insertEnvelope = db.prepare(
		"INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES(?,'org','case',?,10,1,'USD','2026-08-20T00:00:00.000Z')",
	);
	for (let index = 0; index < budgets; index++) {
		const caseId = `budget-case-${index.toString().padStart(4, "0")}`;
		insertCase.run(caseId, caseId);
		insertCaseItem.run(`link-${caseId}`, caseId);
		insertEnvelope.run(`budget-${index.toString().padStart(4, "0")}`, caseId);
	}
}

const workScope = { orgId: "org", workItemId: "work" };
const tediActor = { type: "tedi", id: "tedi" } as const;
const tediScope = {
	orgId: "org",
	executorType: "tedi",
	executorId: "tedi",
} as const;
const tediAdmission = {
	executorType: tediScope.executorType,
	executorId: tediScope.executorId,
	leaseTtlMs: 60_000,
};

const userActor = { type: "user", id: "user" } as const;
const tediQuestion = {
	...workScope,
	kind: "question",
	creator: tediActor,
	targetType: "user",
	targetId: "user",
} as const;

const reviewWakeAsk = {
	...tediQuestion,
	id: "human-ask",
	subject: "Review the hold",
	prompt: "A person must change the hold.",
	creator: userActor,
	metadata: { reason: "Execution remains held" },
	now: "2026-08-20T00:00:00.000Z",
};
const projectUpdate = {
	id: "shared-id",
	orgId: "org",
	projectId: "project",
	kind: "coordination",
	subject: "Update",
	prompt: "Original",
	creator: { type: "system", id: "tedix" },
	targetType: "user",
	targetId: "user",
	now: "2026-08-20T12:00:00.000Z",
} as const;

function admissionTarget(item: {
	id: string;
	version: number;
	admissionSpecRevision: string;
}) {
	return {
		orgId: "org",
		workItemId: item.id,
		expectedWorkItemVersion: item.version,
		expectedAdmissionSpecRevision: item.admissionSpecRevision,
	};
}

async function createItemBudget(
	db: Parameters<typeof createWorkBudgetEnvelope>[0],
) {
	return createWorkBudgetEnvelope(db, {
		id: "budget",
		orgId: "org",
		scopeType: "work_item",
		scopeId: "work",
		limitMicros: 100,
		reservationMicros: 10,
		now: "2026-08-20T01:00:00.000Z",
	});
}

describe("migrated Work factory raw-D1 invariants", () => {
	it("fails admission approval evaluation closed for stale or malformed receipts", () => {
		const item = {
			id: "work",
			version: 2,
			requiredAuthorities: ["deploy", "deploy"],
			riskLevel: "high" as const,
		};
		const deploy = {
			workItemId: item.id,
			workItemVersion: item.version,
			authorityKey: "deploy",
			action: "admission",
		};
		const risk = { ...deploy, authorityKey: "risk:high" };
		const invalidReceipts = [
			{ ...deploy, workItemVersion: 1 },
			{ ...risk, workItemId: "other" },
			{ ...deploy, action: "evaluate_repair" },
		];
		expect(evaluateWorkAdmissionApprovals(item, invalidReceipts)).toEqual({
			requiredAuthorities: ["deploy", "risk:high"],
			satisfiedAuthorities: [],
			missingAuthorities: ["deploy", "risk:high"],
			satisfied: false,
		});
		expect(evaluateWorkAdmissionApprovals(item, [deploy, risk])).toMatchObject({
			satisfiedAuthorities: ["deploy", "risk:high"],
			missingAuthorities: [],
			satisfied: true,
		});
		// Delegated authority covers only non-critical risk, never explicit authorities.
		expect(evaluateWorkAdmissionApprovals(item, [], true)).toEqual({
			requiredAuthorities: ["deploy", "risk:high"],
			satisfiedAuthorities: ["risk:high"],
			missingAuthorities: ["deploy"],
			satisfied: false,
		});
		expect(
			evaluateWorkAdmissionApprovals(
				{ ...item, riskLevel: "critical" },
				[],
				true,
			),
		).toMatchObject({
			missingAuthorities: ["deploy", "risk:critical"],
			satisfied: false,
		});
	});

	it("does not count same-day expired ISO reservations as active capacity", () => {
		const db = migratedWithTedi();
		db.exec(
			`UPDATE work_items SET disposition='accepted' WHERE id='work'; INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','browser','capacity',2,strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours')); INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',2,strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours')); INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('envelope','org','organization','org',200,60,'USD',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours')); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'admission-1','org',id,version,admission_spec_revision,'tedi','tedi','admitted',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours') FROM work_items WHERE id='work'; INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'admission-2','org',id,version,admission_spec_revision,'tedi','tedi','admitted',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours') FROM work_items WHERE id='work'; INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('resource','org','admission-1','work','pool',1,'browser',2,'active',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')); INSERT INTO work_budget_reservations(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at) VALUES('budget-1','org','admission-1','work','envelope',1,60,'active',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')),('budget-2','org','admission-2','work','envelope',1,60,'active',strftime('%Y-%m-%dT%H:%M:%fZ','now','-3 hours'),strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 hour')); UPDATE work_resource_pools SET capacity=1,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),version=2 WHERE id='pool'; UPDATE work_budget_envelopes SET limit_micros=60,updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),version=2 WHERE id='envelope'`,
		);
	});

	it("retains a terminal case's work links and refuses new ones", () => {
		const db = migrated();
		seedCore(db);
		db.exec(
			`INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,created_at) VALUES('work2','org','Work 2','accepted','revision-2','2026-08-20T00:00:00.000Z'); INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES('case','org','project','Case','incident','investigating','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES('case-link','org','case','work','2026-08-20T00:00:00.000Z'); UPDATE work_cases SET stage='closed',closed_at='2026-08-20T01:00:00.000Z',updated_at='2026-08-20T01:00:00.000Z',version=2 WHERE id='case'`,
		);
		expectSqlAbort(
			db,
			"INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES('link','org','case','work2','2026-08-20T00:00:00.000Z')",
			/closed case cannot accept work/,
		);
		expectSqlAbort(
			db,
			"DELETE FROM work_case_items WHERE id='case-link'",
			/retained/,
		);
	});

	it("linearizes approval decisions, forbids self approval, and retains immutable judgments", () => {
		const db = migrated();
		seedCore(db);
		db.exec(
			`UPDATE work_items SET disposition='accepted' WHERE id='work'; INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at) VALUES('proposal','org','work',1,'deploy','admission','{}','system','tedix','user','user','Need approval','2026-08-21T00:00:00.000Z','2026-08-20T00:00:00.000Z')`,
		);
		db.exec(
			`INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES('decision','proposal',2,'approved','user','user','Approved','2026-08-20T01:00:00.000Z')`,
		);
		expect(
			db
				.prepare(
					"SELECT status,version FROM work_approval_proposals WHERE id='proposal'",
				)
				.get(),
		).toEqual({ status: "approved", version: 2 });
		expectSqlAbort(
			db,
			`INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES('loser','proposal',2,'rejected','user','user','No','2026-08-20T01:00:00.000Z')`,
			/resolution race/,
		);
		expectSqlAbort(
			db,
			"UPDATE work_approval_decisions SET rationale='changed' WHERE id='decision'",
			/immutable/,
		);
		expectSqlAbort(
			db,
			`INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at) VALUES('self','org','work',1,'other','admission','{}','user','user','user','user','Self','2026-08-21T00:00:00.000Z','2026-08-20T00:00:00.000Z')`,
			/self approval/,
		);
		db.exec(
			`INSERT INTO work_project_health_judgments(id,org_id,project_id,status,summary,actor_type,actor_id,observed_at) VALUES('health','org','project','on_track','Healthy','user','user','2026-08-20T00:00:00.000Z')`,
		);
		expectSqlAbort(
			db,
			"UPDATE work_project_health_judgments SET summary='forged' WHERE id='health'",
			/immutable/,
		);
		expectSqlAbort(
			db,
			"DELETE FROM work_project_health_judgments WHERE id='health'",
			/immutable/,
		);
	});

	it.each([
		"missing audit",
		"wrong human",
		"wrong tedi",
		"changed content",
		"stale version",
		"expired",
		"inactive tedi",
		"foreign tedi",
		"changed source",
	])("rejects forged migrated question delegation: %s", (invalid) => {
		const sqlite = migrated();
		seedCore(sqlite);
		if (invalid === "foreign tedi")
			sqlite.exec(
				"INSERT INTO organizations(id,name,slug) VALUES('foreign','Foreign','foreign')",
			);
		sqlite
			.prepare(
				"INSERT INTO tedis(id,organization_id,name,slug,status) VALUES('worker',?,'Worker','worker','active')",
			)
			.run(invalid === "foreign tedi" ? "foreign" : "org");
		sqlite.exec(
			"INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,expires_at,metadata) VALUES('request','org','work','question','Question','Answer?','system','tedix','user','user','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','{}')",
		);
		const audit = {
			delegation: {
				fromType: "user",
				fromId: invalid === "wrong human" ? "other" : "user",
				toTediId: invalid === "wrong tedi" ? "other" : "worker",
				delegatedAt:
					invalid === "expired"
						? "2026-08-20T03:00:00.000Z"
						: "2026-08-20T01:00:00.000Z",
			},
		};
		if (invalid === "inactive tedi")
			sqlite.exec("UPDATE tedis SET status='paused' WHERE id='worker'");
		const metadata =
			invalid === "missing audit"
				? {}
				: invalid === "changed source"
					? { ...audit, source: "forged" }
					: audit;
		expect(() =>
			sqlite
				.prepare(
					"UPDATE work_interactions SET target_type='tedi',target_id='worker',metadata=?,version=?,subject=? WHERE id='request'",
				)
				.run(
					JSON.stringify(metadata),
					invalid === "stale version" ? 1 : 2,
					invalid === "changed content" ? "Forged" : "Question",
				),
		).toThrow(/delegation|immutable/);
	});

	it("fences interaction responders, freezes content and permits only exact lifecycle transitions", () => {
		const db = migrated();
		seedCore(db);
		db.exec(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at) VALUES('request','org','work','question','Question','Answer?','system','tedix','user','user','2026-08-20T00:00:00.000Z')`,
		);
		db.exec(
			`INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES('response','org','request',2,'fence-1','user','user','Answer','answer',1,'2026-08-20T01:00:00.000Z')`,
		);
		expect(
			db
				.prepare(
					"SELECT status,version,resolution_fence FROM work_interactions WHERE id='request'",
				)
				.get(),
		).toEqual({ status: "resolved", version: 2, resolution_fence: "fence-1" });
		expectSqlAbort(
			db,
			`INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES('loser','org','request',2,'fence-2','user','user','Other','answer',1,'2026-08-20T01:00:00.000Z')`,
			/resolution race|stale/,
		);
		expectSqlAbort(
			db,
			"UPDATE work_interaction_responses SET body='forged' WHERE id='response'",
			/immutable/,
		);
		db.exec(
			`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,created_at,expires_at) VALUES('frozen','org','work','question','Question','Answer?','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')`,
		);
		expectSqlAbort(
			db,
			"UPDATE work_interactions SET subject='forged',status='cancelled',cancelled_at='2026-08-20T01:00:00.000Z',resolution_fence='fence',version=2 WHERE id='frozen'",
			/immutable fields/,
		);
		expectSqlAbort(
			db,
			"UPDATE work_interactions SET status='resolved',resolution_fence='fence',version=2 WHERE id='frozen'",
			/transition/,
		);
		expectSqlAbort(
			db,
			`INSERT INTO work_interaction_responses(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at) VALUES('wrong-kind','org','frozen',2,'fence','user','user','Update','coordination_update',1,'2026-08-20T01:00:00.000Z')`,
			/kind does not match/,
		);
		db.exec(
			"UPDATE work_interactions SET status='cancelled',cancelled_at='2026-08-20T01:00:00.000Z',resolution_fence='fence',version=2 WHERE id='frozen'",
		);
		expectSqlAbort(
			db,
			"UPDATE work_interactions SET status='open',version=3 WHERE id='frozen'",
			/transition/,
		);
	});

	it("enforces exact reservation tuples, capacity, CAS floors, and lifecycle coupling", () => {
		const db = migratedWithTedi();
		admitWithCapacity(db);
		expectSqlAbort(
			db,
			"INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('released-at-birth','org','admission','work','pool',1,'browser',1,'released','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
			/initial state/,
		);
		expectSqlAbort(
			db,
			"INSERT INTO work_budget_reservations(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at) VALUES('consumed-at-birth','org','admission','work','envelope',1,60,'consumed','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
			/initial state/,
		);
		expectSqlAbort(
			db,
			"UPDATE work_resource_pools SET capacity=1 WHERE id='pool'",
			/scope\/version/,
		);
		expectSqlAbort(
			db,
			"UPDATE work_resource_pools SET capacity=0,version=2 WHERE id='pool'",
			/capacity/,
		);
		expectSqlAbort(
			db,
			"UPDATE work_budget_envelopes SET limit_micros=50,version=2 WHERE id='envelope'",
			/budget below commitments|CHECK constraint/,
		);
		db.exec(
			"INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,created_at) VALUES('work2','org','Work 2','accepted','revision-2','2026-08-20T00:00:00.000Z'); INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work2','browser',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) VALUES('admission2','org','work2',1,'revision-2','tedi','tedi','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z')",
		);
		expectSqlAbort(
			db,
			"INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('rr2','org','admission2','work2','pool',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
			/capacity exhausted/,
		);
		expectSqlAbort(
			db,
			"INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('forged','org','admission','work2','pool',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
			/does not match/,
		);
		db.exec(
			"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES('attempt','admission','work','org','tedi','tedi','running',1,'2026-08-20T00:30:00.000Z','2026-08-20T00:30:00.000Z','2026-08-20T02:00:00.000Z'); UPDATE work_attempts SET heartbeat_at='2026-08-20T01:00:00.000Z',expires_at='2026-08-20T03:00:00.000Z',version=2 WHERE id='attempt'; UPDATE work_resource_reservations SET expires_at='2026-08-20T03:00:00.000Z',version=2 WHERE admission_id='admission'; UPDATE work_budget_reservations SET expires_at='2026-08-20T03:00:00.000Z',version=2 WHERE admission_id='admission'; UPDATE work_attempts SET runtime_state='finished',outcome='succeeded',finished_at='2026-08-20T01:30:00.000Z',version=3 WHERE id='attempt'; UPDATE work_resource_reservations SET state='released',settled_at='2026-08-20T01:30:00.000Z',version=3 WHERE admission_id='admission'; UPDATE work_budget_reservations SET state='consumed',consumed_micros=60,settled_at='2026-08-20T01:30:00.000Z',version=3 WHERE admission_id='admission'",
		);
		expectSqlAbort(
			db,
			"DELETE FROM work_budget_reservations WHERE admission_id='admission'",
			/retained/,
		);
	});

	it("requires active executor/session receipts and time-windowed rejection keys", () => {
		const db = migratedWithTedi();
		db.exec(
			`UPDATE work_items SET disposition='accepted' WHERE id='work'; INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('agent','org','agent','Agent','api_key','binding','system','tedix'); INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('session','org','agent','session-key','codex','1','openai','gpt','1','verified','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) SELECT 'external-admission','org',id,version,admission_spec_revision,'external_agent','agent','session','session-key','admitted','2026-08-20T00:00:00.000Z','2026-08-20T01:00:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='work'; UPDATE external_agent_sessions SET status='ended',ended_at='2026-08-20T00:10:00.000Z' WHERE id='session'`,
		);
		expectSqlAbort(
			db,
			`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) SELECT 'inactive','org',id,version,admission_spec_revision,'external_agent','agent','session','session-key','admitted','2026-08-20T00:20:00.000Z','2026-08-20T01:00:00.000Z','2026-08-20T00:20:00.000Z' FROM work_items WHERE id='work'`,
			/inactive external/,
		);
		db.exec(
			`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,rejection_code,rejection_reason,rejection_key,decided_at,expires_at,created_at) SELECT 'reject-1','org',id,version,admission_spec_revision,'tedi','tedi','rejected','budget_blocked','No budget','window-1','2026-08-20T00:00:00.000Z','2026-08-20T00:01:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='work'`,
		);
		expectSqlAbort(
			db,
			`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,rejection_code,rejection_reason,rejection_key,decided_at,expires_at,created_at) SELECT 'reject-duplicate','org',id,version,admission_spec_revision,'tedi','tedi','rejected','budget_blocked','No budget','window-1','2026-08-20T00:00:30.000Z','2026-08-20T00:01:00.000Z','2026-08-20T00:00:30.000Z' FROM work_items WHERE id='work'`,
			/UNIQUE/,
		);
		db.exec(
			`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,rejection_code,rejection_reason,rejection_key,decided_at,expires_at,created_at) SELECT 'reject-2','org',id,version,admission_spec_revision,'tedi','tedi','rejected','budget_blocked','No budget','window-2','2026-08-20T00:01:00.000Z','2026-08-20T00:02:00.000Z','2026-08-20T00:01:00.000Z' FROM work_items WHERE id='work'`,
		);
	});

	it.each([
		[
			"at both caps",
			WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
			WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
			null,
		],
		[
			"past the resource cap",
			WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP + 1,
			0,
			/resource requirement facts exceed admission cap/,
		],
		[
			"past the budget cap",
			0,
			WORK_ADMISSION_BUDGET_ENVELOPE_CAP + 1,
			/budget envelope facts exceed admission cap/,
		],
	] as const)(
		"checks authoritative admission facts %s",
		async (_label, resources, budgets, triggerError) => {
			const sqlite = migratedWithTedi();
			sqlite.exec(
				"UPDATE work_items SET disposition='accepted' WHERE id='work'",
			);
			seedAdmissionFacts(sqlite, { resources, budgets });
			const db = createDbQueryClient(createD1Facade(sqlite));
			const admission = await evaluateAndRecordWorkAdmission(db, {
				...tediAdmission,
				...workScope,
				id: "bounded-admission",
				expectedWorkItemVersion: 1,
				expectedAdmissionSpecRevision: "revision-1",
				now: "2026-08-20T01:00:00.000Z",
			});
			const count = (table: string) =>
				sqlite.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get()?.count;
			expect(count("work_resource_reservations")).toBe(
				triggerError ? 0 : resources,
			);
			expect(count("work_budget_reservations")).toBe(
				triggerError ? 0 : budgets,
			);
			if (triggerError) {
				expect(admission).toMatchObject({
					decision: "rejected",
					rejectionCode: "evaluation_required",
				});
				expect(count("work_admissions WHERE decision='admitted'")).toBe(0);
				expectSqlAbort(
					sqlite,
					`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'direct-admission','org',id,version,admission_spec_revision,'tedi','tedi','admitted','2026-08-20T01:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T01:00:00.000Z' FROM work_items WHERE id='work'`,
					triggerError,
				);
			} else {
				expect(admission.decision).toBe("admitted");
			}
		},
	);

	it("uses indexed lookups for every heartbeat mutation on the migrated schema", async () => {
		const sqlite = migratedWithTedi();
		admitWithCapacity(sqlite);
		const { attempt } = await startWorkItemAttempt(
			createDbQueryClient(createD1Facade(sqlite)),
			{
				priceRunnerSample: async () => null,
				...workScope,
				executor: tediActor,
				admissionId: "admission",
				startedAt: "2026-08-20T00:10:00.000Z",
				expiresAt: "2026-08-20T02:00:00.000Z",
			},
		);
		sqlite.exec(`
			INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at)
			VALUES('editor','org','editor','exclusive',1,'2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at)
			VALUES('org','work','editor',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,reserved_at,expires_at)
			VALUES('rr-editor','org','admission','work','editor',1,'editor',1,'2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z');
		`);
		const facade = createD1Facade(sqlite);
		const prepared = vi.spyOn(facade, "prepare");
		await heartbeatWorkItemAttempt(createDbQueryClient(facade), {
			...workScope,
			attemptId: attempt.id,
			executor: tediActor,
			heartbeatAt: "2026-08-20T00:30:00.000Z",
			leaseTtlMs: 60_000,
		});
		expect(
			sqlite
				.prepare(
					"SELECT id FROM work_resource_reservations WHERE expires_at='2026-08-20T00:31:00.000Z' ORDER BY id",
				)
				.all(),
		).toEqual([{ id: "rr-admission" }, { id: "rr-editor" }]);
		const updates = prepared.mock.calls.map(([query]) => query);
		for (const query of updates) {
			const plan = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all(...Array.from(query.matchAll(/\?/g), () => null));
			const details = plan.map((row) => row.detail).join("\n");
			expect(details).not.toMatch(/\bSCAN\b/);
			expect(details).toMatch(/SEARCH work_attempts USING INDEX .* \(id=\?\)/);
			if (query.startsWith('update "work_resource_reservations"'))
				expect(details).toContain(
					"uniq_work_resource_reservation_admission_key (admission_id=?)",
				);
			if (query.startsWith('update "work_budget_reservations"'))
				expect(details).toContain(
					"uniq_work_budget_reservation_admission_envelope (admission_id=?)",
				);
		}
		const before = sqlite
			.prepare("SELECT * FROM work_resource_reservations ORDER BY id")
			.all();
		for (const scope of [
			{ orgId: "other", workItemId: "work", executorId: "tedi" },
			{ orgId: "org", workItemId: "other", executorId: "tedi" },
			{ orgId: "org", workItemId: "work", executorId: "intruder" },
		]) {
			await expect(
				heartbeatWorkItemAttempt(createDbQueryClient(facade), {
					orgId: scope.orgId,
					workItemId: scope.workItemId,
					attemptId: attempt.id,
					executor: { type: "tedi", id: scope.executorId },
					heartbeatAt: "2026-08-20T00:30:30.000Z",
					leaseTtlMs: 60_000,
				}),
			).rejects.toMatchObject({ code: "STALE_ATTEMPT" });
		}
		expect(
			sqlite
				.prepare("SELECT * FROM work_resource_reservations ORDER BY id")
				.all(),
		).toEqual(before);
	});

	it("rolls back a D1 budget update when the revision trigger aborts", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		const db = createDbQueryClient(createD1Facade(sqlite));
		const created = await createItemBudget(db);
		sqlite.exec(
			"CREATE TRIGGER reject_budget_spec_bump BEFORE UPDATE ON work_items BEGIN SELECT RAISE(ABORT,'reject bump'); END",
		);
		await expect(
			updateWorkBudgetEnvelope(db, {
				orgId: "org",
				envelopeId: created.id,
				expectedVersion: created.version,
				limitMicros: 130,
				now: "2026-08-20T03:00:00.000Z",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			sqlite
				.prepare(
					"SELECT limit_micros,version FROM work_budget_envelopes WHERE id='budget'",
				)
				.get(),
		).toEqual({ limit_micros: 100, version: 1 });
	});

	it("revalidates expiry, resource pool, capabilities, and approvals at attempt start", () => {
		const expiry = "2026-08-20T02:00:00.000Z";
		const refusesStart = (
			db: DatabaseSync,
			expiry: string | null,
			error: RegExp,
		) => {
			const stmt = db.prepare(
				"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at) VALUES('attempt','admission','work','org','tedi','tedi','running',1,'2026-08-20T00:30:00.000Z','2026-08-20T00:30:00.000Z',?)",
			);
			expect(() => stmt.run(expiry)).toThrow(error);
		};
		const poolDb = migratedWithTedi();
		admitWithCapacity(poolDb);
		refusesStart(poolDb, null, /active admission/);
		poolDb.exec(
			"UPDATE work_resource_pools SET enabled=0,updated_at='2026-08-20T00:20:00.000Z',version=2 WHERE id='pool'",
		);
		refusesStart(poolDb, expiry, /pool revoked/);
		const capDb = migratedWithTedi();
		capDb.exec(
			`UPDATE work_items SET required_capabilities='["browser"]',admission_spec_revision='cap-revision',updated_at='2026-08-20T00:00:00.000Z',version=2 WHERE id='work'; INSERT INTO org_capabilities(id,organization_id,name,slug,pace_layer,status,created_at) VALUES('cap','org','Browser','browser','record','active','2026-08-20T00:00:00.000Z'); INSERT INTO capability_links(id,capability_id,organization_id,entity_kind,entity_id,created_at) VALUES('link','cap','org','tedi','tedi','2026-08-20T00:00:00.000Z')`,
		);
		admitWithCapacity(capDb);
		capDb.exec(
			"UPDATE org_capabilities SET status='archived',archived_at='2026-08-20T00:20:00.000Z' WHERE id='cap'",
		);
		refusesStart(capDb, expiry, /capability revoked/);
		const approvalDb = migratedWithTedi();
		approvalDb.exec(
			`UPDATE work_items SET required_authorities='["deploy"]',admission_spec_revision='approval-revision',updated_at='2026-08-20T00:00:00.000Z',version=2 WHERE id='work'; INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at) VALUES('approval','org','work',2,'deploy','admission','{}','system','tedix','user','user','Approved','2026-08-20T00:20:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES('decision','approval',2,'approved','user','user','Approved','2026-08-20T00:10:00.000Z')`,
		);
		admitWithCapacity(approvalDb);
		refusesStart(approvalDb, expiry, /approval expired/);
	});

	it("rejects forged changes during a review wake on D1", async () => {
		const sqlite = migratedWithTedi();
		sqlite.exec(
			"UPDATE work_items SET disposition='accepted',accountable_owner_type='tedi',accountable_owner_id='tedi' WHERE id='work'",
		);
		sqlite.exec("UPDATE tedis SET status='active' WHERE id='tedi'");
		const db = createDbQueryClient(createD1Facade(sqlite));
		const ask = await createWorkInteraction(db, reviewWakeAsk);
		const now = "2026-08-24T00:00:00.000Z";
		await recordWorkInteractionReviewWake(db, ask, now, "owner-review-run");
		for (const change of [
			"target_id='other'",
			"version=version+1",
			"status='resolved'",
			"prompt='changed'",
		])
			expectSqlAbort(
				sqlite,
				`UPDATE work_interactions SET ${change},metadata=json_set(metadata,'$.followThrough.reviewRunId','forged') WHERE id='human-ask'`,
				/interaction/,
			);
		expectSqlAbort(
			sqlite,
			"UPDATE work_interactions SET metadata=json_set(metadata,'$.reason','changed','$.followThrough.reviewRunId','forged') WHERE id='human-ask'",
			/interaction/,
		);
	});

	it("guards owner follow-through on a human ask with migrated D1 triggers", async () => {
		const sqlite = migratedWithTedi();
		sqlite.exec("UPDATE work_items SET disposition='accepted' WHERE id='work'");
		const db = createDbQueryClient(createD1Facade(sqlite));
		await createWorkInteraction(db, {
			id: "ask",
			...tediQuestion,
			subject: "Fictional review",
			prompt: "Original question or update",
			now: "2026-08-20T22:00:00.000Z",
		});
		const reviewed = await reviewWorkInteraction(db, {
			orgId: "org",
			interactionId: "ask",
			expectedVersion: 1,
			actor: tediActor,
			action: "reask",
			note: "The source still needs a date.",
			now: "2026-08-24T08:00:00.000Z",
		});
		expect(reviewed.version).toBe(2);
		expect(reviewed.prompt).toBe("Original question or update");
		expectSqlAbort(
			sqlite,
			"UPDATE work_interactions SET creator_id='someone-else',metadata=json_set(metadata,'$.followThrough.note','forged') WHERE id='ask'",
			/immutable/,
		);
		expectSqlAbort(
			sqlite,
			"UPDATE work_interactions SET status='resolved',version=3,resolved_at='2026-08-24T08:01:00.000Z',resolution_fence='forged',metadata=json_set(metadata,'$.followThrough.note','forged') WHERE id='ask'",
			/maintenance transition/,
		);
		expectSqlAbort(
			sqlite,
			"UPDATE work_interactions SET metadata=json_set(metadata,'$.unrelated','forged') WHERE id='ask'",
			/delegation/,
		);
	});

	it("does not suppress D1 insert guards on interaction creation", async () => {
		const sqlite = migrated();
		seedCore(sqlite);
		const db = createDbQueryClient(createD1Facade(sqlite));
		await createWorkInteraction(db, projectUpdate);
		sqlite.exec(
			"CREATE TRIGGER reject_interaction BEFORE INSERT ON work_interactions BEGIN SELECT RAISE(ABORT,'insert rejected'); END",
		);
		await expect(
			createWorkInteraction(db, { ...projectUpdate, id: "new-id" }),
		).rejects.toThrow();
		expect(
			sqlite.prepare("SELECT id,org_id FROM work_interactions").all(),
		).toEqual([{ id: "shared-id", org_id: "org" }]);
	});
});

async function postgresFixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(coreSeed);
	await engine.exec(
		"INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org','Tedi','tedi')",
	);
	return { db, engine };
}
async function stopCreditBudget(limitMicros: number) {
	const { db, engine } = await postgresFixture();
	await engine.exec("UPDATE organization_members SET role='owner'");

	const now = "2026-08-20T00:00:00.000Z";
	const envelope = await createWorkBudgetEnvelope(db, {
		id: "00000000-0000-4000-8000-00000000b0d6",
		orgId: "org",
		scopeType: "project",
		scopeId: "project",
		limitMicros,
		reservationMicros: 0,
		currency: "credits",
		mode: "stop",
		now,
	});
	return { engine, db, envelope, now };
}

async function seedCodexSession(db: PostgresTestEngine) {
	await db.exec(`
		INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES('runner','org','runner','Runner','api_key','fixture-key','system','fixture');
		INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
		VALUES('session','org','runner','codex:fixture','codex','1','fixture','fixture','1','verified','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z');
	`);
	return {
		executorType: "external_agent" as const,
		executorId: "runner",
		executorSessionId: "session",
		externalSessionKey: "codex:fixture",
	};
}
const guardCreatedAt = "2026-08-20T00:00:00.000Z";
const guardStartedAt = "2026-08-20T00:30:00.000Z";
const guardExpiry = "2026-08-20T02:00:00.000Z";

function insertGuardAdmission(
	engine: PostgresTestEngine,
	{
		id = "admission",
		decidedAt = guardCreatedAt,
		expiresAt = guardExpiry,
		executor = tediScope,
	}: {
		id?: string;
		decidedAt?: string;
		expiresAt?: string;
		executor?: {
			executorType: string;
			executorId: string;
			executorSessionId?: string;
			externalSessionKey?: string;
		};
	} = {},
) {
	return engine.query(
		`INSERT INTO work_admissions(
			id,org_id,work_item_id,work_item_version,admission_spec_revision,
			executor_type,executor_id,executor_session_id,external_session_key,
			decision,decided_at,expires_at,created_at
		)
		SELECT $1,org_id,id,version,admission_spec_revision,$2,$3,$4,$5,
			'admitted',$6,$7,$6
		FROM work_items WHERE id='work'`,
		[
			id,
			executor.executorType,
			executor.executorId,
			executor.executorSessionId ?? null,
			executor.externalSessionKey ?? null,
			decidedAt,
			expiresAt,
		],
	);
}

function insertGuardAttempt(
	engine: PostgresTestEngine,
	expiresAt = guardExpiry,
) {
	return engine.query(
		`INSERT INTO work_attempts(
			id,admission_id,work_item_id,org_id,executor_type,executor_id,
			executor_session_id,external_session_key,runtime_state,attempt_number,
			started_at,heartbeat_at,expires_at
		)
		SELECT 'attempt',id,work_item_id,org_id,executor_type,executor_id,
			executor_session_id,external_session_key,'running',1,$1,$1,$2
		FROM work_admissions WHERE id='admission'`,
		[guardStartedAt, expiresAt],
	);
}

async function seedGuardBudget(engine: PostgresTestEngine) {
	await engine.exec(`
		INSERT INTO work_budget_envelopes(
			id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,mode,created_at
		) VALUES ('envelope','org','work_item','work',120,60,'USD','stop','${guardCreatedAt}')
	`);
}

function reserveGuardBudget(
	engine: PostgresTestEngine,
	admissionId = "admission",
	state = "active",
) {
	return engine.query(
		`INSERT INTO work_budget_reservations(
			id,org_id,admission_id,work_item_id,envelope_id,envelope_version,
			amount_micros,state,reserved_at,expires_at
		)
		SELECT 'budget-' || id,org_id,id,work_item_id,'envelope',1,60,$2,decided_at,expires_at
		FROM work_admissions WHERE id=$1`,
		[admissionId, state],
	);
}

async function seedGuardResource(engine: PostgresTestEngine, quantity = 1) {
	await engine.query(
		`
		INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at)
		VALUES ('pool','org','browser',$1,$2,$3)`,
		[quantity === 1 ? "exclusive" : "capacity", quantity, guardCreatedAt],
	);
	await engine.query(
		`INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at)
		VALUES ('org','work','browser',$1,$2,$2)`,
		[quantity, guardCreatedAt],
	);
}

function reserveGuardResource(engine: PostgresTestEngine, state = "active") {
	return engine.query(
		`
		INSERT INTO work_resource_reservations(
			id,org_id,admission_id,work_item_id,pool_id,pool_version,
			resource_key,quantity,state,reserved_at,expires_at
		)
		SELECT 'resource',a.org_id,a.id,a.work_item_id,'pool',1,'browser',req.quantity,$1,a.decided_at,a.expires_at
		FROM work_admissions a JOIN work_resource_requirements req
			ON req.org_id=a.org_id AND req.work_item_id=a.work_item_id AND req.resource_key='browser'
		WHERE a.id='admission'`,
		[state],
	);
}

function insertGuardProposal(
	engine: PostgresTestEngine,
	{
		requesterType = "system",
		requesterId = "tedix",
		expiresAt = guardExpiry,
	} = {},
) {
	return engine.query(
		`INSERT INTO work_approval_proposals(
			id,org_id,work_item_id,work_item_version,authority_key,action,proposal,
			requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at
		)
		SELECT 'proposal',org_id,id,version,'deploy','admission','{}',
			$1,$2,'user','user','Need approval',$3,$4
		FROM work_items WHERE id='work'`,
		[requesterType, requesterId, expiresAt, guardCreatedAt],
	);
}

function insertGuardDecision(engine: PostgresTestEngine, id = "decision") {
	return engine.query(
		`INSERT INTO work_approval_decisions(
			id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at
		) VALUES ($1,'proposal',2,'approved','user','user','Approved','2026-08-20T00:10:00.000Z')`,
		[id],
	);
}

describe("Work lifecycle guards on migrated Postgres", () => {
	async function acceptedWork() {
		const { engine } = await postgresFixture();
		await engine.exec(
			"UPDATE work_items SET disposition='accepted' WHERE id='work'",
		);
		return engine;
	}

	it("keeps existing Work links and refuses new links after a case closes", async () => {
		const { engine } = await postgresFixture();
		await engine.exec(`
			INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,created_at)
			VALUES ('work2','org','Work 2','accepted','revision-2','${guardCreatedAt}');
			INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at)
			VALUES ('case','org','project','Case','incident','investigating','system','tedix','${guardCreatedAt}','${guardCreatedAt}');
			INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at)
			VALUES ('existing','org','case','work','${guardCreatedAt}');
			UPDATE work_cases SET stage='closed',closed_at='${guardStartedAt}',updated_at='${guardStartedAt}',version=2 WHERE id='case';
		`);
		await expect(
			engine.exec(`INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at)
				VALUES ('new','org','case','work2','${guardStartedAt}')`),
		).rejects.toThrow("closed case cannot accept work");
		await expect(
			engine.exec("DELETE FROM work_case_items WHERE id='existing'"),
		).rejects.toThrow("closed case work links are retained");
		expect(
			(
				await engine.query(
					"SELECT work_item_id FROM work_case_items WHERE case_id='case'",
				)
			).rows,
		).toEqual([{ work_item_id: "work" }]);
	});

	it("ignores same-day expired reservations when shrinking a pool and budget envelope", async () => {
		const engine = await acceptedWork();
		const { rows } = await engine.query<{
			decided_at: string;
			expires_at: string;
		}>(`
			SELECT to_char(utc_midnight - interval '1 hour','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS decided_at,
				to_char(utc_midnight,'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at
			FROM (SELECT date_trunc('day', now() AT TIME ZONE 'UTC') AS utc_midnight) AS clock
		`);
		const { decided_at: decidedAt, expires_at: expiresAt } = rows[0]!;
		await seedGuardResource(engine, 2);
		await seedGuardBudget(engine);
		await insertGuardAdmission(engine, { decidedAt, expiresAt });
		await insertGuardAdmission(engine, { id: "second", decidedAt, expiresAt });
		expect((await reserveGuardResource(engine)).affectedRows).toBe(1);
		expect((await reserveGuardBudget(engine)).affectedRows).toBe(1);
		expect((await reserveGuardBudget(engine, "second")).affectedRows).toBe(1);

		expect(
			(
				await engine.query(
					"UPDATE work_resource_pools SET capacity=1,version=2 WHERE id='pool' RETURNING capacity::int,version::int",
				)
			).rows,
		).toEqual([{ capacity: 1, version: 2 }]);
		expect(
			(
				await engine.query(
					"UPDATE work_budget_envelopes SET limit_micros=60,version=2 WHERE id='envelope' RETURNING limit_micros::int,version::int",
				)
			).rows,
		).toEqual([{ limit_micros: 60, version: 2 }]);
	});

	it("rejects a duplicate rejection key and accepts the next window", async () => {
		const engine = await acceptedWork();
		const reject = (
			id: string,
			key: string,
			decidedAt: string,
			expiresAt: string,
		) =>
			engine.query(
				`INSERT INTO work_admissions(
					id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,
					decision,rejection_code,rejection_reason,rejection_key,decided_at,expires_at,created_at
				)
				SELECT $1,org_id,id,version,admission_spec_revision,'tedi','tedi',
					'rejected','budget_blocked','No budget',$2,$3,$4,$3
				FROM work_items WHERE id='work'`,
				[id, key, decidedAt, expiresAt],
			);
		expect(
			(await reject("first", "window-1", guardCreatedAt, guardStartedAt))
				.affectedRows,
		).toBe(1);
		await expect(
			reject(
				"duplicate",
				"window-1",
				"2026-08-20T00:15:00.000Z",
				guardStartedAt,
			),
		).rejects.toMatchObject({
			code: "23505",
			constraint: "uniq_work_admission_rejection_key",
		});
		expect(
			(await reject("second", "window-2", guardStartedAt, guardExpiry))
				.affectedRows,
		).toBe(1);
	});

	it("rejects forged field changes disguised as owner follow-through or a review wake", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(`
			UPDATE work_items SET disposition='accepted',accountable_owner_type='tedi',accountable_owner_id='tedi' WHERE id='work';
			UPDATE tedis SET status='active' WHERE id='tedi';
		`);
		await createWorkInteraction(db, {
			...reviewWakeAsk,
			id: "ask",
			creator: tediActor,
		});
		await reviewWorkInteraction(db, {
			orgId: "org",
			interactionId: "ask",
			expectedVersion: 1,
			actor: tediActor,
			action: "reask",
			note: "The source still needs a date.",
			now: "2026-08-24T00:00:00.000Z",
		});
		const ask = await createWorkInteraction(db, reviewWakeAsk);
		await recordWorkInteractionReviewWake(
			db,
			ask,
			"2026-08-24T00:00:00.000Z",
			"owner-review-run",
		);

		const forged = "'\"forged\"'::jsonb";
		for (const [change, message] of [
			["creator_id='someone-else'", "interaction immutable fields changed"],
			[
				"status='resolved',version=3,resolved_at='2026-08-24T00:01:00.000Z',resolution_fence='forged'",
				"invalid interaction maintenance transition",
			],
		]) {
			await expect(
				engine.exec(`UPDATE work_interactions SET ${change},
				metadata=jsonb_set(metadata,'{followThrough,note}',${forged}) WHERE id='ask'`),
			).rejects.toThrow(message);
		}
		const wake = `jsonb_set(metadata,'{followThrough,reviewRunId}',${forged})`;
		for (const change of [
			`target_id='other', metadata=${wake}`,
			`version=version+1, metadata=${wake}`,
			`status='resolved', metadata=${wake}`,
			`prompt='changed', metadata=${wake}`,
			`metadata=jsonb_set(${wake},'{reason}',${forged})`,
		]) {
			await expect(
				engine.exec(
					`UPDATE work_interactions SET ${change} WHERE id='human-ask'`,
				),
			).rejects.toThrow(/interaction/);
		}
	});

	it("requires active reservation inserts and versioned pool edits that preserve live capacity", async () => {
		const engine = await acceptedWork();
		await seedGuardResource(engine, 2);
		await seedGuardBudget(engine);
		const { rows } = await engine.query<{ expires_at: string }>(`
			SELECT to_char((now() AT TIME ZONE 'UTC') + interval '1 day','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at
		`);
		await insertGuardAdmission(engine, { expiresAt: rows[0]!.expires_at });
		await expect(reserveGuardResource(engine, "released")).rejects.toThrow(
			"invalid resource reservation initial state",
		);
		await expect(
			reserveGuardBudget(engine, "admission", "consumed"),
		).rejects.toThrow("invalid budget reservation initial state");
		expect((await reserveGuardResource(engine)).affectedRows).toBe(1);
		expect((await reserveGuardBudget(engine)).affectedRows).toBe(1);
		await expect(
			engine.exec("UPDATE work_resource_pools SET capacity=3 WHERE id='pool'"),
		).rejects.toThrow("resource pool scope/version is immutable");
		await expect(
			engine.exec(
				"UPDATE work_resource_pools SET capacity=1,version=2 WHERE id='pool'",
			),
		).rejects.toThrow("resource capacity below active reservations");
		await expect(
			engine.exec(
				"DELETE FROM work_budget_reservations WHERE admission_id='admission'",
			),
		).rejects.toThrow("budget reservations are retained");
	});

	it("fences approval resolution and retains the original decision and scope", async () => {
		const engine = await acceptedWork();
		await expect(
			insertGuardProposal(engine, {
				requesterType: "user",
				requesterId: "user",
			}),
		).rejects.toMatchObject({ message: "self approval is forbidden" });
		await insertGuardProposal(engine);
		const resolve = `status='approved',version=2,resolution_fence='forged',resolved_at='${guardStartedAt}'`;
		await expect(
			engine.exec(
				`UPDATE work_approval_proposals SET ${resolve},authority_key='other' WHERE id='proposal'`,
			),
		).rejects.toMatchObject({ message: "approval scope is immutable" });
		await expect(
			engine.exec(
				`UPDATE work_approval_proposals SET ${resolve} WHERE id='proposal'`,
			),
		).rejects.toMatchObject({
			message: "approval resolution requires decision receipt",
		});
		await insertGuardDecision(engine);
		expect(
			(
				await engine.query(
					"SELECT status,version FROM work_approval_proposals WHERE id='proposal'",
				)
			).rows,
		).toEqual([{ status: "approved", version: 2 }]);
		await expect(insertGuardDecision(engine, "loser")).rejects.toMatchObject({
			message: "approval decision lost resolution race",
		});
		for (const statement of [
			"UPDATE work_approval_decisions SET rationale='changed' WHERE id='decision'",
			"DELETE FROM work_approval_decisions WHERE id='decision'",
		]) {
			await expect(engine.exec(statement)).rejects.toMatchObject({
				message: "approval decisions are immutable",
			});
		}
	});

	it("rejects an expired admission and prevents altering or deleting an admitted receipt", async () => {
		const engine = await acceptedWork();
		await expect(
			insertGuardAdmission(engine, { expiresAt: guardCreatedAt }),
		).rejects.toMatchObject({
			message: "expired admission",
		});
		await insertGuardAdmission(engine);
		for (const statement of [
			`UPDATE work_admissions SET expires_at='${guardStartedAt}' WHERE id='admission'`,
			"DELETE FROM work_admissions WHERE id='admission'",
		]) {
			await expect(engine.exec(statement)).rejects.toMatchObject({
				message: "admissions are immutable",
			});
		}
	});

	it.each([
		[
			"at both caps",
			WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP,
			WORK_ADMISSION_BUDGET_ENVELOPE_CAP,
			null,
		],
		[
			"past the resource cap",
			WORK_ADMISSION_RESOURCE_REQUIREMENT_CAP + 1,
			0,
			"resource requirement facts exceed admission cap",
		],
		[
			"past the budget cap",
			0,
			WORK_ADMISSION_BUDGET_ENVELOPE_CAP + 1,
			"budget envelope facts exceed admission cap",
		],
	] as const)(
		"enforces admission fact bounds %s",
		async (_scenario, resources, budgets, message) => {
			const engine = await acceptedWork();
			await engine.query(
				`INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at)
			SELECT 'pool-' || n,'org','resource-' || n,'capacity',1,$2 FROM generate_series(1,$1::int) n`,
				[resources, guardCreatedAt],
			);
			await engine.query(
				`INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at)
			SELECT 'org','work','resource-' || n,1,$2,$2 FROM generate_series(1,$1::int) n`,
				[resources, guardCreatedAt],
			);
			await engine.query(
				`INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at)
			SELECT 'case-' || n,'org','project','Budget case','incident','investigating','system','tedix',$2,$2
			FROM generate_series(1,$1::int) n`,
				[budgets, guardCreatedAt],
			);
			await engine.exec(`
			INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at)
			SELECT 'link-' || id,org_id,id,'work',created_at FROM work_cases;
			INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at)
			SELECT 'budget-' || id,org_id,'case',id,10,1,'USD',created_at FROM work_cases;
		`);
			const insert = insertGuardAdmission(engine);
			if (message) await expect(insert).rejects.toMatchObject({ message });
			else expect((await insert).affectedRows).toBe(1);
		},
	);

	it("rechecks the external executor session at admission and Attempt start", async () => {
		const engine = await acceptedWork();
		const executor = await seedCodexSession(engine);
		await insertGuardAdmission(engine, { executor });
		await engine.exec(`
			UPDATE external_agent_sessions SET status='ended',ended_at='2026-08-20T00:20:00.000Z' WHERE id='session'
		`);
		await expect(
			insertGuardAdmission(engine, {
				id: "after-end",
				executor,
				decidedAt: guardStartedAt,
			}),
		).rejects.toMatchObject({ message: "inactive external executor session" });
		await expect(insertGuardAttempt(engine)).rejects.toMatchObject({
			message: "inactive external executor session",
		});
	});

	it("rechecks approval expiry after admission", async () => {
		const engine = await acceptedWork();
		await engine.exec(`UPDATE work_items SET required_authorities='["deploy"]',
			admission_spec_revision='approval-revision',updated_at='${guardCreatedAt}',version=2 WHERE id='work'`);
		await insertGuardProposal(engine, {
			expiresAt: "2026-08-20T00:20:00.000Z",
		});
		await insertGuardDecision(engine);
		await insertGuardAdmission(engine, {
			decidedAt: "2026-08-20T00:15:00.000Z",
		});
		await expect(insertGuardAttempt(engine)).rejects.toMatchObject({
			message: "attempt approval expired or revoked",
		});
	});

	it("rechecks capability revocation after admission", async () => {
		const engine = await acceptedWork();
		await engine.exec(`
			UPDATE work_items SET required_capabilities='["browser"]',
				admission_spec_revision='capability-revision',updated_at='${guardCreatedAt}',version=2 WHERE id='work';
			INSERT INTO org_capabilities(id,organization_id,name,slug,pace_layer,status,created_at)
			VALUES ('cap','org','Browser','browser','record','active','${guardCreatedAt}');
			INSERT INTO capability_links(id,capability_id,organization_id,entity_kind,entity_id,created_at)
			VALUES ('link','cap','org','tedi','tedi','${guardCreatedAt}');
		`);
		await insertGuardAdmission(engine);
		await engine.exec(
			"UPDATE org_capabilities SET status='archived',archived_at='2026-08-20T00:20:00.000Z' WHERE id='cap'",
		);
		await expect(insertGuardAttempt(engine)).rejects.toMatchObject({
			message: "attempt capability revoked",
		});
	});

	it("requires matching lease and reservation receipts and rechecks the resource pool at start", async () => {
		const engine = await acceptedWork();
		await seedGuardResource(engine);
		await seedGuardBudget(engine);
		await insertGuardAdmission(engine);
		await expect(
			insertGuardAttempt(engine, guardStartedAt),
		).rejects.toMatchObject({
			message: "attempt does not match active admission",
		});
		await expect(insertGuardAttempt(engine)).rejects.toMatchObject({
			message: "attempt resource reservation missing or pool revoked",
		});
		await reserveGuardResource(engine);
		await expect(insertGuardAttempt(engine)).rejects.toMatchObject({
			message: "attempt budget reservation missing",
		});
		await reserveGuardBudget(engine);
		await engine.exec(
			"UPDATE work_resource_pools SET enabled=false,version=2,updated_at='2026-08-20T00:20:00.000Z' WHERE id='pool'",
		);
		await expect(insertGuardAttempt(engine)).rejects.toMatchObject({
			message: "attempt resource reservation missing or pool revoked",
		});
	});

	it("rejects budget exhaustion and a limit below active commitments", async () => {
		const engine = await acceptedWork();
		await seedGuardBudget(engine);
		// The limit guard compares against the database clock, unlike the insert guard.
		const {
			rows: [expiry],
		} = await engine.query<{ expires_at: string }>(
			`SELECT to_char((now() AT TIME ZONE 'UTC') + interval '1 day',
				'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS expires_at`,
		);
		for (const id of ["first", "second", "third"]) {
			await insertGuardAdmission(engine, { id, expiresAt: expiry!.expires_at });
		}
		await reserveGuardBudget(engine, "first");
		await reserveGuardBudget(engine, "second");
		await expect(reserveGuardBudget(engine, "third")).rejects.toMatchObject({
			message: "budget exhausted",
		});
		// The new limit still fits one reservation; only the aggregate violates it.
		await expect(
			engine.exec(
				"UPDATE work_budget_envelopes SET limit_micros=100,version=2 WHERE id='envelope'",
			),
		).rejects.toMatchObject({ message: "budget below commitments" });
	});

	it("requires settlement or timeout before changing a running Attempt's reservations", async () => {
		const engine = await acceptedWork();
		await seedGuardResource(engine);
		await seedGuardBudget(engine);
		await insertGuardAdmission(engine);
		await reserveGuardResource(engine);
		await reserveGuardBudget(engine);
		expect((await insertGuardAttempt(engine)).affectedRows).toBe(1);
		for (const kind of ["budget", "resource"]) {
			for (const [state, action, reason] of [
				["released", "release", "settlement or losing start"],
				["consumed", "consume", "settlement"],
				["expired", "expiry", "timeout"],
			]) {
				const amount =
					kind === "budget" && state === "consumed"
						? ",consumed_micros=60"
						: "";
				await expect(
					engine.exec(
						`UPDATE work_${kind}_reservations SET state='${state}',version=2,settled_at='${guardExpiry}'${amount}
					WHERE admission_id='admission'`,
					),
				).rejects.toMatchObject({
					message: `${kind} ${action} lacks ${reason}`,
				});
			}
		}
	});

	it("requires a current authorized responder and a receipt for a lifecycle transition", async () => {
		const { engine } = await postgresFixture();
		await engine.exec(`
			INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at)
			VALUES ('request','org','work','question','Question','Answer?','system','tedix','user','user','${guardCreatedAt}')
		`);
		const resolve = `status='resolved',resolved_at='${guardStartedAt}',resolution_fence='answer-fence',version=2`;
		await expect(
			engine.exec(`UPDATE work_interactions SET ${resolve} WHERE id='request'`),
		).rejects.toMatchObject({
			message: "interaction response receipt missing",
		});
		await expect(
			engine.exec(`UPDATE work_interactions SET status='cancelled',cancelled_at='${guardStartedAt}',
				resolution_fence='cancel-fence',version=2,subject='forged' WHERE id='request'`),
		).rejects.toMatchObject({
			message: "interaction immutable fields changed",
		});
		const respond = (
			id: string,
			version: number,
			responderType: string,
			responderId: string,
			kind = "answer",
		) =>
			engine.query(
				`INSERT INTO work_interaction_responses(
					id,org_id,interaction_id,resolved_request_version,resolution_fence,
					responder_type,responder_id,body,response_kind,resolves_request,responded_at
				) VALUES ($1,'org','request',$2,'answer-fence',$3,$4,'Answer',$5,true,$6)`,
				[id, version, responderType, responderId, kind, guardStartedAt],
			);
		await expect(
			respond("wrong-responder", 2, "tedi", "tedi"),
		).rejects.toMatchObject({
			message: "interaction response is stale or unauthorized",
		});
		await expect(
			respond("stale-version", 1, "user", "user"),
		).rejects.toMatchObject({
			message: "interaction response is stale or unauthorized",
		});
		await expect(
			respond("wrong-kind", 2, "user", "user", "coordination_update"),
		).rejects.toMatchObject({
			message: "interaction response kind does not match request",
		});
		await respond("answer", 2, "user", "user");
		expect(
			(
				await engine.query(
					"SELECT status,version,resolution_fence FROM work_interactions WHERE id='request'",
				)
			).rows,
		).toEqual([
			{ status: "resolved", version: 2, resolution_fence: "answer-fence" },
		]);
		await expect(respond("loser", 2, "user", "user")).rejects.toMatchObject({
			message: "interaction response lost resolution race",
		});
		await expect(
			engine.exec(
				"UPDATE work_interaction_responses SET body='forged' WHERE id='answer'",
			),
		).rejects.toMatchObject({ message: "interaction responses are immutable" });
		await expect(
			engine.exec(
				"UPDATE work_interactions SET status='open',resolved_at=NULL,resolution_fence=NULL,version=3 WHERE id='request'",
			),
		).rejects.toMatchObject({ message: "invalid interaction transition" });
	});

	it("rejects transitive case cycles and freezes dependencies of closed cases", async () => {
		const { engine } = await postgresFixture();
		await engine.exec(`
			INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at)
			SELECT id,'org','project',id,'incident','investigating','system','tedix','${guardCreatedAt}','${guardCreatedAt}'
			FROM (VALUES ('first'),('second'),('third'),('fourth')) AS cases(id)
		`);
		const depend = (id: string, prerequisite: string, dependent: string) =>
			engine.query(
				`INSERT INTO work_case_dependencies(id,org_id,prerequisite_case_id,dependent_case_id,created_at)
				VALUES ($1,'org',$2,$3,$4)`,
				[id, prerequisite, dependent, guardCreatedAt],
			);
		await depend("one", "first", "second");
		await depend("two", "second", "third");
		await expect(depend("cycle", "third", "first")).rejects.toMatchObject({
			message: "case dependency cycle",
		});
		await engine.exec(`UPDATE work_cases SET stage='closed',closed_at='${guardStartedAt}',
			updated_at='${guardStartedAt}',version=2 WHERE id='first'`);
		await expect(depend("outgoing", "first", "fourth")).rejects.toMatchObject({
			message: "closed case cannot accept dependencies",
		});
		await expect(depend("incoming", "fourth", "first")).rejects.toMatchObject({
			message: "closed case cannot accept dependencies",
		});
		await expect(
			engine.exec("DELETE FROM work_case_dependencies WHERE id='one'"),
		).rejects.toMatchObject({
			message: "closed case dependencies are retained",
		});
	});
});

describe("Work factory queries on migrated Postgres", () => {
	it("advances the Work version and admission revision on budget creation and update", async () => {
		const { db, engine } = await postgresFixture();
		const readVersion = async () =>
			(
				await engine.query<{ version: number; revision: string }>(
					"SELECT version,admission_spec_revision AS revision FROM work_items WHERE id='work'",
				)
			).rows[0]!;
		const before = await readVersion();
		const created = await createItemBudget(db);
		const afterCreate = await readVersion();
		expect(afterCreate.version).toBe(before.version + 1);
		expect(afterCreate.revision).not.toBe(before.revision);
		const updated = await updateWorkBudgetEnvelope(db, {
			orgId: "org",
			envelopeId: created.id,
			expectedVersion: created.version,
			limitMicros: 120,
			now: "2026-08-20T02:00:00.000Z",
		});
		expect(updated.version).toBe(2);
		const afterUpdate = await readVersion();
		expect(afterUpdate.version).toBe(afterCreate.version + 1);
		expect(afterUpdate.revision).not.toBe(afterCreate.revision);
	});

	it("starts delegated Work in auto and refuses a start without current approval in strict mode", async () => {
		for (const mode of [null, "auto", "ask_every_time"] as const) {
			const { db, engine } = await postgresFixture();
			await engine.query(
				"UPDATE organizations SET metadata=$1 WHERE id='org'",
				[JSON.stringify(mode ? { defaultApprovalMode: mode } : {})],
			);

			const now = "2026-08-28T01:00:00.000Z";
			const strict = mode === "ask_every_time";
			const sources =
				mode === "auto"
					? ({
							chat: tediActor,
							run: { type: "external_agent", id: "runner" },
							legacy: userActor,
						} as const)
					: { person: userActor };
			for (const [source, createdBy] of Object.entries(sources)) {
				await createWorkItem(db, {
					id: source,
					orgId: "org",
					title: "Review the implementation",
					projectId: "project",
					accountableOwnerType: "user",
					accountableOwnerId: "user",
					riskLevel: "high",
					createdBy,
					...(source === "person"
						? {
								workClass: "hygiene",
								purposeExceptionExpiresAt: "2026-08-21T00:00:00.000Z",
							}
						: {}),
					createdAt: "2026-08-20T00:00:00.000Z",
				});
				const item = await acceptWorkItem(db, {
					orgId: "org",
					workItemId: source,
					actor: userActor,
					acceptanceContract: {
						version: 1,
						doneLooksLike: "The review is recorded",
					},
					acceptedAt: "2026-08-20T01:00:00.000Z",
				});
				if (source === "legacy")
					await engine.exec(
						"UPDATE work_items SET accountable_owner_type=NULL WHERE id='legacy'",
					);
				// Start directly before any readiness or scheduler read.
				const prepared = prepareWorkAdmission(db, {
					id: `start-${source}`,
					...admissionTarget(item),
					...tediAdmission,
					now,
				});
				if (strict) {
					await expect(prepared).rejects.toMatchObject({
						rejectionCode: "approval_blocked",
					});
				} else {
					const admission = await prepared;
					const { attempt } = await startWorkItemAttempt(db, {
						priceRunnerSample: async () => null,
						orgId: "org",
						workItemId: source,
						admissionId: admission.id,
						executor: tediActor,
						admission,
						expiresAt: admission.expiresAt,
						startedAt: now,
					});
					expect(attempt.runtimeState).toBe("running");
				}
			}
		}
	});
	it("admits version-bound owner delegation while keeping agent Work strict", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			`UPDATE organizations SET metadata='{"defaultApprovalMode":"ask_every_time"}' WHERE id='org'`,
		);
		const executor = await seedCodexSession(engine);

		const now = "2026-08-20T01:00:00.000Z";
		for (const source of ["created", "accepted", "started", "agent"] as const) {
			const delegated = source === "accepted" || source === "started";
			await createWorkItem(db, {
				id: source,
				orgId: "org",
				title: "Review the local implementation",
				projectId: "project",
				accountableOwnerType: "user",
				accountableOwnerId: "user",
				riskLevel: "high",
				createdBy: source === "created" ? userActor : tediActor,
				createdAt: "2026-08-20T00:00:00.000Z",
				metadata: { ownerStarted: true, createdOwnerDelegation: "user" },
			});
			let item = await acceptWorkItem(db, {
				orgId: "org",
				workItemId: source,
				actor: source === "accepted" ? userActor : tediActor,
				acceptanceContract: {
					version: 1,
					doneLooksLike: "The implementation is reviewed",
				},
				acceptedAt: now,
			});
			if (source === "started")
				item = await updateWorkItemSpecification(db, {
					orgId: "org",
					workItemId: source,
					actor: userActor,
					executorReference: { type: "external_agent" as const, id: "codex" },
					updatedAt: now,
				});
			const readiness = await deriveWorkItemReadiness(db, {
				orgId: "org",
				workItemId: source,
				derivedAt: now,
			});
			expect(readiness.state, source).toBe(
				delegated ? "ready" : "purpose_blocked",
			);
			const admission = await evaluateAndRecordWorkAdmission(db, {
				id: `owner-${source}`,
				...admissionTarget(item),
				...executor,
				leaseTtlMs: 60_000,
				now,
			});
			expect(admission).toMatchObject(
				delegated
					? { decision: "admitted" }
					: {
							decision: "rejected",
							rejectionCode: "approval_blocked",
						},
			);
		}
		const queued = await listReadyWork(db, {
			orgId: "org",
			now,
			...executor,
		});
		expect(queued.data.map((row) => row.workItem.id).sort()).toEqual([
			"accepted",
			"started",
		]);
	});

	it.each([false, true])(
		"expires owner start approval across readiness, scheduling and admission (legacy receipt: %s)",
		async (legacy) => {
			const { db, engine } = await postgresFixture();
			await engine.exec(
				`UPDATE organizations SET metadata='{"defaultApprovalMode":"ask_every_time"}' WHERE id='org'`,
			);

			const now = "2026-08-20T01:00:00.000Z";
			await createWorkItem(db, {
				id: "expiry",
				orgId: "org",
				title: "Bounded delegation",
				projectId: "project",
				accountableOwnerType: "user",
				accountableOwnerId: "user",
				riskLevel: "high",
				createdBy: { type: "tedi", id: "tedi" },
				createdAt: now,
			});
			const item = await acceptWorkItem(db, {
				orgId: "org",
				workItemId: "expiry",
				actor: userActor,
				acceptanceContract: { version: 1, doneLooksLike: "Review complete" },
				acceptedAt: now,
			});
			if (legacy)
				await engine.exec(
					"INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,expires_at,created_at) SELECT 'legacy',org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,'9999-12-31T23:59:59.999Z',created_at FROM work_approval_proposals WHERE work_item_id='expiry'; INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES('legacy-decision','legacy',2,'approved','user','user','Owner delegated','2026-08-20T01:00:00.000Z'); UPDATE work_items SET work_class='hygiene',purpose_exception_expires_at='2026-08-25T01:00:00.000Z' WHERE id='expiry'",
				);
			for (const [at, ready] of [
				["2026-08-21T00:59:59.000Z", true],
				["2026-08-21T01:00:00.000Z", false],
			] as const) {
				const state = ready
					? "ready"
					: legacy
						? "approval_blocked"
						: "purpose_blocked";
				const readiness = await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: item.id,
					derivedAt: at,
				});
				expect(readiness.state).toBe(state);
				const queue = await listReadyWork(db, { ...tediScope, now: at });
				expect(queue.data.map((row) => row.workItem.id)).toEqual(
					ready ? [item.id] : [],
				);
				const projection = await listWorkItemReadinessProjection(db, {
					orgId: "org",
					observedAt: at,
				});
				expect(
					projection.data.find((row) => row.workItem.id === item.id)?.readiness
						.state,
				).toBe(state);
				const admission = await evaluateAndRecordWorkAdmission(db, {
					id: `expiry-${at}`,
					...admissionTarget(item),
					...tediAdmission,
					now: at,
				});
				expect(admission.decision).toBe(ready ? "admitted" : "rejected");
			}
		},
	);

	it("rolls back foreign resource replacement and fences stale specification writes", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(`INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','original','capacity',1,'2026-08-20T00:00:00.000Z');
INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','original',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')`);
		await engine.exec(`
			INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at)
			VALUES('old-budget','org','work_item','work',100,20,'USD','2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at)
			VALUES('new-pool','org','new-valid','exclusive',1,'2026-08-20T00:00:00.000Z');
			INSERT INTO organizations(id,name,slug) VALUES('other','Other','other');
			INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at)
			VALUES('bad','other','unavailable','exclusive',1,'2026-08-20T00:00:00.000Z');
		`);
		const snapshot = async () => ({
			item: (await engine.query("SELECT * FROM work_items WHERE id='work'"))
				.rows[0],
			resources: (
				await engine.query(
					"SELECT * FROM work_resource_requirements WHERE work_item_id='work' ORDER BY resource_key",
				)
			).rows,
			budget: (
				await engine.query(
					"SELECT * FROM work_budget_envelopes WHERE scope_id='work'",
				)
			).rows,
		});
		const before = await snapshot();

		const replace = (
			resourceKeys: string[],
			version: number,
			revision: string,
		) =>
			replaceWorkAdmissionSpecification(db, {
				...workScope,
				expectedWorkItemVersion: version,
				expectedAdmissionSpecRevision: revision,
				specification: {
					resources: resourceKeys.map((resourceKey) => ({
						resourceKey,
						quantity: 1,
					})),
					budget: { limitMicros: 200, reservationMicros: 40 },
				},
				now: "2026-08-20T01:00:00.000Z",
			});
		await expect(
			replace(["new-valid", "unavailable"], 1, "revision-1"),
		).rejects.toMatchObject({
			code: "NOT_ELIGIBLE",
			missingResourceKeys: ["unavailable"],
		});
		expect(await snapshot()).toEqual(before);
		const current = await replace(["new-valid"], 1, "revision-1");
		expect(current.workItemVersion).toBe(2);
		expect(current.admissionSpecRevision).not.toBe("revision-1");
		await expect(
			replace([], 1, current.admissionSpecRevision),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(replace([], 2, "revision-1")).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	it("finds a Work Item's credit budgets through its parents, project, case and objective", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(`
			INSERT INTO tedi_objectives(id,tedi_id,org_id,title,priority,created_at,accountable_owner_type,accountable_owner_id) VALUES('objective','tedi','org','Goal',1,'2026-08-20T00:00:00.000Z','tedi','tedi');
			INSERT INTO projects(id,org_id,key,name,created_at) VALUES('other-project','org','OTHER','Other','2026-08-20T00:00:00.000Z');
			INSERT INTO work_items(id,org_id,title,disposition,project_id,objective_id,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
			VALUES('parent','org','Parent','accepted','project','objective','hygiene','${LIVE_PURPOSE_EXCEPTION}','parent-revision','2026-08-20T00:00:00.000Z');
			INSERT INTO work_items(id,org_id,title,disposition,parent_work_item_id,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
			VALUES('child','org','Child','accepted','parent','hygiene','${LIVE_PURPOSE_EXCEPTION}','child-revision','2026-08-20T00:00:00.000Z');
			INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at) VALUES('case','org','project','Case','incident','investigating','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z');
			INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at) VALUES('case-link','org','case','parent','2026-08-20T00:00:00.000Z');
		`);

		const budget = (
			scopeType: WorkBudgetScope,
			scopeId: string,
			currency = "credits",
		) =>
			createWorkBudgetEnvelope(db, {
				id: `${scopeType}-${scopeId}`,
				orgId: "org",
				scopeType,
				scopeId,
				limitMicros: 1_000_000,
				reservationMicros: 0,
				currency,
				now: "2026-08-20T00:00:00.000Z",
			});
		await budget("work_item", "child");
		await budget("work_item", "parent");
		await budget("project", "project");
		await budget("case", "case");
		await budget("objective", "objective");
		// Not this Work: another project. Not a credit budget: USD reservations.
		await budget("project", "other-project");
		await budget("organization", "org", "USD");
		const found = await getCreditBudgetsForWorkItem(db, {
			orgId: "org",
			workItemId: "child",
		});
		expect(found.map((b) => b.id).sort()).toEqual([
			"case-case",
			"objective-objective",
			"project-project",
			"work_item-child",
			"work_item-parent",
		]);
		// An agent session's Work is its one active Attempt's item, never a guess.
		// Credit budgets need no Attempt reservation; the USD budget would.
		await engine.exec(
			"UPDATE work_budget_envelopes SET enabled=false, version=version+1 WHERE id='organization-org'",
		);
		await engine.exec(
			"INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id) VALUES('agent','org','agent','Agent','api_key','binding','system','tedix'); INSERT INTO external_agent_sessions(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at) VALUES('session','org','agent','claude-code:session','claude-code','1','anthropic','claude','1','verified','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z')",
		);

		const sessionWork = () =>
			findSessionWorkItem(db, { orgId: "org", sessionId: "session" });
		expect(await sessionWork()).toBeNull();
		for (const [item, expected] of [
			["child", "child"],
			["parent", null],
		] as const) {
			await engine.query(
				"INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at) SELECT $1,org_id,id,version,admission_spec_revision,'external_agent','agent','session','claude-code:session','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id=$2",
				[`admission-${item}`, item],
			);
			await engine.query(
				"INSERT INTO work_attempts(id,admission_id,work_item_id,org_id,attempt_number,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,started_at,heartbeat_at,expires_at) VALUES($1,$2,$3,'org',1,'external_agent','agent','session','claude-code:session','running','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')",
				[`attempt-${item}`, `admission-${item}`, item],
			);
			expect(await sessionWork()).toBe(expected);
		}
	});

	it("holds new Attempts on a used-up stop credit budget until its limit is raised, telling owners once", async () => {
		const { engine, db, envelope, now } = await stopCreditBudget(2_000_000);
		await engine.exec(`
			INSERT INTO work_items(id,org_id,title,disposition,project_id,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
			VALUES('spend','org','Spend','accepted','project','hygiene','${LIVE_PURPOSE_EXCEPTION}','spend-revision','2026-08-20T00:00:00.000Z');
		`);
		const state = async () =>
			(
				await deriveWorkItemReadiness(db, {
					orgId: "org",
					workItemId: "spend",
					derivedAt: now,
				})
			).state;
		expect(await state()).not.toBe("budget_blocked");
		const alert = {
			orgId: "org",
			envelopeId: envelope.id,
			limitMicros: 2_000_000,
			percent: 100 as const,
			spentMicros: 2_000_000,
			workItemId: "spend",
			now,
		};
		await deliverCreditBudgetAlert(db, alert);
		// The wallet's retry after a lost result adds no second card.
		await deliverCreditBudgetAlert(db, alert);
		const { rows: cards } = await engine.query<{ metadata: string }>(
			"SELECT target_id AS target, project_id AS project, work_item_id AS work, metadata::text AS metadata FROM work_interactions WHERE metadata->>'envelopeId'=$1",
			[envelope.id],
		);

		expect(cards).toHaveLength(1);
		// On the project: an ended Attempt or finished Work must not withdraw it.
		expect(cards[0]).toMatchObject({
			target: "user",
			project: "project",
			work: null,
		});
		const cardMetadata = JSON.parse(cards[0]!.metadata);
		expect(await creditBudgetCardCurrent(db, "org", cardMetadata)).toBe(true);
		expect(cardMetadata.decisionDeck.options[0].effect).toEqual({
			kind: "raise_budget_limit",
			envelopeId: envelope.id,
			expectedLimitMicros: 2_000_000,
			limitMicros: 4_000_000,
		});
		expect(await state()).toBe("budget_blocked");
		// An alert measured against an older limit tells nobody.
		const raised = await updateWorkBudgetEnvelope(db, {
			orgId: "org",
			envelopeId: envelope.id,
			// Recording the alert moved the version, as the raise effect rereads.
			expectedVersion: envelope.version + 1,
			limitMicros: 4_000_000,
			now,
		});
		expect(raised.alertedPercent).toBe(0);
		// The card for the old limit is now stale, so the Deck retires it.
		expect(await creditBudgetCardCurrent(db, "org", cardMetadata)).toBe(false);
		expect(await state()).not.toBe("budget_blocked");
		expect(await deliverCreditBudgetAlert(db, alert)).toBe(0);
	});

	it("offers a positive raise for a used-up stop credit budget with a zero limit", async () => {
		const { engine, db, envelope, now } = await stopCreditBudget(0);
		await deliverCreditBudgetAlert(db, {
			orgId: "org",
			envelopeId: envelope.id,
			limitMicros: 0,
			percent: 100,
			spentMicros: 0,
			workItemId: null,
			now,
		});
		const [card] = (
			await engine.query(
				"SELECT metadata::text AS metadata FROM work_interactions WHERE metadata->>'envelopeId'=$1",
				[envelope.id],
			)
		).rows;

		expect(
			JSON.parse(String(card?.metadata)).decisionDeck.options[0].effect,
		).toMatchObject({ expectedLimitMicros: 0, limitMicros: 1_000_000 });
	});

	it("filters the project before bounding scheduler candidates and rejects ended external sessions", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			`INSERT INTO projects(id,org_id,key,name,created_at) VALUES('night-project','org','NIGHT','Example night','2026-08-20T00:00:00.000Z'); UPDATE work_items SET disposition='accepted',priority_level='urgent' WHERE id='work'; INSERT INTO work_items(id,org_id,title,disposition,project_id,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('work2','org','Work 2','accepted','night-project','hygiene','${LIVE_PURPOSE_EXCEPTION}','revision-2','2026-08-20T00:00:00.000Z')`,
		);

		const page = await listReadyWork(db, {
			...tediScope,
			now: "2026-08-20T00:00:00.000Z",
			projectId: "night-project",
			candidateLimit: 1,
			limit: 1,
		});
		expect(page.data.map((row) => row.workItem.id)).toEqual(["work2"]);
		await engine.exec(`INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
 SELECT 'bulk-'||i,'org','Item '||i,'accepted','hygiene','${LIVE_PURPOSE_EXCEPTION}','revision-'||i,'2026-08-20T00:00:00.000Z' FROM generate_series(0,100) i`);

		const bulk = await listReadyWork(db, {
			...tediScope,
			now: "2026-08-20T00:00:00.000Z",
			candidateLimit: 150,
			limit: 150,
		});
		expect(bulk.data).toHaveLength(103);
		const executor = await seedCodexSession(engine);
		await engine.exec(
			"UPDATE external_agent_sessions SET status='ended',ended_at='2026-08-20T00:01:00.000Z' WHERE id='session'",
		);
		await expect(
			listReadyWork(db, {
				orgId: "org",
				...executor,
				now: "2026-08-20T00:02:00.000Z",
			}),
		).rejects.toMatchObject({ code: "INVALID_PRINCIPAL" });
	});

	it("fails scheduler eligibility closed when dependency or budget facts truncate", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			"UPDATE work_items SET disposition='accepted' WHERE id='work'",
		);
		await engine.exec(`
 INSERT INTO work_items(id,org_id,title,disposition,admission_spec_revision,created_at)
 SELECT 'blocker-'||i,'org','Blocker','proposed','revision-'||i,'2026-08-20T00:00:00.000Z' FROM generate_series(1,11) i;
 INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at)
 SELECT 'relation-'||i,'org','blocker-'||i,'work','blocks','2026-08-20T00:00:00.000Z' FROM generate_series(1,11) i;
 `);
		const scope = {
			...tediScope,
			now: "2026-08-20T01:00:00.000Z",
			candidateLimit: 1,
		};
		const result = await listReadyWork(db, scope);

		expect(result).toMatchObject({
			data: [],
			factsTruncated: true,
			truncatedFacts: ["dependencies"],
			ineligibleByReason: { dependencies_blocked: 1 },
			graphTruncated: false,
		});
		await engine.exec(`
 DELETE FROM work_item_relations;
 INSERT INTO work_cases(id,org_id,project_id,title,kind,stage,accountable_owner_type,accountable_owner_id,opened_at,created_at)
 SELECT 'case-'||i,'org','project','Incident','incident','investigating','system','tedix','2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z' FROM generate_series(1,5001) i;
 INSERT INTO work_case_items(id,org_id,case_id,work_item_id,discovered_at)
 SELECT 'link-'||id,'org',id,'work','2026-08-20T00:00:00.000Z' FROM work_cases;
 INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at)
 SELECT 'budget-'||id,'org','case',id,10,1,'USD','2026-08-20T00:00:00.000Z' FROM work_cases;
 `);
		const budgets = await listReadyWork(db, scope);

		expect(budgets).toMatchObject({
			data: [],
			factsTruncated: true,
			truncatedFacts: ["budgets", "cases"],
			ineligibleByReason: { evaluation_required: 1 },
		});
	});

	it("orders scheduler candidates by deadline and numeric priority, bounds edges, and scores actual cost", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			`UPDATE work_items SET disposition='accepted',priority_level='urgent' WHERE id='work'; INSERT INTO work_items(id,org_id,title,disposition,priority_level,deadline,work_class,purpose_exception_expires_at,admission_spec_revision,created_at) VALUES('dated','org','Dated','accepted','low','2026-08-21T00:00:00.000Z','hygiene','${LIVE_PURPOSE_EXCEPTION}','dated-revision','2026-08-20T00:00:00.000Z'),('high','org','High','accepted','high',NULL,'hygiene','${LIVE_PURPOSE_EXCEPTION}','high-revision','2026-08-20T00:00:00.000Z'); INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('cheap','org','work_item','work',2000000,1000000,'USD','2026-08-20T00:00:00.000Z'),('expensive','org','work_item','high',3000000,2000000,'USD','2026-08-20T00:00:00.000Z')`,
		);

		const scheduler = { ...tediScope, now: "2026-08-20T00:00:00.000Z" };
		const bounded = await listReadyWork(db, {
			...scheduler,
			candidateLimit: 1,
			limit: 1,
		});
		expect(bounded.data[0]?.workItem.id).toBe("work");
		await engine.exec("UPDATE work_items SET deadline=NULL WHERE id='dated'");
		const ranked = await listReadyWork(db, {
			...scheduler,
			candidateLimit: 3,
			limit: 3,
		});
		expect(ranked.data.map((row) => row.workItem.id)).toEqual([
			"work",
			"high",
			"dated",
		]);
		const capped = await listReadyWork(db, {
			...scheduler,
			candidateLimit: 3,
			maxCostMicros: 1500000,
		});
		expect(capped.data.some((row) => row.workItem.id === "high")).toBe(false);
		await engine.exec(
			"UPDATE work_items SET disposition='completed',completed_at='2026-08-20T01:00:00.000Z' WHERE id IN ('work','dated','high')",
		);
		await engine.exec(`INSERT INTO work_items(id,org_id,title,disposition,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
 SELECT 'node-'||i,'org','Item '||i,'accepted','hygiene','${LIVE_PURPOSE_EXCEPTION}','revision-'||i,'2026-08-20T00:00:00.000Z' FROM generate_series(0,11) i`);
		await engine.exec(`INSERT INTO work_item_relations(id,org_id,from_work_item_id,to_work_item_id,relation_type,created_at)
 SELECT 'edge-'||i||'-'||j,'org','node-'||i,'node-'||j,'blocks','2026-08-20T00:00:00.000Z'
 FROM generate_series(0,11) i CROSS JOIN generate_series(0,11) j WHERE i<>j`);

		const graph = await listReadyWork(db, {
			...scheduler,
			candidateLimit: 12,
		});
		expect(graph.graphTruncated).toBe(true);
	});

	it("rejects malformed authority keys and expires a stale pending approval before reproposal", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			`UPDATE work_items SET disposition='accepted', required_authorities='["deploy"]', risk_level='high', admission_spec_revision='revision-2', updated_at='2026-08-20T00:00:00.000Z', version=2 WHERE id='work'`,
		);

		const base = {
			...workScope,
			workItemVersion: 2,
			proposal: { revision: 2 },
			requesterType: "system" as const,
			requesterId: "tedix",
			approverType: "user" as const,
			approverId: "user",
			rationale: "Review elevated-risk admission",
			expiresAt: "2026-08-20T03:00:00.000Z",
			now: "2026-08-20T00:00:00.000Z",
		};
		await proposeWorkApproval(db, {
			...base,
			id: "old",
			authorityKey: "deploy",
			proposal: { revision: 1 },
			expiresAt: "2026-08-20T01:00:00.000Z",
		});
		const next = await proposeWorkApproval(db, {
			...base,
			id: "new",
			authorityKey: "deploy",
			now: "2026-08-20T02:00:00.000Z",
		});
		expect(next.id).toBe("new");
		expect(
			(
				await engine.query(
					"SELECT status,resolved_at IS NOT NULL AS resolved,resolution_fence IS NOT NULL AS fenced FROM work_approval_proposals WHERE id='old'",
				)
			).rows[0],
		).toEqual({ status: "expired", resolved: true, fenced: true });
		await expect(
			proposeWorkApproval(db, {
				...base,
				id: "malformed",
				authorityKey: "risk.high",
			}),
		).rejects.toMatchObject({
			code: "NOT_ELIGIBLE",
			message: expect.stringContaining("is not required"),
		});
	});

	it("releases only the losing admission after a real two-start active-slot collision", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			`UPDATE work_items SET disposition='accepted' WHERE id='work'; INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','browser','capacity',2,'2026-08-20T00:00:00.000Z'); INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z'); INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('envelope','org','work_item','work',120,60,'USD','2026-08-20T00:00:00.000Z'); INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'winner-admission','org',id,version,admission_spec_revision,'tedi','tedi','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='work'; INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) SELECT 'loser-admission','org',id,version,admission_spec_revision,'tedi','tedi','admitted','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z','2026-08-20T00:00:00.000Z' FROM work_items WHERE id='work'; INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES('winner-resource','org','winner-admission','work','pool',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z'),('loser-resource','org','loser-admission','work','pool',1,'browser',1,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z'); INSERT INTO work_budget_reservations(id,org_id,admission_id,work_item_id,envelope_id,envelope_version,amount_micros,state,reserved_at,expires_at) VALUES('winner-budget','org','winner-admission','work','envelope',1,60,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z'),('loser-budget','org','loser-admission','work','envelope',1,60,'active','2026-08-20T00:00:00.000Z','2026-08-20T02:00:00.000Z')`,
		);

		const start = (admissionId: string) =>
			startWorkItemAttempt(db, {
				priceRunnerSample: async () => null,
				...workScope,
				admissionId,
				executor: tediActor,
				expiresAt: "2026-08-20T02:00:00.000Z",
				startedAt: "2026-08-20T00:30:00.000Z",
			});
		await start("winner-admission");
		await expect(start("loser-admission")).rejects.toMatchObject({
			code: "NOT_READY",
		});
		expect(
			(
				await engine.query(
					"SELECT admission_id,runtime_state FROM work_attempts",
				)
			).rows,
		).toEqual([{ admission_id: "winner-admission", runtime_state: "running" }]);
		for (const table of [
			"work_resource_reservations",
			"work_budget_reservations",
		]) {
			const holds = (
				await engine.query(
					`SELECT admission_id,state FROM ${table} ORDER BY admission_id`,
				)
			).rows;
			expect(holds).toEqual([
				{ admission_id: "loser-admission", state: "released" },
				{ admission_id: "winner-admission", state: "active" },
			]);
		}
	});
	it("records a Work owner's review wake for a human ask without changing its decision", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			"UPDATE work_items SET disposition='accepted',accountable_owner_type='tedi',accountable_owner_id='tedi' WHERE id='work'",
		);
		await engine.exec("UPDATE tedis SET status='active' WHERE id='tedi'");

		const ask = await createWorkInteraction(db, reviewWakeAsk);
		const now = "2026-08-24T00:00:00.000Z";
		expect(
			(await listDueWorkInteractionReviews(db, now)).map((row) => row.id),
		).toEqual([ask.id]);
		const readAsk = async () =>
			(
				await engine.query("SELECT * FROM work_interactions WHERE id=$1", [
					ask.id,
				])
			).rows[0]!;
		const before = await readAsk();

		await recordWorkInteractionReviewWake(db, ask, now, "owner-review-run");
		expect(
			await listDueWorkInteractionReviews(db, "2026-08-24T00:02:00.000Z"),
		).toEqual([]);
		const after = await readAsk();

		expect({ ...after, metadata: before.metadata }).toEqual(before);
		expect(after.metadata).toEqual({
			...ask.metadata,
			followThrough: { reviewWakeVersion: 1, reviewRunId: "owner-review-run" },
		});
		expect(
			(await engine.query("SELECT id FROM work_interaction_responses")).rows,
		).toEqual([]);
	});
	async function reviewableAsk() {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			"UPDATE work_items SET disposition='accepted' WHERE id='work'",
		);

		const ask = await createWorkInteraction(db, {
			id: "ask",
			...tediQuestion,
			subject: "Review the handoff",
			prompt: "Is this still needed?",
			now: "2026-08-20T22:00:00.000Z",
		});
		return {
			db,
			engine,
			review: {
				orgId: "org",
				interactionId: ask.id,
				expectedVersion: ask.version,
				actor: tediActor,
			},
		};
	}

	it("links a re-asked question's answer to the owner's follow-up action", async () => {
		const { db, engine, review } = await reviewableAsk();
		const reviewed = await reviewWorkInteraction(db, {
			...review,
			action: "reask",
			note: "The source still needs a date.",
			now: "2026-08-24T08:00:00.000Z",
		});
		expect(reviewed.prompt).toBe("Is this still needed?");
		await respondToWorkInteraction(db, {
			id: "answer",
			orgId: "org",
			interactionId: "ask",
			expectedVersion: 2,
			responder: userActor,
			responseKind: "answer",
			body: "Monday",
			resolvesRequest: true,
			now: "2026-08-24T08:02:00.000Z",
		});
		await engine.exec(
			"INSERT INTO tedi_runtime_events(id,organization_id,tedi_id,kind,run_id,runtime_backend,created_at) VALUES ('action','org','tedi','tool.completed','follow-up','cloudflare-agents','2026-08-24T08:03:00.000Z')",
		);
		const receipt = await reviewWorkInteraction(db, {
			...review,
			expectedVersion: 3,
			action: "continued",
			responseId: "answer",
			evidenceId: "action",
			note: "Updated the review date and checked it.",
			now: "2026-08-24T08:04:00.000Z",
		});
		expect(receipt.metadata.followThrough).toMatchObject({
			receipt: { responseId: "answer", evidenceId: "action" },
		});
	});

	it("reports an unknown ask as not found but refuses another caller on a real ask", async () => {
		const { db, review: scope } = await reviewableAsk();
		const review = {
			...scope,
			action: "close",
			note: "Review decision",
			now: "2026-08-24T08:00:00.000Z",
		} as const;
		await expect(
			reviewWorkInteraction(db, {
				...review,
				interactionId: "random-request-id",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			reviewWorkInteraction(db, {
				...review,
				actor: userActor,
			}),
		).rejects.toMatchObject({ code: "INVALID_PRINCIPAL" });
	});

	it("replays a racing re-ask and a later close without accepting different decisions", async () => {
		const { db, review: scope } = await reviewableAsk();
		for (const [action, status, version, now] of [
			["reask", "open", 1, "2026-08-24T08:00:00.000Z"],
			["close", "cancelled", 2, "2026-08-27T08:00:00.000Z"],
		] as const) {
			const review = {
				...scope,
				expectedVersion: version,
				action,
				note: action === "reask" ? "Still needed." : "No longer needed.",
				now,
			};
			const [first, concurrentRetry] = await Promise.all([
				reviewWorkInteraction(db, review),
				reviewWorkInteraction(db, review),
			]);
			expect(first).toMatchObject({ status, version: version + 1 });
			expect(concurrentRetry).toEqual(first);
			if (action === "close")
				expect(await reviewWorkInteraction(db, review)).toEqual(first);
			await expect(
				reviewWorkInteraction(db, { ...review, note: "A different decision." }),
			).rejects.toMatchObject({ code: "CONFLICT" });
		}
	});

	async function historicalAsk() {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			"UPDATE work_items SET disposition='accepted',accountable_owner_type='user',accountable_owner_id='user',source_session_key='codex:lead' WHERE id='work'; UPDATE tedis SET status='active' WHERE id='tedi'",
		);

		// Historical asks stay actionable after settlement stops creating them.
		const ask = await createWorkInteraction(db, {
			id: "historical-ask",
			...tediQuestion,
			subject: "Confirm the address and send the reply",
			prompt: "Draft prepared: /docs/example-reply",
			metadata: {
				laneHandoff: {
					key: "confirm",
					nextClick: "Confirm the address and send the reply",
					requestId: "historical-ledger",
				},
			},
			reviewAfterDays: 7,
			now: "2026-08-20T00:20:00.000Z",
		});
		await engine.exec(
			"INSERT INTO agent_session_requests(id,organization_id,user_id,harness,session_key,kind,text,status,evidence,source_at,source_key,status_changed_at) VALUES('historical-ledger','org','user','codex','lead','ask','Review','waiting_on_user','/work/interactions/historical-ask','2026-08-20T00:20:00.000Z','historical','2026-08-20T00:20:00.000Z')",
		);
		return { engine, db, interactionId: ask.id };
	}

	describe("lane human handoffs on Postgres", () => {
		it.each([
			["close", "cancelled"],
			["done", "done"],
		] as const)(
			"keeps a historical ask's session ledger in step on %s",
			async (action, ledger) => {
				const { db, engine, interactionId } = await historicalAsk();
				const now = "2026-08-27T08:00:00.000Z";
				const scope = { orgId: "org", interactionId, expectedVersion: 1, now };
				if (action === "close")
					await reviewWorkInteraction(db, {
						...scope,
						actor: tediActor,
						action,
						note: "The draft is no longer relevant",
					});
				else
					await respondToWorkInteraction(db, {
						...scope,
						id: "done",
						responder: userActor,
						responseKind: "answer",
						body: "Done",
						resolvesRequest: true,
						metadata: { laneAction: "done" },
					});
				expect(
					(await engine.query("SELECT status FROM agent_session_requests"))
						.rows[0]!.status,
				).toBe(ledger);
			},
		);
	});

	it("replays concurrent interaction creates without overwriting a later answer", async () => {
		const { db, engine } = await postgresFixture();

		const params = {
			id: "deterministic-ask",
			...tediQuestion,
			subject: "Review the source",
			prompt: "Original question",
			now: "2026-08-20T12:00:00.000Z",
		};
		const [first, replay] = await Promise.all([
			createWorkInteraction(db, params),
			createWorkInteraction(db, params),
		]);
		expect(replay).toEqual(first);
		await respondToWorkInteraction(db, {
			id: "answer",
			orgId: "org",
			interactionId: params.id,
			expectedVersion: 1,
			responder: userActor,
			responseKind: "answer",
			body: "Reviewed",
			resolvesRequest: true,
			now: "2026-08-20T13:00:00.000Z",
		});
		const before = (await engine.query("SELECT * FROM work_interactions"))
			.rows[0];
		const retried = await createWorkInteraction(db, {
			...params,
			prompt: "Stale retry must not replace the question",
			metadata: { retry: true },
			now: "2026-08-20T14:00:00.000Z",
		});
		expect(retried).toMatchObject({ status: "resolved", version: 2 });
		expect(
			(await engine.query("SELECT * FROM work_interactions")).rows,
		).toEqual([before]);
		expect(
			(await engine.query("SELECT id,body FROM work_interaction_responses"))
				.rows,
		).toEqual([{ id: "answer", body: "Reviewed" }]);
		await expect(
			createWorkInteraction(db, {
				...params,
				creator: { type: "system", id: "tedix" },
			}),
		).rejects.toThrow("CONFLICT");
	});

	it("does not treat another organization's interaction ID as a replay", async () => {
		const { db, engine } = await postgresFixture();

		await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('foreign','Foreign','foreign');
		INSERT INTO projects(id,org_id,key,name,created_at) VALUES('foreign-project','foreign','foreign','Foreign','2026-08-20T00:00:00.000Z');
		INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('foreign-member','foreign','user','user','user@example.com','active');
	`);
		await createWorkInteraction(db, projectUpdate);
		await expect(
			createWorkInteraction(db, {
				...projectUpdate,
				orgId: "foreign",
				projectId: "foreign-project",
			}),
		).rejects.toThrow();
		expect(
			(await engine.query("SELECT id,org_id FROM work_interactions")).rows,
		).toEqual([{ id: "shared-id", org_id: "org" }]);
	});

	describe("atomic admission and Attempt start", () => {
		async function prepared() {
			const { db, engine } = await postgresFixture();
			await engine.exec(`
			UPDATE work_items SET disposition='accepted',max_attempts=1 WHERE id='work';
			INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('pool','org','browser','exclusive',1,'2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('org','work','browser',1,'2026-08-20T00:00:00.000Z','2026-08-20T00:00:00.000Z');
			INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('budget','org','work_item','work',100,60,'USD','2026-08-20T00:00:00.000Z');
		`);

			const params = {
				id: "start",
				...workScope,
				expectedWorkItemVersion: 1,
				expectedAdmissionSpecRevision: "revision-1",
				...tediAdmission,
				now: "2026-08-20T01:00:00.000Z",
			};
			const admission = await prepareWorkAdmission(db, params);
			const start = (plan = admission, expiresAt = plan.expiresAt) =>
				startWorkItemAttempt(db, {
					priceRunnerSample: async () => null,
					...workScope,
					admissionId: plan.id,
					admission: plan,
					executor: tediActor,
					expiresAt,
					startedAt: params.now,
				});
			return { engine, db, params, admission, start };
		}

		it.each(["abandoned", "started"])(
			"releases only unused holds (%s)",
			async (state) => {
				const { engine, db, params, admission, start } = await prepared();
				if (state === "started") await start();
				else await evaluateAndRecordWorkAdmission(db, params);
				await releaseWorkAdmissionHolds(db, {
					orgId: params.orgId,
					admissionId: admission.id,
					now: params.now,
				});

				const holds = [{ state: state === "started" ? "active" : "released" }];
				for (const kind of ["resource", "budget"])
					expect(
						(await engine.query(`SELECT state FROM work_${kind}_reservations`))
							.rows,
					).toEqual(holds);
			},
		);

		it("admits and starts snake_case required capabilities through a kebab-case org slug", async () => {
			const { db, engine } = await postgresFixture();
			await engine.exec(`
			UPDATE work_items SET disposition='accepted',required_capabilities='["ci_run_read"]',admission_spec_revision='revision-2',version=2 WHERE id='work';
		`);

			const params = {
				id: "slug",
				...workScope,
				expectedWorkItemVersion: 2,
				expectedAdmissionSpecRevision: "revision-2",
				...tediAdmission,
				now: "2026-08-20T01:00:00.000Z",
			};
			expect((await previewWorkAdmission(db, params)).rejection?.code).toBe(
				"capability_blocked",
			);
			await engine.exec(
				"INSERT INTO org_capabilities(id,organization_id,name,slug,pace_layer,status,created_at) VALUES('cap','org','CI run read','ci-run-read','record','active','2026-08-20T00:00:00.000Z'); INSERT INTO capability_links(id,capability_id,organization_id,entity_kind,entity_id,created_at) VALUES('link','cap','org','tedi','tedi','2026-08-20T00:00:00.000Z')",
			);
			const admission = await prepareWorkAdmission(db, params);
			const started = await startWorkItemAttempt(db, {
				priceRunnerSample: async () => null,
				...workScope,
				admissionId: admission.id,
				admission,
				executor: tediActor,
				expiresAt: admission.expiresAt,
				startedAt: params.now,
			});
			expect(started.attempt.runtimeState).toBe("running");
		});

		it("shared approval policy keeps runtime and Work receipts separate and fences a changed policy", async () => {
			const f = await prepared();
			await createOsApprovalRule(f.db, {
				id: "named",
				organizationId: "org",
				subject: "both",
				actionKind: "*",
				riskLevel: null,
				decision: "require_approval",
				authorityKey: "safety",
				approverType: "user",
				approverId: "user",
				createdByKind: "user",
				createdById: "user",
			});
			const policy = await getOrganizationApprovalPolicy(f.db, "org");
			const authorityKey = requiredWorkAdmissionAuthorities(
				{ requiredAuthorities: [], riskLevel: "low" },
				policy,
			)[0]!;
			const runtimeDb = f.db;
			await createApprovalRequest(runtimeDb, {
				id: "runtime",
				orgId: "org",
				tediId: "tedi",
				actionType: "test",
				description: "A fictional action",
				payload: { riskTier: "low" },
				createdAt: "2026-08-20T01:00:00.000Z",
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
			expect(
				await resolveApprovalRequest(runtimeDb, "runtime", {
					status: "approved",
					resolvedBy: "policy",
				}),
			).toBeUndefined();
			expect(
				(
					await resolveApprovalRequest(runtimeDb, "runtime", {
						status: "approved",
						resolvedBy: "user:user",
						policyDecider: userActor,
					})
				)?.status,
			).toBe("approved");
			expect((await previewWorkAdmission(f.db, f.params)).rejection?.code).toBe(
				"approval_blocked",
			);
			const propose = (
				id: string,
				key: string,
				approver: { type: "user" | "tedi"; id: string } = userActor,
			) =>
				proposeWorkApproval(f.db, {
					...workScope,
					id,
					workItemVersion: 1,
					authorityKey: key,
					proposal: {},
					requesterType: "tedi",
					requesterId: "tedi",
					approverType: approver.type,
					approverId: approver.id,
					rationale: "review",
					expiresAt: "2026-08-20T02:00:00.000Z",
					now: f.params.now,
				});
			const approve = (proposal: { id: string; version: number }) =>
				decideWorkApproval(f.db, {
					id: `${proposal.id}-decision`,
					orgId: "org",
					proposalId: proposal.id,
					expectedVersion: proposal.version,
					decision: "approved",
					deciderType: "user",
					deciderId: "user",
					rationale: "reviewed",
					now: f.params.now,
				});
			await expect(
				propose("wrong", authorityKey, { type: "tedi", id: "tedi" }),
			).rejects.toThrow(/named approver/);
			await approve(await propose("named-proposal", authorityKey));
			const admission = await prepareWorkAdmission(f.db, f.params);
			await setOsApprovalRuleEnabled(
				f.db,
				{ organizationId: "org", ruleId: "named" },
				false,
			);
			await setOsApprovalRuleEnabled(
				f.db,
				{ organizationId: "org", ruleId: "named" },
				true,
			);
			await expect(f.start(admission)).rejects.toThrow();
			expect((await previewWorkAdmission(f.db, f.params)).rejection?.code).toBe(
				"approval_blocked",
			);
			const currentKey = requiredWorkAdmissionAuthorities(
				{ requiredAuthorities: [], riskLevel: "medium" },
				await getOrganizationApprovalPolicy(f.db, "org"),
			)[0]!;
			await approve(await propose("current-proposal", currentKey));
			const ready = await prepareWorkAdmission(f.db, f.params);
			expect((await f.start(ready)).attempt.runtimeState).toBe("running");
		});

		it("runtime named votes are independent, conjunctive and invalidated by a new policy revision", async () => {
			const f = await prepared();
			await f.engine.exec(
				"INSERT INTO users(id,email) VALUES('second','second@example.com'); INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('second-member','org','second','second','second@example.com','active')",
			);
			for (const approverId of ["user", "second"])
				await createOsApprovalRule(f.db, {
					id: approverId,
					organizationId: "org",
					subject: "both",
					actionKind: "*",
					decision: "require_approval",
					authorityKey: "safety",
					approverType: "user",
					approverId,
					createdByKind: "user",
					createdById: "user",
				});
			const db = f.db;
			await createApprovalRequest(db, {
				id: "votes",
				orgId: "org",
				tediId: "tedi",
				actionType: "test",
				description: "A fictional action",
				payload: { riskTier: "low" },
				createdAt: f.params.now,
				expiresAt: "2099-01-01T00:00:00.000Z",
			});
			const decide = (id: string, type: "user" | "tedi" = "user") =>
				resolveApprovalRequest(db, "votes", {
					status: "approved",
					resolvedBy: `${type}:${id}`,
					policyDecider: { type, id },
				});
			expect(await decide("tedi", "tedi")).toBeUndefined();
			expect((await decide("user"))?.status).toBe("pending");
			expect((await decide("user"))?.status).toBe("pending");
			await setOsApprovalRuleEnabled(
				f.db,
				{ organizationId: "org", ruleId: "user" },
				true,
			);
			expect((await decide("second"))?.status).toBe("pending");
			expect((await decide("user"))?.status).toBe("approved");
		});

		it("prepares claims without writing holds, then starts with one expiry and no competing records", async () => {
			const f = await prepared();
			expect(f.admission.resourceClaims).toEqual([
				{ poolId: "pool", resourceKey: "browser", quantity: 1, capacity: 1 },
			]);
			for (const kind of ["resource", "budget"])
				expect(
					(await f.engine.query(`SELECT id FROM work_${kind}_reservations`))
						.rows,
				).toEqual([]);
			const competitor = await prepareWorkAdmission(f.db, {
				...f.params,
				id: "competing",
			});
			const { attempt } = await f.start(
				f.admission,
				"2026-08-20T02:00:00.000Z",
			);
			expect(attempt.expiresAt).toBe(f.admission.expiresAt);
			await expect(f.start(competitor)).rejects.toMatchObject({
				rejectionCode: "already_running",
			});
			for (const [table, idColumn] of [
				["work_admissions", "id"],
				["work_resource_reservations", "admission_id"],
				["work_budget_reservations", "admission_id"],
			]) {
				const rows = (
					await f.engine.query(
						`SELECT ${idColumn} AS admission, expires_at FROM ${table}`,
					)
				).rows;
				expect(rows).toEqual([
					{ admission: "start", expires_at: attempt.expiresAt },
				]);
			}
		});

		it.each([
			[
				"specification",
				"stale_specification",
				"UPDATE work_items SET version=2 WHERE id='work'",
			],
			[
				"attempt cap",
				"stale_specification",
				"UPDATE work_items SET max_attempts=0 WHERE id='work'",
			],
			[
				"resource",
				"resource_blocked",
				"UPDATE work_resource_pools SET enabled=false,version=version+1 WHERE id='pool'",
			],
			[
				"budget",
				"budget_blocked",
				"UPDATE work_budget_envelopes SET limit_micros=0,reservation_micros=0,version=version+1 WHERE id='budget'",
			],
		])(
			"rolls back the complete start after a changed %s",
			async (_gate, rejectionCode, change) => {
				const f = await prepared();
				await f.engine.exec(change);
				await expect(f.start()).rejects.toMatchObject({ rejectionCode });
				for (const table of [
					"work_admissions",
					"work_attempts",
					"work_resource_reservations",
					"work_budget_reservations",
					"work_events",
				])
					expect(
						(await f.engine.query(`SELECT count(*)::int AS n FROM ${table}`))
							.rows[0],
					).toEqual({ n: 0 });
			},
		);
	});

	it("urgent priority preserves a dispatch hold and cannot satisfy admission approval", async () => {
		const { db, engine } = await postgresFixture();
		const executor = await seedCodexSession(engine);
		await engine.exec(
			`UPDATE work_items SET disposition='accepted', executor_type='external_agent', executor_id='codex', dispatch_state='held', metadata='{"laneDispatch":{"reason":"review_required"}}', required_authorities='["human:consent"]', admission_spec_revision='priority-test', version=2 WHERE id='work'`,
		);

		const now = "2026-08-20T01:00:00.000Z";
		const item = await updateWorkItemSpecification(db, {
			...workScope,
			actor: userActor,
			priority: "urgent",
			updatedAt: now,
		});
		expect(item.dispatchState).toBe("held");
		expect(item.metadata?.laneDispatch).toEqual({ reason: "review_required" });
		const queue = await listReadyWork(db, { orgId: "org", ...executor, now });
		expect(queue.data).toEqual([]);
		const admission = await evaluateAndRecordWorkAdmission(db, {
			id: "urgent-admission",
			...admissionTarget(item),
			...executor,
			leaseTtlMs: 60_000,
			now,
		});
		expect(admission.rejectionCode).toBe("approval_blocked");
		const event = (
			await engine.query(
				"SELECT actor_type, actor_id FROM work_events WHERE work_item_id='work' AND event_type='work.specification_updated'",
			)
		).rows[0]!;
		expect(event).toEqual({ actor_type: "user", actor_id: "user" });
	});
});
