import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { cyan, dim, green, red } from "./format-colors";
import { readGatewayProjection, rowsFrom } from "./gateway-projection";
import type { SkillContext } from "./skill-context";
import { runSkillProjection, skillSelector } from "./skill-gateway";
import { REVISIONS_USAGE } from "./skill-usage";
import { stripControlChars } from "./terminal";

/** Fields kept per listed skill, so a long list fits the gateway result cap. */
const SKILL_ROW_FIELDS = ["id", "slug", "title", "lifecycleState"] as const;
const SCHEDULE_ROW_FIELDS = [
	"id",
	"cron",
	"enabled",
	"nextFireAt",
	"lastFireAt",
	"lastRunId",
	"lastError",
] as const;

/** Rows per gateway call; a larger --limit is read page by page. */
const SKILL_PAGE = 50;

export async function listSkills(
	ctx: SkillContext,
	query?: string,
): Promise<number> {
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
		const status = stripControlChars(
			String(row.lifecycleState ?? row.status ?? "skill"),
		).padEnd(12);
		const id = stripControlChars(String(row.id ?? row.skillId ?? "?"));
		const slug = stripControlChars(String(row.slug ?? row.name ?? ""));
		const title = row.title
			? dim(`  ${stripControlChars(String(row.title))}`, ctx.color)
			: "";
		console.log(
			`${green(status, ctx.color)} ${cyan(id, ctx.color)} ${slug}${title}`,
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
function skillReadStatements(id: string, verb: string): string {
	const read =
		"skillId" in skillSelector(id, verb)
			? `const g = await skills.get_skills(${codeModeLiteral({ id })}); let e = g?.entry ?? g; let usedBy = g?.usedBy ?? [];`
			: `const m = await skills.get_skills_for_mcp(${codeModeLiteral({ slug: id })}); let e = m?.entry ?? null; let usedBy = m?.usedBy ?? []; if (!e) { const hit = (await skills.list_skills_by_org(${codeModeLiteral({ query: id, limit: 20, offset: 0, summary: true })})).entries?.find((x) => x.slug === ${codeModeLiteral(id)}); if (hit) { const g = await skills.get_skills({ id: hit.id }); e = g?.entry ?? g; usedBy = g?.usedBy ?? []; } }`;
	return `${read} if (!e) return { missing: true }; const files = e.files ?? {};`;
}

/**
 * A bounded summary (metadata, a SKILL.md preview, file names and sizes), or
 * with `--file <path>` one file whole, read in chunks so a large skill never
 * hits the gateway's result cap.
 */
export async function showSkill(
	ctx: SkillContext,
	id: string,
): Promise<number> {
	const read = skillReadStatements(id, "show");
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
					`skill ${id} has no file ${path}; files: ${(chunk.files as string[]).map(stripControlChars).join(", ")}`,
				);
			text += String(chunk.chunk ?? "");
			if (offset + FILE_CHUNK >= Number(chunk.total)) break;
		}
		console.log(
			ctx.json
				? JSON.stringify({ path, content: text })
				: stripControlChars(text),
		);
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
				? `\n  Used by:\n${usedBy.map((user) => `    ${stripControlChars(String(user.label))}`).join("\n")}`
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

export async function showRevisions(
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
				const observedAt = stripControlChars(String(row.lastObservedAt ?? ""));
				const runId = stripControlChars(String(row.runId));
				console.log(`${row.revision}  ${observedAt}  ${runId}`);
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

export async function showSchedule(
	ctx: SkillContext,
	id: string,
): Promise<number> {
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
			? green("enabled".padEnd(10), ctx.color)
			: dim("paused".padEnd(10), ctx.color);
		const cron = stripControlChars(String(row.cron ?? "?"));
		const next = stripControlChars(String(row.nextFireAt ?? "—"));
		const last = stripControlChars(String(row.lastFireAt ?? "—"));
		const lastError = row.lastError
			? red(
					`  last error: ${stripControlChars(String(row.lastError)).slice(0, 200)}`,
					ctx.color,
				)
			: "";
		console.log(`${state} ${cron}  next ${next}  last ${last}${lastError}`);
	}
	return 0;
}

/** Pause or resume one skill's schedule; both are idempotent on the server. */
export async function controlSchedule(
	ctx: SkillContext,
	id: string,
	verb: "pause" | "resume",
): Promise<number> {
	const read = skillReadStatements(id, verb);
	const tool =
		verb === "pause" ? "pause_skill_schedule" : "resume_skill_schedule";
	const result = await runSkillProjection(
		ctx,
		`async () => { ${read} const r = await skills.${tool}({ id: e.id }); return { skillId: r.skillId, slug: r.slug, action: r.action, changed: r.changed, scheduleEnabled: r.scheduleEnabled, nextFireAt: r.nextFireAt ?? null }; }`,
	);
	if (result.missing) throw new Error(`no skill ${id} in this organization`);
	if (ctx.json) {
		console.log(JSON.stringify(result));
		return 0;
	}
	const state = result.scheduleEnabled ? "enabled" : "paused";
	const note = result.changed ? "" : `already ${state}, nothing changed; `;
	const slug = stripControlChars(String(result.slug ?? id));
	const next = stripControlChars(String(result.nextFireAt ?? "—"));
	console.log(
		`${note}${slug} schedule ${state}${result.scheduleEnabled ? `, next fire ${next}` : ""}`,
	);
	return 0;
}
