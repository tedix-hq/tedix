import { eq } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { platformCronCheckpoints } from "../schema/platform-cron-executions";
import { advancePlatformCronCheckpoint } from "./platform-cron-executions/checkpoints";

const LABEL_SCAN_CHECKPOINT = "decision-outcome-labeller:";

export type DecisionLabelScanSource = "responses" | "approvals";

export interface DecisionReceiptRange {
	afterRowid: number;
	throughRowid: number;
}

/** Latest scheduled time through which this source's receipts were all examined. */
export async function getDecisionLabelScanCheckpoint(
	db: DbQueryClient,
	source: DecisionLabelScanSource | `${DecisionLabelScanSource}:sweep`,
) {
	const checkpoints = coreTable(db, platformCronCheckpoints);
	const [row] = await db
		.select({ through: checkpoints.through })
		.from(checkpoints)
		.where(eq(checkpoints.scheduleId, LABEL_SCAN_CHECKPOINT + source))
		.limit(1);
	return row?.through ?? null;
}

/** Compare-and-set progress; a delayed duplicate tick cannot rewind a newer checkpoint. */
export async function advanceDecisionLabelScanCheckpoint(
	db: DbQueryClient,
	source: DecisionLabelScanSource | `${DecisionLabelScanSource}:sweep`,
	previous: string | null,
	next: string,
) {
	await advancePlatformCronCheckpoint(db, {
		scheduleId: LABEL_SCAN_CHECKPOINT + source,
		through: next,
		mode: "cas",
		previous,
	});
}
