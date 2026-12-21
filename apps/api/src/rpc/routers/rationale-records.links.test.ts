import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { createRouterClient } from "@orpc/server";
import type { PostgresTestEngine } from "@tedix/db/test/test-postgres";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { rationaleRecordsContractRouter } from "./rationale-records";

vi.mock("./cognitive-runtime", () => ({
	insertRuntimeEvent: vi.fn(async () => {}),
	resolveTediRuntimeBackend: vi.fn(async () => "cloudflare-agents"),
}));

vi.mock("@tedix/db/queries/memory-graph/optimization-signals", () => ({
	createOptimizationSignal: vi.fn(async () => {}),
	findOpenOptimizationSignal: vi.fn(async () => null),
}));

vi.mock("@tedix/db/queries/memory-graph/facts", () => ({
	getFactsByIds: vi.fn(async () => []),
	recordFactAccess: vi.fn(async () => {}),
	recordFactUsage: vi.fn(async () => {}),
}));

const ORG_ID = "11111111-1111-4111-8111-111111111111";
const TEDI_ID = "44444444-4444-4444-8444-444444444444";
const OTHER_ORG_ID = "22222222-2222-4222-8222-222222222222";
const OTHER_TEDI_ID = "55555555-5555-4555-8555-555555555555";
const OWN_OBJECTIVE_ID = "66666666-6666-4666-8666-666666666666";
const OTHER_OBJECTIVE_ID = "77777777-7777-4777-8777-777777777777";
const CREATED_AT = "2026-01-01T00:00:00.000Z";
const GATE_CONFIG = JSON.stringify({
	gateType: "first_n",
	autonomyLevel: "manual",
	currentStreak: 0,
	graduationCriteria: { consecutiveSuccesses: 2, minComplexity: 2 },
});
const CREATE_INPUT = {
	tediId: TEDI_ID,
	orgId: ORG_ID,
	action: "Deploy Tedix OS frontend",
	rationale: "Ship the validated Tedix OS patch to production",
	category: "deployment" as const,
	confidence: 0.9,
	evidence: {},
};

async function seedTedi(id: string, organizationId: string) {
	await engine.query(
		"INSERT INTO tedis (id, organization_id, name, slug, created_at) VALUES ($1, $2, $3, $4, $5)",
		[id, organizationId, id, id, CREATED_AT],
	);
}

async function seedObjective(id: string, orgId: string) {
	await engine.query(
		`INSERT INTO tedi_objectives
		 (id, org_id, title, type, accountable_owner_type, accountable_owner_id, gate_config, created_at, updated_at)
		 VALUES ($1, $2, 'Objective', 'standing', 'user', 'owner', $3, $4, $4)`,
		[id, orgId, GATE_CONFIG, CREATED_AT],
	);
}

async function gateConfigOf(id: string): Promise<unknown> {
	const { rows } = await engine.query<{ gate_config: unknown }>(
		"SELECT gate_config FROM tedi_objectives WHERE id = $1",
		[id],
	);
	return rows[0]!.gate_config;
}

let engine: PostgresTestEngine;
let context: BaseContext;
let client: ReturnType<
	typeof createRouterClient<typeof rationaleRecordsContractRouter>
>;

beforeEach(async () => {
	const core = await migratedCoreFixture();
	engine = core.engine;
	await seedCoreOrganizations(core.db, ORG_ID, OTHER_ORG_ID);
	await seedTedi(TEDI_ID, ORG_ID);
	context = {
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["*"],
		},
		authType: "apikey",
		db: core.db,
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/rationale-records"),
		waitUntil: () => {},
	} as unknown as BaseContext;
	client = createRouterClient(rationaleRecordsContractRouter, { context });
});

async function expectNoRationaleWrites() {
	const { rows } = await engine.query(
		"SELECT count(*)::int AS count FROM tedi_rationale_records",
	);
	expect(rows).toEqual([{ count: 0 }]);
}

it("limits the rationale chain using a whole-number HTTP query parameter", async () => {
	for (const runId of ["run-1", "run-2"]) {
		await client.create({ ...CREATE_INPUT, runId });
	}

	const handler = new OpenAPIHandler(rationaleRecordsContractRouter);
	const url = `https://api.tedix.test/rationale-records/chain/${TEDI_ID}`;

	const valid = await handler.handle(new Request(`${url}?limit=1`), {
		context,
	});
	expect(valid.response?.status).toBe(200);
	expect((await valid.response?.json()).data).toHaveLength(1);

	const fractional = await handler.handle(new Request(`${url}?limit=2.5`), {
		context,
	});
	expect(fractional.response?.status).toBe(400);
});

it("rejects an unlinked write without saving a record", async () => {
	await expect(client.create(CREATE_INPUT)).rejects.toMatchObject({
		code: "BAD_REQUEST",
	});
	await expectNoRationaleWrites();
});

it("persists execution links and derives proof for a write-and-close success", async () => {
	const runId = `${TEDI_ID}:mcp:171`;
	const toolCallRefs = [`${runId}:step:0:0:deploy_worker`];
	const { id } = await client.create({
		...CREATE_INPUT,
		runId,
		toolCallRefs,
		outcomeStatus: "success",
		outcome: "Dispatched and settled in-run",
	});
	await expect(client.getById({ id })).resolves.toMatchObject({
		runId,
		toolCallRefs,
		outcomeStatus: "success",
		proofRef: { kind: "run", ref: runId },
	});
});

it("treats a replayed proof-less success claim as idempotent", async () => {
	const { id } = await client.create({ ...CREATE_INPUT, runId: "run-1" });
	const completion = { id, outcome: "Done", outcomeStatus: "success" as const };
	await client.complete(completion);
	await expect(client.complete(completion)).resolves.toMatchObject({
		outcomeStatus: "unverified",
	});
});

describe("rationale links stay inside the caller's organization", () => {
	it("rejects an objective or tedi from another organization on create", async () => {
		await seedTedi(OTHER_TEDI_ID, OTHER_ORG_ID);
		await seedObjective(OTHER_OBJECTIVE_ID, OTHER_ORG_ID);
		const linkedInput = { ...CREATE_INPUT, runId: "run-1" };
		await expect(
			client.create({ ...linkedInput, objectiveId: OTHER_OBJECTIVE_ID }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			client.create({ ...linkedInput, tediId: OTHER_TEDI_ID }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expectNoRationaleWrites();
	});

	it("completing a success rationale never changes another org's objective", async () => {
		await seedObjective(OTHER_OBJECTIVE_ID, OTHER_ORG_ID);
		const id = "88888888-8888-4888-8888-888888888888";
		// A record created before this check existed, already pointing across orgs.
		await engine.query(
			`INSERT INTO tedi_rationale_records
			 (id, tedi_id, org_id, action, rationale, run_id, tool_call_refs, objective_id, created_at)
			 VALUES ($1, $2, $3, 'act', 'because', 'run-1', '["a","b"]', $4, $5)`,
			[id, TEDI_ID, ORG_ID, OTHER_OBJECTIVE_ID, CREATED_AT],
		);
		await client.complete(successfulCompletion(id, "run-1"));
		expect(await gateConfigOf(OTHER_OBJECTIVE_ID)).toEqual(
			JSON.parse(GATE_CONFIG),
		);
	});
});

function successfulCompletion(id: string, runId: string) {
	return {
		id,
		outcome: "done",
		outcomeStatus: "success" as const,
		proofRef: { kind: "run" as const, ref: runId },
	};
}

it("audits exactly one autonomy promotion when a completion crosses the threshold", async () => {
	await seedObjective(OWN_OBJECTIVE_ID, ORG_ID);
	const audits = async () =>
		(
			await engine.query(
				`SELECT organization_id, resource_id, metadata FROM audit_events
				 WHERE action = 'tedi_objective.autonomy_graduated'`,
			)
		).rows;
	async function completionInput(runId: string) {
		const record = await client.create({
			...CREATE_INPUT,
			runId,
			toolCallRefs: ["a", "b"],
			objectiveId: OWN_OBJECTIVE_ID,
		});
		return successfulCompletion(record.id, runId);
	}

	await client.complete(await completionInput("run-1"));
	expect(await audits()).toHaveLength(0);
	const promotion = await completionInput("run-2");
	await Promise.all([client.complete(promotion), client.complete(promotion)]);

	expect(await gateConfigOf(OWN_OBJECTIVE_ID)).toMatchObject({
		autonomyLevel: "supervised",
	});
	const rows = await audits();
	expect(rows).toHaveLength(1);
	expect(rows[0]).toMatchObject({
		organization_id: ORG_ID,
		resource_id: OWN_OBJECTIVE_ID,
	});
	expect(rows[0]!.metadata).toEqual({
		rationaleRecordId: promotion.id,
		previousLevel: "manual",
		newLevel: "supervised",
	});
});
