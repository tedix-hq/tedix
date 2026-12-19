import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import { searchAuditEvents } from "@tedix/db/queries/audit";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it } from "vite-plus/test";
import { apiKeyContext } from "../test-context";
import { tediApprovalsContractRouter } from "./tedi-approvals";

function setup(organizationId: string | null = "org-1") {
	const db = createDbClient(
		createD1Facade(createMigratedSqlite({ foreignKeys: false })),
	);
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
		const { db, client } = setup();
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
				tediId: "tedi-1",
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
		const { db, client } = setup();
		await expect(client.clearExpired({})).resolves.toEqual({ cleared: 0 });
		const { data } = await searchAuditEvents(db, { organizationId: "org-1" });
		expect(data).toEqual([]);
	});

	it("refuses a caller without an organization", async () => {
		const { client } = setup(null);
		await expect(client.clearExpired({})).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	});
});
