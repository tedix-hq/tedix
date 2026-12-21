import type { DbClient } from "@tedix/db/client";
import { recordBillingUsageQuarantines } from "@tedix/db/queries/billing/usage-quarantines";
import type { TediCallCost } from "@tedix/db/schema/tedi-usage";

/** D1 reports the SQLite text; Postgres drivers wrap SQLSTATE 23503 on `cause`. */
function isForeignKeyViolation(error: unknown): boolean {
	for (
		let current: unknown = error, depth = 0;
		current != null && depth < 8;
		depth += 1
	) {
		const message =
			current instanceof Error ? current.message : String(current);
		if (
			message.includes("FOREIGN KEY constraint failed") ||
			message.includes("violates foreign key constraint") ||
			(typeof current === "object" &&
				(current as { code?: unknown }).code === "23503")
		)
			return true;
		current =
			typeof current === "object"
				? (current as { cause?: unknown }).cause
				: undefined;
	}
	return false;
}

/** A charge whose organization or period does not exist never succeeds on retry. */
export function deterministicSettlementFailure(
	error: unknown,
): "invalid_attribution" | null {
	return isForeignKeyViolation(error) ? "invalid_attribution" : null;
}

export function settlementErrorSignature(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	return message.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "<id>").slice(0, 240);
}

/** A quality hold never authorizes a zero-cost posting or a reservation transition. */
export function unpricedUsageReason(call: TediCallCost): string | null {
	if (call.dataQuality !== "ok") return "held_data_quality";
	if (
		typeof call.estimatedCostUsd !== "number" ||
		!Number.isFinite(call.estimatedCostUsd) ||
		call.estimatedCostUsd < 0 ||
		!Number.isSafeInteger(Math.round(call.estimatedCostUsd * 1_000_000))
	)
		return "invalid_provider_cost";
	if (call.provider !== "workers-ai") {
		if (call.usageKind != null) return "missing_provider_unit_rate";
		if (
			call.costBasis !== "governed_estimate" ||
			!call.rateVersionId ||
			!call.executionId
		)
			return "missing_model_rate";
	}
	return null;
}

export async function holdUnpricedUsage(
	db: DbClient,
	call: TediCallCost,
	reason: string,
	now: string,
): Promise<number> {
	return recordBillingUsageQuarantines(db, [
		{
			gatewayLogId: call.gatewayLogId,
			organizationId: call.orgId,
			reason: "unpriced_usage",
			sourceSnapshotAt: call.snapshotAt,
			createdAt: now,
			metadata: {
				classificationReason: reason,
				billingReservationId: call.billingReservationId,
				model: call.model,
				provider: call.provider,
				dataQuality: call.dataQuality,
				usageKind: call.usageKind ?? null,
				usageUnit: call.usageUnit ?? null,
				usageQuantity: call.usageQuantity ?? null,
			},
		},
	]);
}
