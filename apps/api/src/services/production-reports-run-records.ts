import type { ProductionReportRow } from "@tedix/api-contract/schemas/production-reports";
import {
	closeEndedRuns,
	countOpenRuns,
} from "@tedix/db/queries/runtime-submissions/ended-runs";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

/** Records one call reads; with the counts this stays inside the row limit. */
const PAGE = 100;
/** A run that ended or changed within this time may still be finishing. */
const QUIET_MS = 60 * 60_000;

/**
 * Open run records across the installation. With `dryRun` false, those whose
 * run is proven ended are closed; counts are read before and after.
 */
export async function runRunRecords(
	input: ProductionReportRunInput,
	options: { dryRun: boolean },
): Promise<ProductionReportRun> {
	const db = input.context.db;
	const before = await countOpenRuns(db);
	const page = await closeEndedRuns(db, {
		quietBefore: new Date(input.now.getTime() - QUIET_MS).toISOString(),
		environment: input.context.env.ENVIRONMENT,
		cursor: input.cursor,
		limit: PAGE,
		deadline: input.deadline,
		dryRun: options.dryRun,
	});
	const after = options.dryRun ? [] : await countOpenRuns(db);
	const slugs = new Map(
		before.map((row) => [row.organizationId, row.organization]),
	);
	const records = page.results.map(({ submission, end, closed }) => ({
		check: closed
			? "closed"
			: !end.outcome
				? "left_open"
				: options.dryRun
					? "ended"
					: "not_closed",
		organization:
			slugs.get(submission.organizationId) ?? submission.organizationId,
		id: submission.id,
		status: submission.status,
		kind: `${submission.subjectKind}/${submission.sourceKind}`,
		outcome: end.outcome,
		evidence: end.evidence,
		createdAt: submission.createdAt,
	}));
	const totals = new Map<string, number>();
	for (const record of records) {
		const key = `${record.check}: ${record.evidence}`;
		totals.set(key, (totals.get(key) ?? 0) + 1);
	}
	const counts = (check: string, rows: typeof before): ProductionReportRow[] =>
		rows.map((row) => ({
			check,
			organization: row.organization ?? row.organizationId,
			status: row.status,
			open: row.open,
		}));
	// Counts and totals first: the Work receipt keeps only the start.
	return {
		rows: [
			...counts("open_before", before),
			...[...totals].map(([result, records]) => ({
				check: "page_total",
				result,
				records,
			})),
			...counts("open_after", after),
			...records,
		],
		complete: page.nextCursor === null,
		nextCursor: page.nextCursor,
		store: "postgres",
	};
}
