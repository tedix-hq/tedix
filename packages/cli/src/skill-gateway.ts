import { normalizeCodeResult, truncationErrorMessage } from "./code-result";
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

export async function runSkillProjection(
	ctx: SkillContext,
	source: string,
): Promise<Record<string, unknown>> {
	const normalized = normalizeCodeResult(await ctx.client.runCode(source));
	if (normalized.truncated) throw new Error(truncationErrorMessage(normalized));
	return (normalized.value ?? {}) as Record<string, unknown>;
}
