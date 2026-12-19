import type * as z from "zod";
import type { ActivityFeedItem } from "../schemas/os-activity-feed";
import { DecisionEnvelopeSchema } from "../schemas/os-decision-deck";
import type { WorkActorReference } from "../schemas/os-work-actor";
import type { WorkAttemptProjectionSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import { DEFAULT_FEED_COPY, type FeedCopy } from "./activity-feed";
import { technicalCopyIssues } from "./decision-card-copy-validation";

export function sessionHarness(harness: unknown, sessionKey?: string | null) {
	return typeof harness === "string" && harness
		? harness
		: (sessionKey?.split(":")[0] ?? null);
}
export function workActorReference(
	type: string,
	id: string | null | undefined,
	metadata: Record<string, unknown> = {},
	sessionKey?: string | null,
): WorkActorReference {
	return {
		type,
		id,
		harness: sessionHarness(
			metadata.agentHarness ?? metadata.host,
			sessionKey ??
				(typeof metadata.agentSession === "string"
					? metadata.agentSession
					: null),
		),
	};
}

export function decisionEnvelope(
	metadata: Record<string, unknown> | null | undefined,
) {
	return DecisionEnvelopeSchema.safeParse(metadata?.decisionDeck).data ?? null;
}

export function sentence(text: string) {
	const plain = text
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^\d+[.)]\s+/, "");
	const first = new Intl.Segmenter(undefined, { granularity: "sentence" })
		.segment(plain)
		[Symbol.iterator]()
		.next().value?.segment;
	return (first ?? plain).trim().slice(0, 1000);
}
const UUID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const CODE = "[a-z][a-z0-9]*(?:_[a-z0-9]+)+";
const LEADING_CODE = new RegExp(
	`^\\s*(?:failed:\\s*)?${CODE}\\b[:.]?\\s*`,
	"i",
);
const CODE_ASIDE = new RegExp(`\\s*\\([^()]*\\b${CODE}\\b[^()]*\\)`, "gi");
const OUTCOME_CODE = new RegExp(`\\bOutcome:\\s*(${CODE})\\b`, "gi");
const NAMED_UUID = new RegExp(`\\b${UUID}\\s*\\(([^()]+)\\)`, "gi");
const BARE_UUID = new RegExp(`\\s*\\b${UUID}\\b`, "gi");
const ANY_CODE = new RegExp(`\\b${CODE}\\b`, "gi");

/** Recover outcome text even from older summaries cut off inside the JSON string. */
export function activityOutcomeText(text: string): string {
	const envelope = text
		.trim()
		.replace(/^Result:\s*/, "")
		.replace(/^TEDIX_LANE_RESULT\s+/, "");
	if (!envelope.startsWith("{")) return text;
	const outcome =
		/"outcomeText"\s*:\s*"((?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*)/.exec(
			envelope,
		);
	return outcome ? JSON.parse(`"${outcome[1]}"`) : text;
}

/**
 * People-facing Activity text: known outcome codes become words; ids and
 * other `snake_case` tokens are dropped. Agents write them into titles,
 * summaries and questions, so the feed builders and the Activity card pass
 * text through here.
 */
export function plainFeedText(
	text: string,
	copy: FeedCopy = DEFAULT_FEED_COPY,
) {
	const word = (code: string) => copy.codes[code.toLowerCase()] ?? "";
	return (
		activityOutcomeText(text)
			// Agents write Markdown; a one-line preview shows its words, not its marks.
			.replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "$1")
			.replace(/`([^`\n]+)`/g, "$1")
			.replace(/^\s*#{1,6}\s+/gm, "")
			// "Failed: partial_result" or a bare leading code repeats the chip.
			.replace(LEADING_CODE, "")
			// "(reported_partial; The tedi reported …)" is a machine aside.
			.replace(CODE_ASIDE, "")
			.replace(OUTCOME_CODE, (_, code: string) => word(code))
			// "skill <id> (Reddit Operator)" names the record by its name.
			.replace(NAMED_UUID, "$1")
			.replace(BARE_UUID, "")
			.replace(ANY_CODE, word)
			.replace(/\(\s*\)/g, "")
			.replace(/\s+([.,;:!?…])/g, "$1")
			.replace(/\s{2,}/g, " ")
			.trim()
	);
}

/** Copy self-check: an Activity headline never shows ids or `snake_case` codes. */
export function feedHeadlineIssues(text: string) {
	return technicalCopyIssues(text);
}

/** A headline that still reads as machine output after cleaning is replaced. */
export function plainHeadline(
	text: string | undefined,
	copy: FeedCopy,
): string | undefined {
	if (!text) return undefined;
	const plain = plainFeedText(text, copy);
	return plain && /\p{L}/u.test(plain) && !feedHeadlineIssues(plain).length
		? plain
		: undefined;
}

/** Fields, paths and identifiers a person should not have to read in a preview. */
const MACHINE_FIELD =
	/[=[\]{}`]|\b[a-z]+[A-Z][A-Za-z]*\b|\b[a-z][a-z0-9]*\.[a-z][a-z0-9_]*\b|https?:|\b[a-f\d]{8,}\b/;

export function machineText(text: string) {
	return MACHINE_FIELD.test(text) || technicalCopyIssues(text).length > 0;
}

/**
 * The result or question a technical update leads with: a question it asks,
 * its first sentence when that reads plainly, or the plain label before a
 * colon ("Blocked measurement handoff: … authorized=false").
 */
export function readableLead(body: string, copy: FeedCopy = DEFAULT_FEED_COPY) {
	const readable = (raw: string) => {
		// "Landed 03417c956 on main." reads as "Landed on main."
		const text = raw
			.replace(/\s*\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, "")
			.replace(/\s+([.,;:!?])/g, "$1");
		// Fields and paths disqualify a sentence; stray codes are cleaned out.
		if (MACHINE_FIELD.test(text)) return undefined;
		if (text !== raw && (text.match(/\p{L}+/gu) ?? []).length < 3)
			return undefined;
		const plain = plainFeedText(text, copy);
		return plain &&
			/\p{L}/u.test(plain) &&
			plain.length <= 240 &&
			!machineText(plain)
			? plain
			: undefined;
	};
	const parts = [
		...new Intl.Segmenter(undefined, { granularity: "sentence" }).segment(
			body.replace(/\s+/g, " ").trim(),
		),
	]
		.map(({ segment }) => segment.trim())
		.slice(0, 6);
	const question = parts.find((part) => part.endsWith("?") && readable(part));
	if (question) return readable(question);
	const first = parts[0];
	if (!first) return undefined;
	const whole = readable(first);
	if (whole) return whole;
	const label = /^([^:]{6,160}):\s/.exec(first)?.[1];
	const lead = label && readable(label);
	return lead && lead.includes(" ") ? `${lead}.` : undefined;
}

function outcomeSummary(value: unknown) {
	if (
		typeof value !== "string" ||
		!value.trim() ||
		/attempt failed without a reported reason|inspect its run history/i.test(
			value,
		)
	)
		return undefined;
	return sentence(value.replace(/^failed:\s*/i, ""));
}

/** The pre-2026-10-27 delegation producer never named the task or the tedi. */
const LEGACY_DELEGATION_TEXT =
	/^Delegated tedi (?:returned|reported|produced|failed)\b/i;

export function readableOutcome(value: unknown, copy: FeedCopy) {
	const plain = plainHeadline(outcomeSummary(value), copy);
	return plain && !LEGACY_DELEGATION_TEXT.test(plain) ? plain : undefined;
}

/** Drop the "Failed: <code>" stamp and machine codes; keep the paragraphs. */
export function plainReceipt(value: string | null | undefined, copy: FeedCopy) {
	return (value ?? "")
		.split(/\n{2,}/)
		.map((part) => plainFeedText(part, copy))
		.filter(
			(part) =>
				part && /\p{L}/u.test(part) && !LEGACY_DELEGATION_TEXT.test(part),
		)
		.join("\n\n");
}

export function resultOutcome(
	a: z.infer<typeof WorkAttemptProjectionSchema>["attempt"],
): ActivityFeedItem["resultOutcome"] {
	if (a.outcome === "failed")
		return a.metadata.failureReason === "partial_result" ||
			/^\s*failed:\s*partial_result\b/i.test(a.summary ?? "")
			? "partial"
			: "failed";
	// A rejected verdict reads as a failed run to the person following the feed.
	if (a.outcome === "rejected") return "failed";
	return a.outcome ?? undefined;
}
