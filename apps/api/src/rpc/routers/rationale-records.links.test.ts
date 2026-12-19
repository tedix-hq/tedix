/**
 * decision↔execution coupling tests.
 *
 * Covers typed rejection, persisted execution links, completion replay, and
 * proof derived from the execution link when a record is created and closed
 * together. The DB suite covers outcome status and proof validation.
 *
 * Runs the real contract router against an in-memory sqlite D1 facade
 * (same harness as work-items.test.ts); integrations are stubbed.
 */

import type { DatabaseSync } from "node:sqlite";
import { OpenAPIHandler } from "@orpc/openapi/fetch";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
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
const GATE_CONFIG = JSON.stringify({
	gateType: "first_n",
	autonomyLevel: "manual",
	currentStreak: 0,
});

function seedTedi(id: string, organizationId: string) {
	sqlite
		.prepare(
			"INSERT INTO tedis (id, organization_id, name, slug, created_at) VALUES (?, ?, ?, ?, ?)",
		)
		.run(id, organizationId, id, id, "2026-01-01T00:00:00.000Z");
}

function seedObjective(id: string, orgId: string) {
	sqlite
		.prepare(
			`INSERT INTO tedi_objectives
			 (id, org_id, title, type, accountable_owner_type, accountable_owner_id, gate_config, created_at, updated_at)
			 VALUES (?, ?, 'Objective', 'standing', 'user', 'owner', ?, ?, ?)`,
		)
		.run(
			id,
			orgId,
			GATE_CONFIG,
			"2026-01-01T00:00:00.000Z",
			"2026-01-01T00:00:00.000Z",
		);
}

function gateConfigOf(id: string): string {
	return (
		sqlite
			.prepare("SELECT gate_config FROM tedi_objectives WHERE id = ?")
			.get(id) as { gate_config: string }
	).gate_config;
}

let sqlite: DatabaseSync;
let client: ReturnType<typeof makeClient>;

function makeContext(): BaseContext {
	return {
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["*"],
		},
		authType: "apikey",
		db: createDbClient(createD1Facade(sqlite)) as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/rationale-records"),
		waitUntil: () => {},
	} as unknown as BaseContext;
}

function makeClient() {
	return createRouterClient(rationaleRecordsContractRouter, {
		context: makeContext(),
	});
}

function baseCreateInput() {
	return {
		tediId: TEDI_ID,
		orgId: ORG_ID,
		action: "Deploy Tedix OS frontend",
		rationale: "Ship the validated Tedix OS patch to production",
		category: "deployment" as const,
		confidence: 0.9,
		evidence: {},
	};
}

beforeEach(() => {
	sqlite = createMigratedSqlite({ foreignKeys: false });
	seedTedi(TEDI_ID, ORG_ID);
	seedTedi(OTHER_TEDI_ID, OTHER_ORG_ID);
	seedObjective(OWN_OBJECTIVE_ID, ORG_ID);
	seedObjective(OTHER_OBJECTIVE_ID, OTHER_ORG_ID);
	client = makeClient();
});

it("limits the rationale chain using a whole-number HTTP query parameter", async () => {
	for (let index = 0; index < 6; index++) {
		await client.create({
			...baseCreateInput(),
			runId: `${TEDI_ID}:mcp:${index}`,
		});
	}

	const handler = new OpenAPIHandler(rationaleRecordsContractRouter);
	const context = makeContext();
	const url = `https://api.tedix.test/rationale-records/chain/${TEDI_ID}`;

	const valid = await handler.handle(new Request(`${url}?limit=5`), {
		context,
	});
	expect(valid.response?.status).toBe(200);
	expect((await valid.response?.json()).data).toHaveLength(5);

	const fractional = await handler.handle(new Request(`${url}?limit=2.5`), {
		context,
	});
	expect(fractional.response?.status).toBe(400);
});

describe("write_rationale execution-link invariant", () => {
	it("rejects an unlinked write with a typed BAD_REQUEST", async () => {
		await expect(client.create(baseCreateInput())).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: expect.stringContaining("UNLINKED_RATIONALE"),
		});
		const count = sqlite
			.prepare("SELECT count(*) AS cnt FROM tedi_rationale_records")
			.get() as {
			cnt: number;
		};
		expect(count.cnt).toBe(0);
	});

	it("accepts a runId-linked write and persists the links", async () => {
		const record = await client.create({
			...baseCreateInput(),
			runId: `${TEDI_ID}:mcp:171`,
			toolCallRefs: [`${TEDI_ID}:mcp:171:step:0:0:deploy_worker`],
		});
		expect(record.runId).toBe(`${TEDI_ID}:mcp:171`);
		expect(record.toolCallRefs).toEqual([
			`${TEDI_ID}:mcp:171:step:0:0:deploy_worker`,
		]);
		const row = sqlite
			.prepare(
				"SELECT run_id, tool_call_refs FROM tedi_rationale_records WHERE id = ?",
			)
			.get(record.id) as { run_id: string; tool_call_refs: string };
		expect(row.run_id).toBe(`${TEDI_ID}:mcp:171`);
		expect(JSON.parse(row.tool_call_refs)).toHaveLength(1);
	});
});

describe("proof-gated complete_rationale", () => {
	async function createLinked() {
		return client.create({
			...baseCreateInput(),
			runId: `${TEDI_ID}:mcp:200`,
		});
	}

	it("treats a replayed proof-less success claim as idempotent", async () => {
		const record = await createLinked();
		await client.complete({
			id: record.id,
			outcome: "It worked, trust me",
			outcomeStatus: "success",
		});
		const replay = await client.complete({
			id: record.id,
			outcome: "It worked, trust me",
			outcomeStatus: "success",
		});
		expect(replay.outcomeStatus).toBe("unverified");
	});

	it("write+close success uses the execution link as the proof span", async () => {
		const record = await client.create({
			...baseCreateInput(),
			runId: `${TEDI_ID}:mcp:300`,
			outcomeStatus: "success",
			outcome: "Dispatched and settled in-run",
		});
		expect(record.outcomeStatus).toBe("success");
		expect(record.proofRef).toEqual({
			kind: "run",
			ref: `${TEDI_ID}:mcp:300`,
		});
	});
});

describe("rationale links stay inside the caller's organization", () => {
	it("rejects an objective or tedi from another organization on create", async () => {
		await expect(
			client.create({
				...baseCreateInput(),
				runId: "run-1",
				objectiveId: OTHER_OBJECTIVE_ID,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			client.create({
				...baseCreateInput(),
				tediId: OTHER_TEDI_ID,
				runId: "run-1",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const count = sqlite
			.prepare("SELECT count(*) AS cnt FROM tedi_rationale_records")
			.get() as { cnt: number };
		expect(count.cnt).toBe(0);
	});

	it("completing a success rationale never changes another org's objective", async () => {
		// A record created before this check existed, already pointing across orgs.
		sqlite
			.prepare(
				`INSERT INTO tedi_rationale_records
				 (id, tedi_id, org_id, action, rationale, run_id, tool_call_refs, objective_id, created_at)
				 VALUES (?, ?, ?, 'act', 'because', 'run-1', '["a","b"]', ?, ?)`,
			)
			.run(
				"88888888-8888-4888-8888-888888888888",
				TEDI_ID,
				ORG_ID,
				OTHER_OBJECTIVE_ID,
				"2026-01-01T00:00:00.000Z",
			);
		await client.complete({
			id: "88888888-8888-4888-8888-888888888888",
			outcome: "done",
			outcomeStatus: "success",
			proofRef: { kind: "run", ref: "run-1" },
		});
		expect(gateConfigOf(OTHER_OBJECTIVE_ID)).toBe(GATE_CONFIG);
	});
});

it("audits exactly one autonomy promotion when a completion crosses the threshold", async () => {
	sqlite.prepare("UPDATE tedi_objectives SET gate_config = ? WHERE id = ?").run(
		JSON.stringify({
			...JSON.parse(GATE_CONFIG),
			graduationCriteria: { consecutiveSuccesses: 2, minComplexity: 2 },
		}),
		OWN_OBJECTIVE_ID,
	);
	const audits = sqlite.prepare(
		`SELECT organization_id, resource_id, metadata FROM audit_events
		 WHERE action = 'tedi_objective.autonomy_graduated'`,
	);
	async function completionInput(runId: string) {
		const record = await client.create({
			...baseCreateInput(),
			runId,
			toolCallRefs: ["a", "b"],
			objectiveId: OWN_OBJECTIVE_ID,
		});
		return {
			id: record.id,
			outcome: "done",
			outcomeStatus: "success" as const,
			proofRef: { kind: "run" as const, ref: runId },
		};
	}

	await client.complete(await completionInput("run-1"));
	expect(audits.all()).toHaveLength(0);
	const promotion = await completionInput("run-2");
	await Promise.all([client.complete(promotion), client.complete(promotion)]);
	await client.complete(promotion);

	expect(JSON.parse(gateConfigOf(OWN_OBJECTIVE_ID))).toMatchObject({
		autonomyLevel: "supervised",
		currentStreak: 0,
	});
	const rows = audits.all();
	expect(rows).toHaveLength(1);
	expect(rows[0]).toMatchObject({
		organization_id: ORG_ID,
		resource_id: OWN_OBJECTIVE_ID,
	});
	expect(JSON.parse(String(rows[0]!.metadata))).toEqual({
		rationaleRecordId: promotion.id,
		previousLevel: "manual",
		newLevel: "supervised",
	});
});
