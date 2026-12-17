import { PromoteHarnessVersionOutputSchema } from "@tedix/api-contract/contracts/harness";
import { HarnessVersionSchema } from "@tedix/api-contract/schemas/harness-version";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { z } from "zod";
import { errorText } from "./format-trace-inspect";
import {
	callGatewayTool,
	readGatewayProjection,
	type GatewayProjectionClient,
} from "./gateway-projection";

export interface HarnessContext {
	client: GatewayProjectionClient;
	json: boolean;
	positionals: string[];
	limit?: number;
	base?: string;
}

export function harnessUsage(): string {
	return [
		"tedix harness — inspect and promote a tedi's harness versions",
		"",
		"  tedix harness traces <tedi> [--limit <1-200>] [--json]",
		"        Trace bundles (one per run), newest first.",
		"  tedix harness evals <tedi> [--limit <1-200>] [--json]",
		"        Eval runs per harness version and lane, newest first.",
		"",
		"  tedix harness versions <tedi> [--limit <1-200>] [--json]",
		"        Harness versions with promotion status, newest first.",
		"  tedix harness active <tedi> [--json]",
		"        The active harness version ID and promotion time.",
		"  tedix harness compare <tedi> <version> [--base <version>] [--json]",
		"        Component changes of <version> against --base (default: the active version).",
		"  tedix harness promote <tedi> <version> [--json]",
		"        Request one eval-gated step for the harness version ID.",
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

interface HarnessVersionRow {
	id?: string;
	version?: string;
	promotionStatus?: string;
	runtimeKind?: string;
	reason?: string | null;
	createdAt?: string;
	components?: Record<string, string>;
}

interface ComponentDiff {
	component?: string;
	base?: string | null;
	candidate?: string | null;
	status?: string;
}

interface HarnessComparison {
	base?: HarnessVersionRow | null;
	candidate?: HarnessVersionRow;
	componentDiffs?: ComponentDiff[];
	changed?: boolean;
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

export function renderVersions(rows: HarnessVersionRow[]): string {
	if (rows.length === 0) return "No harness versions.";
	return table(
		["created", "id", "version", "status", "runtime", "reason"],
		rows.map((r) => [
			r.createdAt ?? "-",
			r.id ?? "-",
			r.version ?? "-",
			r.promotionStatus ?? "-",
			r.runtimeKind ?? "-",
			(r.reason ?? "-").replace(/\s+/g, " ").slice(0, 60),
		]),
	);
}

function versionLabel(row: HarnessVersionRow | null | undefined): string {
	if (!row) return "(none)";
	return `${row.id ?? "-"} (v${row.version ?? "?"}, ${row.promotionStatus ?? "-"})`;
}

export function renderComparison(value: HarnessComparison | null): string {
	if (!value?.candidate) return "No comparison returned.";
	const diffs = value.componentDiffs ?? [];
	const head = [
		`base:      ${versionLabel(value.base)}${value.base ? "" : " - the tedi has no active version"}`,
		`candidate: ${versionLabel(value.candidate)}`,
		"",
	];
	if (diffs.length === 0) {
		return [...head, "No component changes."].join("\n");
	}
	return [
		...head,
		`${diffs.length} component ${diffs.length === 1 ? "change" : "changes"}:`,
		table(
			["component", "status", "base", "candidate"],
			diffs.map((d) => [
				d.component ?? "-",
				d.status ?? "-",
				d.base ?? "-",
				d.candidate ?? "-",
			]),
		),
	].join("\n");
}

const TOOLS = {
	traces: { tool: "list_harness_trace_bundles", key: "bundles" },
	evals: { tool: "list_harness_eval_runs", key: "runs" },
	versions: { tool: "list_harness_versions", key: "versions" },
} as const;

const SLUG = /^[A-Za-z0-9_-]+$/;
const ActiveHarnessOutputSchema = z.object({
	version: HarnessVersionSchema.pick({ id: true, createdAt: true }).nullable(),
});

export async function runHarnessCommand(ctx: HarnessContext): Promise<number> {
	const [verb, tedi, candidate] = ctx.positionals;
	try {
		if (
			verb !== "traces" &&
			verb !== "evals" &&
			verb !== "versions" &&
			verb !== "active" &&
			verb !== "compare" &&
			verb !== "promote"
		) {
			throw new Error(
				"Use tedix harness traces|evals|versions|active <tedi> or tedix harness compare|promote <tedi> <version>",
			);
		}
		if (!tedi || !SLUG.test(tedi)) {
			throw new Error(`Pass the tedi slug, e.g. tedix harness ${verb} <tedi>`);
		}
		const namespace = tedi.replace(/[^a-zA-Z0-9_]/g, "_");
		if (verb === "compare") {
			if (!candidate || !SLUG.test(candidate) || ctx.positionals.length !== 3) {
				throw new Error(
					"Pass one version ID with tedix harness compare <tedi> <version>",
				);
			}
			if (ctx.limit !== undefined) {
				throw new Error("--limit does not apply to tedix harness compare");
			}
			if (ctx.base !== undefined && !SLUG.test(ctx.base)) {
				throw new Error("--base must be a harness version id");
			}
			const value = (await readGatewayProjection(
				ctx.client,
				`${namespace}.compare_harness_versions`,
				{
					candidateHarnessVersionId: candidate,
					...(ctx.base ? { baseHarnessVersionId: ctx.base } : {}),
				},
			)) as HarnessComparison | null;
			console.log(
				ctx.json ? JSON.stringify(value, null, 2) : renderComparison(value),
			);
			return 0;
		}
		if (ctx.base !== undefined) {
			throw new Error("--base only applies to tedix harness compare");
		}
		if (verb === "active") {
			if (ctx.positionals.length !== 2) {
				throw new Error("Pass one tedi slug to tedix harness active <tedi>");
			}
			if (ctx.limit !== undefined) {
				throw new Error("--limit does not apply to tedix harness active");
			}
			const value = await readGatewayProjection(
				ctx.client,
				`${namespace}.get_active_harness_version`,
				{},
			);
			const parsed = ActiveHarnessOutputSchema.safeParse(value);
			if (!parsed.success) {
				throw new Error(
					"The gateway returned an invalid active harness version response",
				);
			}
			const { version } = parsed.data;
			// The API creates the version when it becomes active.
			const result = version
				? { id: version.id, promotedAt: version.createdAt }
				: null;
			console.log(
				ctx.json
					? JSON.stringify(result, null, 2)
					: result
						? `Active version: ${result.id}\nPromoted at: ${result.promotedAt}`
						: "No active harness version.",
			);
			return 0;
		}
		if (verb === "promote") {
			if (!candidate || !SLUG.test(candidate) || ctx.positionals.length !== 3) {
				throw new Error(
					"Pass a version ID with tedix harness promote <tedi> <version>",
				);
			}
			if (ctx.limit !== undefined) {
				throw new Error("--limit does not apply to tedix harness promote");
			}
			// Compare binds the ID to this tedi. The promotion tool takes only the ID.
			const comparison = (await readGatewayProjection(
				ctx.client,
				`${namespace}.compare_harness_versions`,
				{
					candidateHarnessVersionId: candidate,
					_fields: ["candidate.promotionStatus"],
				},
			)) as HarnessComparison | null;
			const from = comparison?.candidate?.promotionStatus;
			if (!from)
				throw new Error(`Harness version ${candidate} not found for ${tedi}`);
			const value = await callGatewayTool(
				ctx.client,
				`${namespace}.promote_harness_version`,
				{ harnessVersionId: candidate },
			);
			const parsed = PromoteHarnessVersionOutputSchema.safeParse(
				isRecord(value) ? value.decision : undefined,
			);
			if (!parsed.success)
				throw new Error("The gateway returned no promotion decision");
			const decision = parsed.data;
			if (!decision)
				throw new Error(`Harness version ${candidate} not found for ${tedi}`);
			const result = {
				from: decision.applied ? from : decision.nextStatus,
				to: decision.nextStatus,
				applied: decision.applied,
				reasons: decision.reasons,
			};
			console.log(
				ctx.json
					? JSON.stringify(result, null, 2)
					: [
							`From: ${result.from}`,
							`To: ${result.to}`,
							`Applied: ${result.applied ? "yes" : "no"}`,
							...result.reasons.map((reason) => `Reason: ${reason}`),
						].join("\n"),
			);
			return 0;
		}
		if (ctx.limit !== undefined && (ctx.limit < 1 || ctx.limit > 200)) {
			throw new Error("--limit must be an integer from 1 to 200");
		}
		const { tool, key } = TOOLS[verb];
		const value = (await readGatewayProjection(
			ctx.client,
			`${namespace}.${tool}`,
			ctx.limit === undefined ? {} : { limit: ctx.limit },
		)) as Record<string, unknown> | null;
		const rows = Array.isArray(value?.[key]) ? (value?.[key] as never[]) : [];
		console.log(
			ctx.json
				? JSON.stringify(value, null, 2)
				: verb === "traces"
					? renderTraces(rows)
					: verb === "evals"
						? renderEvals(rows)
						: renderVersions(rows),
		);
		return 0;
	} catch (error) {
		console.error(errorText(error));
		return 1;
	}
}
