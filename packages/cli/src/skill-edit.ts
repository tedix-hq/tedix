import { readFileSync } from "node:fs";
import { basename, dirname, relative } from "node:path";
import {
	innerFailureMessage,
	normalizeCodeResult,
	truncationErrorMessage,
} from "./code-result";
import { cyan, dim, green } from "./format-colors";
import type { SkillContext } from "./skill-context";
import { requireUuid } from "./skill-gateway";

/** SKILL.md becomes the content; other files are keyed relative to it. */
function skillEditPayload(paths: readonly string[]): {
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
export async function editSkill(
	ctx: SkillContext,
	id: string,
): Promise<number> {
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
	if (normalized.failures)
		throw new Error(innerFailureMessage(normalized.failures));
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	const saved = normalized.value as Record<string, unknown> | undefined;
	if (typeof saved?.id !== "string")
		throw new Error("skill edit did not return a saved skill ID");
	if (ctx.json) {
		console.log(JSON.stringify(saved));
		return 0;
	}
	console.log(
		`${green("saved", ctx.color)} ${cyan(saved.id, ctx.color)} ${String(saved.slug ?? "")}${saved.revision != null ? dim(` revision ${String(saved.revision)}`, ctx.color) : ""}`,
	);
	return 0;
}
