import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { jsonRead, jsonWrite } from "../core-store/pg-sql";
import { organizations } from "../schema-pg/tables/access";

type ProviderCheck = {
	providerId: string;
	checkedAt: string;
	ok: boolean;
};

export type ProviderConnection = {
	organizationId: string;
	providerId: string;
	provider: RunnerProvider;
	secretId: string | null;
	secretUpdatedAt: string | null;
	secretVersion: string | null;
	target: string;
};

const checksKey = "providerConnectionChecks";
const deferralsKey = "providerConnectionCheckDeferrals";

// Runner policy lives in Postgres. Use the latest revision only and match
// evidence to the current endpoint and secret revision without reading the key.
function currentProviders(organizationId?: string) {
	return sql`
		WITH current_providers AS (
			SELECT org.id AS "organizationId", provider.id AS "providerId",
				provider.config AS provider, secret.id AS "secretId",
				secret.updated_at AS "secretUpdatedAt",
				secret.key_version::text AS "secretVersion",
				md5(target.config::text || jsonb_build_array(
					secret.id, secret.key_version, secret.updated_at, extra.revisions
				)::text) AS target,
				org.metadata -> ${checksKey}::text -> provider.id AS check_result,
				org.metadata -> ${deferralsKey}::text ->> provider.id AS deferred_at
			FROM organizations org
			JOIN LATERAL (
				SELECT policy -> 'providers' AS providers
				FROM runner_policy_revisions
				WHERE organization_id = org.id
				ORDER BY revision DESC LIMIT 1
			) current ON true
			CROSS JOIN LATERAL jsonb_each(current.providers) AS provider(id, config)
			CROSS JOIN LATERAL (
				SELECT CASE provider.config ->> 'kind'
					WHEN 'api_key' THEN provider.config -> 'apiKey'
					WHEN 'gateway' THEN provider.config -> 'gateway'
				END AS config
			) target
			LEFT JOIN organization_secrets secret ON secret.organization_id = org.id
				AND secret.name = coalesce(target.config ->> 'secretRef',
					target.config ->> 'keySecretRef', target.config ->> 'tokenSecretRef')
			LEFT JOIN LATERAL (
				SELECT jsonb_agg(jsonb_build_array(
					header.name, header_secret.id, header_secret.key_version, header_secret.updated_at
				) ORDER BY header.name) AS revisions
				FROM jsonb_each_text(target.config -> 'headerSecretRefs') AS header(name, ref)
				LEFT JOIN organization_secrets header_secret
					ON header_secret.organization_id = org.id AND header_secret.name = header.ref
			) extra ON true
			WHERE provider.config -> 'enabled' = 'true'::jsonb
				AND target.config IS NOT NULL
				AND org.metadata ->> 'retiredAt' IS NULL
				AND org.metadata ->> 'cancelledAt' IS NULL
				${organizationId === undefined ? sql`` : sql`AND org.id = ${organizationId}`}
		)`;
}

export async function listDueProviderConnectionChecks(
	db: DbQueryClient,
	dueAt: string,
	limit: number,
) {
	return db.all<ProviderConnection>(sql`
		${currentProviders()}
		SELECT "organizationId", "providerId", provider, "secretId", "secretUpdatedAt", "secretVersion", target
		FROM current_providers
		WHERE (deferred_at IS NULL OR deferred_at <= ${dueAt})
			AND (check_result ->> 'target' IS DISTINCT FROM target
				OR check_result ->> 'checkedAt' <= ${dueAt})
		ORDER BY check_result ->> 'checkedAt' NULLS FIRST, "organizationId", "providerId"
		LIMIT ${limit}
	`);
}

/** The connection to check, with whether its current key has no result yet. */
export async function listProviderConnections(
	db: DbQueryClient,
	organizationId: string,
) {
	return db.all<ProviderConnection & { unchecked: boolean }>(sql`
		${currentProviders(organizationId)}
		SELECT "organizationId", "providerId", provider, "secretId", "secretUpdatedAt", "secretVersion", target,
			check_result ->> 'target' IS DISTINCT FROM target AS unchecked
		FROM current_providers
		ORDER BY "providerId"
	`);
}

export async function listProviderConnectionChecks(
	db: DbQueryClient,
	organizationId: string,
) {
	return db.all<ProviderCheck>(sql`
		${currentProviders(organizationId)}
		SELECT "providerId", check_result ->> 'checkedAt' AS "checkedAt",
			(check_result ->> 'ok')::boolean AS ok
		FROM current_providers
		WHERE check_result ->> 'target' = target
	`);
}

export async function deferProviderConnectionCheck(
	db: DbQueryClient,
	{ organizationId, providerId }: ProviderConnection,
	deferredAt: string,
) {
	const path = [deferralsKey, providerId];
	const previous = jsonRead(organizations.metadata, path);
	const checked = jsonRead(organizations.metadata, [
		checksKey,
		providerId,
		"checkedAt",
	]);
	await db
		.update(organizations)
		.set({ metadata: jsonWrite(organizations.metadata, path, deferredAt) })
		.where(
			and(
				eq(organizations.id, organizationId),
				sql`(${previous} IS NULL OR ${previous} < ${deferredAt})
					AND (${checked} IS NULL OR ${checked} < ${deferredAt})`,
			),
		);
}

export async function saveProviderConnectionCheck(
	db: DbQueryClient,
	{ organizationId, providerId, target }: ProviderConnection,
	{ checkedAt, ok }: Omit<ProviderCheck, "providerId">,
) {
	const path = [checksKey, providerId];
	const previous = jsonRead(organizations.metadata, [...path, "checkedAt"]);
	// A delayed tick cannot overwrite newer evidence. Readers only see results
	// for the credential and endpoint currently configured on the organization.
	await db
		.update(organizations)
		.set({
			metadata: jsonWrite(organizations.metadata, path, {
				target,
				checkedAt,
				ok,
			}),
		})
		.where(
			and(
				eq(organizations.id, organizationId),
				sql`
			(${previous} IS NULL OR ${previous} < ${checkedAt})
		`,
			),
		);
}
