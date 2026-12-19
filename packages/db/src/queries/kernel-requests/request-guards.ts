import { and, eq } from "drizzle-orm";
import type { KernelRequestSnapshot } from "@tedix/api-contract/schemas/kernel-request";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { kernelRequests as d1KernelRequests } from "../../schema/kernel-requests";
import type { KernelRequestScope } from "./transition-types";

export function scoped(db: DbQueryClient, s: KernelRequestScope) {
	const table = coreTable(db, d1KernelRequests);
	return and(
		eq(table.organizationId, s.organizationId),
		eq(table.ownerUserId, s.ownerUserId),
		eq(table.id, s.id),
	);
}

export function requireNextAction(row: {
	snapshot: KernelRequestSnapshot;
	nextOwner: string;
	nextAction: string;
	nextDueAt?: string | null;
}) {
	const terminal =
		row.snapshot.state === "learned" || row.snapshot.state === "cancelled";
	if (
		!row.nextOwner.trim() ||
		!row.nextAction.trim() ||
		(!terminal &&
			(!row.nextDueAt || !Number.isFinite(Date.parse(row.nextDueAt))))
	)
		throw new Error(
			"Nonterminal requests require an owner, action and due time",
		);
}
