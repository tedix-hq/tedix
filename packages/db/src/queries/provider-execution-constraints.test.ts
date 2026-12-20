import {
	azureDirectExecutionIdentity,
	providerDeploymentScope,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { buildProviderExecutionInsertStatement } from "./provider-executions";

// Candidate for an append-only migration after the existing-row preflight.
// IS TRUE rejects UNKNOWN (e.g. a missing origin) as well as FALSE.
const transportMatches = `(CASE provider
	WHEN 'azure-openai' THEN
		length(provider_resource) BETWEEN 1 AND 300
		AND provider_resource !~ '[^a-zA-Z0-9-]'
		AND provider_origin = 'https://' ||
			translate(provider_resource, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') ||
			'.openai.azure.com'
		AND length(request_model) BETWEEN 1 AND 300
		AND deployment = request_model
		AND api_kind IN ('azure-chat', 'azure-responses')
		AND (
			(transport_kind IN ('gateway-https', 'gateway-binding')
				AND length(btrim(gateway_account_id)) > 0
				AND length(btrim(gateway_id)) > 0)
			OR (transport_kind = 'direct-https'
				AND gateway_account_id IS NULL AND gateway_id IS NULL)
		)
	WHEN 'typesafe' THEN
		api_kind = 'typesafe-systemone'
		AND provider_resource IS NULL AND deployment IS NULL
		AND (
			(transport_kind = 'direct-https'
				AND request_model = 'jev-1.13.0'
				AND provider_origin = 'https://api.typesafe.ai'
				AND gateway_account_id IS NULL AND gateway_id IS NULL)
			OR (transport_kind = 'cloudflare-ai-https'
				AND request_model = 'typesafe/jev' AND provider_origin IS NULL
				AND length(btrim(gateway_account_id)) > 0
				AND length(btrim(gateway_id)) > 0)
		)
	ELSE TRUE
END) IS TRUE`;
const constraint = "chk_provider_execution_transport";
const addConstraint = `
	ALTER TABLE provider_execution_attempts
	ADD CONSTRAINT ${constraint} CHECK (${transportMatches}) NOT VALID`;
const validateConstraint = `
	ALTER TABLE provider_execution_attempts VALIDATE CONSTRAINT ${constraint}`;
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

it("rehearses the proposed Azure and TypeSafe write checks on migrated Postgres", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	try {
		await engine.exec(addConstraint);
		for (const [id, identity] of Object.entries(valid))
			await buildProviderExecutionInsertStatement(db, receipt(id, identity));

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
			["typesafe-direct", "provider_origin", null],
			["typesafe-cloudflare", "provider_origin", "https://api.typesafe.ai"],
			["typesafe-cloudflare", "gateway_account_id", null],
			["typesafe-cloudflare", "request_model", "jev-1.13.0"],
		] as const;
		for (const [id, column, value] of invalid)
			await expect(
				engine.query(
					`UPDATE provider_execution_attempts SET ${column} = $1 WHERE id = $2`,
					[value, id],
				),
				`${id}: ${column} = ${value}`,
			).rejects.toMatchObject(violation);
		await engine.exec(validateConstraint);
	} finally {
		await close();
	}
});

it("finds historical violations before validating the proposed CHECK", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	try {
		await buildProviderExecutionInsertStatement(
			db,
			receipt("legacy", typeSafeDirect),
		);
		await engine.exec(
			"UPDATE provider_execution_attempts SET provider_origin = NULL WHERE id = 'legacy'",
		);
		const preflight = `
			SELECT provider, transport_kind, count(*)::int AS violations
			FROM provider_execution_attempts
			WHERE provider IN ('azure-openai', 'typesafe') AND NOT (${transportMatches})
			GROUP BY provider, transport_kind`;
		expect((await engine.query(preflight)).rows).toEqual([
			{ provider: "typesafe", transport_kind: "direct-https", violations: 1 },
		]);

		await engine.exec(addConstraint);
		await expect(engine.exec(validateConstraint)).rejects.toMatchObject(
			violation,
		);
		await engine.query(
			"UPDATE provider_execution_attempts SET provider_origin = $1 WHERE id = 'legacy'",
			[typeSafeDirect.providerOrigin],
		);
		expect((await engine.query(preflight)).rows).toEqual([]);
		await engine.exec(validateConstraint);
	} finally {
		await close();
	}
});
