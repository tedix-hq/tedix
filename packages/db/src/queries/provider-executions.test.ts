import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
	FiniteExecutionAuthorizationSchema,
	HistoricalExposureSchema,
	HistoricalExposureInputSchema,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import { historicalRequestHash } from "./billing/historical-request-hash";
import { registerCoreStore } from "../core-store/dialect";
import { Param, sql } from "drizzle-orm";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import {
	providerExecutionAttempts,
	type NewProviderExecutionAttemptRow,
} from "../schema/provider-executions";
import { configureLogStore } from "../log-stores";
import { logPartition } from "../schema/logs-db";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { schemaDdl } from "../test/schema-ddl";
import {
	providerDeploymentScope,
	workersAiKeyExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	assertProviderExecutionMatches,
	buildProviderExecutionInsertStatement,
	compactAdmissionPredicate,
	findProviderExecutionAdmission,
	getGatewayCostExecutionsByIds,
	getProviderExecutionsByIds,
	prepareProviderExecutionAdmission,
	prepareKernelAutoRoutingAdmission,
	type ProviderExecutionAdmissionGuard,
} from "./provider-executions";
const now = "2026-09-20T07:00:00.000Z";
function receipt(
	overrides: Partial<NewProviderExecutionAttemptRow> = {},
): NewProviderExecutionAttemptRow {
	const identity = {
		provider: "azure-openai" as const,
		requestModel: "custom",
		gatewayAccountId: "account",
		gatewayId: "gateway",
		transportKind: "gateway-https" as const,
		apiKind: "azure-responses" as const,
		providerResource: "resource",
		providerOrigin: "https://resource.openai.azure.com",
		deployment: "custom",
	};
	return {
		...identity,
		id: "execution",
		organizationId: "org",
		source: "kernel",
		idempotencyKey: "attempt-key",
		settlementMode: "external",
		billingReservationId: null,
		authorizedAt: now,
		sendBefore: "2026-09-20T07:10:00.000Z",
		deploymentScope: providerDeploymentScope(identity),
		...overrides,
	};
}
function executionRows(sqlite: DatabaseSync) {
	return sqlite.prepare("SELECT * FROM provider_execution_attempts").all();
}
async function setup() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org','Test org','test-org');
		INSERT INTO tedis(id,organization_id,name,slug,isolate_agent_id)
		VALUES ('tedi','org','Test tedi','test-tedi','root');
	`);
	return fixture;
}
async function postgresExecutionRows(engine: PostgresTestEngine) {
	return (await engine.query("SELECT * FROM provider_execution_attempts")).rows;
}
describe("immutable provider execution admission", () => {
	it("correlates more than 100 execution IDs in one bound query without matching other IDs", async () => {
		const { db } = await setup();
		const ids = Array.from(
			{ length: 105 },
			(_, index) => `execution-'${index}`,
		);
		const [fixed, auto] = gatewayCostReceipts(ids[0]!, ids[1]!);
		await db
			.insert(providerExecutionAttempts)
			.values([
				fixed,
				auto,
				...[...ids.slice(2), "unrequested"].map((id) =>
					receipt({ id, idempotencyKey: id }),
				),
			]);
		const select = vi.spyOn(db, "select");
		const rows = await getProviderExecutionsByIds(db, [...ids, ids[0]!]);
		expect(new Set(rows.map((row) => row.id))).toEqual(new Set(ids));
		expect(select).toHaveBeenCalledTimes(1);
		expect(await getProviderExecutionsByIds(db, [])).toEqual([]);
		expect(select).toHaveBeenCalledTimes(1);
		const costs = await getGatewayCostExecutionsByIds(db, [fixed.id, auto.id], {
			from: now,
			to: now,
		});
		const fixedCost = costs.find((row) => row.id === fixed.id);
		const autoCost = costs.find((row) => row.id === auto.id);
		expect(fixedCost?.authorizedAt).toBe(now);
		expect(fixedCost?.policy).toBeNull();
		expect(fixedCost?.embeddedAttribution).toEqual(fixed.embeddedAttribution);
		expect(autoCost?.policy).toEqual(auto.policy);
		expect(autoCost?.policyHash).toBe(auto.policyHash);
	});

	it("prunes a cold sealed partition before querying execution data", async () => {
		using main = new DatabaseSync(":memory:");
		using writer = new DatabaseSync(":memory:");
		using overlapping = new DatabaseSync(":memory:");
		using old = new DatabaseSync(":memory:");
		for (const sqlite of [main, writer, overlapping])
			sqlite.exec(schemaDdl(providerExecutionAttempts));
		// No execution table in the old binding: it must only read the directory.
		for (const [sqlite, to] of [
			[overlapping, now],
			[old, "2026-09-19T23:59:59Z"],
		] as const) {
			sqlite.exec(schemaDdl(logPartition));
			sqlite
				.prepare("INSERT INTO log_partition VALUES (?, ?, ?, ?, ?)")
				.run("sealed", "sealed", "2026-09-01T00:00:00Z", to, now);
		}
		const mainDb = createDbClient(createD1Facade(main));
		const writerBinding = createD1Facade(writer);
		const overlappingBinding = createD1Facade(overlapping);
		await buildProviderExecutionInsertStatement(
			createDbClient(writerBinding),
			receipt({ id: "writer", idempotencyKey: "writer" }),
		);
		await buildProviderExecutionInsertStatement(
			createDbClient(overlappingBinding),
			receipt({ id: "sealed" }),
		);
		const logStatements: string[] = [];
		const onPrepare = (query: string) => logStatements.push(query);
		configureLogStore(mainDb, {
			LOGS_DB: createD1Facade(writer, { onPrepare }),
			LOGS_DB_1: createD1Facade(overlapping, { onPrepare }),
			LOGS_DB_2: createD1Facade(old, { onPrepare }),
		});
		await buildProviderExecutionInsertStatement(
			createDbClient(createD1Facade(main)),
			receipt({ id: "main", idempotencyKey: "main" }),
		);

		// Waking an idle partition costs seconds: none is read when main has all.
		await expect(
			getGatewayCostExecutionsByIds(mainDb, ["main"], {
				from: now,
				to: now,
			}),
		).resolves.toMatchObject([{ id: "main" }]);
		expect(logStatements).toEqual([]);

		const rows = await getGatewayCostExecutionsByIds(
			mainDb,
			["writer", "main", "sealed", "sealed"],
			{ from: now, to: "2026-09-20T07:10:00Z" },
		);
		expect(rows.map((row) => row.id)).toEqual(["main", "writer", "sealed"]);
		expect(rows[2]).toMatchObject({ authorizedAt: now, policy: null });
		expect(rows[2]).not.toHaveProperty("origin");
		expect(rows[2]).not.toHaveProperty("idempotencyKey");
	});

	function gatewayCostReceipts(fixedId: string, autoId: string) {
		const embeddedAttribution = {
			appId: "e67a23ec-17f0-4593-b708-982f4186938a",
			appName: "Example app",
			userId: "user-1",
			conversationId: "conversation-1",
		};
		const fixedPolicy = {
			authorizationId: "c180c665-e3ca-49cd-a385-78dc10f1a4ea",
			authorizationRequestHash: "a".repeat(64),
			revision: 1,
			exposureSetHash: "b".repeat(64),
			authorizedAt: now,
			sendBefore: "2026-09-20T07:10:00.000Z",
		};
		const autoIdentity = {
			provider: "workers-ai",
			requestModel: "cloudflare/auto",
			transportKind: "gateway-https",
			apiKind: "workers-ai-chat",
			gatewayAccountId: "account",
			gatewayId: "gateway",
			providerResource: null,
			providerOrigin: null,
			deployment: null,
			autoRouting: {
				version: 1,
				modality: "text",
				mode: "unrestricted",
				allowedProviders: null,
				allowedModels: null,
			},
		} as const;
		const autoPolicy = {
			kind: "auto_router_v1",
			routing: autoIdentity.autoRouting,
			finite: null,
		} as const;
		const policyHash = "c".repeat(64);
		return [
			receipt({
				id: fixedId,
				idempotencyKey: fixedId,
				policy: fixedPolicy,
				embeddedAttribution,
			}),
			receipt({
				...autoIdentity,
				id: autoId,
				idempotencyKey: autoId,
				deploymentScope: providerDeploymentScope(autoIdentity),
				policy: autoPolicy,
				policyHash,
			}),
		] as const;
	}

	it("uses primary-key seeks within the D1 bind limit for large execution lookups", async () => {
		using sqlite = createMigratedSqlite();
		const statements: string[] = [];
		const db = createDbClient(
			createD1Facade(sqlite, { onPrepare: (query) => statements.push(query) }),
		);
		const ids = Array.from(
			{ length: 105 },
			(_, index) => `execution-'${index}`,
		);
		const first = ids[0]!;
		const last = ids.at(-1)!;
		const [fixed, auto] = gatewayCostReceipts(first, last);
		await db
			.insert(providerExecutionAttempts)
			.values([
				fixed,
				auto,
				receipt({ id: "unrequested", idempotencyKey: "unrequested" }),
			]);
		statements.length = 0;

		const rows = await getGatewayCostExecutionsByIds(db, [...ids, first], {
			from: now,
			to: now,
		});
		expect(rows).toMatchObject([
			{
				id: first,
				policy: null,
				embeddedAttribution: fixed.embeddedAttribution,
			},
			{ id: last, policy: auto.policy, policyHash: auto.policyHash },
		]);
		expect(statements).toHaveLength(2);
		for (const statement of statements) {
			const params = Array.from(statement.matchAll(/\?/g), () => first);
			const plan = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${statement}`)
				.all(...params);
			expect(plan.map((step) => step.detail)).toEqual([
				expect.stringMatching(
					/SEARCH provider_execution_attempts USING INDEX .*\(id=\?\)/,
				),
			]);
		}
	});

	it("preserves SQLite Param codec values in a compacted admission predicate", async () => {
		const sqlite = createMigratedSqlite();
		const db = createDbClient(createD1Facade(sqlite));
		const boolean = new Param(
			true,
			{ mapToDriverValue: (value: boolean) => value },
			(value) => (value ? 1 : 0),
		);
		const json = new Param(
			{ accepted: true },
			{ mapToDriverValue: (value: { accepted: boolean }) => value },
			(value) => JSON.stringify(value),
		);
		const timestamp = new Param(
			new Date("2026-09-20T07:00:00.000Z"),
			{ mapToDriverValue: (value: Date) => value.toISOString() },
			(value) => `timestamp:${value}`,
		);
		const nullable = new Param(
			"discarded",
			{ mapToDriverValue: (value: string) => value },
			() => null,
		);
		const predicate = compactAdmissionPredicate(
			sql`${boolean} = 1 AND json_extract(${json}, '$.accepted') = 1 AND ${timestamp} = 'timestamp:2026-09-20T07:00:00.000Z' AND ${nullable} IS NULL`,
		);

		await expect(db.get(sql`SELECT ${predicate} AS matched`)).resolves.toEqual({
			matched: 1,
		});
	});

	it("defers the insert until awaited, and retains exact identity", async () => {
		const { db, engine } = await setup();
		const input = receipt({
			providerKeyId: "key/azure-openai-test",
			modelRouteRevisionId: "route-rev-1",
		});
		const statement = buildProviderExecutionInsertStatement(db, input);
		expect(await postgresExecutionRows(engine)).toEqual([]);
		await statement;
		const stored = await findProviderExecutionAdmission(
			db,
			"org",
			"attempt-key",
		);
		expect(stored).toMatchObject({
			deployment: "custom",
			providerKeyId: input.providerKeyId,
			modelRouteRevisionId: input.modelRouteRevisionId,
		});
		assertProviderExecutionMatches(stored!, input);
		for (const change of [
			{ providerKeyId: "key/azure-openai-prod" },
			{ modelRouteRevisionId: "route-rev-2" },
		]) {
			expect(() =>
				assertProviderExecutionMatches(stored!, { ...input, ...change }),
			).toThrow(/provenance/);
		}
		expect(() =>
			assertProviderExecutionMatches(stored!, {
				...input,
				gatewayAccountId: "other",
			}),
		).toThrow(/identity/);
		expect(
			(await engine.query("SELECT * FROM billing_usage_reservations")).rows,
		).toEqual([]);
	});
	it("D1 migration CHECK rejects null Azure deployment and unknown transports", async () => {
		using sqlite = createMigratedSqlite();
		const db = createDbClient(createD1Facade(sqlite));
		await buildProviderExecutionInsertStatement(db, receipt());
		expect(() =>
			sqlite.exec("UPDATE provider_execution_attempts SET deployment=NULL"),
		).toThrow();
		expect(() =>
			sqlite.exec(
				"UPDATE provider_execution_attempts SET transport_kind='anything'",
			),
		).toThrow();
	});
});

const costProvenance = "20260920072429_provider_execution_cost_provenance";
const typeSafe = "20260923094659_jev_provider_execution";
const unknownCost = "20261126071201_unknown_cost_basis_default";

// Warm the migration templates outside timed tests on shared runners.
createMigratedSqlite().close();
for (const beforeMigration of [costProvenance, typeSafe, unknownCost])
	createMigratedSqlite({ beforeMigration }).close();

function applyMigration(sqlite: DatabaseSync, target: string) {
	sqlite.exec(
		readFileSync(
			new URL(`../../drizzle/${target}/migration.sql`, import.meta.url),
			"utf8",
		),
	);
	expect(sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
}

function expectOrgGuard(sqlite: DatabaseSync) {
	expect(() =>
		sqlite.exec(`
		INSERT INTO tedi_call_costs(id,gateway_log_id,gateway_id,snapshot_at,model,session_type)
		VALUES ('invalid','invalid','gateway','2026-11-26','model','kernel')
	`),
	).toThrow("org_id is required");
}

describe("populated canonical cost migration", () => {
	it("defaults new costs to unknown while preserving stored costs and attribution", () => {
		const sqlite = createMigratedSqlite({ beforeMigration: unknownCost });
		sqlite.exec(`
			INSERT INTO tedi_call_costs(id,gateway_log_id,gateway_id,snapshot_at,model,estimated_cost_usd)
			VALUES ('historical','historical','gateway','2026-09-20','model',0.123456789)
		`);
		const costs = sqlite.prepare("SELECT * FROM tedi_call_costs");
		const before = costs.all();
		expect(before[0]!.cost_basis).toBe("legacy_estimate");
		applyMigration(sqlite, unknownCost);
		expect(costs.all()).toEqual(before);
		sqlite.exec(`
			INSERT INTO tedi_call_costs(id,gateway_log_id,gateway_id,snapshot_at,model)
			VALUES ('new','new','gateway','2026-11-26','model')
		`);
		expect(costs.all()).toContainEqual(
			expect.objectContaining({ id: "new", cost_basis: "unknown" }),
		);
		expectOrgGuard(sqlite);
	});

	it("preserves historical values, attribution and the org guard trigger", () => {
		const sqlite = createMigratedSqlite({ beforeMigration: costProvenance });
		sqlite.exec(`
			INSERT INTO organizations(id,name,slug) VALUES ('migration-org','Migration org','migration-org');
			INSERT INTO tedi_call_costs(id,gateway_log_id,gateway_id,snapshot_at,model,org_id,
				session_type,input_tokens,output_tokens,total_tokens,estimated_cost_usd,data_quality)
			VALUES
				('zero','zero','gateway','${now}','known-zero','migration-org','kernel',3,4,7,0,'ok'),
				('precise','precise','gateway','${now}','historical','migration-org','kernel',3,4,7,0.123456789012345,'ok'),
				('held','held','gateway','${now}','unknown',NULL,'unattributed',33,44,77,0,'quarantined_no_pricing');
		`);
		const costs = sqlite.prepare("SELECT * FROM tedi_call_costs ORDER BY id");
		const before = costs.all();
		applyMigration(sqlite, costProvenance);
		expect(costs.all()).toMatchObject(
			before.map((row) => ({
				...row,
				cost_basis: "legacy_estimate",
				cost_reason: null,
				provider_execution_id: null,
			})),
		);
		expectOrgGuard(sqlite);
		sqlite.exec(
			"UPDATE tedi_call_costs SET estimated_cost_usd=NULL,cost_basis='unknown',cost_reason='missing_rate' WHERE id='held'",
		);
		expect(costs.all()).toContainEqual(
			expect.objectContaining({
				id: "held",
				estimated_cost_usd: null,
				total_tokens: 77,
				data_quality: "quarantined_no_pricing",
			}),
		);
	});
});

it("persists direct TypeSafe admission without invented Cloudflare fields", async () => {
	const { db } = await setup();
	const identity = {
		provider: "typesafe" as const,
		requestModel: "jev-1.13.0",
		transportKind: "direct-https" as const,
		apiKind: "typesafe-systemone" as const,
		gatewayAccountId: null,
		gatewayId: null,
		providerOrigin: "https://api.typesafe.ai",
		providerResource: null,
		deployment: null,
	};
	await buildProviderExecutionInsertStatement(
		db,
		receipt({
			...identity,
			deploymentScope: providerDeploymentScope(identity),
		}),
	);
	const row = await findProviderExecutionAdmission(db, "org", "attempt-key");
	expect(row).toMatchObject(identity);
});

it("enforces the D1 TypeSafe transport constraints", async () => {
	using sqlite = createMigratedSqlite();
	const db = createDbClient(createD1Facade(sqlite));
	const identity = {
		provider: "typesafe" as const,
		requestModel: "jev-1.13.0",
		transportKind: "direct-https" as const,
		apiKind: "typesafe-systemone" as const,
		gatewayAccountId: null,
		gatewayId: null,
		providerOrigin: "https://api.typesafe.ai",
		providerResource: null,
		deployment: null,
	};
	await buildProviderExecutionInsertStatement(
		db,
		receipt({
			...identity,
			deploymentScope: providerDeploymentScope(identity),
		}),
	);
	expect(() =>
		sqlite.exec("UPDATE provider_execution_attempts SET gateway_id='fake'"),
	).toThrow();
	expect(() =>
		sqlite.exec(
			"UPDATE provider_execution_attempts SET provider_origin='https://evil.test'",
		),
	).toThrow();
	expect(() =>
		sqlite.exec("UPDATE provider_execution_attempts SET provider_origin=NULL"),
	).toThrow();
});

it("preserves populated execution ledger and indexes through Jev migration", () => {
	const sqlite = createMigratedSqlite({ beforeMigration: typeSafe });
	sqlite.exec(`
		INSERT INTO provider_execution_attempts(id,organization_id,source,idempotency_key,
			settlement_mode,provider,request_model,gateway_account_id,gateway_id,transport_kind,api_kind,
			provider_resource,provider_origin,deployment,deployment_scope,authorized_at,send_before)
		VALUES ('old','org','kernel','key','external','azure-openai','custom','account','gateway',
			'gateway-https','azure-chat','resource','https://resource.openai.azure.com',
			'custom','old-scope','${now}','2026-09-20T07:10:00.000Z')
	`);
	const before = executionRows(sqlite);
	applyMigration(sqlite, typeSafe);
	expect(executionRows(sqlite)).toEqual(before);
	expect(
		sqlite
			.prepare(
				"SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='provider_execution_attempts'",
			)
			.all()
			.map((row) => row.name),
	).toEqual(expect.arrayContaining(["uniq_provider_execution_admission"]));
	sqlite.close();
});

it("persists a Workers AI call on an organization's own account when it pays externally", async () => {
	const { db } = await setup();
	const identity = workersAiKeyExecutionIdentity({
		account: "orgacct123",
		model: "@cf/openai/gpt-oss-120b",
	});
	await buildProviderExecutionInsertStatement(
		db,
		receipt({
			...identity,
			deploymentScope: providerDeploymentScope(identity),
		}),
	);
	expect(
		await findProviderExecutionAdmission(db, "org", "attempt-key"),
	).toMatchObject(identity);
});

it("D1 rejects managed settlement for a Workers AI call on an organization account", async () => {
	using sqlite = createMigratedSqlite();
	const db = createDbClient(createD1Facade(sqlite));
	const identity = workersAiKeyExecutionIdentity({
		account: "orgacct123",
		model: "@cf/openai/gpt-oss-120b",
	});
	await expect(
		buildProviderExecutionInsertStatement(
			db,
			receipt({
				...identity,
				id: "managed",
				idempotencyKey: "managed-key",
				settlementMode: "managed",
				billingReservationId: "reservation",
				deploymentScope: providerDeploymentScope(identity),
			}),
		),
	).rejects.toThrow();
});

const zeroOrigin = () => ({
	kind: "unselected_native" as const,
	root: {
		owner: { orgId: "org", tediId: "tedi", objectId: "a".repeat(64) },
		objectName: "root",
		className: "AgentTediDO" as const,
		path: [],
		generation: 0 as const,
	},
	selected: {
		owner: { orgId: "org", tediId: "tedi", objectId: "a".repeat(64) },
		className: "AgentTediDO" as const,
		identityName: "root",
		facetName: null,
		path: [],
		generation: 0 as const,
	},
	configurationHash: "b".repeat(64),
});
async function prepareNative(
	settlementMode: "external" | "disabled" = "external",
) {
	const { db, engine } = await setup();
	const prepared = await prepareProviderExecutionAdmission(
		db,
		receipt({
			tediId: "tedi",
			settlementMode,
			authorizedAt: new Date().toISOString(),
			sendBefore: new Date(Date.now() + 60000).toISOString(),
		}),
		zeroOrigin(),
	);
	return { db, engine, ...prepared };
}

async function persistGuarded({
	db,
	execution,
	guard,
}: {
	db: DbClient;
	execution: NewProviderExecutionAttemptRow;
	guard: ProviderExecutionAdmissionGuard;
}) {
	await buildProviderExecutionInsertStatement(db, execution, guard);
	return () =>
		findProviderExecutionAdmission(
			db,
			execution.organizationId,
			execution.idempotencyKey,
			guard,
		);
}

it.each(["external", "disabled"] as const)(
	"persists guarded %s origin and original window; changed custody cannot retry",
	async (mode) => {
		const fixture = await prepareNative(mode);
		const lookup = await persistGuarded(fixture);
		const stored = await lookup();
		expect(stored?.origin).toEqual(zeroOrigin());
		expect(stored?.originHash).toHaveLength(64);
		expect(stored?.policy).toBeNull();
		expect(() =>
			assertProviderExecutionMatches(stored!, {
				...fixture.execution,
				sendBefore: new Date(Date.now() + 90000).toISOString(),
			}),
		).toThrow(/window/);
		await fixture.engine.exec("UPDATE tedis SET isolate_agent_id='changed'");
		expect(await lookup()).toBeNull();
		expect(await postgresExecutionRows(fixture.engine)).toHaveLength(1);
	},
);

it("refuses provenance writes without private preparation and pins cloned evidence", async () => {
	const { db, execution, guard } = await prepareNative();
	expect(() => buildProviderExecutionInsertStatement(db, execution)).toThrow(
		/guard/,
	);
	expect(() =>
		buildProviderExecutionInsertStatement(db, execution, {
			kind: "provider_execution_admission",
		}),
	).toThrow(/guard/);
	execution.origin!.root.objectName = "changed";
	expect(() =>
		buildProviderExecutionInsertStatement(db, execution, guard),
	).toThrow(/changed/);
});

it.each([
	"run_id",
	"work_item_id",
	"trace_id",
	"policy_hash",
	"policy",
] as const)(
	"keeps nullable %s identity exact on guarded receipt replay",
	async (column) => {
		const fixture = await prepareNative();
		const lookup = await persistGuarded(fixture);
		const update = (value: string | null) =>
			fixture.engine.query(
				`UPDATE provider_execution_attempts SET ${column}=$1`,
				[column === "policy" && value !== null ? JSON.stringify(value) : value],
			);
		expect(await lookup()).not.toBeNull();
		await update("");
		expect(await lookup()).toBeNull();
		await update(null);
		expect(await lookup()).not.toBeNull();
		expect(await postgresExecutionRows(fixture.engine)).toHaveLength(1);
	},
);

it("does not renew the original retry window or admit a corrupt finite ledger", async () => {
	const fixture = await prepareNative();
	const lookup = await persistGuarded(fixture);
	const before = await postgresExecutionRows(fixture.engine);
	expect(await lookup()).not.toBeNull();
	expect(await postgresExecutionRows(fixture.engine)).toEqual(before);
	await fixture.engine.exec(
		"INSERT INTO billing_historical_decisions(id,organization_id,tedi_id,revision,kind,operation_id,request_hash,payload,recorded_by,recorded_user_id,recorded_at) VALUES ('corrupt','org','tedi',1,'decision','corrupt','hash','{\"authority\":\"finite_execution_permit\"}','human','user','2026-01-01')",
	);
	expect(await lookup()).toBeNull();
	expect(await postgresExecutionRows(fixture.engine)).toEqual(before);
});

async function depthAdmission(branch: "gen0" | "root" | "leaf") {
	const org = "00000000-0000-4000-8000-000000000001",
		tedi = "00000000-0000-4000-8000-000000000002",
		user = "00000000-0000-4000-8000-000000000003";
	const at = new Date().toISOString();
	const exposures = [];
	const operations: Array<{ id: string; operationId: string }> = [];
	for (let i = 0; i < (branch === "leaf" ? 4 : 1); i++) {
		const objectId = i
			? (i + 10).toString(16).padStart(64, "0")
			: "c".repeat(64);
		const operationId = `depth-exposure-${i}`;
		const path = i
			? [
					{
						className: "ConversationFacet",
						name: `old-leaf-${i}`,
						objectId,
						identityName: `old-leaf-${i}`,
						identityVersion: "path-v2",
						registryHash: "a".repeat(64),
						parentGeneration: 1,
					},
				]
			: [];
		const inspection = HistoricalExposureInputSchema.parse({
			tediId: tedi,
			operationId,
			rootObjectId: "c".repeat(64),
			objectId,
			targetPath: path,
			expectedGeneration: 1,
			snapshotId: "d".repeat(64),
			sourceHash: "e".repeat(64),
		});
		const exposure = HistoricalExposureSchema.parse({
			id: crypto.randomUUID(),
			organizationId: org,
			tediId: tedi,
			rootObjectName: "old-root",
			rootObjectId: inspection.rootObjectId,
			targetPath: path,
			objectName: i ? `old-leaf-${i}` : "old-root",
			objectId,
			className: i ? "ConversationFacet" : "AgentTediDO",
			generation: 1,
			snapshotId: inspection.snapshotId,
			sourceHash: inspection.sourceHash,
			manifestHash: null,
			originalRunId: null,
			originalWorkId: null,
			originalPeriod: null,
			usage: null,
			costMicros: null,
			effects: "UNKNOWN",
			exposure: "UNKNOWN",
			workflowCount: 0,
			fiberCount: 0,
			identityCount: 1,
			observedBy: "human",
			observedUserId: user,
			observedAt: at,
			requestHash: await historicalRequestHash([
				org,
				"human",
				user,
				inspection,
			]),
		});
		exposures.push(exposure);
		operations.push({ id: exposure.id, operationId });
	}
	const input = {
		kind: "authorize_fresh_execution",
		tediId: tedi,
		operationId: "depth-permit",
		expectedRevision: 0,
		exposureSetHash: await historicalRequestHash(
			exposures.map((e) => [e.id, e.requestHash]),
		),
		freshRootName: "depth-root",
		freshRootId: "a".repeat(64),
		preparedGeneration: 1,
		executionGeneration: 2,
		leafScopes:
			branch === "leaf"
				? [{ className: "ConversationFacet", generations: [2] }]
				: [],
		funding: {
			accountId: org,
			entitlementVersion: 1,
			settlementMode: "managed",
			billingMode: "internal",
			status: "active",
			planVersionId: "00000000-0000-4000-8000-000000000004",
			planVersion: 1,
			periodStart: "2026-01-01T00:00:00Z",
			periodEnd: "2100-01-01T00:00:00Z",
			stripeEnvironment: null,
		},
		maxSendDurationSeconds: 30,
		expiresAt: new Date(Date.now() + 60000).toISOString(),
		acknowledgeUnboundedUnknownExposure: true,
		acknowledgeOutstandingSendWindowAfterRevocation: true,
	};
	const grant = FiniteExecutionAuthorizationSchema.parse({
		id: crypto.randomUUID(),
		organizationId: org,
		tediId: tedi,
		revision: 1,
		kind: "decision",
		decisionId: null,
		recordedBy: "human",
		recordedUserId: user,
		recordedAt: at,
		requestHash: await historicalRequestHash([org, "human", user, input]),
		input,
		authority: "finite_execution_permit",
		preparation: {
			state: "held",
			generation: 1,
			inspectionHash: "f".repeat(64),
			receiver: "raw-cutover-v1",
		},
		exposures,
		exposureOperations: operations,
	});
	const owner = { orgId: org, tediId: tedi, objectId: "a".repeat(64) };
	const accepted = {
		owner,
		runId: "run",
		sessionKey: "session",
		principalId: "human",
		inputHash: "e".repeat(64),
		requestHash: "f".repeat(64),
		generation: 2,
	};
	const leafOwner = { ...owner, objectId: "b".repeat(64) };
	const origin =
		branch === "gen0"
			? {
					...zeroOrigin(),
					root: { ...zeroOrigin().root, owner, objectName: "depth-root" },
					selected: {
						...zeroOrigin().selected,
						owner,
						identityName: "depth-root",
					},
				}
			: {
					kind: "accepted_native",
					root: {
						owner,
						objectName: "depth-root",
						className: "AgentTediDO",
						path: [],
						generation: 2,
						accepted,
					},
					selected:
						branch === "leaf"
							? {
									owner: leafOwner,
									className: "ConversationFacet",
									identityName: "depth-leaf",
									facetName: "chat",
									path: [{ className: "ConversationFacet", name: "chat" }],
									generation: 2,
									accepted: {
										...accepted,
										owner: leafOwner,
										runId: "leaf-run",
									},
								}
							: {
									owner,
									className: "AgentTediDO",
									identityName: "depth-root",
									facetName: null,
									path: [],
									generation: 2,
									accepted,
								},
					operation:
						branch === "leaf"
							? {
									parentRunId: "run",
									operationId: "leaf-run",
									sessionKey: "session",
									parentGeneration: 2,
								}
							: null,
					configurationHash: null,
				};
	const rows =
		branch === "gen0"
			? []
			: exposures.map((e, i) => ({
					id: e.id,
					operationId: operations[i]!.operationId,
					requestHash: e.requestHash,
					payload: e,
				}));
	const preparationDb = {
		select: () => ({
			from: () => ({ where: () => ({ orderBy: () => Promise.resolve(rows) }) }),
		}),
	};
	// Preparation picks the SQL dialect from the handle it reads through.
	registerCoreStore(preparationDb, "postgres");
	return prepareProviderExecutionAdmission(
		preparationDb as never,
		receipt({
			organizationId: org,
			tediId: tedi,
			runId: branch === "gen0" ? null : "run",
			settlementMode: "managed",
			billingReservationId: "reservation",
			authorizedAt: at,
			sendBefore: new Date(Date.parse(at) + 20000).toISOString(),
		}),
		origin as never,
		branch === "gen0" ? null : grant,
	);
}

it.each(["gen0", "root", "leaf"] as const)(
	"runs every actual %s admission statement on Postgres",
	async (branch) => {
		const { execution, guard } = await depthAdmission(branch);
		const { db, engine } = await setup();
		expect(
			await findProviderExecutionAdmission(
				db,
				execution.organizationId,
				execution.idempotencyKey,
				guard,
			),
		).toBeNull();
		// The fixture's organization has no billing evidence, so nothing is admitted.
		await buildProviderExecutionInsertStatement(db, execution, guard);
		expect(await postgresExecutionRows(engine)).toEqual([]);
	},
);

describe("private kernel Auto original admission", () => {
	async function prepareAuto() {
		const fixture = await setup();
		const identity = {
			provider: "workers-ai" as const,
			requestModel: "cloudflare/auto",
			apiKind: "workers-ai-chat" as const,
			providerResource: null,
			providerOrigin: null,
			deployment: null,
			gatewayAccountId: "account",
			gatewayId: "gateway",
			transportKind: "gateway-https" as const,
			autoRouting: {
				version: 1 as const,
				modality: "text" as const,
				mode: "unrestricted" as const,
				allowedProviders: null,
				allowedModels: null,
			},
		};
		const prepared = await prepareKernelAutoRoutingAdmission(
			receipt({
				...identity,
				deploymentScope: providerDeploymentScope(identity),
			}),
		);
		return { ...fixture, ...prepared };
	}
	it("requires private routing guard and immutable original null-origin tuple", async () => {
		const fixture = await prepareAuto();
		const { db, execution } = fixture;
		await persistGuarded(fixture);
		const stored = await findProviderExecutionAdmission(
			db,
			"org",
			"attempt-key",
		);
		expect(stored).not.toBeNull();
		assertProviderExecutionMatches(stored!, execution);
		for (const patch of [
			{ id: "other" },
			{ billingReservationId: "other" },
			{ authorizedAt: "2026-09-20T07:01:00.000Z" },
			{ sendBefore: "2026-09-20T07:11:00.000Z" },
			{ originHash: "a".repeat(64) },
			{ policyHash: "a".repeat(64) },
		])
			expect(() =>
				assertProviderExecutionMatches({ ...stored!, ...patch }, execution),
			).toThrow();
		expect(() => buildProviderExecutionInsertStatement(db, execution)).toThrow(
			/prepared.*guard/,
		);
	});
	it("actual SQL retry matches only original NULL provenance and window", async () => {
		const fixture = await prepareAuto();
		const { engine } = fixture;
		const lookup = await persistGuarded(fixture);
		expect(await lookup()).not.toBeNull();
		for (const [column, value] of [
			["id", "changed"],
			["send_before", "2099-01-01T00:00:00Z"],
			["origin_hash", "a".repeat(64)],
			["origin", "{}"],
			["policy_hash", "a".repeat(64)],
		] as const) {
			const {
				rows: [row],
			} = await engine.query<{ value: string | null }>(
				`SELECT ${column}::text AS value FROM provider_execution_attempts`,
			);
			if (!row) throw new Error("Missing " + column);
			const old = row.value;
			const update = (value: string | null) =>
				engine.query(`UPDATE provider_execution_attempts SET ${column}=$1`, [
					value,
				]);
			await update(value);
			expect(await lookup()).toBeNull();
			await update(old);
		}
	});
});
