/// <reference path="../../worker-configuration.d.ts" />
/**
 * Two-minute platform tick sweeps. Each function owns one independently
 * observable maintenance domain behind lazy imports.
 */

import { safeExceptionTopology } from "../lib/safe-log-metadata";

export {
	dispatchDueAppTriggersTick,
	dispatchDueSkillSchedulesTick,
	dispatchGraphProjectionDrains,
} from "./platform-tick-steps";

export async function sweepOrphanRunsTick(
	env: CloudflareEnv,
	dueIds?: string[],
): Promise<Record<string, number>> {
	try {
		const { coreDb } = await import("@tedix/db/core-store/scope");
		const { sweepOrphanRuns } =
			await import("../rpc/routers/cognitive-runtime/orphan-runs");
		const { propagateSweptChildFailureToHomeRun } =
			await import("../rpc/routers/kernel/run-store");
		const { cleanupOrphanWorkflows } =
			await import("./orphan-workflow-cleanup");
		const db = coreDb(env);
		// The Home-side writers only touch `context.db`; the scheduled tick has
		// no request, so a db-only context is the honest shape here.
		const homeContext = {
			db,
			env,
		} as unknown as import("../rpc/context").BaseContext;
		const result = await sweepOrphanRuns(db, {
			dueIds,
			limit: 100,
			// A dropped delegated child must not leave its parent Home run and
			// delegation receipt saying "Running" forever: drive the parent through
			// the existing failure path. Sealed-as-success children are left to the
			// read-path reconcile, which relays the child's completed result.
			onSealed: (sealed) =>
				sealed.terminalKind === "run.failed"
					? propagateSweptChildFailureToHomeRun(homeContext, {
							organizationId: sealed.candidate.organizationId,
							delegatedTediId: sealed.candidate.tediId,
							childRunId: sealed.candidate.runId,
							message: sealed.message,
							failedAt: sealed.sealedAt,
						})
					: Promise.resolve(false),
		});
		if (result.swept > 0 || result.errors.length > 0) {
			console.log(
				`[Scheduled] orphan-run sweep: swept=${result.swept} propagated=${result.propagatedRunIds.length} skipped=${result.skipped} errors=${result.errors.length} runIds=${result.sweptRunIds.slice(0, 10).join(",")}${result.sweptRunIds.length > 10 ? "…" : ""}`,
			);
			// The sweep returns error strings that may contain run payloads or SQL.
			// The count and bounded run IDs above provide the safe correlation.
		}
		return {
			swept: result.swept,
			skipped: result.skipped,
			errors: result.errors.length,
			...(dueIds ? {} : await cleanupOrphanWorkflows(db, env)),
		};
	} catch (err) {
		console.warn(
			`[Scheduled] orphan-run sweep failed (non-fatal)`,
			safeExceptionTopology(err),
		);
		throw err;
	}
}
