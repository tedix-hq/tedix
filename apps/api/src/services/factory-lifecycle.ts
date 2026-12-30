import type { WorkspaceSkillRunsAt } from "@tedix/api-contract/schemas/os-workspace-schedules";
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
	doc.delete("runsAt");
	return replaceFrontmatter(content, match, doc);
}

/** Change the cadence while keeping the workflow and other schedule fields. */
export function setFactoryScheduleCadence(
	content: string,
	cron: string | undefined,
	runsAt: WorkspaceSkillRunsAt | undefined,
): string {
	return editFactorySchedule(content, (doc) => {
		if (cron !== undefined)
			doc.setIn(["capabilities", "schedule", "cron"], cron);
		if (runsAt !== undefined) doc.set("runsAt", runsAt);
	});
}

/** Give a skill without a schedule one that is on. */
export function addSkillSchedule(
	content: string,
	cron: string,
	runsAt?: WorkspaceSkillRunsAt,
	followInstructions = false,
): string {
	const body =
		content.startsWith("---\n") || content.startsWith("---\r\n")
			? content
			: `---\ncapabilities: {}\n---\n${content}`;
	const match = FRONTMATTER.exec(body);
	if (!match)
		throw new Error("complete the skill's frontmatter before scheduling it");
	const doc = parseDocument(match[2]!);
	if (doc.errors.length) throw new Error("the skill's frontmatter is invalid");
	doc.setIn(["capabilities", "schedule", "cron"], cron);
	doc.deleteIn(["capabilities", "schedule", "enabled"]);
	if (followInstructions) {
		doc.setIn(["capabilities", "schedule", "executionKind"], "inference");
		doc.setIn(["capabilities", "schedule", "followInstructions"], true);
	}
	if (runsAt !== undefined) doc.set("runsAt", runsAt);
	return replaceFrontmatter(body, match, doc);
}
