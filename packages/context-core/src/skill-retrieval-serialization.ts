import {
	finiteFloorOrDefault,
	SKILL_RETRIEVAL_MAX_BLOCK_TOKENS,
	SKILL_RETRIEVAL_MAX_SKILL_TOKENS,
} from "./skill-retrieval-options.js";
import type { RetrievedSkillMatch } from "./skill-retrieval-types.js";
import { countTokens } from "./tokens.js";

/** Strip a leading YAML frontmatter block from a SKILL.md body. */
function stripFrontmatter(content: string): string {
	if (!content.startsWith("---")) return content;
	const end = content.indexOf("\n---", 3);
	if (end === -1) return content;
	return content.slice(end + 4).replace(/^\s+/, "");
}

/** Cap text at a token budget, cutting at a line boundary where possible. */
function capExcerpt(
	text: string,
	maxTokens: number,
): { text: string; truncated: boolean } {
	if (countTokens(text) <= maxTokens) return { text, truncated: false };
	const budgetChars = maxTokens * 4;
	const hard = text.slice(0, budgetChars);
	const lastNewline = hard.lastIndexOf("\n");
	const cut = lastNewline > budgetChars / 2 ? hard.slice(0, lastNewline) : hard;
	return { text: cut.trimEnd(), truncated: true };
}

export interface SerializeRetrievedSkillsOptions {
	maxSkillTokens?: number;
	maxBlockTokens?: number;
	/** Referenced slugs that could not be injected and must be surfaced to the operator. */
	unresolvedReferences?: readonly string[];
}

function unresolvedNotice(slugs: readonly string[], maxTokens: number): string {
	if (slugs.length === 0) return "";
	const prefix = "## Unresolved Skill References\n\n";
	const instruction =
		" did not load: unavailable, ineligible, or over budget. Tell the operator plainly which references did not resolve and continue with the request.";
	const omitted = " … (reference list truncated)";
	const names = slugs.map((slug) => `\`${slug}\``).join(", ");
	if (countTokens(prefix + names + instruction) <= maxTokens) {
		return prefix + names + instruction;
	}
	const available = maxTokens - countTokens(prefix + omitted + instruction);
	if (available >= 0) {
		return prefix + capExcerpt(names, available).text + omitted + instruction;
	}
	const compact =
		"Unresolved skill references did not load. Tell the operator plainly.";
	return countTokens(compact) <= maxTokens ? compact : "";
}

/**
 * Serialize selected matches into the compact "Retrieved Skills" system-prompt
 * block: title + when-to-use + a token-capped procedure excerpt per skill,
 * bounded by a whole-block budget including metadata, separators and notices.
 * Returns "" when nothing matched or the budget cannot fit the framing.
 */
export function serializeRetrievedSkills(
	matches: readonly RetrievedSkillMatch[],
	options?: SerializeRetrievedSkillsOptions,
): string {
	const unresolved = options?.unresolvedReferences ?? [];
	if (matches.length === 0 && unresolved.length === 0) return "";
	const maxSkillTokens = Math.max(
		0,
		finiteFloorOrDefault(
			options?.maxSkillTokens,
			SKILL_RETRIEVAL_MAX_SKILL_TOKENS,
		),
	);
	const maxBlockTokens = Math.max(
		0,
		finiteFloorOrDefault(
			options?.maxBlockTokens,
			SKILL_RETRIEVAL_MAX_BLOCK_TOKENS,
		),
	);
	if (matches.length === 0) return unresolvedNotice(unresolved, maxBlockTokens);

	const referencedCount = matches.filter((match) => match.referenced).length;
	const header =
		`## Retrieved Skills (act-time match: ${matches.length})\n\n` +
		"Proven procedures from your skill library matched to this task. Prefer " +
		"following an applicable skill over improvising; call `read_skill` with " +
		"the slug for the full procedure." +
		(referencedCount > 0
			? `\n\nThe operator explicitly named ${referencedCount === 1 ? "the skill marked [operator-referenced]" : `the ${referencedCount} skills marked [operator-referenced]`}. Follow ${referencedCount === 1 ? "it" : "them"} unless doing so would be wrong for this request, and say so if you depart from ${referencedCount === 1 ? "it" : "them"}.`
			: "");

	const sections: string[] = [];
	// A reference the block budget pushed out is still a reference that did not
	// reach the turn, so it joins the unresolved notice rather than vanishing.
	const dropped: string[] = [];
	// Reserve a bounded notice before adding skills: dropped operator references
	// must remain visible even when a skill consumes the rest of the block.
	const noticeTokens =
		unresolved.length > 0 || referencedCount > 0
			? Math.min(200, Math.floor(maxBlockTokens / 3))
			: 0;
	const sectionBudget =
		maxBlockTokens - noticeTokens - (noticeTokens > 0 ? 1 : 0);
	const truncation =
		"\n… (truncated — call `read_skill` for the full procedure)";
	for (const match of matches) {
		const { skill } = match;
		const slug = skill.slug ?? skill.id;
		const successes = skill.successCount ?? 0;
		const failures = skill.failureCount ?? 0;
		const lines: string[] = [
			`### ${skill.title} — skill ${slug} [${skill.lifecycleState}, ${successes}ok/${failures}fail]${
				match.referenced ? " [operator-referenced]" : ""
			}`,
		];
		const whenToUse = skill.summary ?? skill.description;
		if (whenToUse) lines.push(`When to use: ${whenToUse}`);
		const notWhen = skill.preconditions?.notWhen?.filter(Boolean) ?? [];
		if (notWhen.length > 0) lines.push(`Not when: ${notWhen.join("; ")}`);
		const body = stripFrontmatter(skill.content ?? "").trim();
		if (body) {
			const { text, truncated } = capExcerpt(body, maxSkillTokens);
			lines.push("Procedure:", text);
			if (truncated) {
				lines.push(
					`… (truncated — call \`read_skill\` with slug \`${slug}\` for the full procedure)`,
				);
			}
		}
		let section = lines.join("\n");
		const before = [header, ...sections].join("\n\n") + "\n\n";
		const remaining = sectionBudget - countTokens(before);
		if (countTokens(before + section) > sectionBudget) {
			if (sections.length === 0 && remaining > countTokens(truncation)) {
				section =
					capExcerpt(section, remaining - countTokens(truncation)).text +
					truncation;
			} else {
				if (match.referenced) dropped.push(slug);
				continue;
			}
		}
		sections.push(section);
	}

	// The operator typed the slug, so the prompt can name it even when it did
	// not reach the turn.
	const unloaded = [...unresolved, ...dropped];
	const notice = unresolvedNotice(
		unloaded,
		sections.length === 0 ? maxBlockTokens : noticeTokens,
	);

	if (sections.length === 0) return notice;
	return [header, ...sections, ...(notice ? [notice] : [])].join("\n\n");
}
