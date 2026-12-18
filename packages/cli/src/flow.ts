import { readFileSync } from "node:fs";
import { type FlowContext, FLOW_EXIT_FAIL } from "./flow-context";
import {
	FLOW_UUID_RE,
	flowCall,
	pickString,
	unwrapFlowRow,
} from "./flow-gateway";
import { collectParams } from "./flow-options";
import { printFlowError } from "./flow-output";
import { type Plan, parsePlan, renderSkillMd } from "./flow-plan";
import { statusFlow, watchRun } from "./flow-status";
import { cyan, dim, green, red, yellow } from "./format-colors";
import { errorText } from "./format-trace-inspect";

export async function cancelSkillRun(
	ctx: FlowContext,
	runId: string,
): Promise<number> {
	const reason = ctx.flow.reason?.trim() || "Cancelled from tedix skill cancel";
	const result = await flowCall(ctx, "flow.cancel", { runId, reason }, reason);
	if (result.error) {
		printFlowError(ctx, "cancelling the skill run failed", result.error);
		return FLOW_EXIT_FAIL;
	}

	const run = unwrapFlowRow(result.value);
	const status = pickString(run, "status") ?? "unknown";
	const stopping = pickString(run.cancellation, "state") === "stopping";
	if (ctx.json) {
		console.log(
			JSON.stringify({
				runId,
				status,
				...(stopping ? { cancellation: run.cancellation } : {}),
			}),
		);
	} else if (stopping) {
		console.log(`stopping ${runId}. Check with tedix skill status ${runId}`);
	} else {
		console.log(`${status} ${runId}`);
	}
	return stopping || status === "canceled" || status === "cancelled"
		? 0
		: FLOW_EXIT_FAIL;
}

/** `tedix flow run` — author an ephemeral draft, start it, optionally watch. */
async function runFlow(ctx: FlowContext): Promise<number> {
	const file = ctx.flow.file?.trim();
	const existingSkillId = ctx.flow.skill?.trim();
	if (file && existingSkillId) {
		throw new Error("flow run accepts either --file or --skill, not both");
	}
	if (!file && !existingSkillId) {
		throw new Error(
			"Usage: tedix flow run (--file <plan.ts> | --skill <uuid>) [--watch] [--param k=v]",
		);
	}
	if (existingSkillId && !FLOW_UUID_RE.test(existingSkillId)) {
		throw new Error("--skill requires a skill UUID");
	}
	let plan: Plan | undefined;
	if (file) {
		let text: string;
		try {
			text = readFileSync(file, "utf8");
		} catch (error) {
			throw new Error(`cannot read plan file ${file}: ${errorText(error)}`);
		}
		plan = parsePlan(text);
	}
	const title =
		ctx.flow.title?.trim() ||
		plan?.manifest.name ||
		`flow-${
			(file ?? existingSkillId ?? "existing-skill")
				.split("/")
				.pop()
				?.replace(/\.[^.]+$/, "") ?? "adhoc"
		}`;
	const description =
		plan?.manifest.description ??
		(existingSkillId
			? "Existing executable skill started through the Tedix CLI."
			: "Ephemeral automation authored by an external coding agent.");
	const params = collectParams(ctx.flow);
	const reason =
		ctx.flow.reason?.trim() ||
		`tedix flow run: ${existingSkillId ? "existing skill" : "ephemeral draft automation"} "${title}"`;

	// The gateway provider owns draft policy, skill recording, tedi selection,
	// and workflow admission. The CLI contributes the local one-file manifest.
	const started = await flowCall(
		ctx,
		"flow.run",
		{
			...(plan
				? {
						source: plan.source,
						name: title,
						description,
						skillDoc: renderSkillMd(plan.manifest, title, description),
					}
				: { skillId: existingSkillId }),
			reason,
			...(Object.keys(params).length ? { params } : {}),
		},
		reason,
	);
	if (started.error) {
		printFlowError(ctx, "starting the automation failed", started.error);
		return FLOW_EXIT_FAIL;
	}
	const run = unwrapFlowRow(started.value);
	const skillId = pickString(run, "skillId");
	const runId = pickString(run, "runId", "id");
	if (!skillId || !runId) {
		printFlowError(ctx, "flow.run returned incomplete run identity", {
			message: JSON.stringify(started.value).slice(0, 400),
		});
		return FLOW_EXIT_FAIL;
	}

	if (!ctx.flow.watch) {
		if (ctx.json) {
			console.log(JSON.stringify({ skillId, runId, status: "queued" }));
		} else {
			console.log(
				`${green("started", ctx.color)} ${cyan(runId, ctx.color)}\n` +
					`${dim(`  skill  ${skillId}${plan ? " (draft)" : ""}`, ctx.color)}\n` +
					`${dim(`  watch  tedix flow status ${runId} --watch`, ctx.color)}`,
			);
		}
		return 0;
	}
	return watchRun(ctx, runId, skillId);
}

/** `tedix flow inspect <runId>` — steps, tool calls, artifacts, and warnings. */
async function inspectFlow(ctx: FlowContext, runId: string): Promise<number> {
	if (!runId) throw new Error("Usage: tedix flow inspect <runId>");
	const result = await flowCall(ctx, "flow.inspect", { runId });
	if (result.error) {
		printFlowError(ctx, "inspecting the run failed", result.error);
		return FLOW_EXIT_FAIL;
	}
	console.log(JSON.stringify(result.value, null, ctx.json ? 0 : 2));
	return 0;
}

/** `tedix flow list` — recent runs for the acting tedi. */
async function listFlows(ctx: FlowContext): Promise<number> {
	const result = await flowCall(ctx, "flow.list", {
		limit: ctx.flow.limit && ctx.flow.limit > 0 ? ctx.flow.limit : 15,
	});
	if (result.error) {
		printFlowError(ctx, "listing runs failed", result.error);
		return FLOW_EXIT_FAIL;
	}
	const value = result.value as Record<string, unknown> | undefined;
	const rows = (value?.runs ??
		value?.entries ??
		value?.data ??
		value) as unknown;
	if (ctx.json) {
		console.log(JSON.stringify(rows ?? []));
		return 0;
	}
	if (!Array.isArray(rows) || rows.length === 0) {
		console.log(dim("no recent runs", ctx.color));
		return 0;
	}
	for (const row of rows as Array<Record<string, unknown>>) {
		const status = String(row.status ?? "?");
		const paint =
			status === "completed"
				? green(status, ctx.color)
				: status === "failed"
					? red(status, ctx.color)
					: yellow(status, ctx.color);
		console.log(
			`${paint.padEnd(12)} ${cyan(String(row.runId ?? row.id ?? "?"), ctx.color)} ${dim(String(row.skillSlug ?? ""), ctx.color)}`,
		);
	}
	return 0;
}

/** `tedix flow tools` — exact workflow-visible tedi method inventory. */
async function listFlowTools(ctx: FlowContext): Promise<number> {
	const result = await flowCall(ctx, "flow.tools", {});
	if (result.error) {
		printFlowError(ctx, "listing automation tools failed", result.error);
		return FLOW_EXIT_FAIL;
	}
	const value = (result.value ?? {}) as Record<string, unknown>;
	if (ctx.json) {
		console.log(JSON.stringify(value));
		return 0;
	}
	const methods = Array.isArray(value.methods) ? value.methods : [];
	console.log(
		`${green(String(value.tediSlug ?? "tedi"), ctx.color)} automation methods (${methods.length})`,
	);
	for (const method of methods) console.log(`  ${String(method)}`);
	console.log(
		dim(
			"Declare only these names under capabilities.mcp.tedi; use discover.search for every other namespace.",
			ctx.color,
		),
	);
	return 0;
}

export function flowUsage(): string {
	return [
		"tedix flow — run a one-off automation (a scripts/workflow.ts file) off your context window",
		"",
		"Verbs:",
		"  tedix flow run (--file <plan.ts> | --skill <uuid>) [--watch[=secs]] [--param k=v] [--params '<json>']",
		"  tedix flow status <runId> [--watch[=secs]]",
		"  tedix flow inspect <runId>",
		"  tedix flow list [--limit <n>]",
		"  tedix flow tools [--as <tediSlug>]",
		"",
		"Options:",
		"  --as <tediSlug>   Tedi namespace that executes the run (default: gateway-selected)",
		"  --title <text>    Override the manifest-derived skill title",
		"  --skill <uuid>    Run an existing executable skill; no draft is created",
		"  --reason <text>   Audit reason recorded with the run authorization",
		"  --json            Machine-readable output",
		"",
		"Plan file shape — source and capability manifest in ONE file:",
		"",
		"  /* tedix",
		"  name: audit-tool-annotations",
		"  description: Check every app tool's annotations against its handler.",
		"  capabilities:",
		"    mcp:",
		"      app_config: [list_app_tools]",
		"  */",
		"  export default {",
		"    async run(event, step, env) {",
		"      const tools = await step.do('list', () =>",
		"        env.MCP.app_config.list_app_tools({ limit: 200 }));",
		"      return { count: tools.length };  // keep the RETURN small",
		"    },",
		"  };",
		"",
		"The return value is what enters your context. Put bulk output in an",
		"artifact (record_artifact) and return the reference, not the payload.",
		"env.MCP calls already return the normalized tool value: structuredContent",
		"when present, otherwise JSON-parsed text, plain text, or non-text content.",
		"Do not read .content/.structuredContent or add your own envelope unwrapping.",
		"Before declaring capabilities.mcp.tedi, run `tedix flow tools`. The",
		"automation bridge exposes a curated tedi inventory that can be narrower",
		"than the full Code Mode catalog. Use discover.search for other namespaces.",
		"",
		"File-authored runs become draft skills: they execute explicitly, never fire",
		"on a schedule, and auto-archive after 14 days unused. --skill runs the",
		"existing definition without creating or changing a skill.",
	].join("\n");
}

export async function runFlowCommand(
	args: string,
	ctx: FlowContext,
): Promise<number> {
	const trimmed = args.trim();
	const [verb = "", ...rest] = trimmed.split(/\s+/).filter(Boolean);
	const target = rest[0] ?? "";
	try {
		switch (verb) {
			case "":
			case "help":
				console.log(flowUsage());
				return 0;
			case "run":
				return await runFlow(ctx);
			case "status":
				return await statusFlow(ctx, target);
			case "inspect":
				return await inspectFlow(ctx, target);
			case "list":
				return await listFlows(ctx);
			case "tools":
				return await listFlowTools(ctx);
			default:
				console.error(
					errorText(
						`unknown flow verb "${verb}" — expected run, status, inspect, list, or tools`,
					),
				);
				return FLOW_EXIT_FAIL;
		}
	} catch (error) {
		console.error(errorText(error));
		return FLOW_EXIT_FAIL;
	}
}
