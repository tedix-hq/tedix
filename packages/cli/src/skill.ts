import { SkillWorkflowReliabilitySchema } from "@tedix/api-contract/schemas/skill-move-schemas";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { readFileSync } from "node:fs";
import { basename, dirname, relative } from "node:path";
import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
import {
	cancelSkillRun,
	FLOW_EXIT_FAIL,
	type FlowContext,
	runFlowCommand,
} from "./flow";
import { cyan, dim, green, red } from "./format-colors";
import { errorText } from "./format-trace-inspect";
import {
	readGatewayProjection,
	rowsFrom,
	type GatewayProjectionClient,
} from "./gateway-projection";

import { runSkillArtifacts } from "./skill-artifacts";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const REVISIONS_USAGE =
	"tedix skill revisions <skillUuid|slug> [--compare <a> <b>] [--json]";

/** Fields kept per listed skill, so a long list fits the gateway result cap. */
const SKILL_ROW_FIELDS = ["id", "slug", "title", "lifecycleState"] as const;
const STEP_ROW_FIELDS = [
	"name",
	"kind",
	"status",
	"outcome",
	"attempt",
	"durationMs",
	"error",
] as const;
const SCHEDULE_ROW_FIELDS = [
	"id",
	"cron",
	"enabled",
	"nextFireAt",
	"lastFireAt",
	"lastRunId",
	"lastError",
] as const;

export interface SkillContext {
	client: GatewayProjectionClient & FlowContext["client"];
	color: FlowContext["color"];
	json: boolean;
	workspace: string;
	limit?: number;
	flow: FlowContext["flow"];
	saveDir?: string;
}

export function skillUsage(): string {
	return [
		"tedix skill — manage reusable organization skills",
		"",
		"Verbs:",
		"  tedix skill list [--limit <n>] [--json]",
		"  tedix skill find <query> [--limit <n>] [--json]",
		"  tedix skill show <skillUuid|slug> [--file SKILL.md|<path>] [--json]",
		`  ${REVISIONS_USAGE}`,
		"  tedix skill schedule <skillUuid|slug> [--json]",
		"  tedix skill pause <skillUuid|slug> [--json]  stop the skill's schedule (keeps cron and params)",
		"  tedix skill resume <skillUuid|slug> [--json]  start a paused schedule again (does not run now)",
		"  tedix skill edit <skillUuid> --file SKILL.md [--file scripts/workflow.ts ...] [--reason <text>] [--json]",
		"  tedix skill run <skillUuid> [--watch[=secs]] [--param k=v] [--params '<json>'] [--json]",
		"  tedix skill status <runId> [--watch[=secs]] [--json]",
		"  tedix skill cancel <runId> [--reason <text>] [--json]",
		"  tedix skill inspect <runId> [--limit <n>] [--json]",
		"  tedix skill artifacts <runId> [--save <dir>] [--json]",
		"  tedix skill runs [--limit <n>] [--json]",
		"  tedix skill failed [--json]   list recent retryable failures and their failed steps",
		"  tedix skill reliability <skillUuid|slug> [--json]",
		"",
		"Skills are persistent, revisioned capabilities. `skill run` uses the same",
		"durable execution path as `flow run --skill`; it never creates a draft.",
		"`skill inspect` lists a run's steps, failed first, without step output;",
		"`tedix flow inspect <runId>` returns the full evidence.",
		"`skill revisions` lists revisions from recent runs and compares their pinned SKILL.md and scripts/workflow.ts.",
		"`skill edit` writes a new revision: SKILL.md replaces the content, other",
		"files are added or replaced by their path relative to SKILL.md.",
		"Use `tedix flow run --file <plan.ts>` for a one-off authored flow and",
		"`tedix workflow ...` to observe the execution engine.",
	].join("\n");
}

function requireUuid(value: string, label: string): void {
	if (!UUID_RE.test(value)) throw new Error(`${label} requires a UUID`);
}

function skillSelector(id: string, verb: string): Record<string, string> {
	if (UUID_RE.test(id)) return { skillId: id };
	if (SLUG_RE.test(id)) return { slug: id };
	throw new Error(`skill ${verb} requires a UUID or canonical slug`);
}

/** Rows per gateway call; a larger --limit is read page by page. */
const SKILL_PAGE = 50;

async function listSkills(ctx: SkillContext, query?: string): Promise<number> {
	const wanted = ctx.limit ?? 25;
	const rows: Record<string, unknown>[] = [];
	while (rows.length < wanted) {
		const limit = Math.min(SKILL_PAGE, wanted - rows.length);
		const value = await readGatewayProjection(
			ctx.client,
			"skills.list_skills_by_org",
			{
				limit,
				offset: rows.length,
				summary: true,
				...(query ? { query } : {}),
			},
			SKILL_ROW_FIELDS,
			"entries",
		);
		const page = rowsFrom(value, "entries", "skills", "items", "data");
		rows.push(...page);
		if (page.length < limit) break;
	}
	if (ctx.json) {
		console.log(JSON.stringify({ entries: rows }));
		return 0;
	}
	if (rows.length === 0) {
		console.log(
			dim(query ? `no skills match "${query}"` : "no skills", ctx.color),
		);
		return 0;
	}
	for (const row of rows) {
		console.log(
			`${green(String(row.lifecycleState ?? row.status ?? "skill"), ctx.color).padEnd(12)} ${cyan(String(row.id ?? row.skillId ?? "?"), ctx.color)} ${String(row.slug ?? row.name ?? "")}${row.title ? dim(`  ${String(row.title)}`, ctx.color) : ""}`,
		);
	}
	return 0;
}

/** Characters of one file per gateway call, well under the result cap. */
const FILE_CHUNK = 12_000;

/**
 * Sandbox statements that leave the skill in `e` and its files in `files`.
 * A slug resolves through get_skills_for_mcp (standing rules) and otherwise
 * through an exact-slug catalog match.
 */
function skillReadStatements(id: string): string {
	const read = UUID_RE.test(id)
		? `const g = await skills.get_skills(${codeModeLiteral({ id })}); let e = g?.entry ?? g; let usedBy = g?.usedBy ?? [];`
		: `const m = await skills.get_skills_for_mcp(${codeModeLiteral({ slug: id })}); let e = m?.entry ?? null; let usedBy = m?.usedBy ?? []; if (!e) { const hit = (await skills.list_skills_by_org(${codeModeLiteral({ query: id, limit: 20, offset: 0, summary: true })})).entries?.find((x) => x.slug === ${codeModeLiteral(id)}); if (hit) { const g = await skills.get_skills({ id: hit.id }); e = g?.entry ?? g; usedBy = g?.usedBy ?? []; } }`;
	return `${read} if (!e) return { missing: true }; const files = e.files ?? {};`;
}

async function runSkillProjection(
	ctx: SkillContext,
	source: string,
): Promise<Record<string, unknown>> {
	const normalized = normalizeCodeResult(await ctx.client.runCode(source));
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return (normalized.value ?? {}) as Record<string, unknown>;
}

/**
 * A bounded summary (metadata, a SKILL.md preview, file names and sizes), or
 * with `--file <path>` one file whole, read in chunks so a large skill never
 * hits the gateway's result cap.
 */
async function showSkill(ctx: SkillContext, id: string): Promise<number> {
	if (!UUID_RE.test(id) && !SLUG_RE.test(id))
		throw new Error("skill show requires a UUID or canonical slug");
	const read = skillReadStatements(id);
	const notFound = () => new Error(`no skill ${id} in this organization`);
	const path = ctx.flow.file?.trim();
	if (path) {
		let text = "";
		for (let offset = 0; ; offset += FILE_CHUNK) {
			const chunk = await runSkillProjection(
				ctx,
				`async () => { ${read} const path = ${codeModeLiteral(path)}; const text = path === "SKILL.md" ? e.content : files[path]; if (typeof text !== "string") return { missingFile: path, files: ["SKILL.md", ...Object.keys(files)] }; return { total: text.length, chunk: text.slice(${offset}, ${offset + FILE_CHUNK}) }; }`,
			);
			if (chunk.missing) throw notFound();
			if (chunk.missingFile)
				throw new Error(
					`skill ${id} has no file ${path}; files: ${(chunk.files as string[]).join(", ")}`,
				);
			text += String(chunk.chunk ?? "");
			if (offset + FILE_CHUNK >= Number(chunk.total)) break;
		}
		console.log(ctx.json ? JSON.stringify({ path, content: text }) : text);
		return 0;
	}
	const summary = await runSkillProjection(
		ctx,
		`async () => { ${read} return { id: e.id, slug: e.slug, title: e.title, description: e.description, lifecycleState: e.lifecycleState, revision: e.revision ?? e.version ?? null, tediId: e.tediId ?? null, contentChars: (e.content ?? "").length, contentPreview: (e.content ?? "").slice(0, 1500), files: Object.entries(files).map(([path, text]) => ({ path, chars: String(text).length })), usedBy: usedBy.map((u) => ({ key: u.key, label: u.label, blocksArchive: u.blocksArchive })) }; }`,
	);
	if (summary.missing) throw notFound();
	console.log(JSON.stringify(summary, null, ctx.json ? 0 : 2));
	if (!ctx.json) {
		const usedBy = (summary.usedBy ?? []) as { label: string }[];
		console.log(
			usedBy.length
				? `\n  Used by:\n${usedBy.map((user) => `    ${user.label}`).join("\n")}`
				: dim(
						"\n  Used by: nothing has declared that it uses this skill",
						ctx.color,
					),
		);
	}
	if (!ctx.json)
		console.log(
			dim(
				`\n  whole file: tedix skill show ${id} --file SKILL.md (or a path above)`,
				ctx.color,
			),
		);
	return 0;
}

async function showRevisions(
	ctx: SkillContext,
	[id, flag, from = "", to = "", ...extra]: string[],
): Promise<number> {
	if (
		!id ||
		(flag !== undefined &&
			(flag !== "--compare" || !from || !to || extra.length))
	) {
		throw new Error(`Usage: ${REVISIONS_USAGE}`);
	}
	const numbers = flag
		? [from, to].map((value) => {
				const revision = Number(value);
				if (
					!/^\d+$/.test(value) ||
					!Number.isSafeInteger(revision) ||
					revision < 1
				) {
					throw new Error(
						"--compare requires two positive integer revision numbers",
					);
				}
				return revision;
			})
		: [];
	const result = await readGatewayProjection(
		ctx.client,
		"skills.list_skill_workflow_revisions",
		{
			...skillSelector(id, "revisions"),
			limit: 200,
			_fields: [
				"revisions.revision",
				"revisions.runId",
				"revisions.lastObservedAt",
				"mayBeTruncated",
			],
		},
	);
	if (
		!result ||
		typeof result !== "object" ||
		!("revisions" in result) ||
		!Array.isArray(result.revisions)
	) {
		throw new Error("The gateway did not return skill revisions");
	}
	const mayBeTruncated =
		"mayBeTruncated" in result && result.mayBeTruncated === true;
	// The API returns the newest observations first. Use one run per revision.
	const byNumber = new Map<number, Record<string, unknown>>();
	for (const row of rowsFrom(result, "revisions")) {
		if (typeof row.revision === "number" && !byNumber.has(row.revision)) {
			byNumber.set(row.revision, row);
		}
	}
	if (!numbers.length) {
		const revisions = [...byNumber.values()].sort(
			(a, b) => Number(b.revision) - Number(a.revision),
		);
		if (ctx.json) {
			console.log(
				JSON.stringify({
					provenance: "observed_executed_runs",
					mayBeTruncated,
					revisions,
				}),
			);
		} else {
			console.log(
				revisions.length
					? "Revisions observed in workflow runs"
					: "No revisions observed in workflow runs",
			);
			for (const row of revisions) {
				console.log(
					`${row.revision}  ${row.lastObservedAt ?? ""}  ${row.runId}`,
				);
			}
			if (mayBeTruncated)
				console.log("Earlier revisions may be outside the run sample.");
		}
		return 0;
	}
	const [baselineRunId, candidateRunId] = numbers.map((revision) => {
		const runId = byNumber.get(revision)?.runId;
		if (typeof runId !== "string") {
			throw new Error(
				`Revision ${revision} was not observed in the sampled workflow runs for ${id}`,
			);
		}
		return runId;
	});
	const comparison = (await readGatewayProjection(
		ctx.client,
		"skills.compare_skill_workflow_revisions",
		{
			baselineRunId,
			candidateRunId,
			includeSource: false,
			_fields: ["changes.skillDocChanged", "changes.workflowSourceChanged"],
		},
	)) as
		| {
				changes?: {
					skillDocChanged?: boolean;
					workflowSourceChanged?: boolean;
				};
		  }
		| undefined;
	const changes = comparison?.changes;
	if (
		typeof changes?.skillDocChanged !== "boolean" ||
		typeof changes.workflowSourceChanged !== "boolean"
	) {
		throw new Error(
			"The gateway did not return a workflow revision comparison",
		);
	}
	const changedFiles = [
		...(changes.skillDocChanged ? ["SKILL.md"] : []),
		...(changes.workflowSourceChanged ? ["scripts/workflow.ts"] : []),
	];
	if (ctx.json) {
		console.log(
			JSON.stringify({
				provenance: "observed_executed_runs",
				baseline: { revision: numbers[0], runId: baselineRunId },
				candidate: { revision: numbers[1], runId: candidateRunId },
				changedFiles,
			}),
		);
	} else {
		console.log(
			`Revision ${numbers[0]} → ${numbers[1]} (files pinned by workflow runs)`,
		);
		console.log(
			changedFiles.length
				? changedFiles.join("\n")
				: "No pinned files changed.",
		);
	}
	return 0;
}

async function showSchedule(ctx: SkillContext, id: string): Promise<number> {
	const value = await readGatewayProjection(
		ctx.client,
		"skills.list_skill_workflow_schedules",
		{ ...skillSelector(id, "schedule"), limit: 20 },
		SCHEDULE_ROW_FIELDS,
		"schedules",
	);
	if (ctx.json) {
		console.log(JSON.stringify(value));
		return 0;
	}
	const rows = rowsFrom(value, "schedules");
	if (rows.length === 0) {
		console.log(dim("no schedule for this skill", ctx.color));
		return 0;
	}
	for (const row of rows) {
		const state = row.enabled
			? green("enabled", ctx.color)
			: dim("paused", ctx.color);
		console.log(
			`${state.padEnd(10)} ${String(row.cron ?? "?")}  next ${String(row.nextFireAt ?? "—")}  last ${String(row.lastFireAt ?? "—")}${row.lastError ? red(`  last error: ${String(row.lastError).slice(0, 200)}`, ctx.color) : ""}`,
		);
	}
	return 0;
}

/** Pause or resume one skill's schedule; both are idempotent on the server. */
async function controlSchedule(
	ctx: SkillContext,
	id: string,
	verb: "pause" | "resume",
): Promise<number> {
	if (!UUID_RE.test(id) && !SLUG_RE.test(id))
		throw new Error(`skill ${verb} requires a UUID or canonical slug`);
	const tool =
		verb === "pause" ? "pause_skill_schedule" : "resume_skill_schedule";
	const result = await runSkillProjection(
		ctx,
		`async () => { ${skillReadStatements(id)} const r = await skills.${tool}({ id: e.id }); return { skillId: r.skillId, slug: r.slug, action: r.action, changed: r.changed, scheduleEnabled: r.scheduleEnabled, nextFireAt: r.nextFireAt ?? null }; }`,
	);
	if (result.missing) throw new Error(`no skill ${id} in this organization`);
	if (ctx.json) {
		console.log(JSON.stringify(result));
		return 0;
	}
	const state = result.scheduleEnabled ? "enabled" : "paused";
	const note = result.changed ? "" : `already ${state}, nothing changed; `;
	console.log(
		`${note}${String(result.slug ?? id)} schedule ${state}${result.scheduleEnabled ? `, next fire ${String(result.nextFireAt ?? "—")}` : ""}`,
	);
	return 0;
}

/** Steps of one run, failed first, without step output. */
async function inspectRun(ctx: SkillContext, runId: string): Promise<number> {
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

/** SKILL.md becomes the content; other files are keyed relative to it. */
export function skillEditPayload(paths: readonly string[]): {
	content?: string;
	files: Record<string, string>;
} {
	if (paths.length === 0)
		throw new Error(
			"skill edit requires --file SKILL.md and/or --file <supporting file>",
		);
	const skillMd = paths.find((path) => basename(path) === "SKILL.md");
	const root = skillMd ? dirname(skillMd) : process.cwd();
	const files: Record<string, string> = {};
	let content: string | undefined;
	for (const path of paths) {
		const text = readFileSync(path, "utf8");
		if (path === skillMd) {
			content = text;
			continue;
		}
		const key = relative(root, path).split("\\").join("/");
		if (!key || key.startsWith("../"))
			throw new Error(
				`${path} is outside the skill folder; pass it relative to SKILL.md`,
			);
		files[key] = text;
	}
	return { ...(content !== undefined ? { content } : {}), files };
}

/**
 * Write one revision. `improve_skills` replaces the whole files map, so the
 * merge with the stored files runs in the sandbox and file bodies never make
 * a round trip through this process.
 */
async function editSkill(ctx: SkillContext, id: string): Promise<number> {
	requireUuid(id, "skill edit");
	const { content, files } = skillEditPayload(ctx.flow.files ?? []);
	const reason = ctx.flow.reason?.trim() || "Edited from tedix skill edit";
	const source = `async () => {
		const id = ${JSON.stringify(id)};
		const update = ${JSON.stringify(files)};
		const current = await skills.get_skills({ id });
		const entry = current?.entry ?? current;
		const changed = Object.keys(update).length > 0;
		const result = await skills.improve_skills({
			id,
			${content !== undefined ? `content: ${JSON.stringify(content)},` : ""}
			...(changed ? { files: { ...(entry?.files ?? {}), ...update } } : {}),
			revisionReasoning: ${JSON.stringify(reason)},
		});
		const saved = result?.entry ?? result;
		return { id: saved?.id, slug: saved?.slug, revision: saved?.revision ?? saved?.version ?? null, files: Object.keys(saved?.files ?? {}) };
	}`;
	const normalized = normalizeCodeResult(await ctx.client.runCode(source));
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	const saved = normalized.value as Record<string, unknown> | undefined;
	if (ctx.json) {
		console.log(JSON.stringify(saved));
		return 0;
	}
	console.log(
		`${green("saved", ctx.color)} ${cyan(String(saved?.id ?? id), ctx.color)} ${String(saved?.slug ?? "")}${saved?.revision != null ? dim(` revision ${String(saved.revision)}`, ctx.color) : ""}`,
	);
	return 0;
}

async function listRuns(ctx: SkillContext): Promise<number> {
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

async function listFailedRuns(ctx: SkillContext): Promise<number> {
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

async function showReliability(ctx: SkillContext, id: string): Promise<number> {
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

export async function runSkillCommand(
	args: string,
	ctx: SkillContext,
): Promise<number> {
	const [verb = "", ...rest] = args.trim().split(/\s+/).filter(Boolean);
	const target = rest[0] ?? "";
	try {
		switch (verb) {
			case "":
			case "help":
				console.log(skillUsage());
				return 0;
			case "list":
				return await listSkills(ctx);
			case "find":
				if (!rest.length) throw new Error("Usage: tedix skill find <query>");
				return await listSkills(ctx, rest.join(" ").slice(0, 120));
			case "show":
				if (!target)
					throw new Error("Usage: tedix skill show <skillUuid|slug>");
				return await showSkill(ctx, target);
			case "revisions":
				return await showRevisions(ctx, rest);
			case "schedule":
				if (!target)
					throw new Error("Usage: tedix skill schedule <skillUuid|slug>");
				return await showSchedule(ctx, target);
			case "pause":
			case "resume":
				if (!target)
					throw new Error(`Usage: tedix skill ${verb} <skillUuid|slug>`);
				return await controlSchedule(ctx, target, verb);
			case "edit":
				if (!target)
					throw new Error(
						"Usage: tedix skill edit <skillUuid> --file SKILL.md [--file <path> ...]",
					);
				return await editSkill(ctx, target);
			case "run":
				if (!target) throw new Error("Usage: tedix skill run <skillUuid>");
				requireUuid(target, "skill run");
				if (ctx.flow.file !== undefined)
					throw new Error(
						"skill run does not accept --file; use tedix flow run --file <plan.ts>",
					);
				return await runFlowCommand("run", {
					...ctx,
					flow: { ...ctx.flow, skill: target },
				});
			case "status":
				return await runFlowCommand(`status ${target}`, ctx);
			case "cancel":
				if (rest.length !== 1)
					throw new Error(
						"Usage: tedix skill cancel <runId> [--reason <text>]",
					);
				return await cancelSkillRun(ctx, target);
			case "inspect":
				return await inspectRun(ctx, target);
			case "artifacts":
				if (rest.length !== 1)
					throw new Error(
						"Usage: tedix skill artifacts <runId> [--save <dir>] [--json]",
					);
				return await runSkillArtifacts(ctx, target);
			case "runs":
				return await listRuns(ctx);
			case "failed":
				if (target) throw new Error("Usage: tedix skill failed [--json]");
				return await listFailedRuns(ctx);
			case "reliability":
				if (rest.length !== 1)
					throw new Error(
						"Usage: tedix skill reliability <skillUuid|slug> [--json]",
					);
				return await showReliability(ctx, target);
			default:
				throw new Error(
					`unknown skill verb "${verb}" — expected list, find, show, revisions, schedule, pause, resume, edit, run, status, cancel, inspect, artifacts, runs, failed, or reliability`,
				);
		}
	} catch (error) {
		console.error(errorText(error));
		return FLOW_EXIT_FAIL;
	}
}
