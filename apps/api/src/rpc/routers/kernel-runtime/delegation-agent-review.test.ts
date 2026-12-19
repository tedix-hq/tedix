import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { getKernelRuntimeRun } from "@tedix/db/queries/kernel-run-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import type { BaseContext } from "../../orpc";
import { workApprovalsContractRouter } from "../work-approvals";
import { admitWorkAttempt } from "../work-items/attempt-admission";
import { requestHomeDelegationAgentReview } from "./delegation-agent-review";

const respondCore = vi.hoisted(() => vi.fn());
vi.mock("./delegation-recommendation-approval", () => ({
	respondKernelDelegationRecommendationApprovalCore: respondCore,
}));

const ORG_ID = "00000000-0000-4000-8000-000000000001";
const PROJECT_ID = "00000000-0000-4000-8000-000000000002";
const RUN_ID = "home-run-held-1";

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec("PRAGMA foreign_keys=ON");
	sqlite.exec(`
		INSERT INTO organizations(id,name,slug) VALUES('${ORG_ID}','Org','org');
		INSERT INTO tedis(id,organization_id,name,slug,status,mcp_capability_profile)
		VALUES
			('tedi-cto','${ORG_ID}','CTO','cto','active','standard'),
			('tedi-cpo','${ORG_ID}','CPO','cpo','active','standard');
		INSERT INTO projects(id,org_id,key,name,status,lead_tedi_id,created_at)
		VALUES('${PROJECT_ID}','${ORG_ID}','PRODUCT','Product','active','tedi-cpo','2026-09-26T09:00:00.000Z');
	`);
	const delegation = {
		workOrder: {
			kind: "tedi.delegate",
			objective: "Review the roadmap.",
			outputContract: "Return a short summary.",
			status: "draft",
			sourceContent: "Have CPO review the roadmap.",
			targetTediId: "tedi-cpo",
			targetTediLabel: "CPO",
		},
		decision: {
			mode: "needs_approval",
			approvalRoute: "agent",
			canAutoDispatch: false,
			reason: "route classified as high risk",
		},
		approver: { tediId: "tedi-cto", label: "CTO" },
	};
	sqlite
		.prepare(
			`INSERT INTO kernel_runtime_runs(id,organization_id,conversation_id,status,metadata,created_at,updated_at)
			VALUES (?,?,?,?,json(?),?,?)`,
		)
		.run(
			RUN_ID,
			ORG_ID,
			"home:main",
			"requires_approval",
			JSON.stringify({ homeDelegation: delegation }),
			"2026-09-26T10:00:00.000Z",
			"2026-09-26T10:00:01.000Z",
		);
	const facade = createD1Facade(sqlite);
	const context = {
		db: createDbClient(facade),
		env: { ENVIRONMENT: "test", DB: facade } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		url: new URL("https://api.tedix.test/rpc/work-approvals"),
	} as BaseContext;
	const clientForTedi = (tediId: string) =>
		createRouterClient(workApprovalsContractRouter, {
			context: {
				...context,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": ORG_ID,
					"X-Tedix-Tedi-Id": tediId,
					"X-Tedix-Tedi-Scopes": "mcp:messaging.read mcp:messaging.write",
				}),
			} as BaseContext,
		});
	return { sqlite, context, clientForTedi, delegation };
}

async function requestReview(f: ReturnType<typeof fixture>) {
	const requestedAt = new Date().toISOString();
	const review = await requestHomeDelegationAgentReview(f.context, {
		organizationId: ORG_ID,
		conversationId: "home:main",
		homeRunId: RUN_ID,
		content: "Have CPO review the roadmap.",
		approverTediId: "tedi-cto",
		approverTediLabel: "CTO",
		targetTediId: "tedi-cpo",
		targetTediLabel: "CPO",
		holdReason: "route classified as high risk",
		route: {
			risk: "high",
			targetActivityId: null,
			effortClass: "multi_hop_read",
			rationale: "Roadmap review belongs to the CPO.",
		},
		workOrder: f.delegation.workOrder,
		executionRequirement: {
			surface: "native",
			requiredCapabilities: [],
			fallbackSurface: null,
			prohibitedSurfaces: [],
			satisfiable: true,
			reason: "test",
		},
		requestedAt,
		expiresAt: new Date(Date.parse(requestedAt) + 3_600_000).toISOString(),
	});
	// What the turn body stamps on the parked run.
	f.sqlite
		.prepare(
			"UPDATE kernel_runtime_runs SET metadata=json_set(metadata,'$.homeDelegation.agentReview',json(?)) WHERE id=?",
		)
		.run(JSON.stringify(review), RUN_ID);
	return review;
}

let currentFixture: ReturnType<typeof fixture>;
beforeEach(() => {
	currentFixture = fixture();
});
afterEach(() => {
	currentFixture.sqlite.close();
	respondCore.mockReset();
});

describe("Home delegation agent review over the Work approval plane", () => {
	it("routes held work to the approver and permits admission only after approval", async () => {
		const { context, clientForTedi } = currentFixture;
		const review = await requestReview(currentFixture);
		const approver = clientForTedi("tedi-cto");

		const { data } = await approver.listInbox({
			proposalId: review.proposalId,
		});
		expect(data).toMatchObject([
			{
				canDecide: true,
				proposal: { status: "pending" },
				workItem: {
					id: review.workItemId,
					disposition: "accepted",
					projectId: PROJECT_ID,
					accountableOwnerId: "tedi-cpo",
				},
			},
		]);
		const admit = async () =>
			admitWorkAttempt(context.db, {
				workItem: (await getWorkItemById(context.db, review.workItemId!))!,
				executor: { type: "tedi", id: "tedi-cpo" },
				leaseTtlMs: 300_000,
				now: new Date().toISOString(),
			});
		await expect(admit()).rejects.toThrow(/home_delegation/);

		await approver.decide({
			proposalId: review.proposalId!,
			expectedProposalVersion: review.proposalVersion!,
			decision: "approved",
			rationale: "Bounded roadmap review.",
		});

		expect(respondCore).toHaveBeenCalledTimes(1);
		expect(respondCore.mock.calls[0]).toMatchObject([
			{ authType: "service-binding" },
			{
				decision: "approve",
				organizationId: ORG_ID,
				approvedWorkItemId: review.workItemId,
				resolvedBy: { type: "tedi", id: "tedi-cto" },
				run: {
					id: RUN_ID,
					metadata: { homeDelegation: { agentReview: { status: "approved" } } },
				},
			},
		]);
		await expect(admit()).resolves.toMatchObject({ id: expect.any(String) });
	});

	it("keeps a delegation without a project reviewable and flags it for sorting", async () => {
		const { context, sqlite } = currentFixture;
		sqlite.exec("UPDATE projects SET status='archived'");
		const review = await requestReview(currentFixture);
		expect(review.status).toBe("pending");
		expect(await getWorkItemById(context.db, review.workItemId!)).toMatchObject(
			{
				projectId: null,
				metadata: { needsProject: true },
			},
		);
	});

	it("the target tedi cannot decide its own delegation", async () => {
		const review = await requestReview(currentFixture);
		await expect(
			currentFixture.clientForTedi("tedi-cpo").decide({
				proposalId: review.proposalId!,
				expectedProposalVersion: review.proposalVersion!,
				decision: "approved",
				rationale: "I approve my own work",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(respondCore).not.toHaveBeenCalled();
	});

	it.each([
		{
			scenario: "the approver rejects the delegation",
			decision: "rejected",
			rationale: "Roadmap is frozen this week.",
		},
		{
			scenario: "the approved delegation fails to dispatch",
			decision: "approved",
			rationale: "Fine to proceed.",
		},
	] as const)(
		"cancels held work and returns control to the operator when $scenario",
		async ({ decision, rationale }) => {
			const { context, clientForTedi, sqlite } = currentFixture;
			const review = await requestReview(currentFixture);
			const failureReason = "Delegated tedi not found";
			respondCore.mockRejectedValueOnce(
				new Error(`${failureReason}: ${"x".repeat(500)}`),
			);

			await clientForTedi("tedi-cto").decide({
				proposalId: review.proposalId!,
				expectedProposalVersion: review.proposalVersion!,
				decision,
				rationale,
			});

			expect(respondCore).toHaveBeenCalledTimes(
				decision === "approved" ? 1 : 0,
			);
			const item = await getWorkItemById(context.db, review.workItemId!);
			expect(item?.disposition).toBe("cancelled");
			const run = await getKernelRuntimeRun(context.db, {
				id: RUN_ID,
				organizationId: ORG_ID,
			});
			expect(run).toMatchObject({
				status: "requires_approval",
				metadata: {
					homeDelegation: { agentReview: { status: "rejected", rationale } },
				},
			});
			expect(run?.metadata).not.toHaveProperty(
				"homeDelegation.resolutionStatus",
			);
			if (decision === "approved") {
				expect(run?.metadata).toHaveProperty(
					"homeDelegation.agentReview.reason",
					expect.stringContaining(failureReason),
				);
				const cancellation = sqlite
					.prepare(
						"SELECT json_extract(payload, '$.reason') AS reason FROM work_events WHERE work_item_id=? AND event_type='work.cancelled'",
					)
					.get(review.workItemId!);
				expect(cancellation?.reason).toEqual(
					expect.stringContaining(failureReason),
				);
				expect(String(cancellation?.reason).length).toBeLessThanOrEqual(500);
			}
		},
	);
});
