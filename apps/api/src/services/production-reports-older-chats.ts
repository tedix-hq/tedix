import { readOlderHomeChats } from "@tedix/db/queries/older-home-chats-report";
import type {
	ProductionReportRun,
	ProductionReportRunInput,
} from "./production-reports-types";

/** The cursor is the last organization id of the page before. */
export async function runOlderHomeChats({
	context,
	cursor,
}: ProductionReportRunInput): Promise<ProductionReportRun> {
	return {
		...(await readOlderHomeChats(context.db, { afterOrganizationId: cursor })),
		store: "postgres",
	};
}
