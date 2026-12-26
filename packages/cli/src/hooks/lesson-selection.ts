/** Prompt text lives only in this function's call frame; only lesson ids leave it. */
import type { AgentSessionLesson } from "@tedix/api-contract/schemas/agent-session-lessons";
import { isHoldoutSession } from "@tedix/api-contract/utils/lesson-holdout";
import { STOP_WORDS } from "@tedix/context-core/text-utils";
import { taskText } from "../runner-brief";

/** A phrase that many lessons share says nothing about one. */
const PHRASE_LESSON_LIMIT = 3;
/** One shared phrase is usually chance: "make sure", "read back". */
const PHRASES_NEEDED = 2;
/** The product's own nouns are in most messages, whatever they are about. */
const PRODUCT_WORDS = new Set(["tedix", "work", "item", "items", "outcome"]);
/** Notices the host sends itself; no person or agent asked anything. */
const AUTOMATED_NOTICE = /^\s*(?:<task-notification>|\[SYSTEM NOTIFICATION\b)/;
/** Who sent an agent message, not what it is about. */
const SENDER_LINE = /^\s*\[[^\]]*\bnot (?:from )?the user\b[^\]]*\]/;

/**
 * Neighboring telling words: "sign in with a test account" holds "test
 * account". A hyphenated word is one word, so "ad-hoc" is no phrase by itself.
 */
function phrases(text: string): Set<string> {
	const found = new Set<string>();
	for (const clause of text.toLowerCase().split(/[.,;:!?()"“”|`\n]+/)) {
		const words = clause
			.split(/[^\p{L}\p{N}-]+|(?<![\p{L}\p{N}])-+|-+(?![\p{L}\p{N}])/u)
			.filter(Boolean)
			.map((word) =>
				word.length < 2 ||
				/^[\d-]+$/.test(word) ||
				STOP_WORDS.has(word) ||
				PRODUCT_WORDS.has(word)
					? ""
					: word.length > 4
						? word.replace(/(?:ing|ed|es|s)$/, "")
						: word,
			);
		for (let i = 1; i < words.length; i++)
			if (words[i - 1] && words[i]) found.add(`${words[i - 1]} ${words[i]}`);
	}
	return found;
}

/** Letters and digits only, to find a lesson's text whatever its layout. */
function plain(text: string): string {
	return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ");
}

export interface LessonSelection {
	lessons: AgentSessionLesson[];
	/** Includes learned lessons withheld by the stable holdout. */
	selectedLessonIds: string[];
	/** Lessons the message already carries, such as in a runner's brief. */
	carriedLessonIds: string[];
	holdout: boolean;
}

/**
 * The few lessons that fit this turn, or none. A lesson fits when it shares
 * two phrases with what the message asks that few other lessons hold. Single
 * words and single phrases do not count: on real messages they picked by
 * chance. The rules a runner puts around a task are not read, and a lesson
 * the message already contains is not repeated.
 */
export async function selectPromptLessons(
	lessons: AgentSessionLesson[],
	context: {
		prompt?: string;
		workTitle?: string;
		sessionId?: string;
		/** Lessons already in this session's context. */
		shownIds?: readonly string[];
		budgetBytes?: number;
		limit?: number;
	},
): Promise<LessonSelection> {
	const prompt = context.prompt ?? "";
	const task = taskText(prompt).replace(SENDER_LINE, "").slice(0, 16_000);
	const asked = AUTOMATED_NOTICE.test(prompt)
		? new Set<string>()
		: phrases(`${task}\n${context.workTitle ?? ""}`);
	const said = plain(prompt);
	const carried = new Set(
		lessons
			.filter(
				({ shortId, text }) =>
					prompt.includes(`[${shortId}]`) || said.includes(plain(text).trim()),
			)
			.map(({ id }) => id),
	);
	const documents = lessons.map((lesson) => ({
		lesson,
		phrases: phrases(`${lesson.scope?.topic ?? ""}\n${lesson.text}`),
	}));
	const holders = new Map<string, number>();
	for (const document of documents)
		for (const phrase of document.phrases)
			holders.set(phrase, (holders.get(phrase) ?? 0) + 1);
	const shown = new Set([...(context.shownIds ?? []), ...carried]);
	const fitting = documents
		.map(({ lesson, phrases }, index) => ({
			lesson,
			index,
			shared: [...phrases].filter(
				(phrase) =>
					asked.has(phrase) && holders.get(phrase)! <= PHRASE_LESSON_LIMIT,
			).length,
		}))
		.filter(
			({ lesson, shared }) => shared >= PHRASES_NEEDED && !shown.has(lesson.id),
		)
		.sort((a, b) => b.shared - a.shared || a.index - b.index);
	const chosen: AgentSessionLesson[] = [];
	let bytes = 0;
	for (const { lesson } of fitting) {
		const size = Buffer.byteLength(lesson.text, "utf8") + 16;
		if (bytes + size > (context.budgetBytes ?? 2800)) continue;
		chosen.push(lesson);
		bytes += size;
		if (chosen.length >= (context.limit ?? 3)) break;
	}
	const holdout = context.sessionId
		? await isHoldoutSession(context.sessionId)
		: false;
	return {
		lessons: holdout ? chosen.filter((l) => !l.learned) : chosen,
		selectedLessonIds: chosen.map((l) => l.id),
		carriedLessonIds: [...carried].filter(
			(id) => !context.shownIds?.includes(id),
		),
		holdout,
	};
}
