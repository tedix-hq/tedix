import { SkillWorkflowReliabilitySchema } from "@tedix/api-contract/schemas/skill-move-schemas";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { cyan, dim, red } from "./format-colors";
import { readGatewayProjection, rowsFrom } from "./gateway-projection";
import type { SkillContext } from "./skill-context";
import { runSkillProjection, skillSelector } from "./skill-gateway";

const STEP_ROW_FIELDS = [
	"name",
	"kind",
	"status",
	"outcome",
	"attempt",
	"durationMs",
	"error",
] as const;

/** Steps of one run, failed first, without step output. */
export async function inspectRun(
	ctx: SkillContext,
	runId: string,
): Promise<number> {
	if (!runId) throw new Error("Usage: tedix skill inspect <runId>");
	const value = await readGatewayProjection(
		ctx.client,
		"skills.list_skill_workflow_steps",
		{ runId, includeContent: false, limit: ctx.limit ?? 100 },
		STEP_ROW_FIELDS,
		"steps",
	);
	const rows = rowsFrom(value, "steps");
	const failed = (row: Record<string, unknown>) =>
		row.status === "failed" || row.outcome === "failure";
	const ordered = [...rows.filter(failed), ...rows.filter((r) => !failed(r))];
	const more = (value as { truncated?: boolean } | null)?.truncated === true;
	if (ctx.json) {
		console.log(JSON.stringify({ runId, steps: ordered, truncated: more }));
		return 0;
	}
	if (ordered.length === 0) {
		console.log(dim("no recorded steps", ctx.color));
		return 0;
	}
	for (const row of ordered) {
		const status = String(row.status ?? row.outcome ?? "?");
		const error =
			row.error && typeof row.error === "object"
				? String(
						(row.error as Record<string, unknown>).message ??
							JSON.stringify(row.error),
					)
				: row.error
					? String(row.error)
					: "";
		console.log(
			`${(failed(row) ? red(status, ctx.color) : status).padEnd(10)} ${String(row.name ?? "?")}${row.attempt && Number(row.attempt) > 1 ? dim(` attempt ${String(row.attempt)}`, ctx.color) : ""}${typeof row.durationMs === "number" ? dim(` ${Math.round(row.durationMs)}ms`, ctx.color) : ""}${error ? `\n           ${error.slice(0, 300)}` : ""}`,
		);
	}
	if (more)
		console.log(
			dim(
				"\n  more steps exist; raise --limit or use tedix flow inspect",
				ctx.color,
			),
		);
	return 0;
}

export async function listRuns(ctx: SkillContext): Promise<number> {
	const value = await readGatewayProjection(
		ctx.client,
		"skills.run_workflow_history",
		{
			limit: ctx.limit ?? 20,
		},
	);
	if (ctx.json) {
		console.log(JSON.stringify(value));
		return 0;
	}
	const rows = rowsFrom(value, "runs", "entries", "data");
	if (rows.length === 0) {
		console.log(dim("no skill runs", ctx.color));
		return 0;
	}
	for (const row of rows) {
		console.log(
			`${String(row.status ?? "?").padEnd(12)} ${cyan(String(row.runId ?? row.id ?? "?"), ctx.color)} ${String(row.skillSlug ?? row.skillId ?? "")}`,
		);
	}
	return 0;
}

const SKILL_RESTART_PATH = "Tedix OS run detail → Retry";

export async function listFailedRuns(ctx: SkillContext): Promise<number> {
	const limit = Math.min(ctx.limit ?? 20, 50);
	const result = await runSkillProjection(
		ctx,
		`async () => {
			const { candidates } = await skills.list_skill_workflow_retry_candidates({
				limit: ${codeModeLiteral(limit)},
				_fields: ["candidates.runId", "candidates.tediId", "candidates.skillId",
					"candidates.skillSlug", "candidates.status", "candidates.executionEpoch",
					"candidates.restartId", "candidates.failedAt"],
			});
			return { candidates: await Promise.all(candidates.map(async (candidate) => {
				const latestAttempts = new Map();
				let offset = 0;
				do {
					const page = await skills.list_skill_workflow_steps({
						runId: candidate.runId,
						tediId: candidate.tediId,
						kind: "attempt",
						includeContent: false,
						limit: 100,
						offset,
						_fields: ["steps.executionEpoch", "steps.name", "steps.count",
							"steps.attempt", "steps.outcome", "nextOffset"],
					});
					for (const step of page.steps) {
						if (step.executionEpoch !== candidate.executionEpoch || step.outcome === "pending") continue;
						const key = JSON.stringify([step.name, step.count]);
						const previous = latestAttempts.get(key);
						if (!previous || (step.attempt ?? 1) > (previous.attempt ?? 1)) {
							latestAttempts.set(key, step);
						}
					}
					offset = page.nextOffset;
				} while (offset != null);
				const failedSteps = [...new Set([...latestAttempts.values()]
					.filter((step) => step.outcome === "failure")
					.map((step) => step.name))];
				return { ...candidate, failedSteps };
			})) };
		}`,
	);
	const candidates = rowsFrom(result, "candidates");
	if (ctx.json) {
		console.log(
			JSON.stringify({ candidates, restartPath: SKILL_RESTART_PATH }),
		);
		return 0;
	}
	if (candidates.length === 0) {
		console.log(dim("no retryable failed skill runs", ctx.color));
		return 0;
	}
	for (const candidate of candidates) {
		const failedSteps = candidate.failedSteps as string[];
		console.log(
			`${String(candidate.failedAt ?? "—")} ${cyan(String(candidate.runId), ctx.color)} ${String(candidate.skillSlug ?? candidate.skillId)} — ${failedSteps.join(", ") || "no recorded failed step"}`,
		);
	}
	console.log(
		dim(`Restart in ${SKILL_RESTART_PATH} (/work/runs/<runId>).`, ctx.color),
	);
	return 0;
}

const reliabilitySummarySchema = SkillWorkflowReliabilitySchema.pick({
	runCount: true,
	successRate: true,
	failedSteps: true,
	warnings: true,
});

export async function showReliability(
	ctx: SkillContext,
	id: string,
): Promise<number> {
	const selector = skillSelector(id, "reliability");
	const summary = reliabilitySummarySchema.parse(
		await runSkillProjection(
			ctx,
			`async () => {
				const report = await skills.get_skill_workflow_reliability(${codeModeLiteral(selector)});
				return {
					runCount: report.runCount,
					successRate: report.successRate,
					failedSteps: report.failedSteps.slice(0, 5),
					warnings: report.warnings,
				};
			}`,
		),
	);
	if (ctx.json) {
		console.log(JSON.stringify(summary));
		return 0;
	}

	const rate =
		summary.successRate === null
			? "n/a (no finished runs)"
			: `${Number((summary.successRate * 100).toFixed(1))}%`;
	console.log(`${id} · Runs: ${summary.runCount} · Success rate: ${rate}`);
	if (summary.failedSteps.length > 0) {
		console.log("Top failing steps");
		for (const { name, failures } of summary.failedSteps) {
			console.log(`  ${name}  ${failures} failed`);
		}
	} else {
		console.log("No failing steps recorded.");
	}
	for (const warning of summary.warnings) console.log(`Warning: ${warning}`);
	return 0;
}
