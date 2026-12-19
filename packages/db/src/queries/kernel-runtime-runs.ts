import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";

export type KernelRuntimeRun = Omit<
	typeof d1KernelRuntimeRuns.$inferSelect,
	"workItemId" | "targetTediId"
>;
export type KernelRuntimeRunUpdate = Partial<
	Omit<typeof d1KernelRuntimeRuns.$inferInsert, "id" | "organizationId">
>;
export type NewKernelRuntimeRun = typeof d1KernelRuntimeRuns.$inferInsert;

export async function insertKernelRuntimeRunIfAbsent(
	db: DbClient,
	value: NewKernelRuntimeRun,
): Promise<void> {
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	await db
		.insert(kernelRuntimeRuns)
		.values(value)
		.onConflictDoNothing({ target: kernelRuntimeRuns.id });
}
