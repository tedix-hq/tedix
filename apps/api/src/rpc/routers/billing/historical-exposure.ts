import { baseErrorConstructors } from "@tedix/api-contract/errors";
/** Human facts and explicit finite permission records. No provider, allocation, activation or settlement calls. */
import {
	HistoricalExposureSchema,
	HistoricalFreshDecisionSchema,
	type HistoricalFreshDecisionInput,
} from "@tedix/api-contract/schemas/billing-historical-exposure";
import { recordHistoricalDecision } from "@tedix/db/queries/billing/historical-exposure";
import { getHistoricalFunding } from "@tedix/db/queries/billing/historical-billing-readers";
import {
	getHistoricalDecisionOperation,
	historicalExposureSet,
} from "@tedix/db/queries/billing/historical-exposure-reads";
import { historicalRequestHash } from "@tedix/db/queries/billing/historical-request-hash";
import { type BaseContext } from "../../orpc";
import { resolveBillingSettlementMode } from "../../../lib/billing-settlement-mode";
import { resolveStripeEnvironment } from "../../../lib/stripe-environment";
import {
	canonicalRoot,
	requireHistoricalHuman,
} from "./historical-exposure-authority";

export {
	requireHistoricalHuman,
	revokeHistoricalFreshDecisionHandler,
	revokeHistoricalFreshExecutionHandler,
} from "./historical-exposure-authority";

export async function listHistoricalExposuresHandler(
	context: BaseContext,
	input: { tediId: string },
) {
	const a = await requireHistoricalHuman(context);
	await canonicalRoot(context, input.tediId, a.organizationId);
	const set = await historicalExposureSet(
		context.db,
		a.organizationId,
		input.tediId,
	);
	return {
		scope: "recorded_objects_only" as const,
		revision: set.revision,
		hash: set.hash,
		exposures: set.rows.map((r) => HistoricalExposureSchema.parse(r.payload)),
	};
}
export async function recordHistoricalFreshDecisionHandler(
	context: BaseContext,
	input: HistoricalFreshDecisionInput,
) {
	const a = await requireHistoricalHuman(context);
	const tedi = await canonicalRoot(context, input.tediId, a.organizationId);
	const set = await historicalExposureSet(
		context.db,
		a.organizationId,
		input.tediId,
	);
	const parsed = set.rows.map((row) =>
		HistoricalExposureSchema.safeParse(row.payload),
	);
	if (parsed.some((value) => !value.success))
		throw baseErrorConstructors.CONFLICT({
			message: "Canonical historical custody changed",
		});
	const exposures = parsed.map((value) => value.data!);
	if (
		!exposures.some((value) => value.objectId === value.rootObjectId) ||
		set.rows.some(
			(r, index) =>
				r.objectName !== tedi.isolateAgentId ||
				exposures[index]!.rootObjectName !== tedi.isolateAgentId ||
				exposures[index]!.rootObjectId !== input.objectId,
		)
	)
		throw baseErrorConstructors.CONFLICT({
			message: "Canonical historical custody changed",
		});
	const normalized = {
		...input,
		permittedClasses: [...input.permittedClasses].sort(),
	};
	const requestHash = await historicalRequestHash([
		a.organizationId,
		a.subject,
		a.userId,
		normalized,
	]);
	const prior = await getHistoricalDecisionOperation(
		context.db,
		a.organizationId,
		input.tediId,
		input.operationId,
	);
	if (prior) {
		if (prior.requestHash !== requestHash)
			throw baseErrorConstructors.CONFLICT({
				message: "Historical decision idempotency conflict",
			});
		return HistoricalFreshDecisionSchema.parse(prior.payload);
	}
	const funding = await getHistoricalFunding(context.db, a.organizationId);
	if (!funding)
		throw baseErrorConstructors.CONFLICT({
			message: "Existing funding identity unavailable",
		});
	const { account, plan } = funding;
	const mode = resolveBillingSettlementMode(context.env);
	const env =
		account.billingMode === "stripe"
			? resolveStripeEnvironment(context.env)
			: account.stripeEnvironment;
	if (!["active", "trial"].includes(account.status))
		throw baseErrorConstructors.CONFLICT({
			message: "Existing funding identity unavailable",
		});
	const actual = {
		accountId: account.organizationId,
		entitlementVersion: account.entitlementVersion,
		settlementMode: mode,
		billingMode: account.billingMode,
		status: account.status,
		planVersionId: plan.id,
		planVersion: plan.version,
		periodStart: new Date(account.periodStart).toISOString(),
		periodEnd: new Date(account.periodEnd).toISOString(),
		stripeEnvironment: env,
	};
	if (JSON.stringify(actual) !== JSON.stringify(input.funding))
		throw baseErrorConstructors.CONFLICT({
			message: "Funding identity changed",
		});
	const event = HistoricalFreshDecisionSchema.parse({
		id: crypto.randomUUID(),
		organizationId: a.organizationId,
		tediId: input.tediId,
		revision: input.expectedRevision + 1,
		kind: "decision",
		decisionId: null,
		recordedBy: a.subject,
		recordedUserId: a.userId,
		recordedAt: new Date().toISOString(),
		requestHash,
		input: normalized,
		authority: "records_only",
	});
	const row = await recordHistoricalDecision(
		context.db,
		event,
		tedi.isolateAgentId!,
		set,
	);
	if (!row)
		throw baseErrorConstructors.CONFLICT({
			message: "Historical decision exposure, period or revision conflict",
		});
	return HistoricalFreshDecisionSchema.parse(row.payload);
}
