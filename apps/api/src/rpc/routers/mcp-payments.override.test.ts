import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import {
	mcpPaymentEvents,
	mcpPaymentPolicies,
} from "@tedix/db/schema/mcp-payments";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { mcpPaymentsContractRouter } from "./mcp-payments";
import { requestBudgetOverrideForTedi } from "./mcp-payments-budget-override";

const ORG = "00000000-0000-4000-8000-000000000001";
const TEDI = "00000000-0000-4000-8000-000000000002";
const EVENT = "00000000-0000-4000-8000-000000000003";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			mcpPaymentEvents,
			mcpPaymentPolicies,
			tediApprovalRequests,
			auditEvents,
		),
	);
	const facade = createD1Facade(sqlite);
	const db = createDbClient(facade);
	const workflowIds = new Set<string>();
	const context = {
		db,
		env: {
			DB: facade,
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
	it("binds one pending human review to the tedi's actual budget rejection", async () => {
		const { db, context, workflowIds } = fixture();
		await db.insert(mcpPaymentEvents).values({
			id: EVENT,
			requirementId: "tedix-x402-test",
			eventType: "payment_rejected",
			status: "rejected",
			network: "eip155:84532",
			currency: "USDC",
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
		});
		const input = { rejectedEventId: EVENT, reason: "This source is needed." };
		const first = await requestBudgetOverrideForTedi(context, ORG, TEDI, input);
		const retry = await requestBudgetOverrideForTedi(context, ORG, TEDI, input);
		expect(first.created).toBe(true);
		expect(retry.created).toBe(false);
		expect(retry.approvalRequestId).toBe(first.approvalRequestId);
		expect([...workflowIds]).toEqual([`approval-${first.approvalRequestId}`]);
		const [request] = await db.select().from(tediApprovalRequests);
		expect(request?.status).toBe("pending");
		expect(request?.payload).toMatchObject({
			rejectedEventId: EVENT,
			appSlug: "paymesh-demo",
			toolId: "premium_research_brief",
			projectedAmount: "0.15",
		});
		const audit = await db.select().from(auditEvents);
		expect(audit).toHaveLength(1);
		await expect(
			requestBudgetOverrideForTedi(context, ORG, crypto.randomUUID(), input),
		).rejects.toThrow("Budget rejection not found");
		await expect(
			requestBudgetOverrideForTedi(context, crypto.randomUUID(), TEDI, input),
		).rejects.toThrow("Budget rejection not found");
	});

	it("rejects unrelated payment failures", async () => {
		const { db, context } = fixture();
		await db.insert(mcpPaymentEvents).values({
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
			budgetDecision: { allowed: false, reason: "budget_store_unavailable" },
		});
		await expect(
			requestBudgetOverrideForTedi(context, ORG, TEDI, {
				rejectedEventId: EVENT,
				reason: "Please approve",
			}),
		).rejects.toThrow("Budget rejection not found");
	});

	it("recovers a failed workflow start on a trusted binding retry and rejects a bare binding", async () => {
		const { db, context, workflowIds } = fixture();
		await db.insert(mcpPaymentEvents).values({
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
			budgetDecision: { allowed: false, reason: "budget_exceeded" },
		});
		const input = { rejectedEventId: EVENT, reason: "Needed for this task" };
		const client = createRouterClient(mcpPaymentsContractRouter, { context });
		vi.spyOn(context.env.APPROVAL_WORKFLOW, "create").mockRejectedValueOnce(
			new Error("unavailable"),
		);
		await expect(client.requestBudgetOverride(input)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		const [pending] = await db.select().from(tediApprovalRequests);
		expect(workflowIds.size).toBe(0);
		const retry = await client.requestBudgetOverride(input);
		expect(retry).toMatchObject({
			approvalRequestId: pending?.id,
			status: "pending",
			created: false,
		});
		expect([...workflowIds]).toEqual([`approval-${retry.approvalRequestId}`]);
		const bareContext = {
			...context,
			tediId: undefined,
			headers: new Headers({ "X-Service-Binding": "true" }),
		} as BaseContext;
		const bareClient = createRouterClient(mcpPaymentsContractRouter, {
			context: bareContext,
		});
		await expect(bareClient.requestBudgetOverride(input)).rejects.toThrow(
			"A tedi identity is required",
		);
	});

	it("lets an organization admin request review for the refused agent and denies a member", async () => {
		const { db, context } = fixture();
		await db.insert(mcpPaymentEvents).values({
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
			budgetDecision: { allowed: false, reason: "budget_exceeded" },
		});
		const input = { rejectedEventId: EVENT, reason: "Raise for research" };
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
		await expect(human("member").requestBudgetOverride(input)).rejects.toThrow(
			"billing:read",
		);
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

it("lets only the designated session set and disable the isolated budget", async () => {
	const { db, context } = fixture();
	const principalId = crypto.randomUUID();
	const sessionId = crypto.randomUUID();
	const ordinary = {
		id: "ordinary-budget",
		organizationId: ORG,
		maxAmount: "9",
	};
	await db.insert(mcpPaymentPolicies).values(ordinary);
	const clientFor = (
		organizationId: string,
		principal: string,
		configured = true,
	) =>
		createRouterClient(mcpPaymentsContractRouter, {
			context: {
				...context,
				organizationId,
				env: {
					...context.env,
					TEDIX_PAYMENT_VERIFICATION_FIXTURE: configured
						? JSON.stringify({ organizationId: ORG, principalId })
						: undefined,
				},
				tediScopes: ["billing:read", "mcp:settings.write"],
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Caller-Type": "mcp-edge-external-agent",
					"X-Tedix-External-Agent-Principal-Id": principal,
					"X-Tedix-External-Agent-Session-Id": sessionId,
					"X-Tedix-External-Agent-Client-Record-Id": `session:${sessionId}`,
				}),
			} as BaseContext,
		});
	const client = clientFor(ORG, principalId);
	const input = { maxAmount: "0.37" };
	for (const denied of [
		clientFor(ORG, crypto.randomUUID()),
		clientFor(crypto.randomUUID(), principalId),
		clientFor(ORG, principalId, false),
	]) {
		await expect(denied.setVerificationBudget(input)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	}
	await expect(
		client.setVerificationBudget({
			...input,
			organizationId: ORG,
		} as typeof input),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	await expect(client.listPolicies({})).resolves.toEqual({
		policies: [],
		verificationBudget: true,
	});

	const { policy } = await client.setVerificationBudget(input);
	expect(policy).toMatchObject({
		...input,
		appSlug: "payments-verification",
		toolId: "verify-budget",
		network: "payments-verification",
		organizationId: ORG,
		enabled: true,
		updatedBy: principalId,
	});
	await expect(client.listPolicies({})).resolves.toMatchObject({
		policies: [policy],
	});
	await expect(
		client.disableVerificationBudget({ id: ordinary.id }),
	).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	await client.disableVerificationBudget({ id: policy.id });
	await expect(client.listPolicies({})).resolves.toMatchObject({
		policies: [{ id: policy.id, enabled: false }],
	});
	const stored = await db.select().from(mcpPaymentPolicies);
	expect(stored).toHaveLength(2);
	expect(stored).toContainEqual(
		expect.objectContaining({ ...ordinary, enabled: true }),
	);
});
