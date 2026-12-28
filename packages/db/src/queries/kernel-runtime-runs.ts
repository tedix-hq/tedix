import { getColumns } from "drizzle-orm";
import type { DbClient } from "../client";
import { kernelRuntimeRuns } from "../schema-pg/tables/kernel";

export const {
	workItemId: _workItemId,
	targetTediId: _targetTediId,
	...kernelRuntimeRunColumns
} = getColumns(kernelRuntimeRuns);

export type KernelRuntimeRun = Omit<
	typeof kernelRuntimeRuns.$inferSelect,
	"workItemId" | "targetTediId"
>;
export type KernelRuntimeRunUpdate = Partial<
	Omit<NewKernelRuntimeRun, "id" | "organizationId">
>;
export type NewKernelRuntimeRun = Omit<
	typeof kernelRuntimeRuns.$inferInsert,
	"workItemId" | "targetTediId"
>;

export async function insertKernelRuntimeRunIfAbsent(
	db: DbClient,
	value: NewKernelRuntimeRun,
): Promise<void> {
	await db
		.insert(kernelRuntimeRuns)
		.values(value)
		.onConflictDoNothing({ target: kernelRuntimeRuns.id });
}
