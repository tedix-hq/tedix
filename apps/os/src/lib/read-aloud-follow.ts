/** A word the voice says and where the shown reply has it. */
export type SpokenWord = {
	piece: number;
	/** Characters of the piece. */
	from: number;
	to: number;
	/** Characters of the shown text, or `null` when the reply shows no such word. */
	shown: { from: number; to: number } | null;
};

const CORE = /[\p{L}\p{M}\p{N}]+(?:[^\s]*[\p{L}\p{M}\p{N}])?/u;
const LETTER = /[\p{L}\p{M}\p{N}]/u;
/** How far ahead to look after text the voice leaves out. */
const LOOK_AHEAD = 2000;

/**
 * Lines the spoken words up with the reply as it is shown. They come from the
 * same text, so each word is normally the next one; after text only one side
 * has, two words in a row find the place again.
 */
export function alignSpokenWords(
	pieces: readonly string[],
	shown: string,
): SpokenWord[] {
	const words = pieces.flatMap((piece, index) =>
		Array.from(piece.matchAll(/\S+/g), (match) => ({
			piece: index,
			from: match.index,
			to: match.index + match[0].length,
			core: CORE.exec(match[0])?.[0] ?? "",
		})),
	);
	const next = (at: number) => {
		while (at < shown.length && !LETTER.test(shown[at]!)) at += 1;
		return at;
	};
	const follows = (index: number, at: number) => {
		const word = words[index];
		return !word || !word.core || shown.startsWith(word.core, next(at));
	};
	let cursor = 0;
	return words.map(({ core, ...word }, index) => {
		if (!core) return { ...word, shown: null };
		let at = next(cursor);
		if (!shown.startsWith(core, at)) {
			const end = at + LOOK_AHEAD;
			do at = shown.indexOf(core, at + 1);
			while (
				at >= 0 &&
				at < end &&
				(LETTER.test(shown[at - 1] ?? "") ||
					!follows(index + 1, at + core.length))
			);
			if (at < 0 || at >= end) return { ...word, shown: null };
		}
		cursor = at + core.length;
		return { ...word, shown: { from: at, to: cursor } };
	});
}

/** Parts of a reply the voice skips. */
const SILENT = "pre, button, svg, [aria-hidden='true']";

const BLOCK = "p, li, h1, h2, h3, h4, h5, h6, td, th";

type TextRun = { node: Text; from: number };

/** The reply's shown text, and which text node holds each character. */
function shownText(reply: Element) {
	const runs: TextRun[] = [];
	let text = "";
	for (const prose of reply.querySelectorAll(".workspace-chat-prose")) {
		let block: Element | null | undefined;
		const walker = document.createTreeWalker(prose, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) {
			const node = walker.currentNode as Text;
			if (node.parentElement?.closest(SILENT)) continue;
			// Words of two paragraphs do not run together.
			const inside = node.parentElement?.closest(BLOCK);
			if (inside !== block) text += "\n";
			block = inside;
			runs.push({ node, from: text.length });
			text += node.data;
		}
		text += "\n";
	}
	return { runs, text };
}

const replyElement = (id: string) =>
	Array.from(document.querySelectorAll("[data-chat-turn-id]")).find(
		(turn) => (turn as HTMLElement).dataset.chatTurnId === id,
	);

/** The spoken words of a reply on screen, matched to what it shows now. */
export function replyWords(id: string, pieces: readonly string[]) {
	const reply = replyElement(id);
	if (!reply) return null;
	const { runs, text } = shownText(reply);
	const words = alignSpokenWords(pieces, text);
	const point = (at: number, end: boolean) => {
		const run = runs.findLast((run) => (end ? run.from < at : run.from <= at));
		return run ? ([run.node, at - run.from] as const) : null;
	};
	return {
		text,
		/** Whether the reply still shows the text these words were matched to. */
		current: () =>
			reply.isConnected &&
			runs.every((run) => run.node.isConnected) &&
			shownText(reply).text === text,
		range(word: SpokenWord): Range | null {
			if (!word.shown) return null;
			const start = point(word.shown.from, false);
			const end = point(word.shown.to, true);
			if (!start || !end) return null;
			const range = document.createRange();
			range.setStart(...start);
			range.setEnd(...end);
			return range;
		},
		/** The word at a place in the reply, or the first one after it. */
		wordAt(node: Node, offset: number): SpokenWord | null {
			const run = runs.find((run) => run.node === node);
			const place = document.createRange();
			place.setStart(node, offset);
			const at = run
				? run.from + offset
				: (runs.find(({ node }) => place.comparePoint(node, 0) >= 0)?.from ??
					Number.POSITIVE_INFINITY);
			return words.find((word) => word.shown && word.shown.to > at) ?? null;
		},
		find: (piece: number, at: number) =>
			words.findLast((word) => word.piece === piece && word.from <= at) ?? null,
	};
}

export type ReplyWords = NonNullable<ReturnType<typeof replyWords>>;
