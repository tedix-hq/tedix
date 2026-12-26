/** Prompt text lives only in this function's call frame; only lesson ids leave it. */
import type { AgentSessionLesson } from "@tedix/api-contract/schemas/agent-session-lessons";
import { isHoldoutSession } from "@tedix/api-contract/utils/lesson-holdout";
import { STOP_WORDS } from "@tedix/context-core/text-utils";

/** A phrase that many lessons share ("work item") says nothing about one. */
const PHRASE_LESSON_LIMIT = 3;
/** Notices the host sends itself; no person or agent asked anything. */
const AUTOMATED_NOTICE = /^\s*(?:<task-notification>|\[SYSTEM NOTIFICATION\b)/;
/** Who sent an agent message, not what it is about. */
const SENDER_LINE = /^\s*\[[^\]]*\bsent this message, not the user\.\]/;

/** Neighboring telling words: "sign in with a test account" holds "test account". */
function phrases(text: string): Set<string> {
	const found = new Set<string>();
	for (const clause of text.toLowerCase().split(/[.,;:!?()"“”|`\n]+/)) {
		const words = clause
			.split(/[^\p{L}\p{N}]+/u)
			.filter(Boolean)
			.map((word) =>
				word.length < 2 || STOP_WORDS.has(word)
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

export interface LessonSelection {
	lessons: AgentSessionLesson[];
	/** Includes learned lessons withheld by the stable holdout. */
	selectedLessonIds: string[];
	holdout: boolean;
}

/**
 * The few lessons that fit this turn, or none. A lesson fits when it shares a
 * phrase with the turn that few other lessons hold. Single shared words do
 * not count: ranking by words filled every place on every turn, mostly with
 * lessons the session already had.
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
	const prompt = (context.prompt ?? "").slice(0, 16_000);
	const asked = AUTOMATED_NOTICE.test(prompt)
		? new Set<string>()
		: phrases(`${prompt.replace(SENDER_LINE, "")}\n${context.workTitle ?? ""}`);
	const documents = lessons.map((lesson) => ({
		lesson,
		phrases: phrases(`${lesson.scope?.topic ?? ""}\n${lesson.text}`),
	}));
	const holders = new Map<string, number>();
	for (const document of documents)
		for (const phrase of document.phrases)
			holders.set(phrase, (holders.get(phrase) ?? 0) + 1);
	const shown = new Set(context.shownIds);
	const fitting = documents
		.map(({ lesson, phrases }, index) => ({
			lesson,
			index,
			shared: [...phrases].filter(
				(phrase) =>
					asked.has(phrase) && holders.get(phrase)! <= PHRASE_LESSON_LIMIT,
			).length,
		}))
		.filter(({ lesson, shared }) => shared > 0 && !shown.has(lesson.id))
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
		holdout,
	};
}
