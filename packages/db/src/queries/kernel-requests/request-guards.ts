import { and, eq } from "drizzle-orm";
import type { KernelRequestSnapshot } from "@tedix/api-contract/schemas/kernel-request";
import { kernelRequests } from "../../schema-pg/tables/kernel";
import type { KernelRequestScope } from "./transition-types";

export function scoped(s: KernelRequestScope) {
	return and(
		eq(kernelRequests.organizationId, s.organizationId),
		eq(kernelRequests.ownerUserId, s.ownerUserId),
		eq(kernelRequests.id, s.id),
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
