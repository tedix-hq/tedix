import {
	tediApprovalRequests,
	tediApprovalExecutionReceipts,
} from "@tedix/db/schema-pg/tables/tedis";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { userContext, apiKeyContext } from "../test-context";
import { tediApprovalsContractRouter } from "./tedi-approvals";
const ID = "00000000-0000-4000-8000-000000000001";
const MARKER = "private-result-marker";
let db: ReturnType<typeof createDbClient>;
beforeEach(async () => {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, "org-1");
	await seedCoreTedi(core.db, "org-1", "routing-tedi");

	db = core.db;
	await db.insert(tediApprovalRequests).values({
		id: ID,
		tediId: "routing-tedi",
		orgId: "org-1",
		actionType: "mcp.tool_call",
		description: "Example credential issue",
		status: "approved",
		payload: {
			kind: "mcp_tool_call",
			initiatedByUserId: "requester",
			appSlug: "example",
			toolId: "example_issue_credential",
			target: { transport: "rpc" },
			args: {},
			fingerprint: "example-fingerprint",
			executionResult: { token: MARKER },
			execution: {
				status: "executed",
				startedAt: "2026-01-01T00:00:00Z",
				summary: MARKER,
				error: MARKER,
			},
		},
		createdAt: "2026-01-01T00:00:00Z",
		expiresAt: "2026-01-02T00:00:00Z",
	});
	await db.insert(tediApprovalExecutionReceipts).values({
		id: "receipt-example",
		organizationId: "org-1",
		approvalRequestId: ID,
		idempotencyKey: "example-once",
		canonicalInputHash: "sha256:input",
		recordHash: "sha256:receipt",
		baselineFenceOutcome: "not_checked",
		outcome: "succeeded",
		observedResult: { result: { token: MARKER }, summary: MARKER },
		observedError: null,
		providerReceiptRefs: [],
		executedAt: "2026-01-01T00:00:01Z",
		createdAt: "2026-01-01T00:00:01Z",
	});
});
function client(sub: string, organizationId = "org-1") {
	return createRouterClient(tediApprovalsContractRouter, {
		context: userContext({
			db,
			organizationId,
			sub,
			permissions: ["tedis:read", "os:approve"],
		}),
	});
}
describe("approval result read boundaries", () => {
	it("keeps get/list/provenance metadata useful without results for another same-org reviewer", async () => {
		const c = client("other-admin");
		const one = await c.getById({ id: ID });
		const list = await c.list({});
		const provenance = await c.getProvenance({ approvalRequestId: ID });
		for (const output of [one, list, provenance])
			expect(JSON.stringify(output)).not.toContain(MARKER);
		expect(one.status).toBe("approved");
		expect(list.data[0]?.id).toBe(ID);
		expect(provenance.executionReceipts.records[0]).toMatchObject({
			recordHash: "sha256:receipt",
			outcome: "succeeded",
			observedResult: { redacted: true },
		});
	});
	it("retains original results for the canonical requester", async () => {
		const c = client("requester");
		expect(JSON.stringify(await c.getById({ id: ID }))).toContain(MARKER);
		expect(JSON.stringify(await c.list({}))).toContain(MARKER);
		expect(
			JSON.stringify(await c.getProvenance({ approvalRequestId: ID })),
		).toContain(MARKER);
	});
	it("does not turn an admin machine scope into requester identity", async () => {
		const c = createRouterClient(tediApprovalsContractRouter, {
			context: apiKeyContext({
				db,
				scopes: ["mcp:memory.read", "mcp:memory.admin"],
			}),
		});
		expect(JSON.stringify(await c.getById({ id: ID }))).not.toContain(MARKER);
		expect(
			JSON.stringify(await c.getProvenance({ approvalRequestId: ID })),
		).not.toContain(MARKER);
	});
	it.each([ID, "00000000-0000-4000-8000-000000000002"])(
		"returns the same not-found error for approvals outside the caller's organization (%s)",
		async (id) => {
			const c = client("requester", "org-2");
			const notFound = {
				code: "NOT_FOUND",
				message: "Approval request not found",
			};
			await expect(c.getById({ id })).rejects.toMatchObject(notFound);
			await expect(
				c.getProvenance({ approvalRequestId: id }),
			).rejects.toMatchObject(notFound);
		},
	);
});

it("uses the same canonical manifest hash for requester and redacted reviewer views", async () => {
	const own = await client("requester").getReviewManifest({
		approvalRequestIds: [ID],
	});
	const other = await client("other-admin").getReviewManifest({
		approvalRequestIds: [ID],
	});
	expect(JSON.stringify(own.actions)).toContain(MARKER);
	expect(JSON.stringify(other.actions)).not.toContain(MARKER);
	expect(other.manifestHash).toBe(own.manifestHash);
	expect(other.actions[0]?.canonicalInputHash).toBe(
		own.actions[0]?.canonicalInputHash,
	);
});

it.each(["work", "connection"])(
	"warns before approval and keeps a blocked %s request pending",
	async (reason) => {
		const id = "00000000-0000-4000-8000-000000000002";
		await db.insert(tediApprovalRequests).values({
			id,
			tediId: "routing-tedi",
			orgId: "org-1",
			actionType: "mcp.tool_call",
			description: "Example action",
			status: "pending",
			payload: {
				kind: "mcp_tool_call",
				initiatedByUserId: "requester",
				appSlug: "example",
				toolId: "example_update",
				target: { transport: reason === "work" ? "rpc" : "mcp" },
				args: {},
				fingerprint: "example-fingerprint",
				...(reason === "work"
					? {
							requestingAgent: { principalId: "agent" },
							workItemId: "00000000-0000-4000-8000-000000000003",
						}
					: {}),
			},
			createdAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 60000).toISOString(),
		});
		const c = client("other-admin");
		const card = await c.getById({ id });
		expect(card.approvalBlocker).toContain(
			reason === "work" ? "Work changed" : "connection",
		);
		await expect(c.resolve({ id, status: "approved" })).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect((await c.getById({ id })).status).toBe("pending");
	},
);

it("keeps a private failed decision visible ahead of newer automatic calls without offering an invalid retry", async () => {
	const id = "00000000-0000-4000-8000-000000000004";
	const base = {
		tediId: "routing-tedi",
		orgId: "org-1",
		actionType: "mcp.tool_call",
		description: "Update example",
		status: "approved" as const,
		expiresAt: "2099-01-02T00:00:00Z",
		payload: {
			kind: "mcp_tool_call",
			initiatedByUserId: "requester",
			appSlug: "example",
			toolId: "example_update",
			target: { transport: "rpc" },
			args: {},
			fingerprint: "example-fingerprint",
			execution: {
				status: "failed",
				retryable: true,
				error:
					MARKER +
					" is for a different call (arguments differ); request a new approval",
			},
		},
	};
	await db.insert(tediApprovalRequests).values([
		{ ...base, id, createdAt: "2026-01-03T00:00:00Z" },
		{
			...base,
			id: "00000000-0000-4000-8000-000000000005",
			createdAt: "2026-01-04T00:00:00Z",
			resolvedBy: "policy",
		},
	]);
	const page = await client("other-admin").list({
		history: "decisions",
		limit: 1,
	});
	expect(page.data[0]).toMatchObject({
		id,
		payload: { execution: { retryable: false, redacted: true } },
	});
	expect(JSON.stringify(page)).not.toContain(MARKER);
});

it("finds an older decision by recipient and app, names who decided, and never matches hidden results", async () => {
	await db.insert(tediApprovalRequests).values([
		{
			id: "00000000-0000-4000-8000-000000000006",
			tediId: "routing-tedi",
			orgId: "org-1",
			actionType: "mcp.tool_call",
			description: "Send email",
			status: "rejected",
			payload: {
				kind: "mcp_tool_call",
				appSlug: "google-gmail",
				args: { to: "ada@example.test", subject: "Q3_report" },
			},
			createdAt: "2025-12-01T00:00:00Z",
			expiresAt: "2025-12-02T00:00:00Z",
			resolvedAt: "2025-12-01T01:00:00Z",
			resolvedBy: "user:someone-who-left",
		},
	]);
	const c = client("other-admin");
	const found = await c.list({
		history: "decisions",
		search: "gmail ADA@example Q3_report",
	});
	expect(found.data.map((row) => [row.id, row.decision])).toEqual([
		["00000000-0000-4000-8000-000000000006", { by: "person", name: null }],
	]);
	for (const search of [MARKER, "Q3%report"])
		expect((await c.list({ history: "all", search })).data).toEqual([]);
});
