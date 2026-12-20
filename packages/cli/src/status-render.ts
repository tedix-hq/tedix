import type { StatusReport } from "./status";

/**
 * Pure: render a {@link StatusReport} for the terminal. `json:true` emits pretty
 * JSON of the report; otherwise a compact, plain-text human block whose header
 * reflects the bucket counts. No ANSI/color is emitted here so callers can pipe
 * or wrap it freely.
 */
export function renderStatusReport(
	report: StatusReport,
	opts: { json: boolean },
): string {
	if (opts.json) return JSON.stringify(report, null, 2);

	const lines: string[] = [];
	if (report.errors?.length)
		lines.push(
			"Status incomplete",
			...report.errors.map((error) => `  ${error}`),
			"",
		);
	lines.push(`status conversation=${report.conversationId || "unknown"}`);
	lines.push(
		`active=${report.activeRuns.length} approvals=${report.pendingApprovals.length} delegations=${report.recentDelegations.length}`,
	);

	lines.push("");
	if (report.runnersOff?.length)
		lines.push(`off: ${report.runnersOff.join(", ")}`, "");
	if (report.runnerProblems?.length) {
		lines.push("runner problems:");
		for (const runner of report.runnerProblems) {
			const restart =
				runner.restartInSeconds === undefined
					? ""
					: ` (restarts in ${runner.restartInSeconds} s)`;
			lines.push(
				`  ${runner.executor} (${runner.id}): ${runner.reason}${restart}`,
			);
		}
		lines.push("");
	}
	lines.push("active runs:");
	if (report.activeRuns.length === 0) {
		lines.push(
			report.errors?.length
				? "  (no confirmed results; status incomplete)"
				: "  (none)",
		);
	} else {
		for (const run of report.activeRuns) {
			const parts = [
				run.homeRunId,
				`status=${run.status || "unknown"}`,
				run.label ? `label=${run.label}` : null,
				run.targetTedi ? `→ ${run.targetTedi}` : null,
			].filter(Boolean);
			lines.push(`  ${parts.join("  ")}`);
		}
	}

	if (report.workQueue) {
		lines.push("accepted Work (up to 10):");
		for (const item of report.workQueue)
			lines.push(`  ${item.id}  ${item.priority}  ${item.title}`);
	}
	lines.push("pending approvals:");
	if (report.pendingApprovals.length === 0) {
		lines.push(
			report.errors?.length
				? "  (no confirmed results; status incomplete)"
				: "  (none)",
		);
	} else {
		for (const approval of report.pendingApprovals) {
			const parts = [
				approval.homeRunId,
				approval.summary ? approval.summary : null,
			].filter(Boolean);
			lines.push(`  ${parts.join("  ")}`);
		}
	}

	lines.push("recent delegations:");
	if (report.recentDelegations.length === 0) {
		lines.push(
			report.errors?.length
				? "  (no confirmed results; status incomplete)"
				: "  (none)",
		);
	} else {
		const MAX_DELEGATIONS = 8;
		for (const delegation of report.recentDelegations.slice(
			0,
			MAX_DELEGATIONS,
		)) {
			const parts = [
				delegation.tedi,
				`child=${delegation.childRunId}`,
				delegation.status ? `status=${delegation.status}` : null,
				delegation.preview ? delegation.preview : null,
			].filter(Boolean);
			lines.push(`  ${parts.join("  ")}`);
		}
		if (report.recentDelegations.length > MAX_DELEGATIONS) {
			lines.push(
				`  … (${report.recentDelegations.length - MAX_DELEGATIONS} more)`,
			);
		}
	}

	return lines.join("\n");
}
