import {
	azureDirectExecutionIdentity,
	providerDeploymentScope,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { expect, it } from "vite-plus/test";
import { providerExecutionTransportConstraint as constraint } from "../schema-pg/provider-execution-transport-check";
import {
	corePostgresMigrations,
	createMigratedPostgres,
} from "../test/test-postgres";
import {
	readProviderExecutionTransportConstraintStatus,
	readProviderExecutionTransportPreflight,
	readProviderExecutionTransportTraffic,
} from "./provider-execution-transport-preflight";
import { buildProviderExecutionInsertStatement } from "./provider-executions";

/** The checked-in migration with this clause, in one transaction as Ship runs it. */
function transportMigration(clause: "ADD" | "VALIDATE"): string {
	const migration = corePostgresMigrations().find((candidate) =>
		candidate.sql.some((statement) =>
			statement.includes(`${clause} CONSTRAINT "${constraint}"`),
		),
	);
	if (!migration)
		throw new Error(`Missing provider transport ${clause} migration`);
	return `BEGIN;\n${migration.sql.join("\n")}\nCOMMIT;`;
}
const violation = { code: "23514", constraint };

const gateway = { gatewayAccountId: "account", gatewayId: "gateway" };
const azureDirect = azureDirectExecutionIdentity(
	"deployment",
	"azure-responses",
	"resource",
);
const typeSafeDirect = {
	provider: "typesafe",
	requestModel: "jev-1.13.0",
	gatewayAccountId: null,
	gatewayId: null,
	transportKind: "direct-https",
	apiKind: "typesafe-systemone",
	providerResource: null,
	providerOrigin: "https://api.typesafe.ai",
	deployment: null,
} satisfies ProviderExecutionIdentity;
const valid = {
	"azure-https": {
		...azureDirect,
		...gateway,
		transportKind: "gateway-https",
	},
	"azure-binding": {
		...azureDirect,
		...gateway,
		transportKind: "gateway-binding",
		apiKind: "azure-chat",
	},
	"azure-direct": azureDirect,
	"typesafe-direct": typeSafeDirect,
	"typesafe-cloudflare": {
		...typeSafeDirect,
		...gateway,
		transportKind: "cloudflare-ai-https",
		requestModel: "typesafe/jev",
		providerOrigin: null,
	},
} satisfies Record<string, ProviderExecutionIdentity>;

function receipt(id: string, identity: ProviderExecutionIdentity) {
	return {
		...identity,
		id,
		organizationId: "org",
		source: "kernel",
		idempotencyKey: id,
		settlementMode: "external" as const,
		authorizedAt: "2026-09-20T07:00:00.000Z",
		sendBefore: "2026-09-20T07:10:00.000Z",
		deploymentScope: providerDeploymentScope(identity),
	};
}

it("reports historical violations and rehearses the ADD and VALIDATE migrations", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	try {
		expect(
			await readProviderExecutionTransportConstraintStatus(db),
		).toMatchObject([{ convalidated: true }]);
		await engine.exec(
			`ALTER TABLE provider_execution_attempts DROP CONSTRAINT ${constraint}`,
		);
		const early = receipt("legacy-early", typeSafeDirect);
		const late = {
			...receipt("legacy-late", typeSafeDirect),
			authorizedAt: "2026-09-20T07:01:00.000Z",
		};
		const wrongApi = receipt("legacy-api", typeSafeDirect);
		for (const attempt of [early, late, wrongApi])
			await buildProviderExecutionInsertStatement(db, attempt);
		await engine.exec(
			"UPDATE provider_execution_attempts SET provider_origin = NULL WHERE id IN ('legacy-early', 'legacy-late')",
		);
		await engine.exec(
			"UPDATE provider_execution_attempts SET api_kind = 'azure-chat' WHERE id = 'legacy-api'",
		);
		const preflight = async () =>
			(await readProviderExecutionTransportPreflight(db, 200)).groups;
		expect(await preflight()).toEqual([
			{
				provider: "typesafe",
				transport_kind: "direct-https",
				api_kind: "azure-chat",
				violations: 1,
				min_authorized_at: wrongApi.authorizedAt,
				max_authorized_at: wrongApi.authorizedAt,
			},
			{
				provider: "typesafe",
				transport_kind: "direct-https",
				api_kind: "typesafe-systemone",
				violations: 2,
				min_authorized_at: early.authorizedAt,
				max_authorized_at: late.authorizedAt,
			},
		]);

		await engine.exec(transportMigration("ADD"));
		expect(
			await readProviderExecutionTransportConstraintStatus(db),
		).toMatchObject([{ convalidated: false }]);
		for (const [id, identity] of Object.entries(valid))
			await buildProviderExecutionInsertStatement(db, receipt(id, identity));

		await expect(
			engine.query(
				"UPDATE provider_execution_attempts SET request_model = 'jev-2.0.0' WHERE id = 'typesafe-direct' RETURNING request_model",
			),
		).resolves.toMatchObject({ rows: [{ request_model: "jev-2.0.0" }] });

		// Raw writes bypass application validation and must hit the database CHECK.
		const invalid = [
			["azure-https", "deployment", null],
			["azure-https", "deployment", "different"],
			["azure-https", "transport_kind", "anything"],
			["azure-binding", "gateway_id", null],
			["azure-direct", "gateway_account_id", "fake"],
			["azure-direct", "provider_origin", null],
			["typesafe-direct", "gateway_id", "fake"],
			["typesafe-direct", "gateway_account_id", "fake"],
			["typesafe-direct", "provider_origin", "https://wrong.test"],
			["typesafe-cloudflare", "provider_origin", "https://api.typesafe.ai"],
			["typesafe-cloudflare", "gateway_account_id", null],
			["typesafe-cloudflare", "request_model", " "],
		] as const;
		for (const [id, column, value] of invalid)
			await expect(
				engine.query(
					`UPDATE provider_execution_attempts SET ${column} = $1 WHERE id = $2`,
					[value, id],
				),
				`${id}: ${column} = ${value}`,
			).rejects.toMatchObject(violation);

		await expect(
			engine.exec(transportMigration("VALIDATE")),
		).rejects.toMatchObject(violation);
		await engine.exec("ROLLBACK");
		await engine.query(
			"UPDATE provider_execution_attempts SET provider_origin = $1, api_kind = $2 WHERE id IN ('legacy-early', 'legacy-late', 'legacy-api')",
			[typeSafeDirect.providerOrigin, typeSafeDirect.apiKind],
		);
		expect(await preflight()).toEqual([]);
		expect(
			await readProviderExecutionTransportTraffic(
				db,
				new Date("2026-09-20T13:00:30.000Z"),
			),
		).toEqual([
			{
				hour: "2026-09-20T07",
				provider: "typesafe",
				receipts: 1,
				first_authorized_at: late.authorizedAt,
				last_authorized_at: late.authorizedAt,
			},
		]);
		await engine.exec(transportMigration("VALIDATE"));
		expect(
			await readProviderExecutionTransportConstraintStatus(db),
		).toMatchObject([{ convalidated: true }]);
	} finally {
		await close();
	}
});
