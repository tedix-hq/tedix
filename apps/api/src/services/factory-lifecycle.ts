import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { parseDocument } from "yaml";

const FRONTMATTER = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/;

function replaceFrontmatter(
	content: string,
	match: RegExpExecArray,
	doc: ReturnType<typeof parseDocument>,
): string {
	const newline = match[1]!.includes("\r\n") ? "\r\n" : "\n";
	const yaml = doc.toString().trimEnd().replace(/\n/g, newline);
	return match[1] + yaml + match[3] + content.slice(match[0].length);
}

/**
 * Edit only the schedule policy inside frontmatter; keep workflow files and
 * the body intact.
 */
function editFactorySchedule(
	content: string,
	edit: (doc: ReturnType<typeof parseDocument>) => void,
): string {
	const match = FRONTMATTER.exec(content);
	if (!match) throw new Error("Factory lane has no frontmatter");
	const doc = parseDocument(match[2]!);
	if (doc.errors.length || !doc.hasIn(["capabilities", "schedule", "cron"])) {
		throw new Error("Factory lane has no valid schedule policy");
	}
	edit(doc);
	return replaceFrontmatter(content, match, doc);
}

/** Edit only the schedule policy; keep workflow files and the body intact. */
export function setFactoryScheduleEnabled(
	content: string,
	enabled: boolean,
): string {
	return editFactorySchedule(content, (doc) => {
		if (enabled) doc.deleteIn(["capabilities", "schedule", "enabled"]);
		else doc.setIn(["capabilities", "schedule", "enabled"], false);
	});
}

export function removeFactorySchedule(content: string): string {
	const match = FRONTMATTER.exec(content);
	if (!match) return content;
	const doc = parseDocument(match[2]!);
	if (doc.errors.length) throw new Error("Skill frontmatter is invalid");
	if (!doc.deleteIn(["capabilities", "schedule"])) return content;
	return replaceFrontmatter(content, match, doc);
}

/** Change only the cadence field of the schedule policy. Throws on a cron the scheduler could never fire. */
export function setFactoryScheduleCron(content: string, cron: string): string {
	nextSkillScheduleFireAt(cron, Date.now());
	return editFactorySchedule(content, (doc) => {
		doc.setIn(["capabilities", "schedule", "cron"], cron);
	});
}

/** Give a skill without a schedule one that is on. Throws when the frontmatter cannot take it. */
export function addSkillSchedule(content: string, cron: string): string {
	const match = FRONTMATTER.exec(content);
	if (!match) throw new Error("the skill has no frontmatter");
	const doc = parseDocument(match[2]!);
	if (doc.errors.length) throw new Error("the skill's frontmatter is invalid");
	doc.setIn(["capabilities", "schedule", "cron"], cron);
	doc.deleteIn(["capabilities", "schedule", "enabled"]);
	return replaceFrontmatter(content, match, doc);
}
