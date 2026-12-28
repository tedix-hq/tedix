import { readOlderHomeChats } from "@tedix/db/queries/older-home-chats-report";
import { countHomeAttachments } from "../rpc/routers/kernel-runtime/attachment-storage";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

/**
 * The cursor is the last organization id of the page before. Files are counted
 * in storage: the database keeps message rows, and what was attached to them,
 * for the retention window only.
 */
export async function runOlderHomeChats({
	context,
	cursor,
	deadline,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	const page = await readOlderHomeChats(context.db, {
		afterOrganizationId: cursor,
	});
	const files = await Promise.all(
		page.rows.map((row) =>
			countHomeAttachments(
				context.env.TEDI_R2_BUCKET,
				row.organizationId,
				deadline,
			),
		),
	);
	return {
		rows: page.rows.map((row, index) => ({
			...row,
			files: files[index] ?? null,
		})),
		complete: page.complete && !files.includes(null),
		nextCursor: page.nextCursor,
		store: "postgres",
	};
}
