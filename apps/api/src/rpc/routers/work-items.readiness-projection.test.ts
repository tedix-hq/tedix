import { RPCHandler } from "@orpc/server/fetch";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { workItemsContractRouter } from "./work-items";

const REVIEW_PROJECT_ID = "11111111-1111-4111-8111-111111111111";
const REVIEW_ITEM_ID = "22222222-2222-4222-8222-222222222222";
const UNPROJECTED_ITEM_ID = "33333333-3333-4333-8333-333333333333";
const ORG_ID = "55555555-5555-4555-8555-555555555555";
const OTHER_ORG_ID = "66666666-6666-4666-8666-666666666666";

it.each([
	"listReadinessProjection",
	"listAttemptProjection",
	"listRecoveryProjection",
] as const)("%s pages only Work visible to the caller", async (projection) => {
	using sqlite = createMigratedSqlite({ foreignKeys: false });
	// Seed historical attempts without exercising admission.
	sqlite.exec(`
		DROP TRIGGER work_attempt_admission_insert_guard;
		INSERT INTO projects (id, org_id, key, name, created_at)
		VALUES ('${REVIEW_PROJECT_ID}', '${ORG_ID}', 'REV', 'Reviews', '2026-08-20T10:00:00.000Z');
	`);
	const insertItem = sqlite.prepare(`
		INSERT INTO work_items (id, org_id, project_id, title, disposition, created_at, admission_spec_revision)
		VALUES (?, ?, ?, 'Accepted Work', 'accepted', ?, 'test-revision')
	`);
	const insertAttempt = sqlite.prepare(`
		INSERT INTO work_attempts (id, org_id, work_item_id, executor_type, executor_id,
			runtime_state, outcome, attempt_number, started_at, heartbeat_at, finished_at)
		VALUES (?, ?, ?, 'tedi', 'tedi-1', 'failed', 'failed', 1, ?, ?, ?)
	`);
	for (const [index, itemId, orgId, projectId] of [
		[1, UNPROJECTED_ITEM_ID, ORG_ID, null],
		[2, REVIEW_ITEM_ID, ORG_ID, REVIEW_PROJECT_ID],
		[3, "44444444-4444-4444-8444-444444444444", OTHER_ORG_ID, null],
	] as const) {
		const at = `2026-08-20T1${index}:00:00.000Z`;
		insertItem.run(itemId, orgId, projectId, at);
		insertAttempt.run(crypto.randomUUID(), orgId, itemId, at, at, at);
	}

	const handler = new RPCHandler({ workItems: workItemsContractRouter });
	const db = createDbClient(createD1Facade(sqlite));
	async function call(role: "member" | "admin") {
		const request = new Request(
			`https://api.tedix.test/rpc/workItems/${projection}`,
			{
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ json: { limit: 1 } }),
			},
		);
		const context = {
			authType: "user",
			db,
			env: { AGENT_REVIEW_PROJECT_ID: REVIEW_PROJECT_ID } as CloudflareEnv,
			headers: request.headers,
			organizationId: ORG_ID,
			url: new URL(request.url),
			userMembershipKind: "human",
			userRole: role,
			user: {
				aud: "test",
				dct: "tenant-1",
				exp: 2,
				iat: 1,
				iss: "https://auth.tedix.test",
				permissions: [],
				roles: [],
				sub: "user-1",
			},
		} satisfies Partial<BaseContext> as BaseContext;
		const { response } = await handler.handle(request, {
			prefix: "/rpc",
			context,
		});
		const body = await response?.json();
		expect(response?.status, JSON.stringify(body)).toBe(200);
		return body.json;
	}

	const row = (id: string) =>
		projection === "listRecoveryProjection" ? { id } : { workItem: { id } };
	expect(await call("member")).toMatchObject({
		data: [row(UNPROJECTED_ITEM_ID)],
		hasMore: false,
		nextCursor: null,
	});
	expect(await call("admin")).toMatchObject({
		data: [row(REVIEW_ITEM_ID)],
		hasMore: true,
	});
});
