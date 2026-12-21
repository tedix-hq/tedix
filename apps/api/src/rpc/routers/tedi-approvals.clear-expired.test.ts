import { createRouterClient } from "@orpc/server";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import { searchAuditEvents } from "@tedix/db/queries/audit/search";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { apiKeyContext } from "../test-context";
import { tediApprovalsContractRouter } from "./tedi-approvals";

async function setup(organizationId: string | null = "org-1") {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'First', 'first'), ('org-2', 'Second', 'second');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-1', 'org-1', 'First', 'first'), ('tedi-2', 'org-2', 'Second', 'second');
	`);
	const client = createRouterClient(tediApprovalsContractRouter, {
		context: apiKeyContext({
			db,
			organizationId,
			keyId: "api-key-1",
			scopes: ["mcp:memory.admin"],
		}),
	});
	return { db, client };
}

describe("tediApprovals.clearExpired", () => {
	it("attributes overdue approvals and their audit event to the API key", async () => {
		const { db, client } = await setup();
		const overdue = "2000-01-02T00:00:00.000Z";
		const approvals = [
			{ id: "overdue", orgId: "org-1", expiresAt: overdue },
			{ id: "other-org", orgId: "org-2", expiresAt: overdue },
			{
				id: "still-open",
				orgId: "org-1",
				expiresAt: "9999-01-01T00:00:00.000Z",
			},
		];
		for (const approval of approvals) {
			await createApprovalRequest(db, {
				...approval,
				tediId: approval.orgId === "org-1" ? "tedi-1" : "tedi-2",
				actionType: "mcp.tool_call",
				description: "Test approval",
				payload: {},
				createdAt: "2000-01-01T00:00:00.000Z",
			});
		}

		await expect(client.clearExpired({})).resolves.toEqual({ cleared: 1 });
		await expect(getApprovalRequestById(db, "overdue")).resolves.toMatchObject({
			status: "expired",
			resolvedBy: "api-key-1",
		});
		for (const id of ["other-org", "still-open"]) {
			await expect(getApprovalRequestById(db, id)).resolves.toMatchObject({
				status: "pending",
			});
		}
		const { data } = await searchAuditEvents(db, { organizationId: "org-1" });
		expect(data).toEqual([
			expect.objectContaining({
				action: "approval.expired",
				actorId: "api-key-1",
				actorType: "api_key",
			}),
		]);
	});

	it("records no audit event when nothing was overdue", async () => {
		const { db, client } = await setup();
		await expect(client.clearExpired({})).resolves.toEqual({ cleared: 0 });
		const { data } = await searchAuditEvents(db, { organizationId: "org-1" });
		expect(data).toEqual([]);
	});

	it("refuses a caller without an organization", async () => {
		const { client } = await setup(null);
		await expect(client.clearExpired({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});
