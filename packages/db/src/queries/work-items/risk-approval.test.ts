import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import type { WorkApprovalProposal } from "../../schema/work-approvals";
import { deriveWorkItemReadiness } from "./readiness";
import { evaluateAndRecordWorkAdmission } from "./admission-record";
import { listWorkApprovalInbox } from "./approval-reads";
import { decideWorkApproval } from "./approvals";
import { ensureWorkRiskApproval } from "./risk-approvals";
import { organizationMembers } from "../../schema-pg/tables/access";
import { policyPacks } from "../../schema-pg/tables/organizations";
import { tedis } from "../../schema-pg/tables/tedis";
import { workApprovalProposals, workItems } from "../../schema-pg/tables/work";

const now = "2026-10-20T12:00:00.000Z";
const approverTedi = "approval-tedi";

async function setup(
	input: {
		tediStatus?: "active" | "paused" | null;
		work?: Pick<
			Partial<typeof workItems.$inferInsert>,
			| "accountableOwnerType"
			| "accountableOwnerId"
			| "riskLevel"
			| "title"
			| "stewardType"
			| "stewardId"
			| "executorType"
			| "executorId"
		>;
		autonomy?: { version: 1; maxRisk: "medium" | "high" };
	} = {},
) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug,metadata)
		VALUES ('org','Example','example','{"defaultApprovalMode":"ask_every_time"}');
		INSERT INTO users(id,email) VALUES
			('owner','owner@example.test'),('accountable','accountable@example.test');
	`);
	await db.insert(organizationMembers).values(
		(["owner", "accountable"] as const).map((userId) => ({
			id: `${userId}-member`,
			organizationId: "org",
			userId,
			email: `${userId}@example.test`,
			role: userId === "owner" ? ("owner" as const) : ("member" as const),
			status: "active" as const,
			createdAt: now,
			updatedAt: now,
		})),
	);
	if (input.tediStatus !== null) {
		await db.insert(tedis).values([
			{
				runtimeProfileId: "fixture-runtime",
				id: approverTedi,
				organizationId: "org",
				name: "Fictional CTO",
				slug: "fictional-cto",
				status: input.tediStatus ?? "active",
			},
			{
				runtimeProfileId: "fixture-runtime",
				id: "worker-tedi",
				organizationId: "org",
				name: "Fictional worker",
				slug: "fictional-worker",
				status: "active",
			},
		]);
		await db.insert(policyPacks).values({
			id: "pack",
			organizationId: "org",
			name: "Fictional pack",
			slug: "fictional-pack",
			status: "active",
			publishedAt: "2026-01-01T00:00:00.000Z",
			definition: {
				...(input.autonomy
					? { governancePolicy: { autonomy: input.autonomy } }
					: {}),
				gatingPolicy: {
					delegationApprover: { type: "tedi", id: approverTedi },
				},
			},
		});
	}
	const [item] = await db
		.insert(workItems)
		.values({
			id: "work",
			orgId: "org",
			title: "Refactor the scheduler",
			disposition: "accepted",
			riskLevel: "high",
			workClass: "maintenance",
			purposeExceptionExpiresAt: "2099-01-01T00:00:00.000Z",
			admissionSpecRevision: "test-risk-revision",
			createdAt: now,
			updatedAt: now,
			...input.work,
		})
		.returning();
	return { db, item: item! };
}

type TestDb = Awaited<ReturnType<typeof setup>>["db"];

async function pendingProposals(db: TestDb, observedAt = now) {
	const { data } = await listWorkApprovalInbox(db, {
		orgId: "org",
		statuses: ["pending"],
		observedAt,
	});
	return data.map(({ proposal }) => proposal);
}

function decide(
	db: TestDb,
	proposal: WorkApprovalProposal,
	decision: "approved" | "rejected",
	rationale = "Reviewed",
) {
	return decideWorkApproval(db, {
		id: "decision",
		orgId: "org",
		proposalId: proposal.id,
		expectedVersion: proposal.version,
		decision,
		deciderType: proposal.approverType,
		deciderId: proposal.approverId,
		rationale,
		now,
	});
}

describe("automatic risk approvals", () => {
	it("retires pending decisions for closed Work without recording a human decision", async () => {
		const { db, item } = await setup({ tediStatus: null });
		await ensureWorkRiskApproval(db, item, now);
		const [request] = await pendingProposals(db);
		await db.update(workItems).set({ disposition: "cancelled" });
		expect(await pendingProposals(db)).toEqual([]);
		await expect(decide(db, request!, "rejected")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		const history = await listWorkApprovalInbox(db, {
			orgId: "org",
			statuses: ["cancelled"],
			observedAt: now,
		});
		expect(history.data).toMatchObject([
			{
				proposal: { id: request!.id },
				effectiveStatus: "cancelled",
				decision: { id: null },
			},
		]);
	});
	it.each([
		{
			decider: "accountable",
			decision: "approved",
			work: {
				riskLevel: "high",
				accountableOwnerType: "user",
				accountableOwnerId: "accountable",
			},
		},
		{ decider: "owner", decision: "rejected", work: { riskLevel: "critical" } },
	] as const)(
		"keeps one human request when $decider records $decision",
		async ({ decider, decision, work }) => {
			const { db, item } = await setup({ tediStatus: null, work });
			await Promise.all([
				ensureWorkRiskApproval(db, item, now),
				ensureWorkRiskApproval(db, item, now),
			]);
			const pending = await pendingProposals(db);
			expect(pending).toMatchObject([
				{ workItemId: item.id, approverType: "user", approverId: decider },
			]);
			await decide(db, pending[0]!, decision);
			await ensureWorkRiskApproval(db, item, now);
			expect(await db.select().from(workApprovalProposals)).toMatchObject([
				{ id: pending[0]!.id, status: decision },
			]);
		},
	);
});

describe("risk approvals for a designated approval tedi", () => {
	it.each(["high", "critical"] as const)(
		"requires an independent risk:%s approval even when the tedi is the steward",
		async (riskLevel) => {
			const { db, item } = await setup({
				work: { riskLevel, stewardType: "tedi", stewardId: approverTedi },
			});
			const readiness = await deriveWorkItemReadiness(db, {
				orgId: "org",
				workItemId: item.id,
				budgetAdmissible: true,
				resourcesAvailable: true,
				derivedAt: now,
			});
			expect(readiness.state).toBe("approval_blocked");
			const pending = await pendingProposals(db);
			expect(pending).toMatchObject([
				{
					approverType: "tedi",
					approverId: approverTedi,
					authorityKey: `risk:${riskLevel}`,
				},
			]);
			await decide(db, pending[0]!, "approved");
			const admit = (executorId: string) =>
				evaluateAndRecordWorkAdmission(db, {
					id: `admission-${executorId}`,
					orgId: "org",
					workItemId: item.id,
					expectedWorkItemVersion: item.version,
					expectedAdmissionSpecRevision: item.admissionSpecRevision,
					executorType: "tedi",
					executorId,
					leaseTtlMs: 60_000,
					now,
				});
			// The approver cannot admit itself on its own approval.
			expect(await admit(approverTedi)).toMatchObject({
				decision: "rejected",
				rejectionCode: "approval_blocked",
			});
			expect((await admit("worker-tedi")).decision).toBe("admitted");
		},
	);

	it.each([
		["the tedi is not active", { tediStatus: "paused" as const }],
		[
			"the tedi owns the Work",
			{
				work: {
					accountableOwnerType: "tedi" as const,
					accountableOwnerId: approverTedi,
				},
			},
		],
		[
			"the Work names a human-reserved action",
			{ work: { title: "Rotate the production API credentials" } },
		],
	])("keeps a human owner when %s", async (_, input) => {
		const { db, item } = await setup(input);
		await ensureWorkRiskApproval(db, item, now);
		expect(await pendingProposals(db)).toMatchObject([
			{ approverType: "user", approverId: "owner" },
		]);
	});

	it.each([
		{ trigger: "expires", observedAt: "2026-10-22T12:00:00.000Z" },
		{ trigger: "is rejected", observedAt: now, reason: "Scope is unbounded" },
	])(
		"hands the request to a human owner once when it $trigger",
		async ({ observedAt, reason }) => {
			const { db, item } = await setup();
			await ensureWorkRiskApproval(db, item, now);
			const [original] = await pendingProposals(db);
			expect(original).toMatchObject({ approverId: approverTedi });
			if (reason) await decide(db, original!, "rejected", reason);
			await ensureWorkRiskApproval(db, item, observedAt);
			await ensureWorkRiskApproval(db, item, observedAt);
			const pending = await pendingProposals(db, observedAt);
			expect(pending).toMatchObject([
				{ approverType: "user", approverId: "owner" },
			]);
			if (reason) expect(pending[0]!.rationale).toContain(reason);
		},
	);

	it("asks again with the reason when the Work changes after a decision", async () => {
		const { db, item } = await setup();
		await ensureWorkRiskApproval(db, item, now);
		const [original] = await pendingProposals(db);
		await decide(db, original!, "approved");
		const [changed] = await db
			.update(workItems)
			.set({ version: 2, description: "Also rewrite the dispatcher" })
			.returning();
		await ensureWorkRiskApproval(db, changed!, now);
		expect(await pendingProposals(db)).toMatchObject([
			{
				workItemVersion: 2,
				rationale: expect.stringMatching(/version 1.*version 2/),
			},
		]);
	});
});

describe("risk approvals in the organization's auto mode", () => {
	const auto = { version: 1, maxRisk: "high" } as const;
	const tediWork = { executorType: "tedi", executorId: "worker-tedi" } as const;
	const admit = (
		db: TestDb,
		item: Awaited<ReturnType<typeof setup>>["item"],
		id: string,
	) =>
		evaluateAndRecordWorkAdmission(db, {
			id,
			orgId: "org",
			workItemId: item.id,
			expectedWorkItemVersion: item.version,
			expectedAdmissionSpecRevision: item.admissionSpecRevision,
			executorType: "tedi",
			executorId: "worker-tedi",
			leaseTtlMs: 60_000,
			now,
		});

	it("lets a tedi start high-risk Work, and stops once auto mode is off", async () => {
		const { db, item } = await setup({ autonomy: auto, work: tediWork });
		await ensureWorkRiskApproval(db, item, now);
		expect(await pendingProposals(db)).toEqual([]);
		await db.update(policyPacks).set({
			definition: {
				governancePolicy: { autonomy: { version: 1, maxRisk: "medium" } },
			},
		});
		expect(await admit(db, item, "after-off")).toMatchObject({
			rejectionCode: "approval_blocked",
		});
		await ensureWorkRiskApproval(db, item, now);
		expect(await pendingProposals(db)).toHaveLength(1);
		await db
			.update(policyPacks)
			.set({ definition: { governancePolicy: { autonomy: auto } } });
		expect((await admit(db, item, "on-again")).decision).toBe("admitted");
	});

	it.each([
		["critical risk", { ...tediWork, riskLevel: "critical" as const }],
		[
			"a human-reserved action",
			{ ...tediWork, title: "Rotate the production API credentials" },
		],
		[
			"another agent",
			{ executorType: "external_agent" as const, executorId: "runner" },
		],
	])("still asks for %s", async (_, work) => {
		const { db, item } = await setup({ autonomy: auto, work });
		await ensureWorkRiskApproval(db, item, now);
		expect(await pendingProposals(db)).toHaveLength(1);
	});
});
