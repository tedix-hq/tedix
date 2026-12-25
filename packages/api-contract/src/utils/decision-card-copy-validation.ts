import copySpec from "../assets/decision-card-copy.v2.json";
import { agentAddressedIssue } from "./agent-addressed-text";
import { containsCardSecret } from "./card-secrets";
import type { CardCopy } from "./decision-card-copy-types";
import { hasRelativeCardDates } from "./decision-card-dates";

const rawIdentifier = new RegExp(copySpec.rawIdentifierPattern, "i");
const technicalText = new RegExp(copySpec.technicalTextPattern);

/**
 * People-facing copy names things in words: no ids, hashes or `snake_case`
 * codes. Shared by Decision cards and Activity headlines.
 */
export function technicalCopyIssues(text: string) {
	const issues: Array<"raw_identifier" | "technical_text"> = [];
	if (rawIdentifier.test(text)) issues.push("raw_identifier");
	if (technicalText.test(text)) issues.push("technical_text");
	return issues;
}

const bareActionTitle =
	/^\s*(?:execute|run|send|approve|reject|allow|deny|confirm|continue|proceed|start|stop|create|update|delete|remove|publish|save|submit|apply|authorize|review|call|use)[\s.!?…]*$/i;
const listPrefix = new RegExp(copySpec.listPrefixPattern, "i");

/** The fixed title of a face that could not name its subject. */
export const UNNAMED_ASK_TITLE = "Review this request?";

export function isBareActionTitle(text: string): boolean {
	return bareActionTitle.test(text);
}

/** Words that say a decision is wanted without saying which one. */
const genericAskWords = new Set(
	"a all an and any answer approve approval ask be can card choice choices choose confirm continue could decide decision decisions do does for go in is it its make need needed needs next now of ok okay on one option options or our pick please proceed proposal question reject request respond review select should shall step submit that the them then these they this those to up us we what which with yes you your".split(
		" ",
	),
);
const danglingObject = /\b(?:it|this|that|them|these|those)[\s.!?…]*$/i;

/**
 * An ask nobody can answer from its title alone, such as "Ask the choice?",
 * "Approve this?" or "Enable it?": it names no subject. Only English titles are
 * judged; the words of other languages are never taken for missing.
 */
export function isVagueAsk(title: string): boolean {
	if (/[^\x00-\x7f]/.test(title.replace(/[\u2010-\u2026¿¡]/g, "")))
		return false;
	const subject = (
		withoutListPrefix(title)
			.toLowerCase()
			.match(/[a-z0-9]+/g) ?? []
	).filter((word) => word.length > 1 && !genericAskWords.has(word));
	return subject.length < (danglingObject.test(title) ? 2 : 1);
}

/** "Review 07 — Send the draft?" reads as "Send the draft?": list numbers are not part of the ask. */
export function withoutListPrefix(text: string): string {
	const rest = text.replace(listPrefix, "");
	return rest && rest !== text
		? rest.charAt(0).toUpperCase() + rest.slice(1)
		: text;
}

export function copyTermPattern(terms: readonly string[]): RegExp {
	const alternatives = terms
		.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("|");
	// Check adjacent characters so a term ending in punctuation can match.
	return new RegExp(`(?<!\\w)(?:${alternatives || "(?!)"})(?!\\w)`, "i");
}

const banned = copyTermPattern(copySpec.bannedWords);
const stopWords = new Set(copySpec.stopWords);

function words(text: string) {
	return new Set(
		(text.toLowerCase().match(/[a-z]+/g) ?? []).filter(
			(word) => !stopWords.has(word),
		),
	);
}

function recommendationReason(text: string): string | undefined {
	// A reason must run to the end on one line. Only scan the whitespace
	// after each separator; a failed candidate never scans the rest of the text.
	const finalLineBreak = Math.max(
		text.lastIndexOf("\n"),
		text.lastIndexOf("\r"),
		text.lastIndexOf("\u2028"),
		text.lastIndexOf("\u2029"),
	);
	const separators = /(?<=\s)(?:because|[—–])(?=\s)/gi;
	const whitespace = /\s+/y;
	for (const separator of text.matchAll(separators)) {
		whitespace.lastIndex = separator.index + separator[0].length;
		whitespace.test(text);
		const reasonStart = whitespace.lastIndex;
		if (reasonStart > finalLineBreak && reasonStart < text.length)
			return text.slice(reasonStart);
	}
}

function storySentenceCount(story: string): number {
	const parts = story.split(/([.!?。！？]+)/u);
	let count = 0;
	let consumedWhitespace = 0;
	for (let index = 0; index + 2 < parts.length; index += 2) {
		const text = parts[index]!;
		const next = parts[index + 2]!;
		// A sentence needs text before the punctuation and consumes one space
		// after it, so that space cannot also start the next sentence.
		const matched =
			text.length > consumedWhitespace && (next === "" || /^\s/u.test(next));
		if (matched) count++;
		consumedWhitespace = matched ? 1 : 0;
	}
	return count;
}

/** Dice similarity catches shared phrasing while allowing necessary subject names. */
function cardCopyOverlap(copy: CardCopy) {
	// An explicit answer can name the offered action verbatim. Compare the
	// reason after that action; a recommendation without one is checked whole.
	const reason = recommendationAction.test(copy.recommendation)
		? recommendationReason(copy.recommendation)
		: undefined;
	const fields = [
		copy.title,
		copy.body,
		reason && words(reason).size >= 2 ? reason : copy.recommendation,
	].map(words);
	return fields.some((left, i) =>
		fields.slice(i + 1).some((right) => {
			const shared = [...left].filter((word) => right.has(word)).length;
			// Two shared words can just name the subject ("Atlas plan"). Keep
			// checking short restatements that repeat an entire field's words.
			if (shared <= 2 && shared < Math.min(left.size, right.size)) return false;
			return (
				left.size + right.size > 0 &&
				(2 * shared) / (left.size + right.size) >= copySpec.overlapThreshold
			);
		}),
	);
}

export function checkDecisionCardCopy(copy: CardCopy) {
	const issues: string[] = [];
	for (const [field, rule] of Object.entries(copySpec.fields)) {
		const text = copy[field as keyof typeof copySpec.fields];
		if (!text.trim() || text.length > rule.maxLength || /[\r\n]/.test(text))
			issues.push(field);
	}
	if (!copy.title.endsWith("?")) issues.push("ask_question");
	if (isBareActionTitle(withoutListPrefix(copy.title)))
		issues.push("bare_action_title");
	if (isVagueAsk(copy.title) && copy.title !== UNNAMED_ASK_TITLE)
		issues.push("vague_ask");
	if (listPrefix.test(copy.title)) issues.push("list_prefix");
	const text = [
		copy.title,
		copy.body,
		copy.recommendation,
		copy.stakes ?? "",
		copy.context ?? "",
		copy.story ?? "",
		copy.whyMe ?? "",
		...Object.values(copy.actionLabels ?? {}),
	].join(" ");
	if (copy.story || copy.whyMe) {
		const sentences = storySentenceCount(copy.story ?? "");
		if (
			!copy.story ||
			!/[.!?。！？]$/.test(copy.story.trim()) ||
			sentences < 2 ||
			sentences > 3 ||
			(copy.story.match(/\S+/gu) ?? []).length > 60
		)
			issues.push("story");
		if (!copy.whyMe?.trim()) issues.push("why_me");
	}
	const displayed = copy.story
		? [
				copy.title,
				copy.story,
				copy.whyMe,
				copy.recommendation,
				copy.stakes,
				...Object.values(copy.actionLabels ?? {}),
			]
				.filter(Boolean)
				.join(" ")
		: text;
	if (
		(displayed.match(/\S+/gu) ?? []).length +
			(copy.context ? copySpec.faceChromeWords : 0) >
		copySpec.faceWordLimit
	)
		issues.push("face_word_limit");
	issues.push(...technicalCopyIssues(text));
	if (agentAddressedIssue(text)) issues.push("agent_addressed");
	if (
		Object.values(copy.actionLabels ?? {}).some(
			(label) => (label.match(/\S+/gu) ?? []).length > 4,
		)
	)
		issues.push("action_label_length");
	if (banned.test(text)) issues.push("banned_words");
	if (containsCardSecret(copy)) issues.push("secret");
	if (cardCopyOverlap(copy)) issues.push("overlap");
	return issues;
}

const recommendationAction = new RegExp(
	copySpec.recommendationActionPattern,
	"iu",
);

/**
 * "Tedix recommends:" must name what to do, then why: "Record it — the
 * deadline is only proposed." A bare fact ("The deadline is only proposed.")
 * fails. Checked when a face is written, so saved faces keep rendering. The
 * action words are English; other reader languages are not checked.
 */
export function recommendationIssues(
	copy: Pick<CardCopy, "recommendation" | "actionLabels">,
	readerLanguage?: string | null,
): string[] {
	if (readerLanguage && !/^en(?:-|$)/i.test(readerLanguage)) return [];
	const text = copy.recommendation.trim();
	const lower = text.toLowerCase();
	const startsWithAction =
		recommendationAction.test(text) ||
		Object.values(copy.actionLabels ?? {}).some(
			(label) => label.trim() && lower.startsWith(label.trim().toLowerCase()),
		);
	if (!startsWithAction) return ["recommendation_action"];
	// The action plus at least a few words of reason.
	if ((text.match(/\p{L}+/gu) ?? []).length < 4)
		return ["recommendation_reason"];
	return [];
}

/**
 * Dates, amounts, counts and addresses on a generated face must appear in the
 * card's source; anything else is a fact the copy model invented.
 */
export function unsupportedCopyFacts(
	copy: CardCopy,
	source: string,
	options: { writtenOn?: string } = {},
) {
	const text = [
		copy.title,
		copy.body,
		copy.recommendation,
		copy.stakes ?? "",
		copy.context ?? "",
		copy.story ?? "",
		copy.whyMe ?? "",
	].join(" ");
	// Search from each @ once, rather than retrying up to 64 local-part
	// lengths at every character of a long failed email candidate.
	const emails: { start: number; at: number; end: number }[] = [];
	const domain = /[\w-]{1,63}\.[\w.]{1,253}/y;
	for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
		let start = at;
		while (start > 0 && at - start < 64 && /[\w.+-]/.test(text[start - 1]!))
			start--;
		if (start === at) continue;
		domain.lastIndex = at + 1;
		if (domain.test(text)) emails.push({ start, at, end: domain.lastIndex });
	}
	const numeric = /\d[\d.,:/-]*/y;
	const facts: string[] = [];
	let emailIndex = 0;
	for (let index = 0; index < text.length;) {
		while (emails[emailIndex] && emails[emailIndex]!.at <= index) emailIndex++;
		const email = emails[emailIndex];
		if (email && email.start <= index) {
			facts.push(text.slice(index, email.end));
			index = email.end;
			continue;
		}
		numeric.lastIndex = index;
		const match = numeric.exec(text);
		if (!match) {
			index++;
			continue;
		}
		let end = numeric.lastIndex;
		while (end > index + 1 && !/\d/.test(text[end - 1]!)) end--;
		facts.push(text.slice(index, end));
		// Trailing punctuation may start the next email's local part.
		index = end;
	}
	const haystack = source.toLowerCase();
	const bare = haystack.replace(/[,\s]/g, "");
	// A relative date in the source ("tomorrow") may become an absolute date
	// within a week of the day the card was written.
	const written = Date.parse(options.writtenOn ?? "");
	const resolvable = (fact: string) =>
		/^\d{4}-\d{2}-\d{2}$/.test(fact) &&
		Number.isFinite(written) &&
		hasRelativeCardDates(source) &&
		Date.parse(fact) >= written - 86_400_000 &&
		Date.parse(fact) <= written + 8 * 86_400_000;
	return [...new Set(facts)].filter((fact) => {
		const value = fact.toLowerCase();
		return (
			!haystack.includes(value) &&
			!bare.includes(value.replace(/,/g, "")) &&
			!resolvable(fact)
		);
	});
}
