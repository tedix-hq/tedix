import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { cyan, dim, green } from "./format-colors";
import { readGatewayProjection, rowsFrom } from "./gateway-projection";
import type { SkillContext } from "./skill-context";
import {
	runSkillProjection,
	skillReadStatements,
	skillSelector,
} from "./skill-gateway";
import { REVISIONS_USAGE } from "./skill-usage";
import { stripControlChars } from "./terminal";

/** Fields kept per listed skill, so a long list fits the gateway result cap. */
const SKILL_ROW_FIELDS = ["id", "slug", "title", "lifecycleState"] as const;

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
				// Archived skills cannot run; searching for one still finds it.
				...(query ? { query } : { excludeArchived: true }),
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

/**
 * The skill as a person reads it: what it is, who uses it, then its SKILL.md.
 * `--file <path>` prints one file alone, and `--json` returns a bounded summary.
 */
export async function showSkill(
	ctx: SkillContext,
	id: string,
): Promise<number> {
	const read = skillReadStatements(id, "show");
	const path = ctx.flow.file?.trim();
	if (path) {
		const file = await runSkillProjection(
			ctx,
			`async () => { ${read} const path = ${codeModeLiteral(path)}; const text = path === "SKILL.md" ? e.content : files[path]; return typeof text === "string" ? { text } : { files: ["SKILL.md", ...Object.keys(files)] }; }`,
		);
		if (file.missing) throw new Error(`no skill ${id} in this organization`);
		if (typeof file.text !== "string")
			throw new Error(
				`skill ${id} has no file ${path}; files: ${(file.files as string[]).map(stripControlChars).join(", ")}`,
			);
		console.log(
			ctx.json
				? JSON.stringify({ path, content: file.text })
				: stripControlChars(file.text),
		);
		return 0;
	}
	const { content, ...summary } = await runSkillProjection(
		ctx,
		`async () => { ${read} const content = e.content ?? ""; return { id: e.id, slug: e.slug, title: e.title, description: e.description, lifecycleState: e.lifecycleState, revision: e.revision ?? e.version ?? null, tediId: e.tediId ?? null, contentChars: content.length, ${ctx.json ? "contentPreview: content.slice(0, 1500)" : "content"}, files: Object.entries(files).map(([path, text]) => ({ path, chars: String(text).length })), usedBy: usedBy.map((u) => ({ key: u.key, label: u.label, blocksArchive: u.blocksArchive })) }; }`,
	);
	if (summary.missing) throw new Error(`no skill ${id} in this organization`);
	if (ctx.json) {
		console.log(JSON.stringify(summary));
		return 0;
	}
	const text = (value: unknown) => stripControlChars(String(value ?? ""));
	const usedBy = [
		...new Set(
			((summary.usedBy ?? []) as { label: string }[]).map(({ label }) =>
				text(label),
			),
		),
	];
	const files = (summary.files ?? []) as { path: string; chars: number }[];
	console.log(
		[
			text(summary.title || summary.slug),
			dim(
				[
					text(summary.slug),
					text(summary.lifecycleState),
					...(summary.revision ? [`revision ${text(summary.revision)}`] : []),
					text(summary.id),
				].join(" · "),
				ctx.color,
			),
			...(summary.description ? [text(summary.description)] : []),
			"",
			usedBy.length
				? `Used by:\n${usedBy.map((label) => `  ${label}`).join("\n")}`
				: "Used by: nothing has declared that it uses this skill",
			...(files.length
				? [
						`Other files (add --file <path> to read one):\n${files.map((file) => `  ${text(file.path)}`).join("\n")}`,
					]
				: []),
			"",
			dim("── SKILL.md ──", ctx.color),
			text(content),
		].join("\n"),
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
