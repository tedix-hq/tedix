import { AsyncLocalStorage } from "node:async_hooks";
import type { platformCronCheckpoints } from "../../schema/platform-cron-executions";
import type { PlatformCronExecutionFinish } from "./types";

export type CheckpointAdvance = {
	scheduleId: string;
	through: string;
	cursor?: typeof platformCronCheckpoints.$inferSelect.cursor;
	mode: "newer" | "numeric" | "cas";
	previous?: string | null;
};

export type CronWrites = {
	receipts: PlatformCronExecutionFinish[];
	checkpoints: CheckpointAdvance[];
};

export const cronWrites = new AsyncLocalStorage<CronWrites>();
