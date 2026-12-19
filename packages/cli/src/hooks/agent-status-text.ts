import { isObject, type JsonObject } from "./hook-json";

const QUESTION =
	/should i|do you want|would you like|want me to|which option|please (?:confirm|approve|choose)|let me know|need your|waiting for you/i;
const RULE = /^[-*_=|: ]+$/;
export const SUMMARY_LIMIT = 160;

export type Outcome = [state: string, summary: string];

/** Server urgency triage of one agent turn (`work.triage_agent_turn`). */
export interface TriageResult {
	status: "ok" | "unavailable";
	urgency: "now" | "later";
	attentionKind?: "needs_you" | "fyi";
	labels: Record<string, number>;
	urgentLabels: string[];
	model: string;
	policyVersion: number;
	latencyMs: number;
}

export function oneLine(value: unknown, limit: number): string {
	const text = String(value)
		.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ")
		.replace(/\s+/g, " ")
		.trim();
	return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

function stripMarkdown(line: string): string {
	return line
		.replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/(\*\*|__|\*|_|`+|~~)/g, "")
		.trim();
}

function paragraphs(message: string): string[] {
	const withoutCode = message.replace(
		/```.*?(?:```|$)|~~~.*?(?:~~~|$)/gs,
		"\n\n",
	);
	const blocks: string[] = [];
	for (const block of withoutCode.split(/\n\s*\n/)) {
		const text = block
			.split(/\r\n|\r|\n/)
			.map(stripMarkdown)
			.filter((line) => line && !RULE.test(line))
			.join(" ")
			.trim();
		if (text) blocks.push(text);
	}
	return blocks;
}

function firstMeaningfulLine(message: string): string {
	let inFence = false;
	for (const raw of message.split(/\r\n|\r|\n/)) {
		const stripped = raw.trim();
		if (stripped.startsWith("```") || stripped.startsWith("~~~")) {
			inFence = !inFence;
			continue;
		}
		if (inFence || !stripped || stripped.startsWith("#") || RULE.test(stripped))
			continue;
		const line = stripMarkdown(stripped);
		if (line) return line;
	}
	return "";
}

function doneSummary(message: string, last: string): string {
	return oneLine(
		firstMeaningfulLine(message) || last || "Turn complete",
		SUMMARY_LIMIT,
	);
}

export function classifyStop(message: unknown): Outcome {
	if (typeof message !== "string" || !message.trim())
		return ["done", "Turn complete"];
	const blocks = paragraphs(message);
	const last = blocks.at(-1) ?? "";
	if (last && (last.trimEnd().endsWith("?") || QUESTION.test(last)))
		return ["needs_you", oneLine(last, SUMMARY_LIMIT)];
	return ["done", doneSummary(message, last)];
}

/** Notification prefixes for urgent triage labels, most specific first. */
const URGENT: Array<[RegExp, string]> = [
	[/block|fail|error|stuck|broken/i, "Blocker"],
	[
		/login|consent|auth|mfa|credential|approv|permission|secret|access/i,
		"Needs you (login/consent)",
	],
	[
		/risk|deploy|delete|destruct|irreversib|prod|release|spend|payment/i,
		"Risky (deploy/delete)",
	],
];

/**
 * Map a Stop to [state, summary]. Failed triage never asks the human to act.
 */
export function triagedOutcome(
	message: unknown,
	triage: TriageResult | undefined,
): Outcome {
	if (typeof message !== "string" || !message.trim())
		return classifyStop(message);
	if (triage?.status === "unavailable")
		return ["done", "Turn ended; triage unavailable"];
	if (!triage) return classifyStop(message);
	const blocks = paragraphs(message);
	const last = blocks.at(-1) ?? "";
	if (triage.urgency !== "now") return ["done", doneSummary(message, last)];
	const line = firstMeaningfulLine(message) || last || "Agent turn ended";
	const prefix =
		URGENT.find(([pattern]) =>
			triage.urgentLabels.some((label) => pattern.test(label)),
		)?.[1] ?? "Needs you";
	const [state, summary] = classifyStop(message);
	return [
		"needs_you",
		oneLine(
			`${prefix}: ${prefix === "Needs you" && state === "needs_you" ? summary : line}`,
			SUMMARY_LIMIT,
		),
	];
}

function sortedJson(value: unknown): string {
	const sort = (item: unknown): unknown =>
		Array.isArray(item)
			? item.map(sort)
			: isObject(item)
				? Object.fromEntries(
						Object.keys(item)
							.sort()
							.map((key) => [key, sort(item[key])]),
					)
				: item;
	return JSON.stringify(sort(value)) ?? "";
}

export function permissionSummary(event: JsonObject, harness: string): string {
	const name =
		{
			opencode: "An OpenCode",
			cursor: "A Cursor",
			antigravity: "An Antigravity",
			codex: "A Codex",
			devin: "A Devin",
		}[harness] ?? "A Claude Code";
	const tool = String(event.tool_name ?? "").toLowerCase();
	const action = /external_directory/.test(tool)
		? "read files outside its project"
		: /bash|shell|terminal/.test(tool)
			? "run a shell command"
			: /edit|write|patch/.test(tool)
				? "change project files"
				: /read|glob|grep|search/.test(tool)
					? "read project files"
					: /web|fetch|browse/.test(tool)
						? "access a website"
						: "use a tool";
	return `${name} session wants to ${action}.`;
}

export function textOf(value: unknown): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value;
	if (isObject(value))
		for (const key of ["message", "type", "error"])
			if (typeof value[key] === "string") return value[key];
	return sortedJson(value).slice(0, 200);
}
