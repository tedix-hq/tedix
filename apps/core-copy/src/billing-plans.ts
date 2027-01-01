import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";
import type { Env } from "./env.ts";
import { hyperdriveQuery } from "./hyperdrive-query.ts";

const catalogVersion = 5;

// The approved definitions from D1 migration 20261201090406. Postgres assigns
// its own version numbers. The Stripe catalog version is independent of them.
const paidPlans = [
	{ key: "solo", name: "Solo", fee: 0, limits: [3, 10, 16] },
	{ key: "startup", name: "Startup", fee: 49_000_000, limits: [25, 25, 32] },
	{ key: "agency", name: "Agency", fee: 199_000_000, limits: [100, 50, 64] },
	{
		key: "enterprise",
		name: "Enterprise",
		fee: 1_000_000_000,
		limits: [250, 50, 64],
	},
	{ key: "group", name: "Group", fee: 5_000_000_000, limits: [1000, 50, 64] },
].map(({ key, name, fee, limits: [tedis, cronJobs, iterations] }) => ({
	id: `${key}-eur-v5`,
	plan_key: key,
	status: "active",
	name,
	currency: "eur",
	monthly_price_micros: fee,
	annual_price_micros: fee * 10,
	included_monthly_credits: 0,
	credit_fx: {
		microUsdPerEur: 1_118_100,
		source: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
		asOf: "2026-10-12",
	},
	max_tedis: tedis,
	max_cron_jobs_per_tedi: cronJobs,
	max_iterations_per_task: iterations,
	allow_overage: true,
	metadata: {
		stripeCatalogVersion: catalogVersion,
		pricing: {
			perOrganizationMicros: key === "group" ? 500_000_000 : null,
			builderSeatMicros:
				key === "solo" ? 0 : key === "group" ? 8_000_000 : 10_000_000,
			includedBuilderSeats: key === "solo" ? 1 : 0,
			maxBuilderSeats: key === "solo" ? 1 : null,
			activeAgentMicros: key === "group" ? 12_000_000 : 15_000_000,
			activeAgentVolume:
				key === "enterprise" ? { aboveAgents: 100, micros: 12_000_000 } : null,
			maxActiveAgents: key === "solo" ? 3 : null,
			freeRoles: ["approver", "viewer"],
		},
	},
	effective_at: "2026-12-01T00:00:00.000Z",
}));

const catalog = [
	...paidPlans,
	{
		id: "starter-trial-500",
		plan_key: "starter",
		status: "active",
		name: "Starter",
		currency: "eur",
		monthly_price_micros: 0,
		annual_price_micros: 0,
		included_monthly_credits: 500,
		credit_fx: {
			microUsdPerEur: 1_000_000,
			source: "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml",
			asOf: "2026-11-25",
		},
		max_tedis: 1,
		max_cron_jobs_per_tedi: 2,
		max_iterations_per_task: 8,
		allow_overage: false,
		metadata: {},
		effective_at: "2026-11-25T00:00:00.000Z",
	},
];

const definition = JSON.stringify(catalog);

class PublicationConflict extends Error {}

async function planPublication(query: PgQuery, productSha: string) {
	// CURRENT_TIMESTAMP prevents a cached Hyperdrive read. Exclude it from
	// the hash, which binds the product SHA, approved definition and full heads.
	const { rows } = await query(
		`SELECT target.doc->>'id' AS id, CURRENT_TIMESTAMP AS observed_at,
		        head.id AS head_id, head.version::text AS head_version,
		        to_jsonb(head)::text AS head_snapshot,
		        head.metadata->'stripeCatalogVersion' AS head_catalog_version,
		        existing.id AS existing_id,
		        (to_jsonb(existing) - 'version' - 'created_at') = target.doc AS matches
		   FROM jsonb_array_elements($1::jsonb) AS target(doc)
		   LEFT JOIN billing_plan_versions existing ON existing.id = target.doc->>'id'
		   LEFT JOIN LATERAL (
		       SELECT * FROM billing_plan_versions AS candidate
		        WHERE candidate.plan_key = target.doc->>'plan_key'
		        ORDER BY candidate.version DESC LIMIT 1
		   ) head ON true`,
		[catalog],
	);
	const entries = catalog.map(({ plan_key: key, id }) => {
		const row = rows.find((candidate) => candidate.id === id);
		if (!row) throw new Error("Missing billing plan snapshot");
		const unchanged = row.existing_id !== null;
		if (
			(unchanged && (row.head_id !== id || row.matches !== true)) ||
			(!unchanged && Number(row.head_catalog_version) >= catalogVersion)
		)
			throw new PublicationConflict("Catalog has a conflicting plan head");
		const nextVersion = unchanged ? null : Number(row.head_version ?? 0) + 1;
		if (
			nextVersion !== null &&
			(!Number.isSafeInteger(nextVersion) || nextVersion < 1)
		)
			throw new PublicationConflict("Catalog has an invalid next version");
		return {
			expectedHead: row.head_snapshot,
			plan: {
				key,
				id,
				action: unchanged ? ("unchanged" as const) : ("create" as const),
				nextVersion,
			},
		};
	});
	const catalogHash = await sha256Hex(definition);
	const planHash = await sha256Hex(
		JSON.stringify({ productSha, catalogHash, entries }),
	);
	return {
		productSha,
		catalogVersion,
		catalogHash,
		planHash,
		plans: entries.map(({ plan }) => plan),
	};
}

async function applyPublication(
	query: PgQuery,
	productSha: string,
	expectedPlanHash: string,
) {
	await query("BEGIN ISOLATION LEVEL READ COMMITTED READ WRITE", []);
	try {
		await query("SET LOCAL lock_timeout = '5s'", []);
		// Lock only the catalog, before reading its heads. This excludes every
		// concurrent catalog writer (including writers outside this endpoint)
		// while allowing API readers and preserving the account table.
		await query(
			"LOCK TABLE billing_plan_versions IN SHARE ROW EXCLUSIVE MODE",
			[],
		);
		const { planHash, plans } = await planPublication(query, productSha);
		if (planHash !== expectedPlanHash)
			throw new PublicationConflict(
				"Approved plan hash no longer matches the catalog",
			);
		const inserts = catalog.flatMap((record, index) => {
			const version = plans[index]!.nextVersion;
			return version === null ? [] : [{ ...record, version }];
		});
		if (inserts.length > 0) {
			const { rows } = await query(
				`INSERT INTO billing_plan_versions (
				     id, plan_key, version, status, name, currency,
				     monthly_price_micros, annual_price_micros, included_monthly_credits,
				     credit_fx, max_tedis, max_cron_jobs_per_tedi, max_iterations_per_task,
				     allow_overage, metadata, effective_at
				 )
				 SELECT candidate.id, candidate.plan_key, candidate.version, candidate.status,
				        candidate.name, candidate.currency, candidate.monthly_price_micros,
				        candidate.annual_price_micros, candidate.included_monthly_credits,
				        candidate.credit_fx, candidate.max_tedis, candidate.max_cron_jobs_per_tedi,
				        candidate.max_iterations_per_task, candidate.allow_overage,
				        candidate.metadata, candidate.effective_at
				   FROM jsonb_populate_recordset(NULL::billing_plan_versions, $1::jsonb) candidate
				  WHERE NOT EXISTS (
				      SELECT 1 FROM billing_plan_versions existing
				       WHERE existing.id = candidate.id
				          OR (existing.plan_key = candidate.plan_key AND existing.version = candidate.version)
				  )
				 RETURNING id`,
				[inserts],
			);
			if (rows.length !== inserts.length)
				throw new PublicationConflict(
					"Catalog did not insert every approved version",
				);
		}
		await query("COMMIT", []);
		return { applied: true, planHash };
	} catch (error) {
		await query("ROLLBACK", []).catch(() => undefined);
		throw error;
	}
}

function parsePublicationRequest(value: unknown) {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const { mode, expectedPlanHash } = value as Record<string, unknown>;
	const keys = Object.keys(value);
	if (mode === "plan" && keys.length === 1) return { mode } as const;
	if (
		mode === "apply" &&
		keys.length === 2 &&
		typeof expectedPlanHash === "string" &&
		/^[a-f0-9]{64}$/.test(expectedPlanHash)
	)
		return { mode, expectedPlanHash } as const;
	return null;
}

export async function publishBillingPlans(
	request: Request,
	env: Env,
): Promise<Response> {
	const input = parsePublicationRequest(await request.json().catch(() => null));
	if (!input)
		return Response.json(
			{ error: "Invalid billing plan publication request" },
			{ status: 400 },
		);

	const productSha = env.GIT_SHA;
	const { query, end } = hyperdriveQuery(env.HYPERDRIVE.connectionString);
	try {
		const receipt =
			input.mode === "plan"
				? await planPublication(query, productSha)
				: await applyPublication(query, productSha, input.expectedPlanHash);
		console.info({
			event: "billing_plan_publication",
			mode: input.mode,
			productSha,
			status: "ok",
			...receipt,
		});
		return Response.json(receipt);
	} catch (error) {
		const conflict = error instanceof PublicationConflict;
		console.warn({
			event: "billing_plan_publication",
			mode: input.mode,
			productSha,
			status: conflict ? "conflict" : "failed",
			planHash: input.expectedPlanHash,
		});
		return Response.json(
			{ error: conflict ? error.message : "Billing plan publication failed" },
			{ status: conflict ? 409 : 500 },
		);
	} finally {
		await end();
	}
}
