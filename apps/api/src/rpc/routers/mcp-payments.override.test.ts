import { auditEvents } from "@tedix/db/schema-pg/tables/access";
import { mcpPaymentEvents } from "@tedix/db/schema-pg/tables/mcp";
import { tediApprovalRequests } from "@tedix/db/schema-pg/tables/tedis";
import { createRouterClient } from "@orpc/server";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { mcpPaymentsContractRouter } from "./mcp-payments";
import { requestBudgetOverrideForTedi } from "./mcp-payments-budget-override";

const ORG = "00000000-0000-4000-8000-000000000001";
const TEDI = "00000000-0000-4000-8000-000000000002";
const EVENT = "00000000-0000-4000-8000-000000000003";

async function fixture() {
	const { db, url } = await migratedCoreFixture();
	await seedCoreOrganizations(db, ORG);
	await seedCoreTedi(db, ORG, TEDI);
	const workflowIds = new Set<string>();
	const context = {
		db,
		env: {
			// Co-located fleet authority checks only that a Postgres core store is configured.
			CORE_STORE: "postgres",
			CORE_DATABASE_URL: url,
			TEDIX_FLEET_AUTHORITY_MODE: "co-located",
			APPROVAL_WORKFLOW: {
				create: async ({ id }: { id: string }) => {
					if (workflowIds.has(id)) throw new Error("(instance.already_exists)");
					workflowIds.add(id);
				},
			},
		},
		organizationId: ORG,
		tediScopes: ["mcp:messaging.write"],
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Tedi-Id": TEDI,
		}),
	} as unknown as BaseContext;
	return { db, context, workflowIds };
}

describe("payment budget override request", () => {
	const rejection = {
		id: EVENT,
		requirementId: "tedix-x402-test",
		eventType: "payment_rejected",
		status: "rejected",
		network: "eip155:84532",
		amount: "0.05",
		recipient: "0xrecipient",
		appSlug: "paymesh-demo",
		organizationId: ORG,
		toolId: "premium_research_brief",
		tediId: TEDI,
		budgetDecision: {
			allowed: false,
			reason: "budget_exceeded",
			maxAmount: "0.10",
			projected: "0.15",
		},
	} as const;
	const input = { rejectedEventId: EVENT, reason: "This source is needed." };

	it("binds one pending human review to the tedi's actual budget rejection", async () => {
		const { db, context, workflowIds } = await fixture();
		await db.insert(mcpPaymentEvents).values(rejection);
		const first = await requestBudgetOverrideForTedi(context, ORG, TEDI, input);
		const retry = await requestBudgetOverrideForTedi(context, ORG, TEDI, input);
		expect(first.created).toBe(true);
		expect(retry.created).toBe(false);
		expect(retry.approvalRequestId).toBe(first.approvalRequestId);
		const requests = await db.select().from(tediApprovalRequests);
		expect([...workflowIds]).toEqual([requests[0]?.workflowId]);
		expect(requests).toMatchObject([
			{
				id: first.approvalRequestId,
				status: "pending",
				payload: {
					rejectedEventId: EVENT,
					appSlug: rejection.appSlug,
					toolId: rejection.toolId,
					projectedAmount: rejection.budgetDecision.projected,
				},
			},
		]);
		const audit = await db.select().from(auditEvents);
		expect(audit).toHaveLength(1);
		await expect(
			requestBudgetOverrideForTedi(context, ORG, crypto.randomUUID(), input),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			requestBudgetOverrideForTedi(context, crypto.randomUUID(), TEDI, input),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("rejects unrelated payment failures", async () => {
		const { db, context } = await fixture();
		await db.insert(mcpPaymentEvents).values({
			...rejection,
			budgetDecision: { allowed: false, reason: "budget_store_unavailable" },
		});
		await expect(
			requestBudgetOverrideForTedi(context, ORG, TEDI, input),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	it("recovers a failed workflow start on a trusted binding retry and rejects a bare binding", async () => {
		const { db, context, workflowIds } = await fixture();
		await db.insert(mcpPaymentEvents).values(rejection);
		const client = createRouterClient(mcpPaymentsContractRouter, { context });
		vi.spyOn(context.env.APPROVAL_WORKFLOW, "create").mockRejectedValueOnce(
			new Error("unavailable"),
		);
		await expect(client.requestBudgetOverride(input)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		const [pending] = await db.select().from(tediApprovalRequests);
		const retry = await client.requestBudgetOverride(input);
		expect(retry).toMatchObject({
			approvalRequestId: pending?.id,
			status: "pending",
			created: false,
		});
		expect([...workflowIds]).toEqual([pending?.workflowId]);
		const bareContext = {
			...context,
			tediId: undefined,
			headers: new Headers({ "X-Service-Binding": "true" }),
		} as BaseContext;
		const bareClient = createRouterClient(mcpPaymentsContractRouter, {
			context: bareContext,
		});
		await expect(bareClient.requestBudgetOverride(input)).rejects.toMatchObject(
			{ code: "FORBIDDEN" },
		);
	});

	it("lets an organization admin request review for the refused agent and denies a member", async () => {
		const { db, context } = await fixture();
		await db.insert(mcpPaymentEvents).values(rejection);
		const human = (userRole: string) =>
			createRouterClient(mcpPaymentsContractRouter, {
				context: {
					...context,
					authType: "user",
					tediId: undefined,
					headers: new Headers(),
					userRole,
					user: { sub: "admin-user", permissions: [], roles: [] },
				} as BaseContext,
			});
		await expect(
			human("member").requestBudgetOverride(input),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await human("admin").requestBudgetOverride(input)).toMatchObject({
			status: "pending",
			created: true,
		});
		const [request] = await db.select().from(tediApprovalRequests);
		expect(request?.tediId).toBe(TEDI);
		const [audit] = await db.select().from(auditEvents);
		expect(audit).toMatchObject({ actorId: "admin-user", actorType: "user" });
	});
});
