import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export function skillInstructionBody(source: string): string {
	return source.replace(FRONTMATTER_RE, "").trim();
}

export function replaceSkillInstructionBody(
	source: string,
	instructions: string,
	description: string,
): string {
	const body = instructions.trim();
	const match = source.match(FRONTMATTER_RE);
	if (!match) return `${body}\n`;

	const frontmatter = parseSkillFrontmatter(source);
	if (!frontmatter)
		throw new Error(
			"The skill metadata is invalid and could not be preserved.",
		);

	return `---\n${stringifyYaml({
		...frontmatter,
		description,
	}).trimEnd()}\n---\n\n${body}\n`;
}

function extractFrontmatter(source: string): string | null {
	const match = source.match(FRONTMATTER_RE);
	return match?.[1] ?? null;
}

export function parseSkillFrontmatter(
	source: string,
): Record<string, unknown> | null {
	const fm = extractFrontmatter(source);
	if (!fm) return null;

	let parsed: unknown;
	try {
		parsed = parseYaml(fm);
	} catch {
		return null;
	}

	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return null;
	}
	return parsed as Record<string, unknown>;
}

/** An explicit statement in SKILL.md, independent of runtime permissions. */
export function skillDeclaresReadOnly(source: string): boolean {
	const capabilities = parseSkillFrontmatter(source)?.capabilities;
	if (
		!capabilities ||
		typeof capabilities !== "object" ||
		!("expectedAnnotations" in capabilities)
	) {
		return false;
	}
	const annotations = capabilities.expectedAnnotations;
	return (
		!!annotations &&
		typeof annotations === "object" &&
		"readOnly" in annotations &&
		annotations.readOnly === true
	);
}

const SKILL_TOOL_REF_RE = /^[A-Za-z_][\w-]*(?:\.[A-Za-z_][\w-]*)?$/;
const MAX_SKILL_TOOL_REFS = 50;

/**
 * Code Mode namespaces (`gmail`) or callables (`work.list_work_items`) that a
 * skill names in its frontmatter `tools` key, as a YAML list or a comma- or
 * space-separated string. Discovery returns these tools with the skill. This
 * is a pointer for search, not a grant: every call is still authorized.
 */
export function readSkillToolRefs(source: string): string[] {
	const frontmatter = parseSkillFrontmatter(source);
	const value = frontmatter?.tools;
	const refs = Array.isArray(value)
		? value.flatMap((item) => (typeof item === "string" ? [item.trim()] : []))
		: typeof value === "string"
			? value.split(/[\s,]+/)
			: [];
	const declared = [
		...new Set(refs.filter((ref) => SKILL_TOOL_REF_RE.test(ref))),
	].slice(0, MAX_SKILL_TOOL_REFS);
	return frontmatter && Object.hasOwn(frontmatter, "tools")
		? declared
		: readSkillToolMentions(source);
}

/** `namespace.tool(` as a Code Mode program writes it, in prose or code. */
const SKILL_TOOL_CALL_RE = /\b([a-z][a-z0-9_]*)\.([a-z][a-z0-9_]*)\s*\(/g;

/**
 * Callables a skill's body calls (`work.create_work_item(...)`) when its
 * frontmatter declares no `tools`. Most recorded skills show the program
 * rather than listing tools, so discovery would otherwise return them bare.
 * A frontmatter `tools` key, when present, is the author's word and wins.
 */
function readSkillToolMentions(source: string): string[] {
	const fm = extractFrontmatter(source);
	const body = fm ? source.slice(source.indexOf(fm) + fm.length) : source;
	const refs = new Set<string>();
	for (const match of body.matchAll(SKILL_TOOL_CALL_RE)) {
		refs.add(`${match[1]}.${match[2]}`);
		if (refs.size >= MAX_SKILL_TOOL_REFS) break;
	}
	return [...refs];
}
