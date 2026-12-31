import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextDocument } from "@tedix/api-contract/schemas/os-output-document";
import { blocksFromRichText } from "@tedix/api-contract/utils/os-document";
import type { Node as DocNode } from "@tiptap/pm/model";
import { Transform } from "@tiptap/pm/transform";
import { documentSchema } from "./schema";
import { mergeDocs } from "./steps";
import {
	hasSuggestions,
	KINDS,
	settle,
	suggestedBy,
	type Suggester,
	withoutSuggestions,
	withoutThoseOf,
} from "./suggestion-marks";
import {
	carrySuggestions,
	decideEach,
	decideSuggestions,
	type Suggestion,
	suggestBetween,
	suggestionsIn,
} from "./suggestions";

type SavedDocument = Extract<OsOutputContent, { kind: "document" }>;

/** A document as it is saved: only lines with suggestions say so. */
function savedNodes(doc: DocNode): OsRichTextDocument {
	return JSON.parse(JSON.stringify(doc), (key, value) =>
		key === "suggest" && value === null ? undefined : value,
	) as OsRichTextDocument;
}

/**
 * The text of a document and, beside it, the same with its open suggestions.
 * What reads the text knows nothing of suggestions.
 */
export function savedText(
	doc: DocNode,
	before: Pick<SavedDocument, "suggested">,
): Pick<SavedDocument, "richText" | "suggested"> {
	const richText = savedNodes(withoutSuggestions(doc));
	if (hasSuggestions(doc)) return { richText, suggested: savedNodes(doc) };
	return before.suggested === undefined
		? { richText }
		: { richText, suggested: null };
}

/** The document as it is saved, with its open suggestions. */
function opened({ richText, suggested }: SavedDocument): DocNode {
	const schema = documentSchema();
	const text = schema.nodeFromJSON(richText);
	return suggested
		? carrySuggestions(schema.nodeFromJSON(suggested), text)
		: text;
}

/** The text of a saved document with its open suggestions in it. */
export const withOpenSuggestions = (content: SavedDocument) =>
	savedNodes(opened(content));

const withText = (content: SavedDocument, doc: DocNode): SavedDocument => {
	const text = savedText(doc, content);
	return { ...content, ...text, blocks: blocksFromRichText(text.richText) };
};

function decided(doc: DocNode, by: string, accept: boolean): DocNode {
	const tr = new Transform(doc);
	settle(tr, (kind, who) =>
		who.by === by
			? (kind !== "delete") === accept
				? "keep"
				: "drop"
			: "leave",
	);
	return tr.doc;
}

function hasThoseOf(node: DocNode, by: string): boolean {
	return (
		KINDS.some((kind) => suggestedBy(node, kind)?.by === by) ||
		node.children.some((child) => hasThoseOf(child, by))
	);
}

/** The text as it reads once everything `by` suggests is accepted. */
export function textAsSuggestedBy(
	content: SavedDocument,
	by: string,
): SavedDocument {
	const { suggested: _suggested, ...text } = content;
	return withText(text, withoutSuggestions(decided(opened(content), by, true)));
}

/**
 * The saved document in which `person` suggests that its text becomes that of
 * `wanted`. It takes the place of what they suggested in it before. Null when
 * suggestions cannot say the whole change, such as one of formatting.
 */
export function withTextSuggested(
	content: SavedDocument,
	wanted: SavedDocument,
	person: Suggester,
): SavedDocument | null {
	try {
		const others = withoutThoseOf(opened(content), person.by);
		const text = withoutSuggestions(others);
		const after = documentSchema().nodeFromJSON(wanted.richText);
		after.check();
		const { doc, left } = suggestBetween(
			others,
			others.eq(text) ? after : mergeDocs(text, after, others),
			person,
		);
		doc.check();
		const whole =
			!left &&
			withoutThoseOf(doc, person.by).eq(others) &&
			withoutSuggestions(decided(doc, person.by, true)).eq(after);
		return whole
			? { ...content, suggested: savedText(doc, content).suggested }
			: null;
	} catch {
		return null;
	}
}

/**
 * The saved document with everything `by` suggests accepted or refused; null
 * when nothing of theirs is open in it any more.
 */
export function withThoseDecided(
	content: SavedDocument,
	by: string,
	accept: boolean,
): SavedDocument | null {
	const doc = opened(content);
	return hasThoseOf(doc, by)
		? withText(content, decided(doc, by, accept))
		: null;
}

/**
 * Identify a saved decision by replaying the same operation the editor uses.
 * A missing mark alone could be an edit or a suggestion being taken back.
 */
export function savedSuggestionDecisions(
	before: SavedDocument,
	after: SavedDocument,
): { by: string; decision: "accepted" | "refused"; index: number }[] {
	if (!before.suggested) return [];
	const was = opened(before);
	const now = opened(after);
	const key = ({ by, at, added, removed, formatted, styles }: Suggestion) =>
		JSON.stringify([by, at, added, removed, formatted, styles]);
	const remaining = new Map<string, number>();
	for (const item of suggestionsIn(now)) {
		const id = key(item);
		remaining.set(id, (remaining.get(id) ?? 0) + 1);
	}
	const gone = suggestionsIn(was).filter((item) => {
		const id = key(item);
		const count = remaining.get(id) ?? 0;
		if (count === 0) return true;
		remaining.set(id, count - 1);
		return false;
	});
	if (!gone.length) return [];
	const accepted = decideSuggestions(new Transform(was), true, gone);
	const refused = decideSuggestions(new Transform(was), false, gone);
	const accepts = accepted.doc.eq(now);
	const refuses = refused.doc.eq(now);
	if (accepts === refuses) return [];
	const { mapping } = accepts ? accepted : refused;
	return gone.map(({ by, from }) => {
		const pos = Math.min(mapping.map(from), now.content.size);
		const index = Math.min(now.resolve(pos).index(0), now.childCount - 1);
		return { by, decision: accepts ? "accepted" : "refused", index };
	});
}

const SHOWN = 80;
const quoted = (text: string) => {
	const words = text.replace(/\s+/g, " ").trim();
	return `“${words.length > SHOWN ? `${words.slice(0, SHOWN)}…` : words}”`;
};

/** One suggestion in a few words. */
function described({ added, removed, formatted }: Suggestion): string {
	const gone = removed.trim();
	const come = added.trim();
	if (gone && come) return `${quoted(gone)} → ${quoted(come)}`;
	if (come) return `added ${quoted(come)}`;
	if (gone) return `removed ${quoted(gone)}`;
	if (formatted.trim()) return `formatting of ${quoted(formatted)}`;
	return "a line break";
}

/** More choices than this at once are not told apart. */
const TOLD_APART = 8;

/**
 * What one save did to the suggestions of `by`, in words: which were accepted
 * or refused, and which came back, as after Undo. `unclear` says some went
 * away in a way that neither choice explains, such as by typing over them.
 */
export function suggestionChanges(
	before: SavedDocument,
	after: SavedDocument,
	by: string,
): {
	accepted: string[];
	refused: string[];
	returned: string[];
	unclear: boolean;
} {
	const was = opened(before);
	const now = opened(after);
	const theirs = (doc: DocNode) =>
		suggestionsIn(doc).filter((item) => item.by === by);
	const missing = (list: Suggestion[], from: Suggestion[]) => {
		const key = ({ added, removed, formatted, styles }: Suggestion) =>
			JSON.stringify([added, removed, formatted, styles]);
		const left = from.map(key);
		return list.filter((item) => {
			const at = left.indexOf(key(item));
			if (at < 0) return true;
			left.splice(at, 1);
			return false;
		});
	};
	const open = theirs(was);
	const still = theirs(now);
	const gone = missing(open, still);
	const result = {
		accepted: [] as string[],
		refused: [] as string[],
		returned: missing(still, open).map(described),
		unclear: false,
	};
	if (!gone.length) return result;
	// Replay the choices the editor offers until one gives the saved document.
	const all = (1 << Math.min(gone.length, TOLD_APART)) - 1;
	const masks =
		gone.length > TOLD_APART
			? [-1, 0]
			: [all, ...Array.from({ length: all }, (_, mask) => mask)];
	for (const mask of masks) {
		const taken = (_: Suggestion, index: number) =>
			mask < 0 || !!(mask & (1 << index));
		const accept = gone.filter(taken);
		const refuse = gone.filter((item, index) => !taken(item, index));
		if (!decideEach(new Transform(was), accept, refuse).doc.eq(now)) continue;
		result.accepted = accept.map(described);
		result.refused = refuse.map(described);
		return result;
	}
	result.unclear = true;
	return result;
}

/** Whether anything `by` suggests is still open. */
export const hasOpenSuggestions = (content: SavedDocument, by: string) =>
	hasThoseOf(opened(content), by);
