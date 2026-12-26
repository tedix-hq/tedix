import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { resolveCodeResult, truncationErrorMessage } from "./code-result";
import type { SkillContext } from "./skill-context";

const UUID_RE =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export function requireUuid(value: string, label: string): void {
	if (!UUID_RE.test(value)) throw new Error(`${label} requires a UUID`);
}

export function skillSelector(
	id: string,
	verb: string,
): Record<string, string> {
	if (UUID_RE.test(id)) return { skillId: id };
	if (SLUG_RE.test(id)) return { slug: id };
	throw new Error(`skill ${verb} requires a UUID or canonical slug`);
}

/**
 * Sandbox statements that leave the skill in `e` and its files in `files`.
 * A slug resolves through get_skills_for_mcp (standing rules) and otherwise
 * through an exact-slug catalog match.
 */
export function skillReadStatements(id: string, verb: string): string {
	const read =
		"skillId" in skillSelector(id, verb)
			? `const g = await skills.get_skills(${codeModeLiteral({ id })}); let e = g?.entry ?? g; let usedBy = g?.usedBy ?? [];`
			: `const m = await skills.get_skills_for_mcp(${codeModeLiteral({ slug: id })}); let e = m?.entry ?? null; let usedBy = m?.usedBy ?? []; if (!e) { const hit = (await skills.list_skills_by_org(${codeModeLiteral({ query: id, limit: 20, offset: 0, summary: true })})).entries?.find((x) => x.slug === ${codeModeLiteral(id)}); if (hit) { const g = await skills.get_skills({ id: hit.id }); e = g?.entry ?? g; usedBy = g?.usedBy ?? []; } }`;
	return `${read} if (!e) return { missing: true }; const files = e.files ?? {};`;
}

export async function runSkillProjection(
	ctx: SkillContext,
	source: string,
): Promise<Record<string, unknown>> {
	const runCode = (code: string) => ctx.client.runCode(code);
	const normalized = await resolveCodeResult(runCode, await runCode(source));
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return (normalized.value ?? {}) as Record<string, unknown>;
}
