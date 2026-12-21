import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/client/validators/cf-worker";
import { createRouterClient } from "@orpc/server";
import { resolveContractEndpoint } from "@tedix/api-contract/utils/contract-routers";
import { zodToStructuredOutputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import { createDbClient } from "@tedix/db/client";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import {
	getKernelRuntimeRun,
	listKernelRuntimeRuns,
	listPendingDelegationRuns,
} from "@tedix/db/queries/kernel-run-reads";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interactions";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import { workInteractions } from "@tedix/db/schema/work-interactions";
import { beforeEach, expect, it, onTestFinished } from "vite-plus/test";
import { userContext } from "../test-context";
import { normalizeHomeRunRecord } from "./kernel/run-store-normalization";
import { tediApprovalsContractRouter } from "./tedi-approvals";
import { requestOutput } from "./work-interactions-shared";

const ORG = "00000000-0000-4000-8000-000000000001";
const ID = "00000000-0000-4000-8000-000000000002";
const NOW = "2026-11-18T00:00:00.000Z";
const generatedApproval = {
	executionStatus: "executed",
	executionDismissedAt: NOW,
	consumedAt: NOW,
};
const generatedRun = { workItemId: ID, targetTediId: "example-tedi" };
const generatedInteraction = { source: "example" };
let sqlite: Awaited<ReturnType<typeof migratedCoreFixture>>;
let db: ReturnType<typeof createDbClient>;

async function seedRuntimeRun(db: ReturnType<typeof createDbClient>) {
	await db.insert(kernelRuntimeRuns).values({
		id: ID,
		organizationId: ORG,
		conversationId: "example-conversation",
		status: "requires_approval",
		metadata: {
			workItemId: ID,
			homeDelegation: { workOrder: { targetTediId: "example-tedi" } },
		},
		createdAt: NOW,
		updatedAt: NOW,
	});
}

beforeEach(async () => {
	sqlite = await migratedCoreFixture();
	await seedCoreOrganizations(sqlite.db, ORG);
	await seedCoreTedi(sqlite.db, ORG, "example-tedi");
	await sqlite.engine.query(
		"INSERT INTO projects(id, org_id, key, name, created_at) VALUES ('00000000-0000-4000-8000-000000000003', $1, 'FIXTURE', 'Fixture', '2026-01-01')",
		[ORG],
	);
	await sqlite.engine.exec(
		`INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,role,status) VALUES('example-member','${ORG}','example-user','example-user','user@example.test','member','active')`,
	);
	db = sqlite.db;
	await db.insert(tediApprovalRequests).values({
		id: ID,
		orgId: ORG,
		tediId: "example-tedi",
		actionType: "custom",
		description: "Example approval",
		status: "approved",
		payload: {
			execution: { status: "executed", dismissedAt: NOW },
			consumedAt: NOW,
		},
		createdAt: NOW,
		expiresAt: "2099-01-01T00:00:00.000Z",
	});
	await db.insert(workInteractions).values({
		id: ID,
		orgId: ORG,
		projectId: "00000000-0000-4000-8000-000000000003",
		kind: "question",
		subject: "Example question",
		prompt: "Which example should we use?",
		creatorType: "user",
		creatorId: "example-user",
		targetType: "user",
		targetId: "example-user",
		createdAt: NOW,
		metadata: { source: "example" },
	});
});

// Use the same closed JSON projection and validator engine as the MCP gateway.
// Parsing with Zod first would silently strip the properties that caused this bug.
function validateOutput(endpoint: string, output: unknown, leaked: unknown) {
	const schema = zodToStructuredOutputJsonSchema(
		resolveContractEndpoint(endpoint)?.outputSchema,
	);
	expect(schema).not.toBeNull();
	const validate = new CfWorkerJsonSchemaValidator({
		draft: "2020-12",
	}).getValidator(schema!);
	// The gateway receives JSON over the API binding, without optional undefined values.
	expect(validate(JSON.parse(JSON.stringify(output)))).toMatchObject({
		valid: true,
	});
	expect(validate(JSON.parse(JSON.stringify(leaked)))).toMatchObject({
		valid: false,
	});
}

it("approval detail and list exclude generated columns", async () => {
	expect(
		(
			await sqlite.engine.query(
				"SELECT execution_status, execution_dismissed_at, consumed_at FROM tedi_approval_requests",
			)
		).rows[0],
	).toEqual({
		execution_status: "executed",
		execution_dismissed_at: NOW,
		consumed_at: NOW,
	});
	const row = await getApprovalRequestById(db, ID, ORG);
	for (const key of Object.keys(generatedApproval))
		expect(row).not.toHaveProperty(key);
	const client = createRouterClient(tediApprovalsContractRouter, {
		context: userContext({
			db,
			organizationId: ORG,
			permissions: ["tedis:read", "os:approve"],
		}),
	});
	const approval = await client.getById({ id: ID });
	validateOutput("tediApprovals/getById", approval, {
		...approval,
		...generatedApproval,
	});
	const output = await client.list({});
	expect(output.data).toHaveLength(1);
	validateOutput("tediApprovals/list", output, {
		...output,
		data: [{ ...output.data[0], ...generatedApproval }],
	});
});

it.each(["D1", "Postgres"])(
	"runtime reads exclude generated columns (%s)",
	async (store) => {
		let coreDb = db;
		if (store === "D1") {
			const d1 = createMigratedSqlite({ foreignKeys: false });
			onTestFinished(() => d1.close());
			coreDb = createDbClient(createD1Facade(d1));
			await seedRuntimeRun(coreDb);
			expect(
				d1
					.prepare(
						"SELECT work_item_id, target_tedi_id FROM kernel_runtime_runs",
					)
					.get(),
			).toMatchObject({ work_item_id: ID, target_tedi_id: "example-tedi" });
		} else {
			await seedRuntimeRun(coreDb);
		}
		const row = await getKernelRuntimeRun(coreDb, {
			id: ID,
			organizationId: ORG,
		});
		expect(row).toBeDefined();
		for (const key of Object.keys(generatedRun))
			expect(row).not.toHaveProperty(key);
		const run = normalizeHomeRunRecord(row!);
		expect(normalizeHomeRunRecord({ ...row!, ...generatedRun })).toEqual(run);
		validateOutput(
			"kernelRuntime/readRun",
			{ run },
			{ run: { ...run, ...generatedRun } },
		);
		const input = { organizationId: ORG, limit: 10 };
		for (const [proc, rows] of [
			["readRunSet", await listKernelRuntimeRuns(coreDb, input)],
			[
				"listPendingHomeDelegations",
				await listPendingDelegationRuns(coreDb, input),
			],
		] as const) {
			expect(rows).toHaveLength(1);
			for (const key of Object.keys(generatedRun))
				expect(rows[0], proc).not.toHaveProperty(key);
			const listed = normalizeHomeRunRecord(rows[0]!);
			const runSet = {
				organizationId: ORG,
				conversationId: "example-conversation",
				activeRunIds: [ID],
				runs: [listed],
			};
			validateOutput(
				`kernelRuntime/${proc}`,
				{ runSet },
				{ runSet: { ...runSet, runs: [{ ...listed, ...generatedRun }] } },
			);
		}
	},
);

it("interaction detail and list exclude generated columns", async () => {
	expect(
		(await sqlite.engine.query("SELECT source FROM work_interactions")).rows[0],
	).toEqual(generatedInteraction);
	const row = await getWorkInteraction(db, { orgId: ORG, interactionId: ID });
	expect(row).not.toBeNull();
	expect(row).not.toHaveProperty("source");
	const request = requestOutput(row!);
	expect(requestOutput({ ...row!, ...generatedInteraction })).toEqual(request);
	const entry = {
		request,
		effectiveState: "open",
		canRespond: true,
		canCancel: true,
	};
	const detail = {
		...entry,
		responses: { data: [], nextCursor: null, hasMore: false },
	};
	const leaked = { ...request, ...generatedInteraction };
	validateOutput("workInteractions/get", detail, {
		...detail,
		request: leaked,
	});
	// Inbox, outbox and audit share the same list result schema.
	const output = {
		data: [{ ...entry, workItem: null, responseCount: 0 }],
		nextCursor: null,
		hasMore: false,
		observedAt: NOW,
	};
	validateOutput("workInteractions/listInbox", output, {
		...output,
		data: [{ ...output.data[0], request: leaked }],
	});
});
