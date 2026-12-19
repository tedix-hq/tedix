import type { SkillAnatomyStep } from "./skill-anatomy-step";

const SKILL_DOC_PATH = "SKILL.md";

const MAX_OUTLINE_STEPS = 12;

function cleanInline(text: string): string {
	return text
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/[*_`~]/g, "")
		.trim();
}

export function instructionSteps(content: string): SkillAnatomyStep[] {
	const ordered = [...content.matchAll(/^[ \t]{0,3}\d{1,2}[.)]\s+(.+)$/gm)].map(
		(match) => ({ text: match[1]!, index: match.index! }),
	);
	const headings =
		ordered.length >= 2
			? []
			: [...content.matchAll(/^[ \t]{0,3}#{2,6}[ \t]+(.+)$/gm)].map(
					(match) => ({ text: match[1]!, index: match.index! }),
				);
	const outline = (ordered.length >= 2 ? ordered : headings).slice(
		0,
		MAX_OUTLINE_STEPS,
	);
	return outline.map((item, index) => ({
		id: `s${index}`,
		label: cleanInline(item.text).slice(0, 90) || `Step ${index + 1}`,
		nameExpression: null,
		name: null,
		kind: "instruction" as const,
		sourcePath: SKILL_DOC_PATH,
		line: content.slice(0, item.index).split("\n").length,
		dynamicName: false,
		repeated: false,
		conditional: false,
		parallel: false,
		hasRollback: false,
		timeout: null,
		retryLimit: null,
		eventType: null,
		sleepDuration: null,
		sensitiveOutput: false,
		toolCalls: [],
		usesModel: false,
		usesNetwork: false,
		detail: cleanInline(item.text),
	}));
}
