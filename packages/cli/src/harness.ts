import { errorText } from "./format";
import {
	readGatewayProjection,
	type GatewayProjectionClient,
} from "./gateway-projection";

export interface HarnessContext {
	client: GatewayProjectionClient;
	json: boolean;
	positionals: string[];
	limit?: number;
}

export function harnessUsage(): string {
	return [
		"tedix harness — read a tedi's harness history",
		"",
		"  tedix harness traces <tedi> [--limit <1-200>] [--json]",
		"        Trace bundles (one per run), newest first.",
		"  tedix harness evals <tedi> [--limit <1-200>] [--json]",
		"        Eval runs per harness version and lane, newest first.",
		"",
		"<tedi> is the tedi's slug, as in its mounted tool namespace.",
	].join("\n");
}

interface TraceBundle {
	id?: string;
	runId?: string;
	harnessVersionId?: string;
	createdAt?: string;
	outcome?: string;
	summary?: string | null;
}

interface EvalRun {
	id?: string;
	harnessVersionId?: string;
	lane?: string;
	passed?: number;
	total?: number;
	meanScore?: number;
	eligible?: boolean;
	createdAt?: string;
}

function table(header: string[], body: string[][]): string {
	const widths = header.map((h, i) =>
		Math.max(h.length, ...body.map((r) => r[i]?.length ?? 0)),
	);
	const line = (cols: string[]) =>
		cols
			.map((c, i) => c.padEnd(widths[i] ?? 0))
			.join("  ")
			.trimEnd();
	return [line(header), ...body.map(line)].join("\n");
}

export function renderTraces(rows: TraceBundle[]): string {
	if (rows.length === 0) return "No trace bundles.";
	return table(
		["created", "run", "version", "outcome", "summary"],
		rows.map((r) => [
			r.createdAt ?? "-",
			r.runId ?? "-",
			r.harnessVersionId ?? "-",
			r.outcome ?? "-",
			(r.summary ?? "-").replace(/\s+/g, " ").slice(0, 60),
		]),
	);
}

export function renderEvals(rows: EvalRun[]): string {
	if (rows.length === 0) return "No eval runs.";
	return table(
		["created", "version", "lane", "passed", "score", "eligible"],
		rows.map((r) => [
			r.createdAt ?? "-",
			r.harnessVersionId ?? "-",
			r.lane ?? "-",
			`${r.passed ?? "?"}/${r.total ?? "?"}`,
			typeof r.meanScore === "number" ? r.meanScore.toFixed(2) : "-",
			r.eligible === undefined ? "-" : r.eligible ? "yes" : "no",
		]),
	);
}

const TOOLS = {
	traces: { tool: "list_harness_trace_bundles", key: "bundles" },
	evals: { tool: "list_harness_eval_runs", key: "runs" },
} as const;

export async function runHarnessCommand(ctx: HarnessContext): Promise<number> {
	const [verb, tedi] = ctx.positionals;
	try {
		if (verb !== "traces" && verb !== "evals") {
			throw new Error(
				"Use tedix harness traces <tedi> or tedix harness evals <tedi>",
			);
		}
		if (!tedi || !/^[A-Za-z0-9_-]+$/.test(tedi)) {
			throw new Error(`Pass the tedi slug, e.g. tedix harness ${verb} <tedi>`);
		}
		if (ctx.limit !== undefined && (ctx.limit < 1 || ctx.limit > 200)) {
			throw new Error("--limit must be an integer from 1 to 200");
		}
		const { tool, key } = TOOLS[verb];
		const value = (await readGatewayProjection(
			ctx.client,
			`${tedi.replace(/[^a-zA-Z0-9_]/g, "_")}.${tool}`,
			ctx.limit === undefined ? {} : { limit: ctx.limit },
		)) as Record<string, unknown> | null;
		const rows = Array.isArray(value?.[key]) ? (value?.[key] as never[]) : [];
		console.log(
			ctx.json
				? JSON.stringify(value, null, 2)
				: verb === "traces"
					? renderTraces(rows)
					: renderEvals(rows),
		);
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 1;
	}
}
