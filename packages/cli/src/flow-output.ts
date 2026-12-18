import type { FlowContext } from "./flow-context";
import { type FlowError, pickString } from "./flow-gateway";
import { cyan, dim, formatDuration, green, red, yellow } from "./format-colors";
import { errorText } from "./format-trace-inspect";
import { innerToolError } from "./gateway-projection";

type OutputOptions = Pick<FlowContext, "color" | "json">;

export function printFlowError(
	ctx: OutputOptions,
	headline: string,
	error: FlowError,
): void {
	if (ctx.json) {
		console.error(JSON.stringify({ ok: false, headline, ...error }));
		return;
	}
	console.error(
		`${red(headline, ctx.color)}${error.code ? dim(` [${error.code}]`, ctx.color) : ""}\n  ${error.message}`,
	);
}

export function printWatchTimeout(
	ctx: OutputOptions,
	runId: string,
	status: string,
): void {
	if (ctx.json) {
		console.log(
			JSON.stringify({ runId, status: status || "unknown", timedOut: true }),
		);
	} else {
		console.error(
			yellow(
				`watch horizon expired with the run still ${status || "active"} — ` +
					`tedix flow status ${runId}`,
				ctx.color,
			),
		);
	}
}

export function printWatchResult(
	ctx: OutputOptions,
	runId: string,
	status: string,
	row: Record<string, unknown>,
	skillId?: string,
): void {
	if (ctx.json) {
		console.log(
			JSON.stringify({
				runId,
				...(skillId ? { skillId } : {}),
				status,
				result: row.output ?? null,
				error: row.error ?? null,
			}),
		);
		return;
	}
	const failed = status !== "completed";
	const heading = failed ? red(status, ctx.color) : green(status, ctx.color);
	console.log(`${heading} ${cyan(runId, ctx.color)}`);
	const durationMs = Number(row.durationMs ?? row.elapsedMs ?? 0);
	if (durationMs > 0) {
		console.log(dim(`  took   ${formatDuration(durationMs)}`, ctx.color));
	}
	printRunPayload(row);
	if (failed) {
		console.error(dim(`\n  inspect  tedix flow inspect ${runId}`, ctx.color));
	}
}

export function printFlowStatus(
	ctx: OutputOptions,
	runId: string,
	status: string,
	row: Record<string, unknown>,
): void {
	if (ctx.json) {
		console.log(
			JSON.stringify({
				runId,
				status,
				skillId: pickString(row, "skillId") ?? null,
				skillRevision:
					typeof row.skillRevision === "number" ? row.skillRevision : null,
				workItemId: pickString(row, "workItemId") ?? null,
				result: row.output ?? null,
				error: row.error ?? null,
			}),
		);
		return;
	}
	console.log(
		`${status === "completed" ? green(status, ctx.color) : status === "failed" ? red(status, ctx.color) : yellow(status, ctx.color)} ${cyan(runId, ctx.color)}`,
	);
	printRunPayload(row);
}

function printRunPayload(row: Record<string, unknown>): void {
	const payload = row.output;
	if (payload !== undefined && payload !== null) {
		console.log(`\n${JSON.stringify(payload, null, 2)}`);
	}
	if (row.error) {
		console.error(`\n${innerToolError(errorText(row.error))}`);
	}
}
