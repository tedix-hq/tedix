import {
	searchPhraseMatcher,
	searchWords,
} from "@tedix/api-contract/utils/search-words";
import type { ComponentType } from "react";

// Other resource groups remain bounded; workspace search loads every page.
export const PALETTE_LIST_LIMIT = 12;
export const PALETTE_RUNS_LIMIT = 8;
// The Chat page searches in pages of the same size.
export const PALETTE_CHAT_LIMIT = 50;
// How many recently opened workspaces lead the list before anything is typed.
export const PALETTE_RECENT_LIMIT = 5;

export type PaletteCreateKind =
	| "workspace"
	| "task"
	| "document"
	| "sheet"
	| "presentation";

export type WorkspacePaletteActions = {
	closeTab?: () => void;
	reopenTab?: () => void;
	previousTab?: () => void;
	nextTab?: () => void;
	selectTabAt?: (index: number) => void;
	tabCount?: number;
	rename?: () => void;
	toggleChat?: () => void;
	toggleFiles?: () => void;
	toggleFocus?: () => void;
	focused?: boolean;
};

export type PaletteCommand = {
	id: string;
	title: string;
	description: string;
	formerTitle?: string;
	target?: string;
	icon: ComponentType<{ size?: number; className?: string }>;
	shortcut?: string;
	disabled?: boolean;
	fuzzyTitle?: boolean;
	searchName?: string;
	searchContext?: string;
	serverMatch?: boolean;
	serverMatchExact?: boolean;
	newerMessages?: PaletteCommand;
	/** The title is a passage of text, not a name; it ranks below names. */
	passage?: boolean;
	workspace?: {
		id: string;
		name: string;
		visibility: string;
		iconUrl?: string | null;
	};
	run: () => void;
};

export type PaletteGroup = {
	id: string;
	label: string;
	items: PaletteCommand[];
};

// Subsequence scoring from the Cloudflare OS palette. Prefer adjacent
// characters, word boundaries and matches near the start of the title.
function fuzzyMatch(text: string, query: string) {
	const title = text.toLowerCase();
	const indices: number[] = [];
	let score = 0;
	let consecutive = 0;
	let previous = -2;
	for (const character of query) {
		const found = title.indexOf(character, previous + 1);
		if (found === -1) return null;
		indices.push(found);
		if (found === previous + 1) {
			consecutive += 1;
			score += 5 + consecutive;
		} else {
			consecutive = 0;
			score += 1;
		}
		if (found === 0 || /[\s\-_/]/.test(title[found - 1]!)) score += 10;
		previous = found + character.length - 1;
	}
	return { score: score - (indices[0] ?? 0), indices };
}

/**
 * How well a command answers the query, higher first: the whole name, the
 * start of the name, the starts of words in the name, anywhere in the name,
 * then the description only. 0 means it does not match.
 */
function commandScore(
	command: PaletteCommand,
	tokens: string[],
	typed: string,
	find: ReturnType<typeof searchPhraseMatcher> | undefined,
): number {
	if (tokens.length === 0) return 1;
	if (command.passage) return 0.5;
	// Names saved from a Mac can hold "ü" as two characters; typed words never do.
	const title = command.title.normalize("NFC");
	const context = (command.searchContext ?? "").normalize("NFC");
	const description = command.description.normalize("NFC");
	const score = Math.max(
		nameScore(title, tokens, typed),
		command.searchName
			? nameScore(command.searchName.normalize("NFC"), tokens, typed)
			: 0,
	);
	if (score && !(find && score === 2 && find(title)?.exact === false))
		return score;
	const fuzzy = command.fuzzyTitle && fuzzyMatch(title, typed);
	if (fuzzy && !find) return 1.5 + Math.atan(fuzzy.score) / Math.PI;
	const haystack = `${title} ${description} ${context}`.toLowerCase();
	if (
		command.serverMatchExact ??
		(tokens.every((token) => haystack.includes(token)) &&
			find?.(haystack)?.exact !== false)
	)
		return 1;
	if (find && [title, context, description].some((text) => find(text)))
		return 0.75;
	if (fuzzy) return 0.5 + Math.atan(fuzzy.score) / Math.PI;
	return command.serverMatch ? 0.75 : 0;
}

function nameScore(name: string, tokens: string[], typed: string): number {
	const title = name.toLowerCase();
	if (title === typed) return 5;
	if (title.startsWith(typed)) return 4;
	const words = title.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
	if (tokens.every((token) => words.some((word) => word.startsWith(token))))
		return 3;
	return tokens.every((token) => title.includes(token)) ? 2 : 0;
}

/**
 * The commands that match, best first. Equally good workspaces are ordered by
 * when the person last opened them; everything else keeps its given order.
 */
export function rankCommands(
	commands: readonly PaletteCommand[],
	query: string,
	lastOpenedAt: ReadonlyMap<string, string> = new Map(),
	recover = true,
): PaletteCommand[] {
	const tokens = searchWords(query);
	const typed = tokens.join(" ");
	const find = recover && typed ? searchPhraseMatcher(typed) : undefined;
	const opened = (command: PaletteCommand) =>
		(command.workspace && lastOpenedAt.get(command.workspace.id)) || "";
	return commands
		.map((command, index) => ({
			command,
			index,
			score: commandScore(command, tokens, typed, find),
		}))
		.filter((entry) => entry.score > 0)
		.sort(
			(left, right) =>
				right.score - left.score ||
				opened(right.command).localeCompare(opened(left.command)) ||
				left.index - right.index,
		)
		.map((entry) => entry.command);
}

/** Split text into runs, marking the parts the query matched. */
export function highlightParts(
	text: string,
	query: string,
	fuzzyTitle = false,
): { text: string; match: boolean }[] {
	// The same letters on screen, so a match can be marked.
	text = text.normalize("NFC");
	const lower = text.toLowerCase();
	const tokens = searchWords(query);
	// Lowercasing can change the length of unusual text; leave that unmarked.
	if (tokens.length === 0 || lower.length !== text.length)
		return [{ text, match: false }];
	const ranges: [number, number][] = [];
	for (const token of tokens) {
		for (
			let at = lower.indexOf(token);
			at !== -1;
			at = lower.indexOf(token, at + token.length)
		)
			ranges.push([at, at + token.length]);
	}
	if (fuzzyTitle && !tokens.every((token) => lower.includes(token))) {
		const match = fuzzyMatch(text, tokens.join(" "));
		if (match) {
			ranges.length = 0;
			for (const at of match.indices) {
				const character = lower.codePointAt(at)!;
				ranges.push([at, at + (character > 0xffff ? 2 : 1)]);
			}
		}
	}
	ranges.sort((left, right) => left[0] - right[0]);
	const parts: { text: string; match: boolean }[] = [];
	let cursor = 0;
	for (const [start, end] of ranges) {
		if (end <= cursor) continue;
		const from = Math.max(start, cursor);
		if (from > cursor)
			parts.push({ text: text.slice(cursor, from), match: false });
		const last = parts.at(-1);
		if (last?.match) last.text += text.slice(from, end);
		else parts.push({ text: text.slice(from, end), match: true });
		cursor = end;
	}
	if (cursor < text.length)
		parts.push({ text: text.slice(cursor), match: false });
	return parts;
}
