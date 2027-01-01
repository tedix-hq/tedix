/**
 * A finished chat saved as a repeatable task. The task is an ordinary
 * instruction skill with an input schema: only the text built here is saved,
 * never the chat.
 */

import { isRecord } from "@tedix/api-contract/utils/is-record";
import { writtenSkill } from "./scheduled-report-skill";

export type ChatTaskInput = {
	label: string;
	kind: "text" | "file";
	description: string;
};

export type ChatTaskDraft = {
	title: string;
	summary: string;
	steps: string;
	inputs: ChatTaskInput[];
};

const inputName = (label: string) =>
	label
		.trim()
		.toLowerCase()
		.replace(/[^\p{L}\p{N}]+/gu, "_")
		.replace(/^_+|_+$/g, "");

/** What `skills.record` receives. Everything the team can read comes from here. */
export function chatTaskSkill(draft: ChatTaskDraft) {
	const inputs = draft.inputs.filter((input) => inputName(input.label));
	const steps = draft.steps
		.split("\n")
		.map((step) => step.replace(/^\s*(?:\d+[.)]|[-*])\s*/, "").trim())
		.filter(Boolean);
	const instructions = [
		draft.summary.trim(),
		`## Steps\n\n${steps.map((step, index) => `${index + 1}. ${step}`).join("\n")}`,
		inputs.length
			? `## What changes each time\n\n${inputs
					.map((input) =>
						[
							`- ${input.label.trim()}${input.kind === "file" ? " (attached file)" : ""}`,
							input.description.trim(),
						]
							.filter(Boolean)
							.join(": "),
					)
					.join(
						"\n",
					)}\n\nUse the values given in the message. Ask for a missing one before starting, and never reuse one from an earlier run.`
			: "",
	]
		.filter(Boolean)
		.join("\n\n");
	return {
		...writtenSkill(draft.title, instructions),
		inputSchema: {
			type: "object",
			properties: Object.fromEntries(
				inputs.map((input) => [
					inputName(input.label),
					{
						type: "string",
						...(input.kind === "file" ? { format: "file" } : {}),
						...(input.description.trim()
							? { description: input.description.trim() }
							: {}),
					},
				]),
			),
			required: inputs
				.filter((input) => input.kind === "text")
				.map((input) => inputName(input.label)),
		},
	};
}

/** The inputs a teammate attaches instead of typing. */
export function fileInputNames(
	inputSchema: Record<string, unknown> | null | undefined,
): string[] {
	const properties = inputSchema?.["properties"];
	if (!isRecord(properties)) return [];
	return Object.entries(properties)
		.filter(([, value]) => isRecord(value) && value["format"] === "file")
		.map(([name]) => name);
}

/** The message a teammate's new chat starts with, written and not sent. */
export function chatTaskMessage(
	slug: string,
	values: { label: string; value: string }[],
	files: string[],
): string {
	return [
		`/skill ${slug}`,
		"",
		...values.map(({ label, value }) => `${label}: ${value.trim()}`),
		...files.map((label) => `${label}: attached to this message`),
	].join("\n");
}

const WORD = /[\p{L}\p{N}]+/gu;
const words = (text: string) =>
	[...text.matchAll(WORD)].map((match) => ({
		word: match[0],
		start: match.index,
		end: match.index + match[0].length,
	}));

/** Capitalised away from the start of a sentence or line: likely a name. */
const isName = (
	text: string,
	{ word, start }: { word: string; start: number },
) =>
	/^\p{Lu}/u.test(word) && !/(^|[.!?:\n#>*|-])\s*$/.test(text.slice(0, start));

/**
 * Splits shared text so the parts copied from the chat can be marked: three or
 * more words in a row, a name of two or more letters, or a number.
 */
export function copiedFromChat(
	shared: string,
	messages: readonly string[],
): { text: string; copied: boolean }[] {
	const phrases = new Set<string>();
	const names = new Set<string>();
	for (const message of messages) {
		const found = words(message);
		const lower = found.map(({ word }) => word.toLowerCase());
		for (let i = 0; i + 2 < lower.length; i++)
			phrases.add(lower.slice(i, i + 3).join(" "));
		for (const entry of found)
			if (
				/\d/.test(entry.word) ||
				(entry.word.length > 1 && isName(message, entry))
			)
				names.add(entry.word.toLowerCase());
	}
	// List numbers are the task's own.
	const found = words(shared).filter(
		({ word, start, end }) =>
			!(/^\d+$/.test(word) && shared[end] === "." && shared[start - 1] !== "."),
	);
	const lower = found.map(({ word }) => word.toLowerCase());
	const copied = lower.map((word) => names.has(word));
	for (let i = 0; i + 2 < lower.length; i++)
		if (phrases.has(lower.slice(i, i + 3).join(" ")))
			copied.fill(true, i, i + 3);
	const parts: { text: string; copied: boolean }[] = [];
	let at = 0;
	for (let i = 0; i < found.length; i++) {
		if (!copied[i]) continue;
		const { start } = found[i]!;
		let { end } = found[i]!;
		// Neighbouring words on one line read as one mark.
		while (
			copied[i + 1] &&
			!shared.slice(end, found[i + 1]!.start).includes("\n")
		)
			end = found[++i]!.end;
		if (start > at)
			parts.push({ text: shared.slice(at, start), copied: false });
		parts.push({ text: shared.slice(start, end), copied: true });
		at = end;
	}
	if (at < shared.length) parts.push({ text: shared.slice(at), copied: false });
	return parts;
}
