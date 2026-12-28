import { MACHINE_CALL_REF_PREFIX } from "@tedix/api-contract/schemas/machine-constants";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, eq, inArray, like, ne } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workEvidence } from "../../schema-pg/tables/work";
import type { WorkItem } from "../../schema/work-items";
import { latestReviewDelivery } from "./review-steps";

/**
 * The machine calls a reviewed Work cites: in the evidence refs of the result
 * under review, or in its recorded evidence that nobody rejected.
 */
export async function listCitedMachineCallIds(
	db: DbQueryClient,
	reviewed: WorkItem,
): Promise<Set<string>> {
	const delivery = await latestReviewDelivery(db, reviewed);
	const lane = delivery?.metadata?.laneResult;
	const refs: unknown[] =
		isRecord(lane) && Array.isArray(lane.evidenceRefs)
			? [...lane.evidenceRefs]
			: [];
	const recorded = await db
		.select({ uri: workEvidence.uri })
		.from(workEvidence)
		.where(
			and(
				eq(workEvidence.orgId, reviewed.orgId),
				inArray(workEvidence.workItemId, [
					reviewed.id,
					...(delivery ? [delivery.workItemId] : []),
				]),
				like(workEvidence.uri, `${MACHINE_CALL_REF_PREFIX}%`),
				ne(workEvidence.disposition, "rejected"),
			),
		);
	refs.push(...recorded.map((row) => row.uri));
	return new Set(
		refs.flatMap((ref) =>
			typeof ref === "string" && ref.startsWith(MACHINE_CALL_REF_PREFIX)
				? [ref.slice(MACHINE_CALL_REF_PREFIX.length).toLowerCase()]
				: [],
		),
	);
}
