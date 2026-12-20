import {
	createFactoryInput,
	factoryUsage,
	setScheduleEnabled,
	verdictLabel,
	type FactoryOptions,
} from "./factory-helpers";
import { FLOW_EXIT_FAIL } from "./flow-context";
import { cyan, dim, green } from "./format-colors";
import { errorText } from "./format-trace-inspect";
import {
	callGatewayTool,
	readGatewayProjection,
	rowsFrom,
	type GatewayProjectionClient,
} from "./gateway-projection";

export {
	createFactoryInput,
	factoryUsage,
	setScheduleEnabled,
	type FactoryOptions,
} from "./factory-helpers";

export interface FactoryContext {
	client: GatewayProjectionClient;
	color: { enabled: boolean };
	json: boolean;
	factory: FactoryOptions;
}

async function createFactory(ctx: FactoryContext): Promise<number> {
	const value = await callGatewayTool(
		ctx.client,
		"projects.create_factory",
		createFactoryInput(ctx.factory),
	);
	if (ctx.json) {
		console.log(JSON.stringify(value));
		return 0;
	}
	const result = (value ?? {}) as Record<string, unknown>;
	console.log(
		`${green(String(result.status ?? "?"), ctx.color)} factory ${cyan(String(result.slug ?? "?"), ctx.color)} (${String(result.name ?? "")})`,
	);
	console.log(
		`  owner ${String(result.ownerTediName ?? "?")} (${String(result.ownerTediId ?? "?")})`,
	);
	if (result.output !== null && typeof result.output === "object") {
		const output = result.output as {
			id: string | null;
			title: string | null;
			kind: string;
		};
		console.log(`  output ${output.id ?? output.title} (${output.kind})`);
	}
	for (const step of rowsFrom(result.steps)) {
		console.log(
			`  ${String(step.resource ?? "").padEnd(17)} ${String(step.action ?? "").padEnd(13)} ${String(step.id ?? "")}${step.note ? dim(`  ${String(step.note)}`, ctx.color) : ""}`,
		);
	}
	const nextFire = result.nextFireAt
		? String(result.nextFireAt)
		: result.dryRun
			? "set when it is created"
			: "none (draft)";
	console.log(
		`  cron ${String(result.cron ?? "?")} UTC, next fire ${nextFire}`,
	);
	for (const warning of Array.isArray(result.warnings) ? result.warnings : []) {
		console.log(`Note: ${String(warning)}`);
	}
	const actions = Array.isArray(result.nextActions) ? result.nextActions : [];
	if (actions.length) {
		console.log("");
		for (const action of actions) console.log(`Next: ${String(action)}`);
	}
	return 0;
}

const OVERVIEW_FIELDS = [
	"slug",
	"verdict",
	"reason",
	"ownerTediName",
	"ranToday",
	"nextFireAt",
] as const;

async function factoryStatus(
	ctx: FactoryContext,
	slug: string | undefined,
): Promise<number> {
	const value = await readGatewayProjection(
		ctx.client,
		"projects.inspect_factory_health",
		{
			...(slug ? { factory: slug } : {}),
			...(ctx.factory.runs ? { runs: ctx.factory.runs } : {}),
		},
		// Every factory with its runs outgrows the gateway's result cap, and
		// the overview prints only these fields.
		slug ? undefined : OVERVIEW_FIELDS,
	);
	if (ctx.json) {
		console.log(JSON.stringify(value));
		return 0;
	}
	const rows = rowsFrom(value, "data");
	if (rows.length === 0) {
		console.log(dim("no factories", ctx.color));
		return 0;
	}
	if (!slug) {
		const severity = [
			"failing",
			"not_firing",
			"idle",
			"pending",
			"healthy",
			"paused",
		];
		const rank = (verdict: unknown) => {
			const index = severity.indexOf(String(verdict));
			return index < 0 ? severity.length : index;
		};
		rows.sort((a, b) => rank(a.verdict) - rank(b.verdict));
	}
	for (const row of rows) {
		console.log(
			`${verdictLabel(String(row.verdict ?? "?"), ctx.color)} ${cyan(String(row.slug ?? "?"), ctx.color)}  ${String(row.ownerTediName ?? "")}  ran today: ${row.ranToday ? "yes" : "no"}  next: ${row.verdict === "paused" ? "- (paused)" : String(row.nextFireAt ?? "-")}`,
		);
		console.log(dim(`            ${String(row.reason ?? "")}`, ctx.color));
		if (!slug) continue;
		const proof = row.lastProofRun as Record<string, unknown> | null;
		console.log(
			`            last proof run: ${proof ? `${String(proof.status)} ${String(proof.runId)}` : "none"}`,
		);
		const runs = rowsFrom(row.runs);
		for (const run of runs) {
			const outputs = (run.outputs ?? {}) as Record<string, unknown>;
			console.log(
				`            ${String(run.firedAt ?? "?").padEnd(24)} ${String(run.status ?? "?").padEnd(10)} work ${String(outputs.workItemsCreated ?? 0)}, comments ${String(outputs.comments ?? 0)}, outputs ${String(outputs.outputRevisions ?? 0)}, scorecards ${String(outputs.scorecards ?? 0)}  ${String(run.runId ?? "")}`,
			);
			if (run.error)
				console.log(
					dim(`              error: ${String(run.error)}`, ctx.color),
				);
		}
		if (runs.length > 0)
			console.log(
				dim("            read a run: tedix skill status <runId>", ctx.color),
			);
	}
	if (!slug) {
		const counts = new Map<string, number>();
		for (const row of rows) {
			const verdict = String(row.verdict ?? "?");
			counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
		}
		console.log(
			dim(
				`${rows.length} factories: ${Array.from(counts, ([verdict, count]) => `${count} ${verdict}`).join(", ")}`,
				ctx.color,
			),
		);
	}
	return 0;
}

async function reviseFactory(
	ctx: FactoryContext,
	verb: "pause" | "resume" | "archive",
	slug: string | undefined,
): Promise<number> {
	if (!slug) throw new Error(`tedix factory ${verb} needs <slug>`);
	const health = await readGatewayProjection(
		ctx.client,
		"projects.inspect_factory_health",
		{ factory: slug },
		[
			"slug",
			"skillId",
			"scheduleEnabled",
			"healthWorkItemId",
			"projectId",
			"objectiveId",
		],
	);
	const lane = rowsFrom(health, "data").find((row) => row.slug === slug);
	if (!lane) throw new Error(`No factory "${slug}".`);
	if (typeof lane.skillId !== "string")
		throw new Error(`Factory "${slug}" has no lane skill.`);
	if (verb !== "archive" && lane.scheduleEnabled === (verb === "resume")) {
		console.log(
			ctx.json
				? JSON.stringify(health)
				: `Factory ${slug} is already ${verb === "pause" ? "paused" : "running"}.`,
		);
		return 0;
	}
	let input: Record<string, unknown> = { factory: slug };
	if (verb !== "archive") {
		const skill = await readGatewayProjection(ctx.client, "skills.get_skills", {
			id: lane.skillId,
		});
		const entry = (skill as { entry?: { content?: unknown } } | null)?.entry;
		if (typeof entry?.content !== "string")
			throw new Error(`Lane skill ${lane.skillId} has no content.`);
		input = {
			id: lane.skillId,
			content: setScheduleEnabled(entry.content, verb === "resume"),
			revisionReasoning: `${verb === "pause" ? "Pause" : "Resume"} factory ${slug}.`,
		};
	}
	const result = await callGatewayTool(
		ctx.client,
		verb === "archive" ? "projects.archive_factory" : "skills.improve_skills",
		input,
	);
	if (ctx.json) {
		console.log(JSON.stringify(result));
		return 0;
	}
	console.log(
		`Factory ${slug} ${verb === "archive" ? "archived" : verb === "pause" ? "paused" : "resumed"}.`,
	);
	if (verb === "archive") {
		console.log("When nothing else uses these records:");
		if (lane.healthWorkItemId)
			console.log(`Next: tedix work cancel ${String(lane.healthWorkItemId)}`);
		if (lane.projectId)
			console.log(
				`Next: archive_project(${JSON.stringify({ id: lane.projectId })})`,
			);
		if (lane.objectiveId)
			console.log(
				`Next: update_tedi_objectives(${JSON.stringify({ id: lane.objectiveId, status: "completed" })})`,
			);
	}
	return 0;
}

export async function runFactoryCommand(
	args: string,
	ctx: FactoryContext,
): Promise<number> {
	const [verb = "", ...rest] = args.trim().split(/\s+/).filter(Boolean);
	try {
		switch (verb) {
			case "":
			case "help":
				console.log(factoryUsage());
				return 0;
			case "create":
				return await createFactory(ctx);
			case "status":
				return await factoryStatus(ctx, rest[0]);
			case "pause":
			case "resume":
			case "archive":
				return await reviseFactory(ctx, verb, rest[0]);
			default:
				throw new Error(
					`unknown factory verb "${verb}" — expected create, status, pause, resume or archive`,
				);
		}
	} catch (error) {
		console.error(errorText(error));
		return FLOW_EXIT_FAIL;
	}
}
