import type { PoppyOperationPrincipal } from "@tedix/api-contract/schemas/personal-agent-operation";
import type { DbClient } from "@tedix/db/client";
import { listApprovalExecutionReceipts } from "@tedix/db/queries/approval-simulations";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vite-plus/test";
import { seedCoreOrganizations, seedCoreTedi } from "../../test/core-postgres";
import {
	personalAgentOperation,
	settlePersonalAgentOperationAttempt,
} from "./personal-agent-operation";

const TEDI = "00000000-0000-4000-8000-000000000001";
const records = vi.hoisted(() => ({ organization: vi.fn(), app: vi.fn() }));
vi.mock("@tedix/db/queries/organizations/records", () => ({
	getOrganizationById: records.organization,
}));
vi.mock("@tedix/db/queries/app-records", () => ({
	getAppByIdForOrganization: records.app,
}));

const env = { SECRETS_MASTER_KEY: "fictional-test-key" };
const visitor: PoppyOperationPrincipal = {
	clientId: "https://agent.example/client.json",
	userId: "visitor",
	sessionId: "session-1",
};
const response = {
	content: [{ type: "text" as const, text: "Exchanged." }],
	structuredContent: { exchange_id: "ex-1" },
};
let db: DbClient;
let close: () => Promise<void>;

beforeAll(async () => {
	({ db, close } = await createMigratedPostgres());
	await seedCoreOrganizations(db, "org-example");
	await seedCoreTedi(db, "org-example", TEDI);
	records.app.mockResolvedValue({
		visibility: "public",
		metadata: { mcpConfig: { authMode: "public" } },
	});
	records.organization.mockResolvedValue({
		features: { os: true },
		metadata: {
			personalAgentProtocol: {
				domain: "company.example",
				mcpUrl: "https://services.company.example/mcp",
				description: "Public tools",
				operations: {
					tediId: TEDI,
					tools: {
						exchange_item: { action: "Exchange an item.", repeatSafe: true },
						cancel_order: { action: "Cancel an order." },
					},
				},
			},
		},
	});
}, 60_000);
afterAll(() => close());
afterEach(() => vi.useRealTimers());

type Input = Parameters<typeof personalAgentOperation>[2];
const call = (input: Partial<Input> = {}) =>
	personalAgentOperation(db, env, {
		organizationId: "org-example",
		appId: "app-example",
		toolId: "exchange_item",
		toolConfigHash: "a".repeat(64),
		arguments: { order_id: "order-1", size: "M" },
		principal: visitor,
		...input,
	});
async function ask(input: Partial<Input> = {}) {
	const result = await call(input);
	if (result.status !== "approval_required") throw new Error(result.status);
	return {
		operation: result.operation,
		approval: {
			operation_id: result.operation.operation_id,
			revision: result.operation.revision,
			approver: "user" as const,
			reference: "ledger-1",
		},
	};
}
const settle = (
	claim: Awaited<ReturnType<typeof call>>,
	outcome: "performed" | "refused" | "not_started" | "unknown",
) => {
	if (claim.status !== "perform") throw new Error(claim.status);
	return settlePersonalAgentOperationAttempt(db, {
		organizationId: "org-example",
		appId: "app-example",
		approvalRequestId: claim.approvalRequestId,
		attempt: claim.attempt,
		outcome,
		principal: visitor,
		...(outcome === "performed" ? { response } : {}),
	});
};

it("performs an approved operation once and repeats its first answer", async () => {
	const { operation, approval } = await ask();
	expect(operation.terms).toEqual({
		action: "Exchange an item.",
		tool: "exchange_item",
		arguments: { order_id: "order-1", size: "M" },
	});
	const claims = await Promise.all(
		Array.from({ length: 5 }, () => call({ approval })),
	);
	const performed = claims.filter(({ status }) => status === "perform");
	expect(performed).toHaveLength(1);
	expect(claims.filter((c) => c.status === "outcome_unknown")).toHaveLength(4);
	expect(await settle(performed[0]!, "performed")).toEqual({ settled: true });
	// Another Session of the same agent and user, long after the revision expired.
	vi.useFakeTimers({ now: Date.now() + 86_400_000, toFake: ["Date"] });
	expect(
		await call({
			approval,
			principal: { ...visitor, sessionId: "session-2" },
		}),
	).toEqual({ status: "answered", response });
	if (performed[0]!.status !== "perform") throw new Error("unreachable");
	expect(
		await listApprovalExecutionReceipts(db, {
			organizationId: "org-example",
			approvalRequestId: performed[0]!.approvalRequestId,
		}),
	).toMatchObject([{ outcome: "succeeded", observedResult: response }]);
});

it("answers a changed request, an unknown revision and an expired one with new terms", async () => {
	const { operation, approval } = await ask();
	const changed = [
		{ approval, arguments: { order_id: "order-1", size: "L" } },
		{ approval, toolConfigHash: "b".repeat(64) },
		{ approval: { ...approval, revision: "1791487200-unknown" } },
	];
	for (const input of changed) {
		const next = await ask(input);
		expect(next.operation.operation_id).toBe(operation.operation_id);
		expect(next.operation.revision).not.toBe(input.approval.revision);
	}
	vi.useFakeTimers({ now: Date.now() + 16 * 60_000, toFake: ["Date"] });
	const renewed = await ask({ approval });
	expect(renewed.operation.operation_id).toBe(operation.operation_id);
	expect(renewed.operation.revision).not.toBe(approval.revision);
	expect((await call({ approval: renewed.approval })).status).toBe("perform");
});

it("lets only the same agent, user and account approve", async () => {
	const { operation, approval } = await ask();
	const account = { ...visitor, accountSubject: "account-1" };
	for (const input of [
		{ principal: { ...visitor, userId: "someone-else" } },
		{ principal: { ...visitor, clientId: "https://other.example/c.json" } },
		{ principal: account },
		{ toolId: "cancel_order" },
	]) {
		const next = await ask({ ...input, approval });
		expect(next.operation.operation_id).not.toBe(operation.operation_id);
	}
	const signedIn = await ask({ principal: account });
	expect(await call({ approval: signedIn.approval })).toEqual({
		status: "account_required",
	});
	const other = await ask({
		approval: signedIn.approval,
		principal: { ...visitor, accountSubject: "account-2" },
	});
	expect(other.operation.operation_id).not.toBe(
		signedIn.operation.operation_id,
	);
	expect(
		(await call({ approval: signedIn.approval, principal: account })).status,
	).toBe("perform");
});

it("resends an action of unknown outcome only when the system behind it recognizes repeats", async () => {
	for (const [toolId, repeats] of [
		["exchange_item", true],
		["cancel_order", false],
	] as const) {
		const { approval } = await ask({ toolId });
		const first = await call({ toolId, approval });
		await settle(first, "unknown");
		// Nobody may slip a different action in under the approved operation.
		expect(
			await call({ toolId, approval, arguments: { order_id: "order-2" } }),
		).toEqual({ status: "outcome_unknown" });
		const second = await call({ toolId, approval });
		if (!repeats) {
			expect(second).toEqual({ status: "outcome_unknown" });
			continue;
		}
		if (first.status !== "perform" || second.status !== "perform")
			throw new Error("expected a second attempt");
		expect(second.attempt).toBe(2);
		expect(second.idempotencyKey).toBe(first.idempotencyKey);
		// The first attempt's late answer is the operation's answer.
		await settle(first, "performed");
		await settle(second, "refused");
		expect(await call({ toolId, approval })).toEqual({
			status: "answered",
			response,
		});
	}
	const { approval } = await ask({ toolId: "cancel_order" });
	await settle(await call({ toolId: "cancel_order", approval }), "not_started");
	expect(await call({ toolId: "cancel_order", approval })).toMatchObject({
		status: "perform",
		attempt: 2,
	});
});
