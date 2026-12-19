import { and, desc, eq, inArray } from "drizzle-orm";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import type { WorkAttempt } from "../../schema/work-attempts";
import { workEvidence as d1WorkEvidence } from "../../schema/work-evidence";

export const textOf = (value: unknown, max: number) =>
	typeof value === "string" && value.trim()
		? value.trim().slice(0, max)
		: undefined;

export function settlementVerification(
	laneResult: unknown,
	submittedRefs: string[] = [],
) {
	const refs = isRecord(laneResult) ? laneResult.evidenceRefs : undefined;
	const declaredRefs = Array.isArray(refs)
		? refs.flatMap((ref) => textOf(ref, 2000) ?? [])
		: [];
	const evidenceRefs = [...new Set([...submittedRefs, ...declaredRefs])].slice(
		0,
		30,
	);
	return {
		verification: {
			method: evidenceRefs.length ? "self" : "none",
			evidenceRefs,
		},
	};
}

export async function submittedVerificationRefs(
	db: DbQueryClient,
	attempt: Pick<WorkAttempt, "orgId" | "workItemId" | "id">,
) {
	const evidence = coreTable(db, d1WorkEvidence);
	const rows = await db
		.select({ id: evidence.id })
		.from(evidence)
		.where(
			and(
				eq(evidence.orgId, attempt.orgId),
				eq(evidence.workItemId, attempt.workItemId),
				eq(evidence.attemptId, attempt.id),
				eq(evidence.claimKey, "verification"),
				inArray(evidence.disposition, ["pending", "accepted"]),
			),
		)
		.orderBy(desc(evidence.submittedAt), desc(evidence.id))
		.limit(30);
	return rows.map(({ id }) => id);
}
