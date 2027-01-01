import type {
	CustomerMatchDecision,
	CustomerRecordKind,
} from "@tedix/api-contract/schemas/customer-page";
import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { osCustomerMatches } from "../../schema-pg/tables/workspaces";

export interface CustomerMatchScope {
	organizationId: string;
	workspaceId: string;
	customerKey: string;
}

const scopeWhere = (scope: CustomerMatchScope) =>
	and(
		eq(osCustomerMatches.organizationId, scope.organizationId),
		eq(osCustomerMatches.workspaceId, scope.workspaceId),
		eq(osCustomerMatches.customerKey, scope.customerKey),
	);

export function listCustomerMatches(
	db: DbQueryClient,
	scope: CustomerMatchScope,
) {
	return db
		.select({
			recordKind: osCustomerMatches.recordKind,
			recordId: osCustomerMatches.recordId,
			decision: osCustomerMatches.decision,
		})
		.from(osCustomerMatches)
		.where(scopeWhere(scope));
}

/** Records the first decision for a match and returns the one that stands. */
export async function decideCustomerMatch(
	db: DbQueryClient,
	scope: CustomerMatchScope,
	input: {
		recordKind: CustomerRecordKind;
		recordId: string;
		decision: CustomerMatchDecision;
		decidedByKind: string;
		decidedById: string;
		decidedAt: string;
	},
): Promise<CustomerMatchDecision> {
	await db
		.insert(osCustomerMatches)
		.values({ ...scope, ...input })
		.onConflictDoNothing();
	const [row] = await db
		.select({ decision: osCustomerMatches.decision })
		.from(osCustomerMatches)
		.where(
			and(
				scopeWhere(scope),
				eq(osCustomerMatches.recordKind, input.recordKind),
				eq(osCustomerMatches.recordId, input.recordId),
			),
		)
		.limit(1);
	return row?.decision ?? input.decision;
}
