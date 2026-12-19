import { and, count, desc, eq, inArray, isNotNull } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { announceOsWorkspaceChange } from "../os-workspace-events";
import {
	type NewOsGadgetExecutionRow,
	type OsGadgetExecutionRow,
	osGadgetExecutions as d1OsGadgetExecutions,
} from "../../schema/os-gadget-executions";
import { getOsGadgetExecution } from "./executions";

/** `created_by_id` of the Runs receipts that record browser-side app errors. */
export const OS_APP_CLIENT_ERROR_RECEIPT_ACTOR = "workspace-app-client";

/** One revision keeps at most this many distinct browser-error receipts. */
export const OS_APP_CLIENT_ERROR_RECEIPTS_PER_REVISION = 20;

/** The revisions of an app that have browser-error receipts, with their counts. */
export async function listOsAppClientErrorRevisions(
	db: DbQueryClient,
	params: { organizationId: string; gadgetId: string; revisionId?: string },
): Promise<{ revision: number; receipts: number }[]> {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const rows = await db
		.select({
			receiptRevision: osGadgetExecutions.revision,
			receipts: count(),
		})
		.from(osGadgetExecutions)
		.where(
			and(
				eq(osGadgetExecutions.organizationId, params.organizationId),
				eq(osGadgetExecutions.gadgetId, params.gadgetId),
				eq(osGadgetExecutions.createdById, OS_APP_CLIENT_ERROR_RECEIPT_ACTOR),
				isNotNull(osGadgetExecutions.revision),
				...(params.revisionId
					? [eq(osGadgetExecutions.revisionId, params.revisionId)]
					: []),
			),
		)
		.groupBy(osGadgetExecutions.revision)
		.orderBy(desc(osGadgetExecutions.revision));
	return rows.map((row) => ({
		revision: row.receiptRevision as number,
		receipts: Number(row.receipts),
	}));
}

/** The receipts with these ids, in one select. */
export async function listOsGadgetExecutionsByIds(
	db: DbQueryClient,
	params: { organizationId: string; executionIds: string[] },
): Promise<OsGadgetExecutionRow[]> {
	if (params.executionIds.length === 0) return [];
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	return db
		.select()
		.from(osGadgetExecutions)
		.where(
			and(
				// bound-params: one report carries at most 20 distinct errors.
				inArray(osGadgetExecutions.id, params.executionIds),
				eq(osGadgetExecutions.organizationId, params.organizationId),
			),
		);
}

function parseClientErrorReceiptOutput(
	output: string | null,
): Record<string, JsonValue> {
	try {
		const parsed: unknown = JSON.parse(output ?? "{}");
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed))
			return parsed as Record<string, JsonValue>;
	} catch {
		// Unparseable output is treated as no prior receipt state.
	}
	return {};
}

/**
 * Adds `occurrences` to the receipt with this id, or creates it. Pass
 * `known` when the caller already loaded the row. A concurrent first report
 * loses the insert and counts instead; concurrent reports may undercount by
 * a few, but the receipt stays one row per error.
 */
export async function recordOsAppClientErrorReceipt(
	db: DbQueryClient,
	receipt: NewOsGadgetExecutionRow,
	occurrences: number,
	known?: OsGadgetExecutionRow,
): Promise<"created" | "counted"> {
	let existing = known;
	if (!existing) {
		const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
		const [inserted] = await db
			.insert(osGadgetExecutions)
			.values(receipt)
			.onConflictDoNothing()
			.returning();
		if (inserted) {
			await announceOsWorkspaceChange(db, inserted.workspaceId, "runs");
			return "created";
		}
		existing = await getOsGadgetExecution(db, {
			organizationId: receipt.organizationId,
			executionId: receipt.id as string,
		});
		if (!existing) return "counted";
	}
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const previous = parseClientErrorReceiptOutput(existing.output);
	const next = {
		...previous,
		count:
			(typeof previous.count === "number" ? previous.count : 1) + occurrences,
		lastSeenAt: new Date().toISOString(),
	};
	await db
		.update(osGadgetExecutions)
		.set({ output: JSON.stringify(next) })
		.where(
			and(
				eq(osGadgetExecutions.organizationId, receipt.organizationId),
				eq(osGadgetExecutions.id, existing.id),
			),
		);
	await announceOsWorkspaceChange(db, existing.workspaceId, "runs");
	return "counted";
}
