import {
	providerDeploymentScope,
	readProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { sql, type SQL } from "drizzle-orm";
import { jsonParameter } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import type {
	NewProviderExecutionAttemptRow,
	ProviderExecutionAttemptRow,
} from "../schema/provider-executions";

export function buildProviderExecutionInsertStatement(
	db: DbQueryClient,
	input: NewProviderExecutionAttemptRow,
	hasGuard: boolean,
	capturePredicate: () => SQL,
) {
	const identity = readProviderExecutionIdentity(input);
	if (identity.requestModel === "cloudflare/auto" && !hasGuard)
		throw Error("Auto execution requires prepared routing guard");
	if (input.deploymentScope !== providerDeploymentScope(identity))
		throw new Error("Execution scope mismatch");
	const capturedPredicate = capturePredicate();
	// Stays raw: Drizzle's $with cannot emit AS MATERIALIZED ahead of an INSERT.
	const eligibility = hasGuard
		? sql`WITH __provider_eligibility(eligible) AS MATERIALIZED ${capturedPredicate}`
		: sql``;
	const predicate = hasGuard
		? sql`(SELECT eligible FROM __provider_eligibility)`
		: capturedPredicate;
	// Managed credits are held by the organization wallet before this insert;
	// the fence only proves the dispatch identity and policy guard.
	return db.run(sql`${eligibility} INSERT INTO provider_execution_attempts (id, organization_id, user_id, tedi_id, source, run_id, work_item_id, trace_id, idempotency_key, settlement_mode, billing_reservation_id, provider, request_model, gateway_account_id, gateway_id, transport_kind, api_kind, provider_resource, provider_origin, deployment, deployment_scope, authorized_at, send_before, origin, origin_hash, policy, policy_hash, model_route_revision_id, provider_key_id, embedded_attribution)
 SELECT ${input.id}, ${input.organizationId}, ${input.userId ?? null}, ${input.tediId ?? null}, ${input.source}, ${input.runId ?? null}, ${input.workItemId ?? null}, ${input.traceId ?? null}, ${input.idempotencyKey}, ${input.settlementMode}, ${input.billingReservationId ?? null}, ${identity.provider}, ${identity.requestModel}, ${identity.gatewayAccountId}, ${identity.gatewayId}, ${identity.transportKind}, ${identity.apiKind}, ${identity.providerResource}, ${identity.providerOrigin}, ${identity.deployment}, ${input.deploymentScope}, ${input.authorizedAt}, ${input.sendBefore}, ${input.origin ? jsonParameter(db, input.origin) : null}, ${input.originHash ?? null}, ${input.policy ? jsonParameter(db, input.policy) : null}, ${input.policyHash ?? null}, ${input.modelRouteRevisionId ?? null}, ${input.providerKeyId ?? null}, ${input.embeddedAttribution ? jsonParameter(db, input.embeddedAttribution) : null}
 WHERE ${predicate}`);
}

/** Postgres jsonb does not keep key order, so stored JSON compares by content. */
function canonicalJson(value: unknown): string {
	return JSON.stringify(value, (_key, item: unknown) =>
		item && typeof item === "object" && !Array.isArray(item)
			? Object.fromEntries(
					Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
				)
			: item,
	);
}

export function assertProviderExecutionMatches(
	row: ProviderExecutionAttemptRow,
	expected: NewProviderExecutionAttemptRow,
) {
	for (const key of [
		"organizationId",
		"userId",
		"tediId",
		"source",
		"runId",
		"workItemId",
		"traceId",
		"settlementMode",
	] as const)
		if ((row[key] ?? null) !== (expected[key] ?? null))
			throw new Error("Execution admission idempotency conflict");
	for (const key of [
		"originHash",
		"policyHash",
		"modelRouteRevisionId",
		"providerKeyId",
	] as const)
		if ((row[key] ?? null) !== (expected[key] ?? null))
			throw new Error("Execution provenance conflict");
	for (const key of ["origin", "policy", "embeddedAttribution"] as const)
		if (
			canonicalJson(row[key] ?? null) !== canonicalJson(expected[key] ?? null)
		)
			throw new Error("Execution provenance conflict");
	if (
		(expected.origin ||
			(expected.policy &&
				"kind" in expected.policy &&
				expected.policy.kind === "auto_router_v1")) &&
		(row.id !== expected.id ||
			row.billingReservationId !== expected.billingReservationId ||
			row.authorizedAt !== expected.authorizedAt ||
			row.sendBefore !== expected.sendBefore)
	)
		throw new Error("Execution original window conflict");
	if (
		canonicalJson(readProviderExecutionIdentity(row)) !==
		canonicalJson(readProviderExecutionIdentity(expected))
	)
		throw new Error("Execution admission identity conflict");
}
